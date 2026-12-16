import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { agentName, commandModel } from "../../core/dispatch/selector.js";
import { SYSTEM_CLOCK, type Clock } from "../../core/clock/clock.js";
import { loadMachineConfig, niceCommandAvailable } from "../../core/config/config.js";
import { RunConfig } from "../../core/model/workspace.js";
import type { Question } from "../../core/model/item.js";
import { ForbiddenError, TeError, ValidationError } from "../../core/model/errors.js";
import { pidAlive } from "../sessions/sessions.js";
import type { DaemonCtx, WorkspaceRuntime } from "../server/context.js";
import { readDaemonInfo } from "../server/server.js";
import {
  buildSpawnScript,
  daemonChildrenProtectionWarning,
  stripIdeEnv,
} from "../dispatch/dispatch.js";
import type { AdviceRecord, WorkspaceOps } from "./ops.js";

/**
 * TE-0637 — the your-desk "recommend" run. POST /api/items/<id>/recommend
 * starts the machine's advisor agent (run.advisor, falling back to
 * run.reviewer) once over the item's one open question; the advisor reads
 * the brief and stores an `answer` advice record — the same record
 * `te advise` writes. While the child lives a second call returns the same
 * run id; fresh answer advice under 24 h answers instead and starts
 * nothing. The human's OK is the only path that posts the answer — a
 * mandate's 'answer' power is the only way around it (TE-0636).
 */

/** Fresh answer advice is current advice with action 'answer' under this age. */
export const RECOMMEND_ADVICE_FRESH_MS = 24 * 60 * 60 * 1000;

export interface RecommendStatus {
  /** the live recommend run's id — null when none works */
  run: string | null;
  /** the fresh answer advice record — null when none stands */
  advice: AdviceRecord | null;
}

interface RecommendRun {
  run: string;
  item: string;
  ws: string;
  agent: string;
  model?: string;
  command: string;
  session?: string;
  pid: number;
  started_at: string;
  child?: ChildProcess;
  log?: string;
}

const keyOf = (ws: string, item: string) => `${ws}/${item}`;

/** One desk per daemon context — the runs map lives as long as the process. */
const desks = new WeakMap<DaemonCtx, RecommendDesk>();
export function deskFor(ctx: DaemonCtx): RecommendDesk {
  let desk = desks.get(ctx);
  if (!desk) {
    desk = new RecommendDesk(ctx.home);
    desks.set(ctx, desk);
  }
  return desk;
}

/** The item's fresh answer advice — current (status/version pinned) and under 24 h old. */
async function freshAnswerAdvice(
  ops: WorkspaceOps,
  itemId: string,
  clock: Clock,
): Promise<AdviceRecord | undefined> {
  const rec = await ops.adviceFor(itemId);
  if (!rec || rec.action !== "answer") return undefined;
  const at = Date.parse(rec.at);
  if (!Number.isFinite(at) || clock.now() - at > RECOMMEND_ADVICE_FRESH_MS) return undefined;
  return rec;
}

/** The advisor's prompt: one question, one advise call, then exit. */
export function recommendPrompt(opts: {
  base: string;
  token: string;
  ws: string;
  item: string;
  question: string;
  context?: string;
  options?: string[];
}): string {
  const { base, token, ws, item, question, context, options } = opts;
  const lines = [
    `You are the advisor for TeamEngage workspace '${ws}' — you recommend ONE answer to the open question on item ${item}, then exit. You only advise: the human reads your recommendation and presses OK — never answer the item yourself.`,
    ``,
    `You are already registered — do NOT call hello; send the header "X-TE-Session: ${token}" on every call. The TeamEngage daemon is at ${base}/agent (plain HTTP).`,
    ``,
    `The question on ${item}:`,
    question,
  ];
  if (context) lines.push(``, `Context: ${context}`);
  if (options?.length) lines.push(``, `Options: ${options.join(" | ")}`);
  lines.push(
    ``,
    `1. Read the item's brief for the full picture: GET ${base}/agent/brief/${item} with header "X-TE-Session: ${token}".`,
    `2. Pick the best answer.`,
    `3. Store it: POST ${base}/agent/advise/${item} with JSON {"action":"answer","plain":"<one line: the recommended answer>","reason":"<the short why>","risk":"low|medium|high","option":"<the exact answer text the human can post>"}. The option is the answer text only — the why goes in reason.`,
    `4. If you cannot tell the right answer, do not call advise — just exit.`,
    ``,
    `Final reply: exactly one line — "advice written: ${item}" or "cannot advise: <reason>".`,
  );
  return lines.join("\n");
}

export class RecommendDesk {
  private runs = new Map<string, RecommendRun>();
  private starting = new Map<string, string>(); // key → run id while the hello+spawn awaits
  private seq = 0;
  private niceSetting?: { value: number; unavailable: boolean };
  private niceUnavailableNoted = false;

  constructor(
    private home: string,
    private clock: Clock = SYSTEM_CLOCK,
  ) {}

  /** run.advisor with run.reviewer as the fallback — undefined when neither is set. */
  private advisorCommand(): { command?: string; nice: number; niceUnavailable: boolean } {
    let runCfg = RunConfig.parse({});
    try {
      runCfg = RunConfig.parse(loadMachineConfig(this.home).run ?? {});
    } catch {
      runCfg = RunConfig.parse({});
    }
    if (!this.niceSetting) {
      const configured = runCfg.nice ?? 10;
      const available = niceCommandAvailable();
      this.niceSetting = {
        value: configured > 0 && available ? configured : 0,
        unavailable: configured > 0 && !available,
      };
    }
    return {
      command: runCfg.advisor ?? runCfg.reviewer,
      nice: this.niceSetting.value,
      niceUnavailable: this.niceSetting.unavailable,
    };
  }

  private liveRun(key: string): RecommendRun | undefined {
    const run = this.runs.get(key);
    if (!run) return undefined;
    const alive =
      run.child !== undefined &&
      run.child.exitCode === null &&
      run.child.signalCode === null &&
      (run.pid <= 0 || pidAlive(run.pid));
    if (!alive) {
      this.runs.delete(key);
      return undefined;
    }
    return run;
  }

  /** GET /api/items/:id/recommend — the live run and the fresh answer advice. */
  async status(wsr: WorkspaceRuntime, ops: WorkspaceOps, itemId: string): Promise<RecommendStatus> {
    const it = ops.item(itemId); // 404s an unknown id before anything else answers
    const storedId = it.meta.id;
    const key = keyOf(wsr.ws.name, storedId);
    const run = this.liveRun(key);
    const advice = await freshAnswerAdvice(ops, storedId, this.clock);
    return { run: run?.run ?? null, advice: advice ?? null };
  }

  /**
   * POST /api/items/:id/recommend — fresh answer advice answers at once;
   * a live run returns its id; otherwise the advisor spawns once.
   */
  async start(wsr: WorkspaceRuntime, ops: WorkspaceOps, itemId: string): Promise<RecommendStatus> {
    const it = ops.item(itemId);
    const question = it.meta.question;
    if (!question || question.to === "peer") {
      throw new ValidationError(`${itemId} has no open question for the human`);
    }
    const storedId = it.meta.id;
    const key = keyOf(wsr.ws.name, storedId);
    const advice = await freshAnswerAdvice(ops, storedId, this.clock);
    if (advice) return { run: null, advice };
    const existing = this.liveRun(key);
    if (existing) return { run: existing.run, advice: null };
    const pending = this.starting.get(key);
    if (pending) return { run: pending, advice: null };

    const { command, nice, niceUnavailable } = this.advisorCommand();
    if (!command) {
      throw new ForbiddenError(
        `no run.advisor or run.reviewer in ~/.teamengage/machine.yaml — set one to enable recommendations`,
      );
    }

    const runId = `recommend-${storedId}-${++this.seq}`;
    this.starting.set(key, runId);
    try {
      const run = await this.spawn(wsr, storedId, question, command, runId, nice, niceUnavailable);
      this.runs.set(key, run);
      return { run: runId, advice: null };
    } finally {
      this.starting.delete(key);
    }
  }

  /**
   * Mint the advisor's agent session over the daemon's own /agent/hello —
   * the token lives in the agent HTTP layer, so the child gets it the same
   * way `te advise --run` does. The command's declared model rides the
   * session, so ops.advise's different-model rule applies unchanged.
   */
  private async hello(base: string, ws: string, command: string, itemId: string): Promise<string> {
    const model = commandModel(command);
    const res = await fetch(`${base}/agent/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent: `${agentName(command)}-recommend`,
        label: itemId,
        adopt: false,
        workspace: ws,
        ...(model ? { model } : {}),
      }),
    });
    const text = await res.text();
    const token = /^token (\S+)/m.exec(text)?.[1];
    if (!res.ok || !token) {
      throw new TeError("INTERNAL", `recommend: advisor hello failed — ${text.split("\n")[0]}`);
    }
    return token;
  }

  private async spawn(
    wsr: WorkspaceRuntime,
    itemId: string,
    question: Question,
    command: string,
    runId: string,
    nice: number,
    niceUnavailable: boolean,
  ): Promise<RecommendRun> {
    const port = readDaemonInfo(this.home)?.port ?? (Number(process.env.TE_PORT) || 0);
    const base = `http://127.0.0.1:${port}`;
    const token = await this.hello(base, wsr.ws.name, command, itemId);
    const prompt = recommendPrompt({
      base,
      token,
      ws: wsr.ws.name,
      item: itemId,
      question: question.text,
      ...(question.context ? { context: question.context } : {}),
      ...(question.options?.length ? { options: question.options } : {}),
    });
    const logDir = join(this.home, "runs", wsr.ws.name);
    mkdirSync(logDir, { recursive: true });
    const log = join(logDir, `${runId}-${this.clock.now()}.log`);
    const out = createWriteStream(log);
    out.on("error", () => {});
    const protectionWarning = daemonChildrenProtectionWarning(this.home);
    if (protectionWarning) out.write(`[teamengage] WARNING: ${protectionWarning}\n`);
    if (niceUnavailable && !this.niceUnavailableNoted) {
      this.niceUnavailableNoted = true;
      out.write(
        "[teamengage] note: run.nice is set but 'nice' is not available on this platform — agents start at normal priority\n",
      );
    }
    const script = buildSpawnScript(command, "run", nice);
    const { ACP_BACKEND: _acp, AI_AGENT: _ai, ...cleanEnv } = stripIdeEnv(process.env);
    let child: ChildProcess;
    try {
      child = spawn("bash", ["-c", script], {
        cwd: wsr.ws.root,
        env: {
          ...cleanEnv,
          TE_PROMPT: prompt,
          TE_URL: base,
          TE_WS: wsr.ws.name,
          TE_ITEM: itemId,
          TE_SESSION: token,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      out.close();
      throw new TeError("INTERNAL", `recommend: advisor spawn failed — ${(e as Error).message}`);
    }
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    const model = commandModel(command);
    const run: RecommendRun = {
      run: runId,
      item: itemId,
      ws: wsr.ws.name,
      agent: agentName(command),
      ...(model ? { model } : {}),
      command,
      session: token,
      pid: child.pid ?? 0,
      started_at: this.clock.iso(),
      child,
      log,
    };
    child.on("exit", () => {
      const key = keyOf(run.ws, run.item);
      if (this.runs.get(key)?.run === runId) this.runs.delete(key);
      out.end();
    });
    return run;
  }

  /** Tests and shutdown: kill every live recommend child. */
  stopAll(): void {
    for (const run of this.runs.values()) run.child?.kill();
    this.runs.clear();
    this.starting.clear();
  }
}
