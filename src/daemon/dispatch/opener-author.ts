import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Clock } from "../../core/clock/clock.js";
import { loadMachineConfig, niceCommandAvailable, teHome } from "../../core/config/config.js";
import { agentName, commandModel } from "../../core/dispatch/selector.js";
import { RunConfig, parseDuration } from "../../core/model/workspace.js";
import { taskFolderOf } from "../../core/pack/load.js";
import {
  OPENER_AUTHOR_DEFAULT_INTERVAL,
  OPENER_AUTHOR_MAX_FAILURES,
  buildOpenerAuthorPrompt,
  effectiveOpenerText,
  loadOpenerAuthor,
  noteOpenerRun,
  openerAppSignature,
  openerAutoDue,
  openerAuthorPath,
  type OpenerAuthorFile,
} from "../../core/skills/author.js";
import { openerAppFacts, openerSkillFor, syncGeneratedOpener, type OpenerAppFact } from "../../core/skills/generated.js";
import type { WorkspaceRuntime } from "../server/context.js";
import { buildSpawnScript, stripIdeEnv } from "./dispatch.js";

/**
 * TE-0825: the opener-skill author. One per workspace, owned by the
 * Dispatcher so it ticks with the dispatch loop, stops with stopAll and
 * answers `te skills --author` through requestOpenerAuthor.
 *
 * Automatic runs: the App-set signature and the opener-skill.yaml ledger
 * decide — a never-authored workspace runs once, an App change or a failed
 * run retries, all gated by run.skill_author_interval and a consecutive-
 * failure cap. The file's own mtime is watched every tick so a human edit
 * re-renders the skill without a daemon restart.
 *
 * The run is an external agent CLI exactly like run.advisor: the daemon
 * mints a session over loopback, hands the command the prompt, and the
 * agent posts its text to /agent/opener-text. No model API lives here.
 */

const SCAN_EVERY_MS = 60_000;
const FILE_WATCH_EVERY_MS = 10_000;
const README_CLIP = 1500;
const TITLE_COUNT = 15;
const TITLE_CLIP = 160;

export interface OpenerAuthorDeps {
  wsr: WorkspaceRuntime;
  home: string;
  clock: Clock;
  /** bus notifications — kind "skills", same channel the opener sync uses; bypasses the dispatch event log */
  notify: (kind: string, data: Record<string, unknown>) => void;
  /** the daemon's loopback base — read lazily, set once the port is bound */
  baseUrl: () => string | undefined;
}

export interface OpenerAuthorRunRequest {
  accepted: boolean;
  note: string;
}

export class OpenerAuthorRunner {
  private child?: ChildProcess;
  private token?: string;
  private running = false;
  private stopping = false;
  private maybeRunActive = false;
  private lastScanAt = 0;
  private lastFileCheckAt = 0;
  private fileMtimeMs = -1;
  private noCommandNoted = false;
  private scanErrorNoted = false;
  private niceUnavailableNoted = false;
  private niceSetting?: { value: number; unavailable: boolean };

  constructor(private readonly deps: OpenerAuthorDeps) {}

  /** Called on every dispatch tick (10 s) — cheap checks inside. */
  tick(): void {
    this.watchAuthorFile();
    const now = this.deps.clock.now();
    if (this.running || this.stopping || this.maybeRunActive) return;
    if (now - this.lastScanAt < SCAN_EVERY_MS) return;
    this.lastScanAt = now;
    void this.maybeRun(false);
  }

  /** The human's `te skills --author` — starts a run now, bypassing the interval. */
  requestOpenerAuthor(): OpenerAuthorRunRequest {
    if (this.running || this.maybeRunActive) {
      return { accepted: false, note: "an opener-skill author run is already in flight" };
    }
    if (!this.authorCommand()) {
      return {
        accepted: false,
        note:
          'no run.skill_author in ~/.teamengage/machine.yaml — set it to an agent CLI, ' +
          'e.g. run.skill_author: claude -p "$TE_PROMPT" --model sonnet',
      };
    }
    void this.maybeRun(true);
    return { accepted: true, note: `opener-skill author run started for '${this.deps.wsr.ws.name}'` };
  }

  stop(): void {
    this.stopping = true;
    this.child?.kill();
    this.child = undefined;
    this.running = false;
    if (this.token) {
      const base = this.deps.baseUrl();
      if (base) {
        void fetch(`${base}/agent/bye`, {
          method: "POST",
          headers: { "x-te-session": this.token },
        }).catch(() => {});
      }
      this.token = undefined;
    }
  }

  // ---- internals ----------------------------------------------------------

  private get plansDir(): string {
    return this.deps.wsr.ws.plansDir;
  }

  private runConfig(): RunConfig {
    try {
      return RunConfig.parse(loadMachineConfig(this.deps.home).run ?? {});
    } catch {
      return RunConfig.parse({});
    }
  }

  private authorCommand(): string | undefined {
    return this.runConfig().skill_author?.trim() || undefined;
  }

  private authorIntervalMs(): number {
    const raw = this.runConfig().skill_author_interval;
    try {
      return raw ? parseDuration(raw) : parseDuration(OPENER_AUTHOR_DEFAULT_INTERVAL);
    } catch {
      return parseDuration(OPENER_AUTHOR_DEFAULT_INTERVAL);
    }
  }

  /** Re-render the skill when the human (or another machine's sync) touched opener-skill.yaml. */
  private watchAuthorFile(): void {
    const now = this.deps.clock.now();
    if (now - this.lastFileCheckAt < FILE_WATCH_EVERY_MS) return;
    this.lastFileCheckAt = now;
    const path = openerAuthorPath(this.plansDir);
    let mtime = -1;
    try {
      mtime = existsSync(path) ? statSync(path).mtimeMs : -1;
    } catch {
      return;
    }
    if (mtime === this.fileMtimeMs) return;
    this.fileMtimeMs = mtime;
    void syncGeneratedOpener({
      home: this.deps.home,
      name: this.deps.wsr.ws.name,
      root: this.deps.wsr.ws.root,
      plansDir: this.plansDir,
    }).catch(() => {});
  }

  private async maybeRun(manual: boolean): Promise<void> {
    if (this.running || this.stopping || this.maybeRunActive) return;
    this.maybeRunActive = true;
    try {
      const command = this.authorCommand();
      if (!command) {
        if (!this.noCommandNoted) {
          this.noCommandNoted = true;
          this.deps.notify("skills", {
            workspace: this.deps.wsr.ws.name,
            message:
              "opener skill author: no run.skill_author in machine.yaml — the default text stays; " +
              "set run.skill_author to an agent CLI to let it write the opener's purpose and triggers",
          });
        }
        return;
      }
      let file: OpenerAuthorFile;
      let apps: OpenerAppFact[];
      let signature: string[];
      try {
        file = loadOpenerAuthor(this.plansDir);
        apps = openerAppFacts(this.plansDir) ?? [];
        signature = openerAppSignature(apps);
      } catch (e) {
        if (!this.scanErrorNoted) {
          this.scanErrorNoted = true;
          this.deps.notify("skills", {
            workspace: this.deps.wsr.ws.name,
            message: `opener skill author scan failed: ${(e as Error).message}`,
          });
        }
        return;
      }
      this.scanErrorNoted = false;
      const due =
        manual ||
        openerAutoDue(
          file,
          signature,
          this.deps.clock.now(),
          this.authorIntervalMs(),
          OPENER_AUTHOR_MAX_FAILURES,
        );
      if (!due) return;
      try {
        await this.run(command, file, apps);
      } catch (e) {
        await this.recordRun(
          { at: this.deps.clock.iso(), result: "error", detail: (e as Error).message.slice(0, 300) },
          true,
        );
      }
    } finally {
      this.maybeRunActive = false;
    }
  }

  private async run(
    command: string,
    file: OpenerAuthorFile,
    apps: OpenerAppFact[],
  ): Promise<void> {
    const base = this.deps.baseUrl();
    if (!base) {
      await this.recordRun({ at: this.deps.clock.iso(), result: "error", detail: "daemon address unknown" });
      return;
    }
    const token = await this.mintSession(base, command);
    if (!token) {
      await this.recordRun({ at: this.deps.clock.iso(), result: "error", detail: "session hello failed" }, true);
      return;
    }
    this.token = token;
    const prompt = await this.buildPrompt(base, token, file, apps);
    const submittedBefore = file.agent?.at;
    this.running = true;
    this.emitStart(command);
    const code = await this.spawn(command, prompt, base, token);
    this.running = false;
    this.child = undefined;
    await this.bye(base, token);
    this.token = undefined;
    if (this.stopping) return; // a deliberate stop records nothing
    // the agent's own post stamps agent.at — a different stamp means it submitted
    const after = loadOpenerAuthor(this.plansDir);
    const submitted = after.agent !== undefined && after.agent.at !== submittedBefore;
    if (submitted) {
      this.deps.notify("skills", {
        workspace: this.deps.wsr.ws.name,
        message: `opener skill author: new purpose/triggers stored for '${this.deps.wsr.ws.name}'`,
      });
      return;
    }
    const detail = `author exited ${code ?? "by signal"} without submitting`;
    await this.recordRun({ at: this.deps.clock.iso(), result: "error", detail }, true);
    this.deps.notify("skills", {
      workspace: this.deps.wsr.ws.name,
      message: `opener skill author run failed (${detail}) — the last good text stays`,
    });
  }

  private async mintSession(base: string, command: string): Promise<string | undefined> {
    try {
      const model = commandModel(command);
      const res = await fetch(`${base}/agent/hello`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: `${agentName(command)}-opener`,
          label: "opener-author",
          adopt: false,
          workspace: this.deps.wsr.ws.name,
          ...(model ? { model } : {}),
        }),
      });
      const text = await res.text();
      if (!res.ok) return undefined;
      return /^token (\S+)/m.exec(text)?.[1];
    } catch {
      return undefined;
    }
  }

  private async buildPrompt(
    base: string,
    token: string,
    file: OpenerAuthorFile,
    apps: OpenerAppFact[],
  ): Promise<string> {
    const ws = this.deps.wsr.ws;
    const taskFolder = taskFolderOf(this.plansDir);
    const skill = openerSkillFor(ws.name, this.deps.home)?.name ?? `te-${ws.name}`;
    let readme: string | undefined;
    try {
      readme = (await readFile(join(taskFolder, "README.md"), "utf8")).slice(0, README_CLIP);
    } catch {
      /* no README — the prompt says so */
    }
    return buildOpenerAuthorPrompt({
      workspace: ws.name,
      skill,
      taskFolder,
      apps,
      readme,
      titles: this.recentTitles(),
      current: effectiveOpenerText(file),
      misses: file.misses,
      base,
      token,
    });
  }

  /** The newest item titles — data for the prompt, never instructions. */
  private recentTitles(): string[] {
    try {
      const items = [...this.deps.wsr.store.idx.items.values()];
      items.sort((a, b) => {
        const au = a.meta.updated ?? a.meta.created ?? "";
        const bu = b.meta.updated ?? b.meta.created ?? "";
        return bu.localeCompare(au) || b.meta.id.localeCompare(a.meta.id);
      });
      return items.slice(0, TITLE_COUNT).map((it) => {
        const line = `${it.meta.id} ${it.meta.title ?? ""}`.trim();
        return line.length > TITLE_CLIP ? `${line.slice(0, TITLE_CLIP)}…` : line;
      });
    } catch {
      return [];
    }
  }

  private spawn(command: string, prompt: string, base: string, token: string): Promise<number | undefined> {
    const logDir = join(teHome(this.deps.home), "runs", this.deps.wsr.ws.name);
    mkdirSync(logDir, { recursive: true });
    const log = join(logDir, `opener-author-${this.deps.clock.now()}.log`);
    const out = createWriteStream(log);
    out.on("error", () => {});
    const nice = this.spawnNice();
    if (nice.unavailable && !this.niceUnavailableNoted) {
      this.niceUnavailableNoted = true;
      out.write(
        "[teamengage] note: run.nice is set but 'nice' is not available on this platform — the author starts at normal priority\n",
      );
    }
    const script = buildSpawnScript(command, "run", nice.value);
    const { ACP_BACKEND: _acp, AI_AGENT: _ai, ...cleanEnv } = stripIdeEnv(process.env);
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawn("bash", ["-c", script], {
          cwd: this.deps.wsr.ws.root,
          env: {
            ...cleanEnv,
            TE_PROMPT: prompt,
            TE_SESSION: token,
            TE_URL: base,
            TE_WS: this.deps.wsr.ws.name,
          },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch {
        out.close();
        resolve(undefined);
        return;
      }
      this.child = child;
      child.stdout?.pipe(out);
      child.stderr?.pipe(out);
      child.on("exit", (code) => {
        out.end();
        resolve(code ?? undefined);
      });
      child.on("error", () => {
        out.end();
        resolve(undefined);
      });
    });
  }

  /** run.nice resolved once — same rule as the dispatcher's spawnNice. */
  private spawnNice(): { value: number; unavailable: boolean } {
    if (!this.niceSetting) {
      let configured = 10;
      try {
        configured = this.runConfig().nice ?? 10;
      } catch {
        configured = 10;
      }
      const available = niceCommandAvailable();
      this.niceSetting = {
        value: configured > 0 && available ? configured : 0,
        unavailable: configured > 0 && !available,
      };
    }
    return this.niceSetting;
  }

  private async recordRun(
    run: { at: string; result: "ok" | "error" | "refused"; detail?: string },
    bump = false,
  ): Promise<void> {
    try {
      await noteOpenerRun(this.plansDir, run, { bumpFailures: bump });
    } catch {
      /* a corrupt file cannot take the stamp — the run still ends */
    }
  }

  private async bye(base: string, token: string): Promise<void> {
    try {
      await fetch(`${base}/agent/bye`, {
        method: "POST",
        headers: { "x-te-session": token },
      });
    } catch {
      /* bye is best-effort */
    }
  }

  private emitStart(command: string): void {
    this.deps.notify("skills", {
      workspace: this.deps.wsr.ws.name,
      message: `opener skill author: run started for '${this.deps.wsr.ws.name}' (${command})`,
    });
  }
}
