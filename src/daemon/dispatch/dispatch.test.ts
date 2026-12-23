import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { Dispatcher, buildSpawnScript, isLegacyTeRunCommand, scanProcesses, stripIdeEnv, type DispatchLifeSignOptions } from "./dispatch.js";
import { RunConfig } from "../../core/model/workspace.js";
import { pickNext, type AdmissionContext, type RunItem, type RunState } from "../../core/dispatch/selector.js";
import { runCommandActors } from "../../cli/commands/run.js";
import { loadMachineConfig, resolveWorkspace, type LoadedWorkspace } from "../../core/config/config.js";
import { PlansStore } from "../store/store.js";
import { SessionRegistry, pidAlive } from "../sessions/sessions.js";
import { WorkspaceOps } from "../api/ops.js";
import type { WorkspaceRuntime } from "../server/context.js";
import { FakeClock, SYSTEM_CLOCK, type Clock } from "../../core/clock/clock.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * spawn() returns before exec lands — and bash then execs the real
 * command, so /proc/<pid>/cmdline (and environ, status) can read empty
 * inside that exec window. Non-empty is not enough: bash's own argv shows
 * before the exec. Wait until the argv names the spawned program — by
 * then exec completed and a scan sees the markers too.
 */
const waitProcArgv = async (pid: number, program = "sleep"): Promise<void> => {
  for (let i = 0; i < 100; i++) {
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`).toString("latin1").split("\0");
      if (argv.some((token) => basename(token) === program)) return;
    } catch {
      /* not up yet */
    }
    await sleep(10);
  }
};

/**
 * Real /proc scans see every marked process on the machine — including a
 * parallel run of this file's own marked children, and that run's
 * killMarkedTree sweeps by TE_ITEM alone. Stamping each marker with this
 * run's pid keeps two runs of this file from sharing a tree.
 */
const zz = (n: string) => `ZZ-${process.pid}${n}`;

let home: string;
let sessions: SessionRegistry;
const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
const activeDispatchers: Dispatcher[] = [];

interface SeedItem {
  id: string;
  type?: string;
  status?: string;
  parent?: string;
  domains?: string[];
  tier?: string;
  attempts?: number;
  submittedModel?: string;
  uses?: string[];
  capacity?: number;
  targets?: string[];
  aiReview?: { verdict: "ok" | "issues"; summary: string; note?: string; reviewerModel?: string; humanPermission?: boolean };
}

async function makeWs(
  config: string,
  seedItems: SeedItem[] = [{ id: "WS-0001", status: "ready" }],
  clock?: Clock,
): Promise<WorkspaceRuntime> {
  const root = join(home, `ws-${Math.random().toString(36).slice(2, 7)}`);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items"), { recursive: true });
  const prefixes = new Set<string>(["WS"]);
  for (const item of seedItems) {
    prefixes.add(item.id.split("-")[0]);
  }
  const extraProjects = [...prefixes]
    .filter((prefix) => prefix !== "WS")
    .map((prefix) => `  proj_${prefix.toLowerCase()}: { prefix: ${prefix} }`)
    .join("\n");
  const projectsYaml = extraProjects ? `projects:\n${extraProjects}\n` : "";

  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\n${projectsYaml}resources:\n  self: { kind: git, path: ., worktree: false }\n${config}`,
  );
  for (const item of seedItems) {
    const prefix = item.id.split("-")[0];
    mkdirSync(join(plans, "items", prefix), { recursive: true });
    const parentYaml = item.parent ? `parent: ${item.parent}\n` : "";
    const domainsYaml = item.domains?.length ? `domains: [${item.domains.join(", ")}]\n` : "";
    const tierYaml = item.tier ? `tier: ${item.tier}\n` : "";
    const attemptsYaml = item.attempts !== undefined ? `attempts: ${item.attempts}\n` : "";
    const modelYaml = item.submittedModel ? `submitted_model: ${item.submittedModel}\n` : "";
    const usesYaml = item.uses?.length ? `uses: [${item.uses.join(", ")}]\n` : "";
    const capacityYaml = item.capacity ? `capacity: ${item.capacity}\n` : "";
    const targetsYaml = item.targets?.length
      ? `targets: [${item.targets.map((target) => JSON.stringify(target)).join(", ")}]\n`
      : "";
    const reviewYaml = item.aiReview
      ? `ai_review:\n  verdict: ${item.aiReview.verdict}\n  summary: "${item.aiReview.summary}"\n${item.aiReview.note ? `  note: "${item.aiReview.note}"\n` : ""}  reviewed_by: rev@test#1111\n  reviewed_at: "2026-11-23T00:00:00.000Z"\n${item.aiReview.reviewerModel ? `  reviewer_model: ${item.aiReview.reviewerModel}\n` : ""}${item.aiReview.humanPermission ? `  human_permission:\n    by: human\n    at: "2026-11-23T00:00:00.000Z"\n` : ""}`
      : "";
    writeFileSync(
      join(plans, "items", prefix, `${item.id}.md`),
      `---\nid: ${item.id}\ntype: ${item.type ?? "task"}\ntitle: ${item.id}\nstatus: ${item.status ?? "ready"}\n${parentYaml}${domainsYaml}${tierYaml}${attemptsYaml}${modelYaml}${usesYaml}${capacityYaml}${targetsYaml}${reviewYaml}version: 1\n---\n\n## Summary\nx\n`,
    );
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws: LoadedWorkspace = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  return { ws, store };
}

const initGitRepo = (dir: string): string => {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "base\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
  return dir;
};

const gitOut = (cwd: string, args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

let lifeClockBase = Date.now();
const newLifeClock = () => new FakeClock((lifeClockBase += 60_000));

const dispatcher = (wsr: WorkspaceRuntime, lifeSign?: DispatchLifeSignOptions) => {
  const instance = new Dispatcher(wsr, sessions, home, (kind, data) => events.push({ kind, data }), undefined, lifeSign);
  activeDispatchers.push(instance);
  return instance;
};

const untilEvent = async (kind: string, count: number, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (events.filter((entry) => entry.kind === kind).length < count && Date.now() < deadline) {
    await sleep(40);
  }
};

beforeAll(() => {
  // a te run child inherits TE_SESSION — daemonApi would send it and the
  // human-only routes answer 403; tests always call the daemon as the human
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-dispatch-"));
  sessions = new SessionRegistry("test");
});

afterEach(async () => {
  while (activeDispatchers.length) {
    activeDispatchers.pop()?.stopAll();
  }
  // stopAll kills only the outer bash — a compound command's inner process
  // keeps the TE_* env, and the next test's daemon discoverOrphans scan
  // would adopt it under a colliding item id (every test seeds WS-0001).
  // Sweep this worker's marked leftovers before they can be adopted.
  const workerRunPrefix = `run-${process.pid}-`;
  for (const p of scanProcesses()) {
    if (p.pid !== process.pid && p.run?.startsWith(workerRunPrefix)) {
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
  for (const session of sessions.list()) {
    sessions.disconnect(session.id);
  }
  // a killed child's exit handler still persists dispatch state when the
  // exit event lands — under load that write can arrive after the rm below
  // and leak enabled/filter/push state into the next test's Dispatcher.
  // Yield so pending exit handlers and their persists run first.
  await sleep(200);
  rmSync(join(home, ".teamengage", "machine.yaml"), { force: true });
  // TE-0223: every test workspace is named "ws" — the persisted state file
  // would leak into the next test's Dispatcher without this
  rmSync(join(home, "dispatch"), { recursive: true, force: true });
  events.length = 0;
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("Dispatcher per-item launch and online_issues cap (TE-0203)", () => {
  it("a running entry carries has_log and the last non-empty log line, capped at 160 chars (TE-0229)", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "echo $(printf 'L%.0s' {1..200})TAIL; sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    // the echo must flush into the piped log before status sees it — wait
    // for the agent's own line: the daemon's spawn warning is a last_line too
    const deadline = Date.now() + 5000;
    let running = d.status().running;
    while (!/^L/.test(running[0]?.last_line ?? "") && Date.now() < deadline) {
      await sleep(40);
      running = d.status().running;
    }
    expect(running[0].id).toBe("WS-0001");
    expect(running[0].has_log).toBe(true);
    expect(running[0].last_line).toHaveLength(160);
    expect(running[0].last_line).toMatch(/^L+$/);
  });

  it("a quiet running child gains heartbeat lines at the configured interval with cpu, io and output age (TE-0473)", async () => {
    const clock = newLifeClock();
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: zz("0473"), status: "ready" }],
      clock,
    );
    const d = dispatcher(wsr, { heartbeatMs: 120, stuckAfterMs: 10_000 });
    d.tick();
    await untilEvent("dispatch_start", 1);
    const log = String(events.find((entry) => entry.kind === "dispatch_start")?.data.log);

    // the log file may not exist on the first poll, and a loaded worker
    // starves the 3 s windows — tolerate both (TE-0817)
    const lifeLines = () => {
      try {
        return readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.includes("[teamengage] life "));
      } catch {
        return [];
      }
    };
    clock.advance(120);
    d.tick();
    let lines: string[] = [];
    const firstDeadline = Date.now() + 8000;
    while (lines.length === 0 && Date.now() < firstDeadline) {
      await sleep(25);
      lines = lifeLines();
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\[teamengage\] life \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z · active \d+[smhd] ago · no output yet · cpu \+\d+(?:\.\d+)?s · io \+\d+(?:\.\d+)?(?:B|KiB|MiB)$/,
    );

    // an immediate tick is inside the interval — no extra line; the next due
    // tick writes exactly the next heartbeat
    d.tick();
    expect(lifeLines()).toHaveLength(1);
    clock.advance(120);
    d.tick();
    const secondDeadline = Date.now() + 8000;
    while (lifeLines().length < 2 && Date.now() < secondDeadline) await sleep(25);
    expect(lifeLines()).toHaveLength(2);

    const running = d.status().running[0];
    expect(running.last_life_sign_at).toBeTruthy();
    expect(running.last_life_sign_age_ms).toBeGreaterThanOrEqual(0);
    expect(running.possibly_stuck).toBe(false);
    expect(running.last_line).toContain("[teamengage] life ");
    expect(running.last_line).toContain("active ");
  });

  it("a silent child with no process activity past the threshold reads as possibly stuck (TE-0473)", async () => {
    const clock = newLifeClock();
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: zz("0474"), status: "ready" }],
      clock,
    );
    const d = dispatcher(wsr, { heartbeatMs: 60, stuckAfterMs: 160 });
    d.tick();
    await untilEvent("dispatch_start", 1);
    const log = String(events.find((entry) => entry.kind === "dispatch_start")?.data.log);

    let text = "";
    const deadline = Date.now() + 10000;
    while (!text.includes("possibly stuck") && Date.now() < deadline) {
      clock.advance(60);
      d.tick();
      await sleep(5);
      try {
        text = readFileSync(log, "utf8");
      } catch {
        text = "";
      }
    }
    expect(text).toContain("possibly stuck");
    const running = d.status().running[0];
    expect(running.possibly_stuck).toBe(true);
    expect(running.last_line).toContain("possibly stuck");
    expect(events.some((entry) => entry.kind === "dispatch_life" && entry.data.possibly_stuck === true)).toBe(true);
  });

  it("cpu activity keeps a silent child reading as working, not stuck (TE-0473)", async () => {
    const clock = newLifeClock();
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "while :; do :; done" }\n`,
      [{ id: zz("0475"), status: "ready" }],
      clock,
    );
    const d = dispatcher(wsr, { heartbeatMs: 60, stuckAfterMs: 150 });
    d.tick();
    await untilEvent("dispatch_start", 1);
    const log = String(events.find((entry) => entry.kind === "dispatch_start")?.data.log);

    for (let i = 0; i < 6; i++) {
      await sleep(25);
      clock.advance(60);
      d.tick();
    }
    const text = readFileSync(log, "utf8");
    expect(text).toContain("[teamengage] life ");
    expect(text).not.toContain("possibly stuck");
    const running = d.status().running[0];
    expect(running.possibly_stuck).toBe(false);
    expect(running.last_life_sign_age_ms).toBeLessThan(1000);
  });

  it("dispatch on + one ready item starts the coder command once for that item", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.tick();
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    expect(events.find((e) => e.kind === "dispatch_start")!.data).toMatchObject({
      id: "WS-0001",
      mode: "work",
      role: "coder",
    });
    expect(d.status().running.map((entry) => `${entry.id}:${entry.mode}`)).toEqual(["WS-0001:work"]);
    expect(d.status().online_issues).toBe(1);
    expect(d.status().events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
  });

  it("an ad-hoc daemon warns in the run log and on the bus that dispatched agents are unprotected (TE-0498)", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    const log = String(events.find((entry) => entry.kind === "dispatch_start")?.data.log);
    let text = "";
    const deadline = Date.now() + 3000;
    while (!text.includes("[teamengage] WARNING:") && Date.now() < deadline) {
      try {
        text = readFileSync(log, "utf8");
      } catch {
        // the write stream opens asynchronously
      }
      if (!text.includes("[teamengage] WARNING:")) await sleep(25);
    }
    expect(text).toContain("[teamengage] WARNING:");
    expect(text).toContain("Dispatched agents are unprotected");
    expect(text).toContain("SIGTERM to this daemon stops every agent");
    expect(
      events.some(
        (entry) =>
          entry.kind === "dispatch_unprotected" &&
          String(entry.data.error).includes("Dispatched agents are unprotected"),
      ),
    ).toBe(true);
  });

  it("online_issues counts active dispatches plus live local in_progress claims and ignores idle, remote, and in_review claims", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 3\n  filter: "*"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
        { id: "WS-0004", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);

    sessions.hello("idle-ide");
    const manualLocal = sessions.hello("manual-coder");
    await ops.claim("WS-0002", manualLocal);

    const reviewHolder = sessions.hello("review-holder");
    await ops.claim("WS-0003", reviewHolder);
    await ops.submit("WS-0003", reviewHolder, { summary: "submitted work" });

    ops.index.setClaim({
      item: "WS-0004",
      holder: "devin@other-box#9999",
      machine: "other-box",
      claimed_at: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      targets: [],
    });
    const ws4 = ops.index.get("WS-0004");
    if (ws4) ws4.meta.status = "in_progress";

    const d = dispatcher(wsr);
    expect(d.status().online_issues).toBe(1);
    expect(d.status().live_sessions).toBe(3);

    d.setEnabled(true);
    d.tick();
    expect(d.status().online_issues).toBe(2);
    expect(d.status().running.map((entry) => entry.id)).toEqual(["WS-0001"]);
  });

  it("starts no new item when manual local in_progress claims fill max_issues, while idle hello sessions do not block", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);

    sessions.hello("idle-one");
    sessions.hello("idle-two");
    const manualHolder = sessions.hello("manual-local");
    await ops.claim("WS-0002", manualHolder);

    const d = dispatcher(wsr);
    d.tick();
    expect(d.status().online_issues).toBe(1);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);

    await ops.release("WS-0002", manualHolder, "done manual check");
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    expect(events.find((e) => e.kind === "dispatch_start")!.data.id).toBe("WS-0001");
  });

  it("live_sessions still counts only sessions inside the idle limit (TE-0165)", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    sessions.idleAfterMs = 60_000;
    const old = sessions.hello("curl-old");
    old.last_seen = new Date(Date.now() - 120_000).toISOString();
    sessions.hello("curl-fresh");
    expect(dispatcher(wsr).status().live_sessions).toBe(1);
    sessions.idleAfterMs = 2 * 60 * 60_000;
  });

  it("filter 'SE-01xx:inreview' dispatches reviewer on unreviewed SE-01xx and coder fix on SE-01xx issues verdicts", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 3\n  filter: "SE-01xx:inreview"\n  agents:\n    - { role: coder, command: "sleep 30" }\n    - { role: reviewer, command: "sleep 30" }\n`,
      [
        { id: "SE-0101", status: "ready" },
        { id: "SE-0102", status: "ready" },
        {
          id: "SE-0103",
          status: "in_review",
          aiReview: { verdict: "issues", summary: "missing check", note: "tests/x.test.ts:12 — run it" },
        },
        { id: "WS-0001", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const subA = sessions.hello("author-a");
    await ops.claim("SE-0102", subA);
    await ops.submit("SE-0102", subA, { summary: "ready for review" });

    ops.index.setClaim({
      item: "SE-0103",
      holder: "author-b@test#2222",
      machine: "test",
      claimed_at: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      targets: [],
    });

    const subOther = sessions.hello("author-other");
    await ops.claim("WS-0001", subOther);
    await ops.submit("WS-0001", subOther, { summary: "unrelated project" });

    const d = dispatcher(wsr);
    d.tick();
    const starts = events.filter((e) => e.kind === "dispatch_start").map((e) => `${e.data.id}:${e.data.mode}:${e.data.role}`);
    expect(starts).toEqual(["SE-0102:review:reviewer", "SE-0103:fix:coder"]);
  });

  it("filter 'Plan PL-1032:ready' dispatches coder work only on ready descendant tasks of PL-1032", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 2\n  filter: "Plan PL-1032:ready"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "PL-1032", type: "epic", status: "ready" },
        { id: "WS-0010", status: "ready", parent: "PL-1032" },
        { id: "WS-0099", status: "ready" },
      ],
    );
    const d = dispatcher(wsr);
    expect(d.status().matched.map((entry) => entry.id)).toEqual(["WS-0010"]);
    d.tick();
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(1);
    expect(starts[0].data).toMatchObject({ id: "WS-0010", mode: "work", role: "coder" });
  });

  it("stays enabled when matched queue empties and picks up a newly approved matching item on the next tick", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 2\n  filter: "SE-01xx:ready"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "SE-0105", status: "draft" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);

    d.tick();
    expect(d.isEnabled()).toBe(true);
    // TE-0825: the opener author's "no run.skill_author" bus note is not a dispatch event
    expect(events.filter((e) => e.kind !== "skills")).toHaveLength(0);

    await ops.approve("SE-0105");
    d.tick();
    expect(d.isEnabled()).toBe(true);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    expect(events.find((e) => e.kind === "dispatch_start")!.data.id).toBe("SE-0105");
  });

  it("ignores legacy 'te run' commands in dispatch.agents and falls back to machine.yaml run config", async () => {
    expect(isLegacyTeRunCommand("env -u ACP_BACKEND -u AI_AGENT te run")).toBe(true);
    expect(isLegacyTeRunCommand("te run --watch")).toBe(true);
    expect(isLegacyTeRunCommand("devin -p --model swe-2-high --")).toBe(false);

    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder: 'true #'\n  reviewer: 'true #'\n  concurrency: 2\n`,
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_sessions: 2\n  agents:\n    - { role: coder, command: "env -u ACP_BACKEND -u AI_AGENT te run" }\n`,
    );
    const d = dispatcher(wsr);
    expect(d.status().agents_ready).toBe(true);
    expect(d.status().agents.map((a) => a.command)).toEqual(["true #", "true #"]);
    // TE-0208: the dropped legacy entry warns — never a silent config drop
    expect(events.some((e) => e.kind === "dispatch_config" && /legacy te run/.test(String(e.data.warning)))).toBe(true);
    expect(d.status().warnings).toEqual([expect.stringContaining("legacy te run")]);
    d.tick();
    const start = events.find((e) => e.kind === "dispatch_start");
    expect(start?.data.command).toBe("true #");
  });

  it("status reports run.steward — the command or null (TE-0638)", async () => {
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`);
    const d = dispatcher(wsr);
    expect(d.status().steward).toBeNull();

    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true #'\n`,
    );
    expect(d.status().steward).toBe("true #");
  });

  it("TE-0677: an active mandate with two in-scope items in review starts ONE seat session, not two", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'sleep 120'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
      { id: "WS-0002", status: "in_review", aiReview: { verdict: "ok", summary: "two" } },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the reviews", scope: "WS-0001 WS-0002", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.mandate).toBe(m.id);
    expect([...(start.items as string[])].sort()).toEqual(["WS-0001", "WS-0002"]);
    // one mandate, one session — a second sweep while it runs starts nothing
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
  });

  it("TE-0709: two overlapping mandates start ONE seat run for one item event — the narrower scope wins", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'sleep 120'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
      { id: "WS-0002", status: "ready" },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const by = { session: "test", machine: "test" };
    const wide = ops.mandatePropose(
      { request: "watch everything", scope: "*", powers: ["accept"] },
      by,
    );
    const narrow = ops.mandatePropose(
      { request: "watch the one item", scope: "WS-0001", powers: ["accept"] },
      by,
    );
    ops.mandateConfirm(wide.id);
    ops.mandateConfirm(narrow.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    // the narrower scope covers fewer items — it owns the event
    expect(start.mandate).toBe(narrow.id);
    // one event, one run — later sweeps start no second seat for the item
    d.tick();
    await sleep(300);
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
  });

  it("TE-0709: two mandates with the same scope — the oldest mandate id owns the event", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'sleep 120'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const by = { session: "test", machine: "test" };
    const first = ops.mandatePropose(
      { request: "watch the item", scope: "WS-0001", powers: ["accept"] },
      by,
    );
    const second = ops.mandatePropose(
      { request: "watch the item too", scope: "WS-0001", powers: ["accept"] },
      by,
    );
    ops.mandateConfirm(first.id);
    ops.mandateConfirm(second.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    // same scope, same count — the older mandate id breaks the tie
    expect(start.mandate).toBe(first.id);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
  });

  it("TE-0709: when the owning mandate ends, the surviving mandate's seat takes the item over", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
      { id: "WS-0002", status: "ready" },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const by = { session: "test", machine: "test" };
    const wide = ops.mandatePropose(
      { request: "watch everything", scope: "*", powers: ["accept"] },
      by,
    );
    const narrow = ops.mandatePropose(
      { request: "watch the one item", scope: "WS-0001", powers: ["accept"] },
      by,
    );
    ops.mandateConfirm(wide.id);
    ops.mandateConfirm(narrow.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    expect(events.find((e) => e.kind === "steward_start")!.data.mandate).toBe(narrow.id);
    // the owner ends — the surviving mandate now owns the item's event
    ops.mandateEnd(narrow.id, "done for now");
    d.tick();
    await untilEvent("steward_start", 2);
    const second = events.filter((e) => e.kind === "steward_start")[1];
    expect(second.data.mandate).toBe(wide.id);
  });

  it("TE-0678: an unchanged board never wakes the seat session again — no 15-minute timer", async () => {
    const clock = newLifeClock();
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true'\n`,
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } }],
      clock,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the review", scope: "WS-0001", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    // well past the old 15-minute debounce — nothing changed, so no re-wake
    clock.advance(16 * 60_000);
    d.tick();
    await sleep(400);
    d.tick();
    await sleep(400);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
  });

  it("TE-0678: a new review verdict on an in-scope item starts the seat session on the next tick", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
      { id: "WS-0002", status: "in_review", aiReview: { verdict: "ok", summary: "two" } },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the reviews", scope: "WS-0001 WS-0002", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    // an unchanged board stays asleep
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
    // a fresh verdict on WS-0001 changes its fingerprint — WS-0002 keeps
    // the mandate's waiting board non-empty
    const reviewer = (await ops.hello("rev", undefined, "standard")).session;
    await ops.review("WS-0001", reviewer, "ok", undefined, "re-reviewed — still fine");
    d.tick();
    await untilEvent("steward_start", 2);
    const second = events.filter((e) => e.kind === "steward_start")[1];
    expect(second.data.mandate).toBe(m.id);
  });

  it("TE-0678: ending a mandate and confirming a new one with the same scope starts the new one on the next tick", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true'\n`,
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const by = { session: "test", machine: "test" };
    const m1 = ops.mandatePropose(
      { request: "accept the review", scope: "WS-0001", powers: ["accept"] },
      by,
    );
    ops.mandateConfirm(m1.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    // the board is unchanged, but the mandate id keys the seen record —
    // a new mandate over the same scope is a new wake
    ops.mandateEnd(m1.id, "done for now");
    const m2 = ops.mandatePropose(
      { request: "accept the review, again", scope: "WS-0001", powers: ["accept"] },
      by,
    );
    ops.mandateConfirm(m2.id);
    d.tick();
    await untilEvent("steward_start", 2);
    const second = events.filter((e) => e.kind === "steward_start")[1];
    expect(second.data.mandate).toBe(m2.id);
  });

  it("TE-0680: the seat prompt states the four seat rules", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    const promptFile = join(home, "seat-prompt.txt");
    const stewardScript = join(home, "steward-capture.sh");
    // write-then-mv: existsSync on the target means the prompt is complete —
    // a bare `> "$1"` can be seen empty or partial while printf is mid-write
    writeFileSync(
      stewardScript,
      '#!/usr/bin/env bash\nprintf \'%s\' "$TE_PROMPT" > "$1.tmp" && mv "$1.tmp" "$1"\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: '${stewardScript} ${promptFile} #'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the review", scope: "WS-0001", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    // the capture script writes the prompt file before it exits — a stale
    // steward_exit from an earlier test can land first under suite load, so
    // poll for non-empty content, not just the file's existence
    const deadline = Date.now() + 8000;
    let prompt = "";
    while (Date.now() < deadline) {
      prompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
      if (prompt) break;
      await sleep(40);
    }
    expect(prompt).not.toBe("");
    // rule 1: a needs_human review is decided inside the powers, not escalated
    expect(prompt).toContain('a review marked "needs human" is not an escalation by itself');
    // rule 2: an accept refused on an undone in-scope dependency is retried after settling it
    expect(prompt).toContain("settle the dependency first, then retry the accept");
    // rule 3: a requested check is run and its result goes in the decision text
    expect(prompt).toContain('clean-worktree "npm run parity"');
    // rule 4: advice/escalate only for taste, an escalate-listed power, or an unfixable refusal
    expect(prompt).toContain("a refused action you cannot fix — nothing else");
  });

  it("TE-0683: the SCOPE block lists only open items — closed in-scope ids are counted, not listed", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    const promptFile = join(home, "seat-prompt-683.txt");
    const stewardScript = join(home, "steward-capture-683.sh");
    writeFileSync(
      stewardScript,
      '#!/usr/bin/env bash\nprintf \'%s\' "$TE_PROMPT" > "$1.tmp" && mv "$1.tmp" "$1"\nexec sleep 120\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: '${stewardScript} ${promptFile} #'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
      { id: "WS-0002", status: "in_review", aiReview: { verdict: "ok", summary: "two" } },
      { id: "WS-0003", status: "in_review", aiReview: { verdict: "ok", summary: "three" } },
      { id: "WS-0004", status: "done" },
      { id: "WS-0005", status: "done" },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the reviews", scope: "*", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    // the capture script writes the prompt file before it exits — poll for
    // non-empty content; a stale steward_exit can land first under suite load
    const deadline = Date.now() + 8000;
    let prompt = "";
    while (Date.now() < deadline) {
      prompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
      if (prompt) break;
      await sleep(40);
    }
    expect(prompt).not.toBe("");
    const scopeBlock = prompt.split("SCOPE —")[1]?.split("```")[1] ?? "";
    for (const id of ["WS-0001", "WS-0002", "WS-0003"]) {
      expect(scopeBlock).toContain(id);
    }
    expect(scopeBlock).not.toContain("WS-0004");
    expect(scopeBlock).not.toContain("WS-0005");
    expect(prompt).toContain("2 closed items");
    // run.items keeps the full resolved scope — a decision on a closed
    // in-scope id is still accepted by the decision route
    const runId = String(events.find((e) => e.kind === "steward_start")!.data.run);
    expect([...(d.stewardRun(runId)?.items ?? [])].sort()).toEqual([
      "WS-0001",
      "WS-0002",
      "WS-0003",
      "WS-0004",
      "WS-0005",
    ]);
  });

  it("TE-0684: a seat run that fails to spawn is retried after the backoff on an unchanged board", async () => {
    const clock = newLifeClock();
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true'\n  nice: 0\n`,
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } }],
      clock,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the review", scope: "WS-0001", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    // no bash anywhere on PATH — the steward spawn fails outright
    const emptyBin = join(home, "te-684-empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    const savedPath = process.env.PATH;
    process.env.PATH = emptyBin;
    try {
      d.tick();
      await untilEvent("steward_fail", 1);
      const fail = events.find((e) => e.kind === "steward_fail")!.data;
      expect(String(fail.run)).toContain(`steward-${m.id}-seat-`);
      // inside the 2-minute backoff the unchanged board starts nothing —
      // the one steward_start is the failed attempt itself
      clock.advance(60_000);
      d.tick();
      await sleep(300);
      d.tick();
      await sleep(300);
      expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
      expect(events.filter((e) => e.kind === "steward_fail")).toHaveLength(1);
      // bash resolves again and the backoff has passed — the seat retries
      process.env.PATH = savedPath;
      clock.advance(61_000);
      d.tick();
      await untilEvent("steward_start", 2);
      await untilEvent("steward_exit", 1);
      // the clean exit committed the fingerprints — the board sleeps again
      d.tick();
      await sleep(300);
      d.tick();
      await sleep(300);
      expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(2);
    } finally {
      process.env.PATH = savedPath;
    }
  }, 30_000);

  it("TE-0684: a seat run that exits non-zero is retried after a growing backoff on an unchanged board", async () => {
    const clock = newLifeClock();
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'false'\n  nice: 0\n`,
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n`,
      [{ id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } }],
      clock,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the review", scope: "WS-0001", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    expect(events.find((e) => e.kind === "steward_exit")!.data.code).toBe(1);
    // inside the first 2-minute backoff nothing restarts
    clock.advance(60_000);
    d.tick();
    await sleep(300);
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
    // past it the seat retries — and fails again, so the next wait is 5 minutes
    clock.advance(61_000);
    d.tick();
    await untilEvent("steward_start", 2);
    await untilEvent("steward_exit", 2);
    clock.advance(4 * 60_000);
    d.tick();
    await sleep(300);
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(2);
    clock.advance(61_000);
    d.tick();
    await untilEvent("steward_start", 3);
  }, 30_000);

  it("TE-0684: an in-scope agent that goes stuck wakes the seat on the next tick", async () => {
    const clock = newLifeClock();
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true'\n  nice: 0\n`,
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  agents:\n    - { role: coder, command: "sleep 300" }\n`,
      [{ id: "WS-0001", status: "ready" }],
      clock,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "watch the item", scope: "WS-0001", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    // the board is unchanged — no wait kind yet, so the seat sleeps
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(0);
    // past the stuck threshold the child's silence is a wait kind — the
    // fingerprint moves and the seat wakes on this tick
    clock.advance(21 * 60_000);
    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
  }, 30_000);

  it("TE-0684: a clean seat exit writes the new fingerprints to the dispatch state file before the next tick", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true'\n  nice: 0\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the review", scope: "WS-0001", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_exit", 1);
    // the exit handler persisted before this read — no tick ran in between
    const state = JSON.parse(readFileSync(join(home, "dispatch", "ws.json"), "utf8")) as {
      seat_state?: Record<string, Record<string, string>>;
    };
    const fingerprints = state.seat_state?.[m.id];
    expect(fingerprints?.["WS-0001"]).toBeTruthy();
    expect(fingerprints!["WS-0001"]).toContain("verdict");
    d.tick();
    await sleep(300);
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
  }, 30_000);

  it("TE-0691: resetSeat clears the mandate's seat memory — the next tick starts a new steward run on an unchanged board", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'true'\n  nice: 0\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      { request: "accept the review", scope: "WS-0001", powers: ["accept"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    // the clean exit committed the fingerprints — an unchanged board sleeps
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
    // the desk's 'run again' — one call, then the next tick wakes the seat
    d.resetSeat(m.id);
    expect(events.some((e) => e.kind === "seat_reset" && e.data.mandate === m.id)).toBe(true);
    const state = JSON.parse(readFileSync(join(home, "dispatch", "ws.json"), "utf8")) as {
      seat_state?: Record<string, Record<string, string>>;
    };
    expect(state.seat_state?.[m.id]).toBeUndefined();
    d.tick();
    await untilEvent("steward_start", 2);
    expect(events.filter((e) => e.kind === "steward_start")[1].data.mandate).toBe(m.id);
  }, 30_000);

  it("TE-0679: stop.no_progress holds an item after two advice-only seat runs — the next prompt marks it held, not work", async () => {
    const promptFile = join(home, "seat-prompt-679.txt");
    const binDir = join(home, "bin-679");
    mkdirSync(binDir, { recursive: true });
    const stewardScript = join(binDir, "steward.sh");
    // write-then-mv: a bare `>` redirect can be read partial or stale while
    // the child is still starting under suite load
    writeFileSync(
      stewardScript,
      `#!/bin/sh\nprintf '%s' "$TE_PROMPT" > ${JSON.stringify(promptFile)}.tmp && mv ${JSON.stringify(promptFile)}.tmp ${JSON.stringify(promptFile)}\nexec sleep 120\n`,
    );
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'sh ${stewardScript}'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
      { id: "WS-0002", status: "in_review", aiReview: { verdict: "ok", summary: "two" } },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const by = { session: "test", machine: "test" };
    const m = ops.mandatePropose(
      {
        request: "watch the reviews",
        scope: "WS-0001 WS-0002",
        powers: ["accept"],
        stop: { no_progress: 2 },
      },
      by,
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    const reviewer = (await ops.hello("rev", undefined, "standard")).session;
    const advise = async (runId: string, recommendation: string) => {
      // the same two writes /api/steward/decision makes for advice
      await ops.stewardAdvice({
        item: "WS-0001",
        mandate: m.id,
        run: runId,
        event: "verdict",
        kind: "advice",
        recommendation,
      });
      d.noteStewardDecision(runId, "WS-0001", false);
    };

    // run 1 — advice on WS-0001, one strike
    d.tick();
    await untilEvent("steward_start", 1);
    const run1 = String(events.find((e) => e.kind === "steward_start")!.data.run);
    await advise(run1, "first look — still unsure");
    expect(d.seatHeld(m.id)).toEqual([]);

    // run 2 — WS-0002's new verdict wakes the seat; advice again holds WS-0001
    d.stopAll();
    await sleep(10);
    await ops.review("WS-0002", reviewer, "ok", undefined, "re-reviewed — problems found");
    d.tick();
    await untilEvent("steward_start", 2);
    const run2 = String(events.filter((e) => e.kind === "steward_start")[1].data.run);
    await advise(run2, "second look — still unsure");
    await untilEvent("seat_hold", 1);
    expect(d.seatHeld(m.id)).toEqual([
      { item: "WS-0001", reason: expect.stringContaining("no progress") },
    ]);

    // run 3 — WS-0002 moves again; WS-0001 stays held and is marked, not work
    d.stopAll();
    await sleep(10);
    await ops.review("WS-0002", reviewer, "ok", undefined, "re-reviewed again — fine now");
    d.tick();
    await untilEvent("steward_start", 3);
    // run 3's prompt overwrites the same file — the child can still be
    // starting when the event lands, so poll for the run-3 verdict text
    // instead of reading after a fixed sleep (a stale run-2 prompt fails
    // the block assertions below)
    const deadline = Date.now() + 20_000;
    let prompt3 = "";
    while (Date.now() < deadline) {
      prompt3 = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
      if (prompt3.includes("re-reviewed again — fine now")) break;
      await sleep(50);
    }
    expect(prompt3).toContain("re-reviewed again — fine now");
    const waitingBlock = prompt3.split("WAITING —")[1]?.split("HELD —")[0] ?? "";
    const heldBlock = prompt3.split("HELD —")[1]?.split("EARLIER DECISIONS")[0] ?? "";
    expect(waitingBlock).toContain("WS-0002");
    expect(waitingBlock).not.toContain("WS-0001");
    expect(heldBlock).toContain("WS-0001");
    expect(heldBlock).toContain("waits on the human");
  }, 45_000);

  it("TE-0679: the same advice text on the same item is recorded once in the inbox", async () => {
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "waiting" },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const base = {
      item: "WS-0001",
      mandate: "M-0001",
      run: "steward-M-0001-seat-1",
      event: "verdict",
      kind: "advice" as const,
    };
    expect((await ops.stewardAdvice({ ...base, recommendation: "needs a human eye" })).recorded).toBe(true);
    // the repeat writes nothing — the inbox keeps the first record only
    expect((await ops.stewardAdvice({ ...base, recommendation: "needs a human eye" })).recorded).toBe(false);
    expect((await ops.stewardAdvice({ ...base, recommendation: "a different recommendation" })).recorded).toBe(true);
    const advices = (await ops.stewardDecisions(50)).filter(
      (d) => d.item === "WS-0001" && (d.decision === "advice" || d.decision === "escalate"),
    );
    expect(advices).toHaveLength(2);
    expect(advices.map((d) => d.recommendation).sort()).toEqual([
      "a different recommendation",
      "needs a human eye",
    ]);
  });

  it("TE-0679: a held item comes back as work when its fingerprint changes", async () => {
    const promptFile = join(home, "seat-prompt-679b.txt");
    const binDir = join(home, "bin-679b");
    mkdirSync(binDir, { recursive: true });
    const stewardScript = join(binDir, "steward.sh");
    // write-then-mv: existsSync/readFileSync on the target means the prompt
    // is complete — a bare `>` can be seen empty or partial mid-write
    writeFileSync(
      stewardScript,
      `#!/bin/sh\nprintf '%s' "$TE_PROMPT" > ${JSON.stringify(promptFile)}.tmp && mv ${JSON.stringify(promptFile)}.tmp ${JSON.stringify(promptFile)}\nexec sleep 120\n`,
    );
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  steward: 'sh ${stewardScript}'\n`,
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "one" } },
      { id: "WS-0002", status: "in_review", aiReview: { verdict: "ok", summary: "two" } },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const m = ops.mandatePropose(
      {
        request: "watch the reviews",
        scope: "WS-0001 WS-0002",
        powers: ["accept"],
        stop: { no_progress: 2 },
      },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    const d = dispatcher(wsr);
    const reviewer = (await ops.hello("rev", undefined, "standard")).session;
    const advise = async (runId: string, recommendation: string) => {
      await ops.stewardAdvice({
        item: "WS-0001",
        mandate: m.id,
        run: runId,
        event: "verdict",
        kind: "advice",
        recommendation,
      });
      d.noteStewardDecision(runId, "WS-0001", false);
    };

    // two advice-only runs hold WS-0001
    d.tick();
    await untilEvent("steward_start", 1);
    const run1 = String(events.find((e) => e.kind === "steward_start")!.data.run);
    await advise(run1, "first look — still unsure");
    d.stopAll();
    await sleep(10);
    await ops.review("WS-0002", reviewer, "ok", undefined, "re-reviewed — problems found");
    d.tick();
    await untilEvent("steward_start", 2);
    const run2 = String(events.filter((e) => e.kind === "steward_start")[1].data.run);
    await advise(run2, "second look — still unsure");
    await untilEvent("seat_hold", 1);
    expect(d.seatHeld(m.id)).toHaveLength(1);

    // a fresh verdict on WS-0001 itself moves its fingerprint — the hold
    // releases and the next seat prompt lists it as work again
    d.stopAll();
    await sleep(10);
    await ops.review("WS-0001", reviewer, "ok", undefined, "re-reviewed — look again");
    // drop the run-2 prompt so the poll below cannot read a stale file —
    // runs 1 and 2 are stopped, only run 3's steward writes it now
    rmSync(promptFile, { force: true });
    d.tick();
    await untilEvent("steward_start", 3);
    const promptDeadline = Date.now() + 8000;
    let prompt3 = "";
    while (Date.now() < promptDeadline) {
      prompt3 = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
      if (prompt3) break;
      await sleep(40);
    }
    expect(d.seatHeld(m.id)).toEqual([]);
    expect(prompt3).not.toBe("");
    const waitingBlock = prompt3.split("WAITING —")[1]?.split("HELD —")[0] ?? "";
    expect(waitingBlock).toContain("WS-0001");
  }, 30_000);

  it("machine.yaml run.exclude_domains refuses excluded items whatever the filter says (TE-0248)", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder: 'true #'\n  exclude_domains: [android]\n`,
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n`,
      [
        { id: "WS-0001", status: "ready", domains: ["android"] },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    // only the untagged item starts — the #android one is refused by admission
    const start = events.find((e) => e.kind === "dispatch_start");
    expect(start?.data.id).toBe("WS-0002");
    const refused = d.status().matched.find((c) => c.id === "WS-0001");
    expect(refused?.admission?.ok).toBe(false);
    expect(refused?.admission?.reasons.join(" ")).toContain("android");
  });

  it("a command that fails 3 times in a row marks the role down — dispatch stays on (TE-0707)", async () => {
    // three ready items: the per-item breaker (TE-0208) blocks WS-0001 after
    // two failures, the next two items feed the third consecutive role fail
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "exit 1" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
      ],
    );
    const d = dispatcher(wsr);
    for (let i = 0; i < 3; i++) {
      d.tick();
      await untilEvent("dispatch_fail", i + 1);
    }
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(3);
    // the third consecutive failure marks the role down — dispatch stays on
    const off = events.find((e) => e.kind === "dispatch_off");
    expect(off?.data.reason).toContain("3 times");
    expect(off?.data.cause).toContain("exit 1");
    expect(events.some((e) => e.kind === "dispatch_role_down" && e.data.role === "coder")).toBe(true);
    expect(d.isEnabled()).toBe(true);
    const down = d.status().role_downs.find((r) => r.role === "coder");
    expect(down).toBeDefined();
    expect(down!.cause).toContain("exit 1");
    expect(down!.cause.length).toBeLessThanOrEqual(240);
    // a down role's items are refused with the cause — no more starts
    const count = events.filter((e) => e.kind === "dispatch_start").length;
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(count);
    const matched = d
      .status()
      .matched.find((c) => c.id === "WS-0002" || c.id === "WS-0003");
    expect(matched?.admission?.ok).toBe(false);
    expect(matched?.admission?.reasons.join(" ")).toContain("role coder down");
  });

  it("a run log with refused tool calls adds one item-log line naming the refusal and count (TE-0655)", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "echo 'warning: rejected a tool call that requires confirmation. Running in non-interactive mode.'; echo 'warning: rejected a tool call that requires confirmation.'; sleep 1; exit 0" }\n`,
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    const itemFile = join(wsr.ws.plansDir, "items", "WS", "WS-0001.md");
    // spawn → exit → reap → annotate is a real chain — under suite load it
    // can take well over the old 8 s. Wait on dispatcher state first: the
    // child leaves status().running when finalizeExit starts its async
    // tail, so the annotate poll gets its own window instead of racing
    // spawn time. The command's sleep keeps the child alive until its
    // warnings have flushed into the run log — 'exit' can fire while
    // piped stdout is still in flight, and the reaper counts the refusals
    // from that file
    const reapDeadline = Date.now() + 40_000;
    while (
      d.status().running.some((entry) => entry.id === "WS-0001") &&
      Date.now() < reapDeadline
    ) {
      await sleep(50);
    }
    expect(d.status().running.some((entry) => entry.id === "WS-0001")).toBe(false);
    const deadline = Date.now() + 50_000;
    let text = "";
    while (Date.now() < deadline) {
      text = readFileSync(itemFile, "utf8");
      if (text.includes("refused 2 tool calls needing confirmation")) break;
      await sleep(50);
    }
    expect(text).toContain("refused 2 tool calls needing confirmation");
  }, 120_000);

  it("with dispatch unset or disabled the daemon starts nothing", async () => {
    const wsrUnset = await makeWs("");
    dispatcher(wsrUnset).tick();
    // TE-0825: the opener author's "no run.skill_author" bus note is not a dispatch event
    expect(events.filter((e) => e.kind !== "skills")).toHaveLength(0);

    const wsrDisabled = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    dispatcher(wsrDisabled).tick();
    expect(events.filter((e) => e.kind !== "skills")).toHaveLength(0);
  });

  it("te dispatch on/set/status/off supports --max and --filter and prints issues, filter, matched, and running", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerApiRoutes } = await import("../api/api.js");
    const { EventBus } = await import("../api/events.js");
    const { dispatchCmd } = await import("../../cli/commands/dispatch.js");

    const cliHome = mkdtempSync(join(tmpdir(), "te-dispatch-cli-"));
    // unique DQ ids: startDaemon's deferred discoverOrphans scan reattaches
    // /proc agent orphans by TE_ITEM — every other test seeds WS-0001, so a
    // previous test's still-dying `sleep 30` child would be adopted here as
    // a phantom running item. An id no other test uses skips as unknown_item.
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "DQ-0101", status: "ready" },
        { id: "DQ-0102", status: "ready" },
        { id: "DQ-0001", status: "ready" },
      ],
    );
    // a previous test's killed child can persist dispatch state from its
    // exit handler after afterEach removed it — under load that write lands
    // inside makeWs and the new Dispatcher would load a stale enabled/filter.
    // Clearing here, synchronously before construction, leaves no window.
    rmSync(join(home, "dispatch"), { recursive: true, force: true });
    const d = dispatcher(wsr);
    const ctx = {
      home: cliHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map([["ws", d]]),
    };
    const handle = await startDaemon({
      home: cliHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerApiRoutes(app, ctx);
      },
    });
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await dispatchCmd(["set", "--max", "3", "--filter", "DQ-01xx:ready"], cliHome)).toBe(0);
      expect(await dispatchCmd(["on"], cliHome)).toBe(0);
      chunks.length = 0;
      expect(await dispatchCmd(["status"], cliHome)).toBe(0);
      const out = chunks.join("");
      expect(out).toContain("dispatch on · issues 1/3");
      expect(out).toContain("filter: DQ-01xx:ready");
      expect(out).toContain("running: DQ-0101 (work)");
      expect(out).toContain("matched (2): DQ-0101 (work), DQ-0102 (work)");
      expect(await dispatchCmd(["off"], cliHome)).toBe(0);
    } finally {
      process.stdout.write = origWrite;
      d.stopAll();
      await handle.close();
      rmSync(cliHome, { recursive: true, force: true });
    }
  });
});

describe("hard cap on live in-progress claims (TE-0206)", () => {
  it("hello adoption rebinds the holder but does not refresh the claim's last_seen", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const first = await ops.hello("devin");
    await ops.claim("WS-0001", first.session);
    const stale = new Date(Date.now() - 60 * 60_000).toISOString();
    const claim = ops.index.get("WS-0001")!.claim!;
    ops.index.setClaim({ ...claim, last_seen: stale });
    sessions.disconnect(first.session.id);

    const second = await ops.hello("devin", undefined, undefined, undefined, undefined, "WS-0001");
    expect(second.resume.map((c) => c.item)).toEqual(["WS-0001"]);
    const rebound = ops.index.get("WS-0001")!.claim!;
    expect(rebound.holder).toBe(second.session.id);
    expect(rebound.last_seen).toBe(stale);
  });

  it("a dispatcher-opened session adopts only its own item's dead claim, never the others", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    // a devin session claimed two items, then died — its claims are dead
    const first = await ops.hello("devin");
    await ops.claim("WS-0001", first.session);
    await ops.claim("WS-0002", first.session);
    sessions.disconnect(first.session.id);

    // the dispatcher opens a one-shot session for WS-0003: it must inherit
    // nothing — before the fix it adopted every dead devin claim on the
    // machine, counted them toward the dispatch cap and stranded them
    const dispatched = await ops.hello("devin", undefined, undefined, undefined, undefined, "WS-0003", true);
    expect(dispatched.resume).toEqual([]);
    expect(sessions.isDispatchMinted(dispatched.session.id)).toBe(true);
    expect(ops.index.get("WS-0001")!.claim!.holder).toBe(first.session.id);
    expect(ops.index.get("WS-0002")!.claim!.holder).toBe(first.session.id);

    // dispatched for its own item (resume flow): only that claim adopts
    const resumed = await ops.hello("devin", undefined, undefined, undefined, undefined, "WS-0001", true);
    expect(resumed.resume.map((c) => c.item)).toEqual(["WS-0001"]);
    expect(ops.index.get("WS-0001")!.claim!.holder).toBe(resumed.session.id);
    expect(ops.index.get("WS-0002")!.claim!.holder).toBe(first.session.id);

    // TE-0211: an interactive hello with no label adopts nothing — the dead
    // WS-0002 claim is only listed as resumable (WS-0001's holder is live)
    const interactive = await ops.hello("devin");
    expect(interactive.resume).toEqual([]);
    expect(interactive.resumable.map((c) => c.item)).toEqual(["WS-0002"]);
    expect(ops.index.get("WS-0002")!.claim!.holder).toBe(first.session.id);
    // ...and it may take WS-0002 over explicitly with claim
    await ops.claim("WS-0002", interactive.session);
    expect(ops.index.get("WS-0002")!.claim!.holder).toBe(interactive.session.id);
  });

  it("a repeat hello on the same connection carries the replaced session's claims (TE-0211)", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const other = await ops.hello("devin");
    await ops.claim("WS-0002", other.session);
    sessions.disconnect(other.session.id);
    const first = await ops.hello("devin");
    await ops.claim("WS-0001", first.session);
    sessions.disconnect(first.session.id);
    // the connection says hello again: its own claim follows, the other
    // dead devin claim does not
    const again = await ops.hello("devin", undefined, undefined, undefined, undefined, undefined, undefined, first.session.id);
    expect(again.resume.map((c) => c.item)).toEqual(["WS-0001"]);
    expect(again.resumable.map((c) => c.item)).toEqual(["WS-0002"]);
    expect(sessions.isDispatchMinted(again.session.id)).toBe(false);
  });

  it("a stale last_seen claim with a live holder is not live capacity; a fresh one is", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const holder = sessions.hello("manual-local");
    await ops.claim("WS-0002", holder);
    const d = dispatcher(wsr);

    // fresh claim counts — cap is full
    expect(d.status().live_issues).toBe(1);
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);

    // age it past live_claim_window — the idle holder stops blocking
    const claim = ops.index.get("WS-0002")!.claim!;
    ops.index.setClaim({ ...claim, last_seen: new Date(Date.now() - 60 * 60_000).toISOString() });
    expect(d.status().live_issues).toBe(0);
    d.tick();
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(1);
    expect(starts[0].data.id).toBe("WS-0001");
  });

  it("a dispatch-minted session claim past the cap is refused; a manual claim is never refused", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const manual = sessions.hello("manual-coder");
    await ops.claim("WS-0001", manual); // live in_progress — fills the cap

    const minted = sessions.hello("sleep");
    sessions.markDispatchMinted(minted.id);
    await expect(ops.claim("WS-0002", minted)).rejects.toThrow(/dispatch cap|CLAIM_REFUSED/);
    await expect(ops.claim("WS-0003", manual)).resolves.toBeDefined();
  });

  it("the claim guard uses the saved max_issues the dispatcher resolved", async () => {
    const wsr = await makeWs(
      `dispatch:
  enabled: false
  max_issues: 3
  agents:
    - { role: coder, command: "sleep 30" }
`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
        { id: "WS-0004", status: "ready" },
        { id: "WS-0005", status: "ready" },
      ],
    );
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(join(home, "dispatch", "ws.json"), JSON.stringify({ max_issues: 4 }));

    const d = dispatcher(wsr);
    expect(d.status().max_issues).toBe(4);

    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    for (const [n, id] of ["WS-0001", "WS-0002", "WS-0003"].entries()) {
      await ops.claim(id, sessions.hello(`manual-${n}`));
    }

    const minted = sessions.hello("sleep");
    sessions.markDispatchMinted(minted.id);
    await expect(ops.claim("WS-0004", minted)).resolves.toBeDefined();

    const overCap = sessions.hello("sleep");
    sessions.markDispatchMinted(overCap.id);
    await expect(ops.claim("WS-0005", overCap)).rejects.toThrow(/dispatch cap|CLAIM_REFUSED/);

    d.update({ max_issues: 5 });
    await expect(ops.claim("WS-0005", overCap)).resolves.toBeDefined();
  });

  it("status reports live_issues, cap_over and why_idle", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 1\n  filter: "*"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    expect(d.status().why_idle).toBe("disabled");

    d.setEnabled(true);
    expect(d.status().why_idle).toBe(null);

    const holder = sessions.hello("manual-local");
    await ops.claim("WS-0001", holder);
    const st = d.status();
    expect(st.live_issues).toBe(1);
    expect(st.cap_over).toBe(true);
    expect(st.why_idle).toBe("cap");
  });

  it("why_idle names no_match for an empty board and filter for filtered-out work", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const d = dispatcher(wsr);
    expect(d.status().why_idle).toBe(null);
    d.update({ filter: "SE-01xx" });
    expect(d.status().why_idle).toBe("filter");

    const empty = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "done" }],
    );
    const d2 = dispatcher(empty);
    expect(d2.status().why_idle).toBe("no_match");
  });
});

describe("dispatcher-held claims are never swept (TE-0207)", () => {
  it("a claim held by a running dispatcher child stays past auto_release_after", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start");
    expect(d.heldItemIds().has("WS-0001")).toBe(true);

    // the dispatched child claims the item like a real agent would
    const minted = sessions.hello("sleep");
    sessions.markDispatchMinted(minted.id);
    await ops.claim("WS-0001", minted);

    // age the claim far past the default 2h window
    const claim = ops.index.get("WS-0001")!.claim!;
    ops.index.setClaim({ ...claim, last_seen: new Date(Date.now() - 3 * 3_600_000).toISOString() });

    // without the held set it is due; with it, never
    expect(ops.autoReleaseDue(Date.now())).toContain("WS-0001");
    expect(ops.autoReleaseDue(Date.now(), d.heldItemIds())).not.toContain("WS-0001");
    const swept = await ops.autoRelease(Date.now(), d.heldItemIds());
    expect(swept.map((s) => s.id)).not.toContain("WS-0001");
    expect(ops.index.get("WS-0001")!.claim?.holder).toBe(minted.id);
    expect(ops.index.get("WS-0001")!.meta.status).toBe("in_progress");
  });
});

describe("admission checks before a dispatch (TE-0208)", () => {
  it("leaves a live same-named session's claim untouched", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "in_progress" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const stranger = sessions.hello("sleep");
    ops.index.setClaim({
      item: "WS-0001",
      holder: stranger.id,
      actor: "agent",
      machine: "test",
      targets: [],
      claimed_at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(),
      last_seen: new Date(Date.now() - 60 * 60_000).toISOString(),
    });
    const d = dispatcher(wsr);
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    expect(d.status().matched).toEqual([]);
  });

  it("end-to-end over /agent: same-name takeover claims cleanly and minted dead claim resumes without grace wait", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");

    const serverHome = mkdtempSync(join(tmpdir(), "te-dispatch-e2e-"));
    const scriptPath = join(serverHome, "coder.sh");
    writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'BASE="$1"',
        'if [ "$TE_MODE" = "takeover" ]; then',
        '  curl -sf -X POST "$BASE/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
        '  curl -sf -X POST "$BASE/agent/submit/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" -d \'{"summary":"took over and finished"}\' >/dev/null',
        'elif [ "$TE_MODE" = "work" ]; then',
        '  curl -sf -X POST "$BASE/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
        '  curl -sf -X POST "$BASE/agent/ask/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" -d \'{"question":"port?"}\' >/dev/null',
        'elif [ "$TE_MODE" = "resume" ]; then',
        '  curl -sf -X POST "$BASE/agent/submit/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" -d \'{"summary":"resumed without re-claim"}\' >/dev/null',
        "fi",
      ].join("\n"),
      { mode: 0o755 },
    );

    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  takeover_grace_after: "15m"\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerAgentRoutes(app, ctx);
      },
    });
    wsr.ws.config.dispatch = {
      enabled: true,
      max_issues: 2,
      filter: "*",
      agents: [{ role: "coder", command: `${scriptPath} ${handle.url} #` }],
    };

    const d = dispatcher(wsr);
    d.setBaseUrl(handle.url);
    try {
      // 1) GL-0217: manual session with the coder's agent name ('coder') claims WS-0001 and dies
      const manual = await ops.hello("coder");
      await ops.claim("WS-0001", manual.session);
      sessions.disconnect(manual.session.id);
      const oldClaim = ops.index.get("WS-0001")!.claim!;
      ops.index.setClaim({
        ...oldClaim,
        last_seen: new Date(Date.now() - 20 * 60_000).toISOString(),
      });

      // 2) Tick starts WS-0001 (takeover) and WS-0002 (work -> ask -> waiting)
      d.tick();
      await untilEvent("dispatch_start", 1);
      const waitStatus = async (id: string, target: string) => {
        const deadline = Date.now() + 8000;
        while (ops.index.get(id)?.meta.status !== target && Date.now() < deadline) {
          await sleep(40);
        }
      };
      await waitStatus("WS-0001", "in_review");
      expect(ops.index.get("WS-0001")!.meta.status).toBe("in_review");

      // Next tick picks WS-0002 as work; child claims and asks -> waiting, then exits (session dead)
      const waitIdle = async () => {
        const deadline = Date.now() + 8000;
        while (d.status().running.length > 0 && Date.now() < deadline) await sleep(40);
      };
      await waitIdle();
      d.tick();
      await waitStatus("WS-0002", "waiting");
      await waitIdle();

      // Human answers immediately (claim is <15m old, minted by d) -> resumes right away without grace wait
      await ops.answer("WS-0002", "8080");
      expect(ops.index.get("WS-0002")!.meta.status).toBe("in_progress");
      expect(d.status().matched.find((c) => c.id === "WS-0002")).toMatchObject({
        id: "WS-0002",
        mode: "resume",
        admission: { ok: true },
      });
      d.tick();
      await waitStatus("WS-0002", "in_review");
      expect(ops.index.get("WS-0002")!.meta.status).toBe("in_review");
      await waitIdle();

      // stopAll (pause --kill) closes remote sessions so killed runs do not linger live
      wsr.ws.config.dispatch = {
        enabled: true,
        max_issues: 2,
        filter: "*",
        agents: [{ role: "reviewer", command: "sleep 30 #" }],
      };
      d.tick();
      await untilEvent("dispatch_start", 5);
      expect(sessions.list()).toHaveLength(2);
      d.pause("emergency", true);
      const byeDeadline = Date.now() + 4000;
      while (sessions.list().length > 0 && Date.now() < byeDeadline) await sleep(40);
      expect(sessions.list()).toHaveLength(0);
    } finally {
      d.stopAll();
      await handle.close();
      rmSync(serverHome, { recursive: true, force: true });
    }
  });

  it("a quick answer after the print-mode exit and before dead-claim detection still starts the resume coder", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");

    const serverHome = mkdtempSync(join(tmpdir(), "te-dispatch-quick-answer-"));
    const scriptPath = join(serverHome, "coder.sh");
    writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'BASE="$1"',
        'if [ "$TE_MODE" = "work" ]; then',
        '  curl -sf -X POST "$BASE/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
        '  curl -sf -X POST "$BASE/agent/ask/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" -d \'{"question":"port?"}\' >/dev/null',
        'elif [ "$TE_MODE" = "resume" ]; then',
        '  curl -sf -X POST "$BASE/agent/submit/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" -d \'{"summary":"resumed after the quick answer"}\' >/dev/null',
        "fi",
      ].join("\n"),
      { mode: 0o755 },
    );

    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  takeover_grace_after: "15m"\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    let holdFirstBye = true;
    let releaseFirstBye: () => void = () => {};
    const firstByeHeld = new Promise<void>((resolve) => {
      releaseFirstBye = resolve;
    });
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        app.addHook("onRequest", async (req) => {
          if (!holdFirstBye || req.method !== "POST" || req.url !== "/agent/bye") return;
          holdFirstBye = false;
          await firstByeHeld;
        });
        registerAgentRoutes(app, ctx);
      },
    });
    wsr.ws.config.dispatch = {
      enabled: true,
      max_issues: 1,
      filter: "*",
      agents: [{ role: "coder", command: `${scriptPath} ${handle.url} #` }],
    };

    const d = dispatcher(wsr);
    d.setBaseUrl(handle.url);
    const waitStatus = async (id: string, target: string, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (ops.index.get(id)?.meta.status !== target && Date.now() < deadline) {
        await sleep(20);
      }
    };
    try {
      d.tick();
      await untilEvent("dispatch_start", 1);
      const workPid = Number(events.find((entry) => entry.kind === "dispatch_start")?.data.pid);
      await waitStatus("WS-0001", "waiting");
      expect(ops.index.get("WS-0001")!.meta.status).toBe("waiting");

      const pidDeadline = Date.now() + 4000;
      while (pidAlive(workPid) && Date.now() < pidDeadline) await sleep(10);
      expect(pidAlive(workPid)).toBe(false);
      const holder = ops.index.get("WS-0001")!.claim!.holder;
      expect(sessions.get(holder)).toBeTruthy();

      await ops.answer("WS-0001", "8080");
      expect(ops.index.get("WS-0001")!.meta.status).toBe("in_progress");
      const statePath = join(home, "dispatch", "ws.json");
      const stateStamp = () => {
        try {
          return statSync(statePath, { bigint: true }).mtimeNs;
        } catch {
          return 0n;
        }
      };
      const stampBeforeRelease = stateStamp();
      releaseFirstBye();
      const stateDeadline = Date.now() + 4000;
      while (stateStamp() === stampBeforeRelease && Date.now() < stateDeadline) await sleep(5);
      expect(stateStamp()).not.toBe(stampBeforeRelease);

      const matched = d.status().matched.find((candidate) => candidate.id === "WS-0001");
      expect(matched).toMatchObject({
        id: "WS-0001",
        mode: "resume",
        admission: { ok: true },
      });
      const matchedState = matched as unknown as
        | { claim?: { dead?: boolean }; label?: string }
        | undefined;
      expect(matchedState?.claim?.dead).toBe(true);
      expect(matchedState?.label).toBe("resume · dead claim");
      d.tick();
      // wider window on a loaded parity worker (TE-0817)
      await waitStatus("WS-0001", "in_review", 10000);
      expect(ops.index.get("WS-0001")!.meta.status).toBe("in_review");
    } finally {
      releaseFirstBye();
      d.stopAll();
      await handle.close();
      rmSync(serverHome, { recursive: true, force: true });
    }
  });

  it("a dead same-name claim is a takeover candidate, refused only until the grace passes", async () => {
    // GL-0217: a manual session with the coder's agent name claimed, then
    // died — before the fix the claim stranded: resume could never admit it
    // (not minted) and takeover skipped 'ours' claims
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  takeover_grace_after: "15m"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "in_progress" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const dead = (seenMs: number) =>
      ops.index.setClaim({
        item: "WS-0001",
        holder: "sleep@test#abcd",
        actor: "agent",
        machine: "test",
        targets: [],
        claimed_at: new Date(Date.now() - 86_400_000).toISOString(),
        last_seen: new Date(Date.now() - seenMs).toISOString(),
      });
    dead(60_000);
    const d = dispatcher(wsr);
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    const matched = d.status().matched.find((c) => c.id === "WS-0001");
    expect(matched?.mode).toBe("takeover");
    expect(matched?.admission?.ok).toBe(false);

    dead(20 * 60_000);
    d.tick();
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(1);
    expect(starts[0].data.mode).toBe("takeover");
  });

  it("takeover waits for takeover_grace_after after the claim dies", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  takeover_grace_after: "15m"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "in_progress" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const dead = () =>
      ops.index.setClaim({
        item: "WS-0001",
        holder: "other@test#abcd",
        actor: "agent",
        machine: "test",
        targets: [],
        claimed_at: new Date(Date.now() - 86_400_000).toISOString(),
        last_seen: new Date(Date.now() - 60_000).toISOString(), // died a minute ago
      });
    dead();
    const d = dispatcher(wsr);
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    const matched = d.status().matched.find((c) => c.id === "WS-0001");
    expect(matched?.mode).toBe("takeover");
    expect(matched?.admission?.ok).toBe(false);

    // past the grace — the claim stays dead long enough to take over
    dead();
    const claim = ops.index.get("WS-0001")!.claim!;
    ops.index.setClaim({ ...claim, last_seen: new Date(Date.now() - 20 * 60_000).toISOString() });
    d.tick();
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(1);
    expect(starts[0].data.id).toBe("WS-0001");
    expect(starts[0].data.mode).toBe("takeover");
  });

  it("two failed runs on one item set dispatch_blocked with the reason in its Log; admit refuses until unblock", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "exit 1" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    for (let i = 0; i < 2; i++) {
      d.tick();
      await untilEvent("dispatch_fail", i + 1);
    }
    // the persisted breaker lands asynchronously — wait for it
    const deadline = Date.now() + 8000;
    while (!ops.index.get("WS-0001")!.meta.dispatch_blocked && Date.now() < deadline) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked?.reason).toContain("two failed dispatch runs");
    const logSec =
      ops.index.get("WS-0001")!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logSec).toContain("blocked dispatch");
    expect(logSec).toContain("exit 1");

    // admission refuses it — no more starts
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(2);
    const matched = d.status().matched.find((c) => c.id === "WS-0001");
    expect(matched?.admission?.ok).toBe(false);
    expect(matched?.admission?.reasons.join(" ")).toContain("dispatch_blocked");

    // the human's unblock clears it — the item is pickable again
    const it = ops.index.get("WS-0001")!;
    await ops.store.perform("WS-0001", it.meta.version, { kind: "human", session: "human", machine: "test" }, {
      type: "dispatch_unblock",
    });
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeUndefined();
    expect(d.status().matched.find((c) => c.id === "WS-0001")?.admission?.ok).toBe(true);
  });
});

describe("the claim gate gives the dispatch answer (TE-0386 / K4)", () => {
  it("the same item and actor get the same answer from claim and from dispatch", async () => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  exclude_domains: [android]\n`,
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "true", tier: standard }\n`,
      [
        { id: "WS-0001", status: "ready", domains: ["android"] },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready", tier: "heavy" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    // the claiming session is the actor the gate asks admit() about — a
    // declared standard tier like the configured coder command's; the
    // machine's exclude_domains ride it as domain access
    const hello = await ops.hello("devin", undefined, "standard");
    // the real dispatch path — status() runs resolveCommands (each command
    // an Actor off machine.yaml + the agents list), builds the admission
    // view and folds the pool with admitAny, so the answer below is the
    // one a pick would use
    const d = dispatcher(wsr);
    const dispatchAdmission = (id: string) =>
      d.status().matched.find((c) => c.id === id)?.admission;

    // an excluded domain — dispatch admission refuses, and the claim gate
    // refuses with the same reason the pick would show
    const excluded = dispatchAdmission("WS-0001");
    expect(excluded?.ok).toBe(false);
    await expect(ops.claim("WS-0001", hello.session)).rejects.toThrow(
      excluded!.reasons.join("; "),
    );

    // an under-tier actor on a heavy item — same refusal both ways
    const underTier = dispatchAdmission("WS-0003");
    expect(underTier?.ok).toBe(false);
    expect(underTier!.reasons.join(" ")).toContain("heavy");
    await expect(ops.claim("WS-0003", hello.session)).rejects.toThrow(
      underTier!.reasons.join("; "),
    );

    // a clean item — both admit
    expect(dispatchAdmission("WS-0002")?.ok).toBe(true);
    await expect(ops.claim("WS-0002", hello.session)).resolves.toBeTruthy();
  });

  it("a dispatch-blocked or out-of-attempts item stays claimable by hand — the breakers are dispatch-only", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "true" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        // max_attempts defaults to 5 — the dispatcher's failure memory
        // says this item is done failing on its own
        { id: "WS-0002", status: "ready", attempts: 5 },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    // session A claims, self-ejects from auto-dispatch (TE-0237), releases
    const a = await ops.hello("agent-a");
    await ops.claim("WS-0001", a.session);
    await ops.dispatchBlock("WS-0001", a.session, "cannot do this");
    await ops.release("WS-0001", a.session);
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeTruthy();

    // the dispatcher's breakers still refuse the picks …
    const matched = d.status().matched;
    const blocked = matched.find((c) => c.id === "WS-0001")?.admission;
    expect(blocked?.ok).toBe(false);
    expect(blocked!.reasons.join(" ")).toContain("dispatch_blocked");
    const outOfAttempts = matched.find((c) => c.id === "WS-0002")?.admission;
    expect(outOfAttempts?.ok).toBe(false);
    expect(outOfAttempts!.reasons.join(" ")).toContain("max_attempts");

    // … but a human-led session claims both — the breakers say "the
    // auto-dispatcher must not pick", never "no agent may take the item"
    const b = await ops.hello("devin-b");
    await expect(ops.claim("WS-0001", b.session)).resolves.toBeTruthy();
    await expect(ops.claim("WS-0002", b.session)).resolves.toBeTruthy();
  });
});

describe("a down role names its cause, retries on a backoff and recovers (TE-0707)", () => {
  const roleDowns = (d: Dispatcher) =>
    d.status().role_downs;
  const startsFor = (role: string) =>
    events.filter((e) => e.kind === "dispatch_start" && e.data.role === role).length;

  it("the cause is the agent's own last line — capped, without daemon noise", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "echo '[teamengage] WARNING: daemon noise'; echo 'auth expired — run login again'; exit 1" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
      ],
    );
    const d = dispatcher(wsr);
    for (let i = 0; i < 3; i++) {
      d.tick();
      await untilEvent("dispatch_fail", i + 1);
    }
    // the failure event's error carries the exit AND the real cause
    const fails = events.filter((e) => e.kind === "dispatch_fail");
    expect(fails[0].data.error).toContain("exit 1");
    expect(fails[0].data.error).toContain("auth expired");
    const down = roleDowns(d).find((r) => r.role === "coder")!;
    expect(down.cause).toBe("auth expired — run login again");
    expect(down.cause).not.toContain("[teamengage]");
    expect(down.cause.length).toBeLessThanOrEqual(240);
  });

  it("a healthy role keeps starting while the other role is down (TE-0707)", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "exit 1" }\n    - { role: reviewer, command: "sleep 1" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
        { id: "WS-0004", status: "ready" },
      ],
    );
    // review picks exist only for items claimed on this machine — submit
    // the review item through ops so its claim lands here
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const holder = sessions.hello("author-a");
    await ops.claim("WS-0004", holder);
    await ops.submit("WS-0004", holder, { summary: "for review" });
    const d = dispatcher(wsr);
    for (let i = 0; i < 3; i++) {
      d.tick();
      await untilEvent("dispatch_fail", i + 1);
    }
    await untilEvent("dispatch_role_down", 1);
    expect(d.isEnabled()).toBe(true);
    expect(roleDowns(d).map((r) => r.role)).toEqual(["coder"]);
    // let the in-flight reviewer run exit — the next tick picks the
    // remaining in_review item through the healthy role
    const idleDeadline = Date.now() + 8000;
    while (d.status().running.length && Date.now() < idleDeadline) await sleep(40);
    const coderBefore = startsFor("coder");
    const revBefore = startsFor("reviewer");
    d.tick();
    expect(startsFor("reviewer")).toBeGreaterThan(revBefore);
    expect(startsFor("coder")).toBe(coderBefore);
    // and the board names the down reason on the coder picks only
    const matched = d.status().matched;
    expect(matched.find((c) => c.id === "WS-0002")?.admission?.reasons.join(" ")).toContain(
      "role coder down",
    );
    expect(
      matched.find((c) => c.id === "WS-0004" || c.id === "WS-0005")?.admission?.ok,
    ).not.toBe(false);
  });

  it("the streak's item failures clear and its breaker block lifts with a role-fault Log line", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "exit 1" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    for (let i = 0; i < 3; i++) {
      d.tick();
      await untilEvent("dispatch_fail", i + 1);
    }
    // WS-0001 auto-blocked after its two fails — the role-down lifts it and
    // names the fault in its Log (both writes trail the dispatch_fail emit);
    // the poll gets a wider window on a loaded parity worker (TE-0817)
    const deadline = Date.now() + 20000;
    let logSec = "";
    while (Date.now() < deadline) {
      const it = ops.index.get("WS-0001");
      logSec = it?.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
      if (!it?.meta.dispatch_blocked && logSec.includes("role coder down")) break;
      await sleep(40);
    }
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked).toBeUndefined();
    expect(logSec).toContain("unblocked — role coder down");
    expect(d.report().item_failures.find((f) => f.id === "WS-0001")).toBeUndefined();
    expect(d.report().item_failures.find((f) => f.id === "WS-0002")).toBeUndefined();
    // a block the human set by hand stays — it is not the streak's fault
    await d.blockItem("WS-0002", "keep it out");
    expect(ops.index.get("WS-0002")?.meta.dispatch_blocked?.reason).toBe("keep it out");
  });

  it("one probe run per backoff step; a failed probe pushes the retry out, a clean one recovers", async () => {
    const clock = new FakeClock();
    const gate = join(home, `gate-${Math.random().toString(36).slice(2, 7)}`);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "[ -f ${gate} ] || exit 1" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
      clock,
    );
    const d = dispatcher(wsr, { roleDownBackoffMs: [60_000, 120_000, 240_000] });
    for (let i = 0; i < 3; i++) {
      d.tick();
      await untilEvent("dispatch_fail", i + 1);
    }
    expect(roleDowns(d)).toHaveLength(1);
    // before the first backoff step: no probe
    d.tick();
    const beforeProbe = startsFor("coder");
    clock.advance(60_001);
    d.tick();
    await untilEvent("dispatch_fail", 4);
    expect(startsFor("coder")).toBe(beforeProbe + 1);
    const down = roleDowns(d)[0];
    expect(down.retries).toBe(1);
    // the next step is 120 s out — a tick inside it starts nothing
    d.tick();
    expect(startsFor("coder")).toBe(beforeProbe + 1);
    clock.advance(120_001);
    // the gate opens — the probe runs clean and the role recovers
    writeFileSync(gate, "go");
    d.tick();
    const upDeadline = Date.now() + 8000;
    while (!events.some((e) => e.kind === "dispatch_role_up") && Date.now() < upDeadline) {
      await sleep(40);
    }
    expect(events.some((e) => e.kind === "dispatch_role_up" && e.data.role === "coder")).toBe(true);
    expect(roleDowns(d)).toHaveLength(0);
    clock.resume();
  });

  it("the down state survives a dispatcher restart (TE-0707)", async () => {
    // a persisted down record, like the daemon restart left it
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      join(home, "dispatch", "ws.json"),
      JSON.stringify({
        enabled: true,
        role_downs: {
          coder: {
            cause: "auth expired",
            since: "2026-12-10T00:00:00.000Z",
            retries: 1,
            next_retry_at: "2099-01-01T00:00:00.000Z",
          },
        },
      }),
    );
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "exit 1" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const d = dispatcher(wsr);
    const down = roleDowns(d).find((r) => r.role === "coder");
    expect(down?.cause).toBe("auth expired");
    expect(down?.retries).toBe(1);
    d.tick();
    await sleep(200);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
  });

  it("reset-role clears the down state at once and picks resume (TE-0707)", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "exit 1" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
      ],
    );
    const d = dispatcher(wsr);
    for (let i = 0; i < 3; i++) {
      d.tick();
      await untilEvent("dispatch_fail", i + 1);
    }
    expect(roleDowns(d)).toHaveLength(1);
    expect(() => d.resetRole("viewer")).toThrow();
    expect(() => d.resetRole("reviewer")).toThrow(/not down/);
    d.resetRole("CODER");
    expect(roleDowns(d)).toHaveLength(0);
    expect(events.some((e) => e.kind === "dispatch_role_reset")).toBe(true);
    // the next tick starts the role's items again
    const before = startsFor("coder");
    d.tick();
    expect(startsFor("coder")).toBe(before + 1);
  });
});

describe("a giving-up run counts as failed even when the version moved (TE-0245)", () => {
  const readDispatchState = () =>
    JSON.parse(readFileSync(join(home, "dispatch", "ws.json"), "utf8")) as {
      item_failures?: Record<string, number>;
      tried_versions?: Record<string, number>;
    };
  const waitIdle = async (d: Dispatcher) => {
    const deadline = Date.now() + 8000;
    while (d.status().running.length > 0 && Date.now() < deadline) await sleep(40);
  };
  const waitFailures = async (id: string, count: number) => {
    const deadline = Date.now() + 8000;
    let saved: ReturnType<typeof readDispatchState> | undefined;
    while (Date.now() < deadline) {
      try {
        saved = readDispatchState();
      } catch {
        saved = undefined;
      }
      if ((saved?.item_failures?.[id] ?? 0) >= count) return saved;
      await sleep(40);
    }
    return saved;
  };

  // the child waits on a gate file so the simulated agent ops land before
  // it exits — deterministic, unlike a fixed sleep
  const newGate = () => {
    const gate = join(home, `gate-${Math.random().toString(36).slice(2, 7)}`);
    return {
      cmd: `while [ ! -f ${gate} ]; do sleep 0.05; done`,
      open: () => writeFileSync(gate, "go"),
      close: () => rmSync(gate, { force: true }),
    };
  };

  it("a run that claims, logs notes, releases and exits 0 counts as failed; two such runs block the item", async () => {
    const gate = newGate();
    gate.close();
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "${gate.cmd}" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    // the GL-0215 loop: the agent claims, writes logs, releases, exits 0 —
    // the version moved yet nothing was submitted; before TE-0245 the
    // version change made this look like progress and reset the counter
    const giveUp = async () => {
      const agent = await ops.hello("coder");
      await ops.claim("WS-0001", agent.session);
      await ops.log("WS-0001", agent.session, "read the task and looked around");
      await ops.release("WS-0001", agent.session, "giving up");
      sessions.disconnect(agent.session.id);
    };

    d.tick();
    await untilEvent("dispatch_start", 1);
    await giveUp();
    gate.open();
    await waitIdle(d);
    const saved = await waitFailures("WS-0001", 1);
    expect(saved?.item_failures?.["WS-0001"]).toBe(1);
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeUndefined();
    // the tried marker sits at the post-release version — a tick alone does
    // not restart it
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);

    // a version bump clears the tried marker — the next tick runs it again
    gate.close();
    await ops.note("WS-0001", "human", "still open");
    d.tick();
    await untilEvent("dispatch_start", 2);
    await giveUp();
    gate.open();
    await waitIdle(d);
    const deadline = Date.now() + 8000;
    while (!ops.index.get("WS-0001")!.meta.dispatch_blocked && Date.now() < deadline) {
      await sleep(40);
    }
    const blocked = ops.index.get("WS-0001")!.meta.dispatch_blocked;
    expect(blocked?.reason).toContain("two failed dispatch runs");
    expect(blocked?.reason).toContain("no submission");
    // admission refuses it — no more starts
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(2);
    const matched = d.status().matched.find((c) => c.id === "WS-0001");
    expect(matched?.admission?.ok).toBe(false);
    expect(matched?.admission?.reasons.join(" ")).toContain("dispatch_blocked");
  });

  it("a run refused because another live session holds the item does not count as failed (TE-0467)", async () => {
    const gate = newGate();
    gate.close();
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  takeover_grace_after: "0s"\n  agents:\n    - { role: coder, command: "${gate.cmd}" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    // a coder claims and dies — the dead claim makes the item a takeover pick
    const manual = await ops.hello("coder");
    await ops.claim("WS-0001", manual.session);
    sessions.disconnect(manual.session.id);
    const oldClaim = ops.index.get("WS-0001")!.claim!;
    ops.index.setClaim({
      ...oldClaim,
      last_seen: new Date(Date.now() - 20 * 60_000).toISOString(),
    });

    d.tick();
    await untilEvent("dispatch_start", 1);
    // the revival race: before the takeover child exits, a live session
    // holds the claim — the child's unsubmitted exit says nothing about WS-0001
    const winner = await ops.hello("coder-winner");
    await ops.claim("WS-0001", winner.session);
    gate.open();
    await waitIdle(d);
    await sleep(200);
    const saved = readDispatchState();
    expect(saved?.item_failures?.["WS-0001"] ?? 0).toBe(0);
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeUndefined();
    // a second identical exit still leaves the item unblocked
    sessions.disconnect(winner.session.id);
    const wonClaim = ops.index.get("WS-0001")!.claim!;
    ops.index.setClaim({
      ...wonClaim,
      last_seen: new Date(Date.now() - 20 * 60_000).toISOString(),
    });
    gate.close();
    d.tick();
    await untilEvent("dispatch_start", 2);
    const winner2 = await ops.hello("coder-winner2");
    await ops.claim("WS-0001", winner2.session);
    gate.open();
    await waitIdle(d);
    await sleep(200);
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeUndefined();
    expect(readDispatchState()?.item_failures?.["WS-0001"] ?? 0).toBe(0);
  });

  it("two cap-refused runs leave the breaker untouched; two real unsubmitted runs still block it (TE-0480)", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");

    const serverHome = mkdtempSync(join(tmpdir(), "te-dispatch-cap-"));
    const gate = join(serverHome, "gate");
    const readyFile = join(serverHome, "ready");
    const modeFile = join(serverHome, "mode");
    const scriptPath = join(serverHome, "coder.sh");
    writeFileSync(
      scriptPath,
      [
        "#!/usr/bin/env bash",
        "set -u",
        'BASE="$1"',
        'GATE="$2"',
        'READY="$3"',
        'MODE_FILE="$4"',
        'echo "$TE_ITEM" > "$READY"',
        'while [ ! -f "$GATE" ]; do sleep 0.05; done',
        'MODE="$(cat "$MODE_FILE")"',
        'if [ "$MODE" = "real" ]; then',
        '  curl -sf -X POST "$BASE/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null || exit 1',
        '  curl -sf -X POST "$BASE/agent/release/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null || exit 1',
        "else",
        '  curl -s -X POST "$BASE/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null 2>&1 || true',
        "fi",
        "exit 0",
      ].join("\n"),
      { mode: 0o755 },
    );

    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  filter: "WS-0001"\n  max_issues: 1\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerAgentRoutes(app, ctx);
      },
    });
    wsr.ws.config.dispatch = {
      enabled: true,
      max_issues: 1,
      filter: "WS-0001",
      agents: [{ role: "coder", command: `${scriptPath} ${handle.url} ${gate} ${readyFile} ${modeFile} #` }],
    };
    const d = dispatcher(wsr);
    d.setBaseUrl(handle.url);

    const statePath = join(home, "dispatch", "ws.json");
    const stateMtime = () => {
      try {
        return statSync(statePath).mtimeMs;
      } catch {
        return 0;
      }
    };
    const waitStateWriteAfter = async (mtime: number) => {
      const deadline = Date.now() + 8000;
      while (stateMtime() <= mtime && Date.now() < deadline) await sleep(40);
      expect(stateMtime()).toBeGreaterThan(mtime);
    };
    const waitReadyFile = async () => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        try {
          if (readFileSync(readyFile, "utf8").trim() === "WS-0001") return;
        } catch {
          /* not written yet */
        }
        await sleep(40);
      }
      throw new Error("the child did not reach the claim gate");
    };
    const runOnce = async (mode: "cap" | "real", startCount: number, fillCap: boolean) => {
      rmSync(gate, { force: true });
      rmSync(readyFile, { force: true });
      writeFileSync(modeFile, mode);
      d.tick();
      await untilEvent("dispatch_start", startCount);
      await waitReadyFile();
      const filler = fillCap ? await ops.hello(`manual-filler-${startCount}`) : undefined;
      if (filler) await ops.claim("WS-0002", filler.session);
      const writtenBefore = stateMtime();
      writeFileSync(gate, "go");
      await waitIdle(d);
      await waitStateWriteAfter(writtenBefore);
      if (filler) {
        await ops.release("WS-0002", filler.session);
        sessions.disconnect(filler.session.id);
      }
    };

    try {
      await runOnce("real", 1, false);
      const firstFailure = await waitFailures("WS-0001", 1);
      expect(firstFailure?.item_failures?.["WS-0001"]).toBe(1);
      expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeUndefined();
      await ops.note("WS-0001", "human", "still open");

      await runOnce("cap", 2, true);
      await runOnce("cap", 3, true);
      expect(readDispatchState()?.item_failures?.["WS-0001"]).toBe(1);
      expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeUndefined();

      await runOnce("real", 4, false);
      const deadline = Date.now() + 8000;
      while (!ops.index.get("WS-0001")!.meta.dispatch_blocked && Date.now() < deadline) {
        await sleep(40);
      }
      const blocked = ops.index.get("WS-0001")!.meta.dispatch_blocked;
      expect(blocked?.reason).toContain("two failed dispatch runs");
      expect(blocked?.reason).toContain("no submission");
      expect(events.filter((e) => e.kind === "dispatch_fail")).toHaveLength(0);
      const logSec =
        ops.index.get("WS-0001")!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
      expect(logSec.match(/\bclaimed\b/g) ?? []).toHaveLength(2);
      expect(logSec.match(/\breleased\b/g) ?? []).toHaveLength(2);
    } finally {
      d.stopAll();
      await handle.close();
      rmSync(serverHome, { recursive: true, force: true });
    }
  });

  it("runs that end in_review, waiting or via handoff do not count as failed", async () => {
    const gate = newGate();
    gate.close();
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "${gate.cmd}" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);

    // submit → in_review
    d.tick();
    await untilEvent("dispatch_start", 1);
    const submitter = await ops.hello("coder");
    await ops.claim("WS-0001", submitter.session);
    await ops.submit("WS-0001", submitter.session, { summary: "work done" });
    gate.open();
    await waitIdle(d);

    // ask → waiting
    gate.close();
    d.tick();
    await untilEvent("dispatch_start", 2);
    const asker = await ops.hello("coder");
    await ops.claim("WS-0002", asker.session);
    await ops.ask("WS-0002", asker.session, "which port?");
    gate.open();
    await waitIdle(d);

    // handoff → back to ready, but meta.attempts grew — not a dispatch failure
    gate.close();
    d.tick();
    await untilEvent("dispatch_start", 3);
    const quitter = await ops.hello("coder");
    await ops.claim("WS-0003", quitter.session);
    await ops.handoff("WS-0003", quitter.session, {
      problem: "cannot build here",
      tried: "npm run build",
    });
    sessions.disconnect(quitter.session.id);
    gate.open();
    await waitIdle(d);

    expect(ops.index.get("WS-0001")!.meta.status).toBe("in_review");
    expect(ops.index.get("WS-0002")!.meta.status).toBe("waiting");
    const handedOff = ops.index.get("WS-0003")!;
    expect(handedOff.meta.status).toBe("ready");
    expect(handedOff.meta.attempts).toBe(1);

    // none of the three runs grew the per-item failure count
    const deadline = Date.now() + 8000;
    let saved: ReturnType<typeof readDispatchState> | undefined;
    while (Date.now() < deadline) {
      try {
        saved = readDispatchState();
      } catch {
        saved = undefined;
      }
      if (saved) break;
      await sleep(40);
    }
    expect(saved?.item_failures?.["WS-0001"]).toBeUndefined();
    expect(saved?.item_failures?.["WS-0002"]).toBeUndefined();
    expect(saved?.item_failures?.["WS-0003"]).toBeUndefined();
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeUndefined();
    expect(ops.index.get("WS-0002")!.meta.dispatch_blocked).toBeUndefined();
    expect(ops.index.get("WS-0003")!.meta.dispatch_blocked).toBeUndefined();
  });
});

describe("forced correction levers (TE-0209)", () => {
  it("pause stops new starts and names the reason in why_idle; resume restarts them", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.pause("maintenance");
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    expect(d.status().why_idle).toBe("paused: maintenance");
    expect(d.status().paused).toBe("maintenance");
    expect(events.some((e) => e.kind === "dispatch_pause")).toBe(true);
    // resume ticks — the ready item starts
    d.unpause();
    await untilEvent("dispatch_start", 1);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    expect(d.status().paused).toBeNull();
  });

  it("pause --kill stops the running child", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(d.status().running).toHaveLength(1);
    d.pause("emergency", true);
    expect(d.status().running).toHaveLength(0);
    expect(d.status().why_idle).toBe("paused: emergency");
  });

  it("a blocked item is never started until the unblock lever clears it", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    await d.blockItem("WS-0001", "env broken");
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked?.reason).toBe("env broken");
    const logBody =
      ops.index.get("WS-0001")!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logBody).toContain("blocked dispatch: env broken");
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    expect(d.status().matched.find((c) => c.id === "WS-0001")?.blocked).toBe(true);
    await d.unblockItem("WS-0001");
    expect(ops.index.get("WS-0001")!.meta.dispatch_blocked).toBeUndefined();
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(events.find((e) => e.kind === "dispatch_start")!.data).toMatchObject({ id: "WS-0001" });
  });

  it("reset lets dispatch retry an item it had marked tried", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "exit 0" }\n`,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    d.tick();
    // a clean exit with no status change marks the item tried at this version
    const deadline = Date.now() + 8000;
    while (d.status().running.length > 0 && Date.now() < deadline) await sleep(40);
    await untilEvent("dispatch_start", 1);
    // tried: a plain tick starts nothing
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    // reset clears the tried marker — the next tick starts it again and the
    // item Log records the lever
    await d.resetItem("WS-0001");
    const logBody =
      ops.index.get("WS-0001")!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logBody).toContain("reset dispatch state");
    d.tick();
    await untilEvent("dispatch_start", 2);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(2);
  });
});

describe("per-item push lever (TE-0236)", () => {
  it("a pushed item starts past a non-matching filter and its claim clears the flag", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 1\n  filter: "SE-01xx"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    // the filter names another prefix — a plain tick starts nothing
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    // push queues it — status lists it and the next tick starts it
    await d.pushItem("WS-0001");
    expect(ops.index.get("WS-0001")!.meta.dispatch_push?.by).toBe("human");
    expect(d.status().pushed).toEqual(["WS-0001"]);
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(events.filter((e) => e.kind === "dispatch_start")[0].data).toMatchObject({
      id: "WS-0001",
      mode: "work",
    });
    // the claim the spawned coder would make consumes the one-shot flag
    const it = ops.index.get("WS-0001")!;
    await ops.store.perform(
      "WS-0001",
      it.meta.version,
      { kind: "agent", session: "agent-x@test#aa0", machine: "test" },
      {
        type: "claim",
        claim: {
          item: "WS-0001",
          holder: "agent-x@test#aa0",
          actor: "agent",
          machine: "test",
          targets: [],
          claimed_at: new Date().toISOString(),
          last_seen: new Date().toISOString(),
        },
      },
    );
    expect(ops.index.get("WS-0001")!.meta.dispatch_push).toBeUndefined();
    // no re-fire after the attempt: a later tick starts nothing again
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    expect(d.status().pushed).toEqual([]);
    d.stopAll();
  });

  it("push wins over a -id exclusion and unpush puts the item back under the filter", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 1\n  filter: "-WS-0001"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    await d.pushItem("WS-0001");
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(events.filter((e) => e.kind === "dispatch_start")[0].data).toMatchObject({
      id: "WS-0001",
      mode: "work",
    });
    d.stopAll();

    // a second pushed item: unpush clears the flag and nothing starts
    const wsr2 = await makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 1\n  filter: "-WS-0001"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const ops2 = new WorkspaceOps(wsr2, sessions, undefined, home);
    const d2 = dispatcher(wsr2);
    events.length = 0;
    await d2.pushItem("WS-0001");
    expect(ops2.index.get("WS-0001")!.meta.dispatch_push).toBeDefined();
    await d2.unpushItem("WS-0001");
    expect(ops2.index.get("WS-0001")!.meta.dispatch_push).toBeUndefined();
    expect(d2.status().pushed).toEqual([]);
    d2.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    const logBody =
      ops2.index.get("WS-0001")!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logBody).toContain("pushed to dispatch");
    expect(logBody).toContain("unpushed from dispatch");
    d2.stopAll();
  });

  it("push does not admit a blocked item — the admission gates still refuse it", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    await d.blockItem("WS-0001", "env broken");
    await d.pushItem("WS-0001");
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    const matched = d.status().matched.find((c) => c.id === "WS-0001");
    expect(matched?.admission?.ok).toBe(false);
    expect(matched?.admission?.reasons.join(" ")).toContain("dispatch_blocked");
    d.stopAll();
  });
});

describe("push --now: one deliberate run over the cap (TE-0484)", () => {
  const fullCapWs = () =>
    makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 1\n  filter: "*"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
      ],
    );

  it("a --now push starts on the next tick past a full cap, counts toward online_issues, and marks the run", async () => {
    const wsr = await fullCapWs();
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(events.filter((e) => e.kind === "dispatch_start")[0].data.id).toBe("WS-0001");

    // a plain push still waits for a free slot
    await d.pushItem("WS-0002");
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);

    // --now starts it anyway — one run over the cap
    await d.pushItem("WS-0003", { now: true });
    d.tick();
    await untilEvent("dispatch_start", 2);
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts[1].data).toMatchObject({ id: "WS-0003", mode: "work" });

    const st = d.status();
    // the over-cap run counts like any other — no new pick until below cap
    expect(st.online_issues).toBe(2);
    expect(st.cap_over).toBe(true);
    const nowRun = st.running.find((r) => r.id === "WS-0003");
    expect(nowRun?.now).toBe(true);
    expect(st.running.find((r) => r.id === "WS-0001")?.now).toBeUndefined();
    // the flag is one-shot — spent at start
    expect(st.push_now).toEqual([]);

    // and no third pick starts while the count stays over the cap
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(2);
    d.stopAll();
  });

  it("the claim guard admits the --now run's claim at the cap and still refuses other dispatch claims", async () => {
    const wsr = await fullCapWs();
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);

    // fill the claim cap with a live manual claim — max_issues is 1
    const holder = sessions.hello("manual-holder");
    await ops.claim("WS-0001", holder);

    await d.pushItem("WS-0002", { now: true });
    d.tick();
    await untilEvent("dispatch_start", 2);
    expect(events.filter((e) => e.kind === "dispatch_start")[1].data.id).toBe("WS-0002");

    // the --now item's own claim is the deliberate overrun — admitted
    const nowSession = sessions.hello("sleep");
    sessions.markDispatchMinted(nowSession.id);
    await expect(ops.claim("WS-0002", nowSession)).resolves.toBeDefined();

    // every other dispatch-minted claim is still refused at the cap
    const other = sessions.hello("sleep");
    sessions.markDispatchMinted(other.id);
    await expect(ops.claim("WS-0003", other)).rejects.toThrow(/dispatch cap|CLAIM_REFUSED/);
    d.stopAll();
  });

  it("--now refuses a dispatch_blocked item with the reason instead of starting", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 1\n  filter: "*"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    await d.blockItem("WS-0002", "env broken");
    await expect(d.pushItem("WS-0002", { now: true })).rejects.toThrow(
      /cannot start now.*dispatch_blocked/,
    );
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    d.stopAll();
  });
});

describe("push to a one-shot review pick (TE-0277)", () => {
  // an in_review item keeps its submitter's claim on this machine — the
  // review pick needs it to count the item as ours
  const inReview = () => {
    const ws = makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 2\n  filter: "SE-01xx:inreview"\n  agents:\n    - { role: reviewer, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "in_review" }],
    );
    return ws;
  };
  const submitterClaim = (ops: WorkspaceOps) =>
    ops.index.setClaim({
      item: "WS-0001",
      holder: "author@test#aa0",
      machine: "test",
      claimed_at: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      targets: [],
    });

  it("a pushed unreviewed in_review item starts a review past the filter, and the spawn clears the flag", async () => {
    const wsr = await inReview();
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    submitterClaim(ops);
    const d = dispatcher(wsr);
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    await d.pushItem("WS-0001");
    expect(ops.index.get("WS-0001")!.meta.dispatch_push).toBeDefined();
    expect(d.status().pushed).toEqual(["WS-0001"]);
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(events.filter((e) => e.kind === "dispatch_start")[0].data).toMatchObject({
      id: "WS-0001",
      mode: "review",
      role: "reviewer",
    });
    // the spawned review session consumes the one-shot flag itself —
    // a reviewer never claims
    for (let i = 0; i < 50 && ops.index.get("WS-0001")!.meta.dispatch_push; i++) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0001")!.meta.dispatch_push).toBeUndefined();
    d.stopAll();
  });

  it("push on an already-reviewed in_review item is refused", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  max_issues: 2\n  filter: "*"\n  agents:\n    - { role: reviewer, command: "sleep 30" }\n`,
      [
        {
          id: "WS-0001",
          status: "in_review",
          aiReview: { verdict: "ok", summary: "all good" },
        },
      ],
    );
    const d = dispatcher(wsr);
    await expect(d.pushItem("WS-0001")).rejects.toThrow(/already reviewed/);
    d.stopAll();
  });

  it("a failed review spawn keeps the flag", async () => {
    const wsr = await inReview();
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    submitterClaim(ops);
    const d = dispatcher(wsr);
    // a dead base URL fails the session hello — the spawn never happens
    d.setBaseUrl("http://127.0.0.1:1");
    await d.pushItem("WS-0001");
    d.tick();
    await untilEvent("dispatch_fail", 1);
    expect(events.some((e) => e.kind === "dispatch_fail" && e.data.id === "WS-0001")).toBe(true);
    expect(ops.index.get("WS-0001")!.meta.dispatch_push).toBeDefined();
    d.stopAll();
  });
});

describe("per-item stop lever (TE-0230)", () => {
  it("stop kills one running child and marks the item tried so a tick does not restart it", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(d.status().running).toHaveLength(1);
    const stoppedId = d.status().running[0].id;
    await d.stopItem(stoppedId);
    expect(d.status().running).toHaveLength(0);
    expect(events.some((e) => e.kind === "dispatch_stop" && e.data.id === stoppedId)).toBe(true);
    // the tried marker keeps the stopped item down — the other ready item runs
    d.tick();
    await untilEvent("dispatch_start", 2);
    const second = events.filter((e) => e.kind === "dispatch_start")[1];
    expect(second.data.id).not.toBe(stoppedId);
    // a human stop is no failed run — the item is not dispatch_blocked
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    expect(ops.index.get(stoppedId)!.meta.dispatch_blocked).toBeUndefined();
    // stopping an idle item names the missing child
    await expect(d.stopItem("WS-9999")).rejects.toThrow(/no running dispatch/);
    d.stopAll();
  });

  it("stop --release frees the item's claim and leaves it ready, then tried keeps it down", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    // a running child holds the item's claim in real life — make that true here
    const it = ops.index.get("WS-0001")!;
    await ops.store.perform(
      "WS-0001",
      it.meta.version,
      { kind: "agent", session: "agent-x@test#aa0", machine: "test" },
      {
        type: "claim",
        claim: {
          item: "WS-0001",
          holder: "agent-x@test#aa0",
          actor: "agent",
          machine: "test",
          targets: [],
          claimed_at: new Date().toISOString(),
          last_seen: new Date().toISOString(),
        },
      },
    );
    expect(ops.index.get("WS-0001")!.meta.status).toBe("in_progress");
    await d.stopItem("WS-0001", true);
    const after = ops.index.get("WS-0001")!;
    expect(after.claim).toBeUndefined();
    expect(after.meta.status).toBe("ready");
    const logBody =
      after.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logBody).toContain("released");
    // tried at the post-release version — a tick does not restart it
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    d.stopAll();
  });

  it("stop one of two running items, keeps its WIP on the te branch and can block it", async () => {
    const codeRepo = initGitRepo(join(home, `code-${Math.random().toString(36).slice(2, 7)}`));
    const wsr = await makeWs(
      `  code: { kind: git, path: ${codeRepo}, base: main }\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready", targets: ["@code"] },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(String(events.find((e) => e.kind === "dispatch_start")?.data.id)).toBe("WS-0001");

    expect(ops.index.get("WS-0001")!.meta.targets).toEqual(["@code"]);
    expect(wsr.ws.resources.has("code")).toBe(true);
    // the first child's claim frees pendingClaim so the second item can start
    const agentA = await ops.hello("agent-a");
    const claimA = await ops.claim("WS-0001", agentA.session);
    const wtA = claimA.claim.paths?.code;
    expect(wtA).toBeTruthy();
    writeFileSync(join(wtA as string, "wip.txt"), "keep me\n");

    d.tick();
    await untilEvent("dispatch_start", 2);
    const running = d.status().running;
    expect(running.map((r) => r.id).sort()).toEqual(["WS-0001", "WS-0002"]);
    const pidA = running.find((r) => r.id === "WS-0001")!.pid;
    const pidB = running.find((r) => r.id === "WS-0002")!.pid;

    await d.stopItem("WS-0001", false, "needs human");
    const waitDead = async (pid: number) => {
      const deadline = Date.now() + 4000;
      while (pidAlive(pid) && Date.now() < deadline) await sleep(20);
      expect(pidAlive(pid)).toBe(false);
    };
    await waitDead(pidA);
    expect(pidAlive(pidB)).toBe(true);
    expect(d.status().running.map((r) => r.id)).toEqual(["WS-0002"]);

    const afterA = ops.index.get("WS-0001")!;
    expect(afterA.claim).toBeDefined();
    expect(afterA.meta.status).toBe("in_progress");
    expect(afterA.meta.dispatch_blocked?.reason).toBe("needs human");
    expect(events.some((e) => e.kind === "dispatch_stop" && e.data.id === "WS-0001" && e.data.block === "needs human")).toBe(true);

    const branch = gitOut(wtA as string, ["branch", "--show-current"]);
    expect(branch).toMatch(/^te\/WS-0001-/);
    expect(gitOut(wtA as string, ["status", "--porcelain"])).toBe("");
    expect(gitOut(wtA as string, ["log", "-1", "--format=%s"])).toBe("wip: uncommitted work on WS-0001");
    expect(readFileSync(join(wtA as string, "wip.txt"), "utf8")).toBe("keep me\n");
    d.stopAll();
  });

  it("stop --release frees the claim after the WIP commit and leaves the item ready", async () => {
    const codeRepo = initGitRepo(join(home, `code-${Math.random().toString(36).slice(2, 7)}`));
    const wsr = await makeWs(
      `  code: { kind: git, path: ${codeRepo}, base: main }\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "ready", targets: ["@code"] }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    const agent = await ops.hello("agent-release");
    const claim = await ops.claim("WS-0001", agent.session);
    const wt = claim.claim.paths?.code;
    expect(wt).toBeTruthy();
    writeFileSync(join(wt as string, "wip.txt"), "keep me too\n");

    await d.stopItem("WS-0001", true);
    const after = ops.index.get("WS-0001")!;
    expect(after.claim).toBeUndefined();
    expect(after.meta.status).toBe("ready");
    expect(after.meta.dispatch_blocked).toBeUndefined();
    expect(existsSync(wt as string)).toBe(false);

    const branches = gitOut(codeRepo, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads/te/WS-0001-*",
    ])
      .split("\n")
      .filter(Boolean);
    expect(branches).toHaveLength(1);
    expect(gitOut(codeRepo, ["log", "-1", "--format=%s", branches[0]])).toBe(
      "wip: uncommitted work on WS-0001",
    );
    expect(gitOut(codeRepo, ["show", `${branches[0]}:wip.txt`])).toBe("keep me too");
    d.stopAll();
  });
});

describe("forced lever CLI (TE-0209)", () => {
  it("te dispatch pause/resume/block/unblock/reset print clear confirmations", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerApiRoutes } = await import("../api/api.js");
    const { EventBus } = await import("../api/events.js");
    const { dispatchCmd } = await import("../../cli/commands/dispatch.js");

    const cliHome = mkdtempSync(join(tmpdir(), "te-dispatch-cli-"));
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    const ctx = {
      home: cliHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map([["ws", d]]),
    };
    const handle = await startDaemon({
      home: cliHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerApiRoutes(app, ctx);
      },
    });
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await dispatchCmd(["pause", "maintenance"], cliHome)).toBe(0);
      expect(chunks.join("")).toContain("dispatch paused: maintenance");
      chunks.length = 0;
      expect(await dispatchCmd(["block", "WS-0001", "env", "broken"], cliHome)).toBe(0);
      expect(chunks.join("")).toContain("WS-0001 blocked from dispatch: env broken");
      chunks.length = 0;
      expect(await dispatchCmd(["unblock", "WS-0001"], cliHome)).toBe(0);
      expect(chunks.join("")).toContain("WS-0001 unblocked");
      chunks.length = 0;
      expect(await dispatchCmd(["reset", "WS-0001"], cliHome)).toBe(0);
      expect(chunks.join("")).toContain("WS-0001 dispatch memory cleared");
      chunks.length = 0;
      expect(await dispatchCmd(["push", "WS-0001"], cliHome)).toBe(0);
      expect(chunks.join("")).toContain("WS-0001 pushed to dispatch");
      chunks.length = 0;
      expect(await dispatchCmd(["unpush", "WS-0001"], cliHome)).toBe(0);
      expect(chunks.join("")).toContain("WS-0001 unpushed");
      chunks.length = 0;
      expect(await dispatchCmd(["resume"], cliHome)).toBe(0);
      expect(chunks.join("")).toContain("dispatch resumed");
      // status names the pause
      expect(await dispatchCmd(["pause"], cliHome)).toBe(0);
      chunks.length = 0;
      expect(await dispatchCmd(["status"], cliHome)).toBe(0);
      expect(chunks.join("")).toContain("paused");
    } finally {
      process.stdout.write = origWrite;
      d.stopAll();
      await handle.close();
      rmSync(cliHome, { recursive: true, force: true });
    }
  });

  it("te dispatch stop on an item with no running agent exits 1 and names the item", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerApiRoutes } = await import("../api/api.js");
    const { EventBus } = await import("../api/events.js");
    const { dispatchCmd } = await import("../../cli/commands/dispatch.js");

    const cliHome = mkdtempSync(join(tmpdir(), "te-dispatch-stop-"));
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    const ctx = {
      home: cliHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map([["ws", d]]),
    };
    const handle = await startDaemon({
      home: cliHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerApiRoutes(app, ctx);
      },
    });
    const errChunks: string[] = [];
    const origErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      errChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await dispatchCmd(["stop", "WS-0001"], cliHome)).toBe(1);
    } finally {
      process.stderr.write = origErr;
      d.stopAll();
      await handle.close();
      rmSync(cliHome, { recursive: true, force: true });
    }
    expect(errChunks.join("")).toContain("WS-0001");
    expect(errChunks.join("")).toContain("no running dispatch");
  });
});

describe("a dispatch-minted session carries the spawned child's pid (TE-0218)", () => {
  it("the session opened for a spawned child gets child.pid attached once it exists", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerApiRoutes } = await import("../api/api.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");

    const srvHome = mkdtempSync(join(tmpdir(), "te-dispatch-pid-"));
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    const ctx = {
      home: srvHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map([["ws", d]]),
    };
    const handle = await startDaemon({
      home: srvHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerApiRoutes(app, ctx);
        registerAgentRoutes(app, ctx);
      },
    });
    try {
      d.setBaseUrl(`http://127.0.0.1:${handle.port}`);
      d.tick();
      await untilEvent("dispatch_start", 1);
      const running = d.status().running;
      expect(running).toHaveLength(1);
      const minted = sessions.list().find((s) => s.label === "WS-0001");
      expect(minted).toBeDefined();
      expect(minted!.pid).toBe(running[0].pid);
      // and the pid probe, not the 2h idle limit, keeps it live
      minted!.last_seen = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
      expect(sessions.isLive(minted!.id)).toBe(true);
    } finally {
      d.stopAll();
      await handle.close();
      rmSync(srvHome, { recursive: true, force: true });
    }
  });

  it("a running entry carries session_id when the dispatcher knows the run's session (TE-0003)", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerApiRoutes } = await import("../api/api.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");

    const srvHome = mkdtempSync(join(tmpdir(), "te-dispatch-sid-"));
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    const ctx = {
      home: srvHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map([["ws", d]]),
    };
    const handle = await startDaemon({
      home: srvHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerApiRoutes(app, ctx);
        registerAgentRoutes(app, ctx);
      },
    });
    try {
      d.setBaseUrl(`http://127.0.0.1:${handle.port}`);
      d.tick();
      await untilEvent("dispatch_start", 1);
      const running = d.status().running;
      expect(running).toHaveLength(1);
      const minted = sessions.list().find((s) => s.label === "WS-0001");
      expect(minted).toBeDefined();
      expect(running[0].session_id).toBe(minted!.id);
    } finally {
      d.stopAll();
      await handle.close();
      rmSync(srvHome, { recursive: true, force: true });
    }
  });
});

describe("a dispatch-opened session carries the command model", () => {
  const helloBodyFor = async (command: string): Promise<Record<string, unknown>> => {
    const { createServer } = await import("node:http");
    let body: Record<string, unknown> | undefined;
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/agent/hello") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk) => chunks.push(chunk as Buffer));
        req.on("end", () => {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("token tok-dispatch\nsession s-dispatch\n");
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/agent/bye") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "${command}" }\n`,
    );
    const d = dispatcher(wsr);
    try {
      d.setBaseUrl(`http://127.0.0.1:${port}`);
      d.tick();
      await untilEvent("dispatch_start", 1);
      expect(body).toBeDefined();
      return body!;
    } finally {
      d.stopAll();
      server.close();
    }
  };

  it("passes the command's --model in the hello body", async () => {
    const body = await helloBodyFor("sleep 30 # --model dispatch-model");
    expect(body).toMatchObject({
      agent: "sleep",
      role: "coder",
      label: "WS-0001",
      dispatch: true,
      model: "dispatch-model",
    });
  });

  it("leaves the model field out when the command declares none", async () => {
    const body = await helloBodyFor("sleep 30");
    expect(body).toMatchObject({
      agent: "sleep",
      role: "coder",
      label: "WS-0001",
      dispatch: true,
    });
    expect(body).not.toHaveProperty("model");
  });
});

describe("te discover: reattach orphaned agent processes (TE-0219)", () => {
  // real spawned children carry a ZZ-xxxx marker unique to each test and
  // this run (zz stamps process.pid): a real /proc scan sees every marked
  // process on the machine (agent sessions mark whole trees; a parallel
  // run of this file sweeps its own markers), and a foreign marked proc
  // would pollute the assertions
  const markedChild = async (env: Record<string, string>) => {
    const c = spawn("bash", ["-c", "sleep 30"], { env: { ...process.env, ...env } });
    await waitProcArgv(c.pid!);
    return c;
  };

  it("scanProcesses finds a spawned child's TE_* markers in /proc", { timeout: 120_000 }, async () => {
    const child = await markedChild({
      TE_ITEM: zz("0101"),
      TE_MODE: "work",
      TE_ROLE: "coder",
      TE_SESSION: "tok-scan",
    });
    try {
      const found = scanProcesses("/proc").find((p) => p.pid === child.pid);
      expect(found).toMatchObject({
        item: zz("0101"),
        mode: "work",
        role: "coder",
        token: "tok-scan",
      });
      expect(found!.ppid).toBe(process.pid);
      expect(found!.started_at).toBeTruthy();
    } finally {
      child.kill();
    }
  });

  it("an orphan gets a live pid session, the dead claim, its rebound token and a children entry that reaps on exit", { timeout: 120_000 }, async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: zz("0102"), status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    // the orphan's old session once claimed the item, then vanished
    const gone = await ops.hello("devin");
    await ops.claim(zz("0102"), gone.session);
    sessions.disconnect(gone.session.id);

    const child = await markedChild({
      TE_ITEM: zz("0102"),
      TE_MODE: "work",
      TE_ROLE: "coder",
      TE_SESSION: "tok-orphan",
    });
    const rebound: Array<{ token: string; session: string }> = [];
    const d = dispatcher(wsr);
    try {
      const report = await d.discoverOrphans({
        rebind: (token, session) => rebound.push({ token, session: session.id }),
        scan: () => [
          {
            pid: child.pid!,
            ppid: process.pid,
            started_at: new Date().toISOString(),
            item: zz("0102"),
            mode: "work",
            role: "coder",
            token: "tok-orphan",
          },
        ],
      });
      expect(report.reattached).toEqual([
        {
          pid: child.pid,
          id: zz("0102"),
          session: expect.any(String),
          claim: "adopted",
          token: true,
        },
      ]);
      const sessionId = report.reattached[0].session;
      // the minted session carries the process pid — the pid probe rules it
      expect(sessions.get(sessionId)?.pid).toBe(child.pid);
      expect(sessions.isLive(sessionId)).toBe(true);
      // the item's dead claim is adopted — holder is the new session
      expect(ops.index.get(zz("0102"))!.claim!.holder).toBe(sessionId);
      // the recovered token is re-bound to that session
      expect(rebound).toEqual([{ token: "tok-orphan", session: sessionId }]);
      // and the pid counts in online_issues and the running list
      expect(d.status().online_issues).toBe(1);
      expect(d.status().running).toEqual([
        {
          id: zz("0102"),
          mode: "work",
          role: "coder",
          pid: child.pid,
          started_at: expect.any(String),
          has_log: expect.any(Boolean),
          last_line: expect.any(String),
          last_life_sign_at: expect.any(String),
          last_life_sign_age_ms: expect.any(Number),
          possibly_stuck: false,
          session_id: sessionId,
        },
      ]);
      expect(events.some((e) => e.kind === "dispatch_discover")).toBe(true);

      // when the process exits the entry is reaped and the session ends
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
      expect(d.status().running).toEqual([]);
      expect(d.status().online_issues).toBe(0);
      expect(events.some((e) => e.kind === "dispatch_reaped")).toBe(true);
      expect(sessions.isLive(sessionId)).toBe(false);
    } finally {
      child.kill();
    }
  });

  it("lists unmarked, descendant, dead-pid, unknown-item, live-claim and already-running processes as skipped", { timeout: 120_000 }, async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: zz("0103"), status: "ready" },
        { id: zz("0104"), status: "ready" },
        { id: zz("0105"), status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const live = sessions.hello("devin");
    await ops.claim(zz("0103"), live); // a live claim — the proc must not take it

    const plain = spawn("bash", ["-c", "sleep 30"]);
    const rootA = await markedChild({ TE_ITEM: zz("0103"), TE_SESSION: "tok-a" });
    const rootB = await markedChild({ TE_ITEM: zz("0104"), TE_SESSION: "tok-b" });
    const twin = await markedChild({ TE_ITEM: zz("0104"), TE_SESSION: "tok-b2" });
    const other = await markedChild({ TE_ITEM: zz("0199") });
    const deadPid = 4_194_303; // past the usual pid_max — never alive
    const d = dispatcher(wsr);
    try {
      const report = await d.discoverOrphans({
        scan: () => [
          { pid: plain.pid!, ppid: process.pid, started_at: "" },
          { pid: rootA.pid!, ppid: process.pid, started_at: "", item: zz("0103"), token: "tok-a" },
          // a descendant: its parent carries the same TE_ITEM
          { pid: 4_194_302, ppid: rootA.pid!, started_at: "", item: zz("0103"), token: "tok-a" },
          { pid: rootB.pid!, ppid: process.pid, started_at: "", item: zz("0104"), token: "tok-b" },
          { pid: twin.pid!, ppid: process.pid, started_at: "", item: zz("0104"), token: "tok-b2" },
          { pid: deadPid, ppid: process.pid, started_at: "", item: zz("0105") },
          { pid: other.pid!, ppid: process.pid, started_at: "", item: zz("0199") },
        ],
      });
      const reason = (pid?: number) =>
        report.skipped.find((s) => s.pid === pid)?.reason;
      expect(reason(plain.pid)).toBe("no_marker");
      expect(reason(4_194_302)).toBe("child_process");
      expect(reason(rootA.pid)).toBe("claim_live");
      expect(reason(deadPid)).toBe("exited");
      expect(reason(other.pid)).toBe("unknown_item");
      // zz("0104") has no claim — the first root reattaches, the second is a duplicate
      expect(report.reattached.map((r) => r.id)).toEqual([zz("0104")]);
      expect(report.reattached[0].claim).toBe("none");
      expect(report.reattached[0].token).toBe(true);
      expect(reason(twin.pid)).toBe("already_running");
      const minted = report.reattached[0].session;
      expect(minted.startsWith("discovered@test#")).toBe(true);
      expect(sessions.isDispatchMinted(minted)).toBe(true);
      expect(ops.index.get(zz("0104"))!.claim ?? null).toBeNull();
      expect(ops.index.get(zz("0103"))!.claim!.holder).toBe(live.id);
    } finally {
      for (const c of [plain, rootA, rootB, twin, other]) c.kill();
    }
  });

  it("a review-mode orphan gets the -review name, does not adopt the claim, and the daemon's own pid is skipped", { timeout: 120_000 }, async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: zz("0106"), status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const gone = await ops.hello("devin");
    await ops.claim(zz("0106"), gone.session);
    sessions.disconnect(gone.session.id);

    const rev = await markedChild({
      TE_ITEM: zz("0106"),
      TE_MODE: "review",
      TE_ROLE: "reviewer",
    });
    const d = dispatcher(wsr);
    try {
      const report = await d.discoverOrphans({
        scan: () => [
          { pid: process.pid, ppid: 1, started_at: "", item: zz("0106"), mode: "work" },
          { pid: rev.pid!, ppid: 1, started_at: "", item: zz("0106"), mode: "review", role: "reviewer" },
        ],
      });
      expect(report.skipped.find((s) => s.pid === process.pid)?.reason).toBe("daemon_self");
      expect(report.reattached).toHaveLength(1);
      const r = report.reattached[0];
      expect(r.claim).toBe("none");
      expect(r.session.startsWith("devin-review@test#")).toBe(true);
      // the submitter's claim is untouched, so the review is not a self-review
      expect(ops.index.get(zz("0106"))!.claim!.holder).toBe(gone.session.id);
    } finally {
      rev.kill();
    }
  });
});

describe("discover trusts only real agent processes, stop kills the marked tree (TE-0238)", () => {
  const markedHelper = async (env: Record<string, string>, cmd = "sleep 30") => {
    const c = spawn("bash", ["-c", cmd], { env: { ...process.env, ...env } });
    await waitProcArgv(c.pid!, basename(cmd.split(" ")[0]));
    return c;
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const markedPids = (id: string) =>
    scanProcesses()
      .filter((p) => p.item === id)
      .map((p) => p.pid);
  const waitUntil = async (cond: () => boolean, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (!cond() && Date.now() < deadline) await sleep(40);
  };

  it("a marked root whose argv names no configured agent is skipped as not_an_agent", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "devin -p" }\n    - { role: reviewer, command: "claude -p --model sonnet" }\n`,
      [{ id: zz("0201"), status: "ready" }],
    );
    // the GL-0218 case: a reparented dev server that inherited the marker
    const helper = await markedHelper({
      TE_ITEM: zz("0201"),
      TE_MODE: "work",
      TE_ROLE: "coder",
      TE_SESSION: "tok-dev",
    });
    const d = dispatcher(wsr);
    try {
      const report = await d.discoverOrphans({
        scan: () => [
          {
            pid: helper.pid!,
            ppid: 1,
            started_at: "",
            item: zz("0201"),
            mode: "work",
            role: "coder",
            token: "tok-dev",
            cmdline: "node /opt/site/node_modules/react-scripts/scripts/start.js",
          },
        ],
      });
      expect(report.skipped.find((s) => s.pid === helper.pid)?.reason).toBe("not_an_agent");
      expect(report.reattached).toHaveLength(0);
      // no session is minted and no children entry is created for it
      expect(sessions.list().filter((s) => s.label === zz("0201"))).toHaveLength(0);
      expect(d.status().running).toHaveLength(0);
      expect(events.some((e) => e.kind === "dispatch_discover")).toBe(false);
    } finally {
      helper.kill();
    }
  });

  it("a daemonized agent (ppid 1) whose argv names a configured command still reattaches", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "devin -p" }\n`,
      [{ id: zz("0202"), status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const gone = await ops.hello("devin");
    await ops.claim(zz("0202"), gone.session);
    sessions.disconnect(gone.session.id);

    const agent = await markedHelper({
      TE_ITEM: zz("0202"),
      TE_MODE: "work",
      TE_ROLE: "coder",
      TE_SESSION: "tok-agent",
    });
    const d = dispatcher(wsr);
    try {
      const report = await d.discoverOrphans({
        scan: () => [
          {
            pid: agent.pid!,
            ppid: 1,
            started_at: "",
            item: zz("0202"),
            mode: "work",
            role: "coder",
            token: "tok-agent",
            cmdline: "devin -p --model swe-2-high -- use the te-work skill",
          },
        ],
      });
      expect(report.reattached).toHaveLength(1);
      expect(report.reattached[0].claim).toBe("adopted");
      expect(ops.index.get(zz("0202"))!.claim!.holder).toBe(report.reattached[0].session);
    } finally {
      agent.kill();
    }
  });

  it("a scan entry without cmdline falls back to the live /proc argv", async () => {
    // the TE-0219-style fake scans carry no cmdline — the pid is real
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: zz("0203"), status: "ready" }],
    );
    const child = await markedHelper({
      TE_ITEM: zz("0203"),
      TE_MODE: "work",
      TE_ROLE: "coder",
    });
    const d = dispatcher(wsr);
    try {
      const report = await d.discoverOrphans({
        scan: () => [
          {
            pid: child.pid!,
            ppid: 1,
            started_at: "",
            item: zz("0203"),
            mode: "work",
            role: "coder",
          },
        ],
      });
      expect(report.reattached).toHaveLength(1);
    } finally {
      child.kill();
    }
  });

  it("a marked helper outliving its root is not rediscovered, and stop kills the whole marked tree", async () => {
    // the fake agent leaves a marked sleep behind when its root dies; the
    // helper's argv ("sleep 60") names no configured command ("bash").
    // The item id is unique to this test and this run (zz stamps
    // process.pid): a real /proc scan under an agent session (or a
    // parallel run) is full of foreign marked processes — TE_* env
    // propagates down every tree — and a foreign marked proc would
    // pollute every assertion here.
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "bash -c 'sleep 60 & wait'" }\n`,
      [{ id: zz("0001"), status: "ready" }],
    );
    const d = dispatcher(wsr);
    try {
      d.tick();
      await untilEvent("dispatch_start", 1);
      const rootPid = d.status().running[0].pid;
      // the helper is the marked child of the root — any other marked
      // process in /proc is a leftover from another test, not this run's
      const markedChildOf = (pid: number) =>
        scanProcesses().find((p) => p.item === zz("0001") && p.ppid === pid)?.pid;
      await waitUntil(() => markedChildOf(rootPid) !== undefined);
      const helperPid = markedChildOf(rootPid);
      expect(helperPid).toBeDefined();

      // the agent dies; the marked helper survives it — discover must not
      // mistake the helper for the agent
      try {
        process.kill(rootPid, "SIGKILL");
      } catch {
        // already gone — the helper is still orphaned
      }
      await waitUntil(() => !markedPids(zz("0001")).includes(rootPid) && !alive(rootPid));
      const report = await d.discoverOrphans();
      expect(report.skipped.find((s) => s.pid === helperPid)?.reason).toBe("not_an_agent");
      expect(report.reattached).toHaveLength(0);
      expect(alive(helperPid!)).toBe(true);

      // a fresh run, then stop — every pid carrying the run's marker dies,
      // the orphaned helper from the first run included
      await d.resetItem(zz("0001"));
      d.tick();
      await untilEvent("dispatch_start", 2);
      await waitUntil(() => markedPids(zz("0001")).length >= 3);
      await d.stopItem(zz("0001"));
      await waitUntil(() => markedPids(zz("0001")).length === 0);
      expect(markedPids(zz("0001"))).toEqual([]);
    } finally {
      for (const pid of markedPids(zz("0001"))) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  it("stop kills the run's own tree and untagged strays but spares a foreign TE_RUN on the same item (DE-0336)", async () => {
    // the TE-0383 review gap: killMarkedTree kills by run tag and no test
    // proved it. One item id, three marked procs: this dispatcher's spawned
    // child (its own TE_RUN), a foreign run's tree member (a second daemon
    // or a parallel test run sharing the item id) and an untagged stray —
    // the marker shape every proc carried before TE_RUN existed.
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: zz("0002"), status: "ready" }],
    );
    const foreign = await markedHelper({ TE_ITEM: zz("0002"), TE_RUN: "run-foreign-1" });
    // the untagged stray must carry no TE_RUN — a dispatched test run would
    // otherwise stamp its own tag in through process.env
    const strayEnv = { ...process.env, TE_ITEM: zz("0002") };
    delete strayEnv.TE_RUN;
    const stray = spawn("bash", ["-c", "sleep 30"], { env: strayEnv });
    await waitProcArgv(stray.pid!);
    const d = dispatcher(wsr);
    try {
      d.tick();
      await untilEvent("dispatch_start", 1);
      const rootPid = d.status().running[0].pid;
      // exec landed — the child's environ carries this dispatcher's tag
      await waitProcArgv(rootPid);
      expect(scanProcesses().find((p) => p.pid === rootPid)?.run).toMatch(/^run-\d+-\d+$/);
      // and the sweep sees the foreign tree member before it spares it
      expect(scanProcesses().find((p) => p.pid === foreign.pid)).toMatchObject({
        item: zz("0002"),
        run: "run-foreign-1",
      });

      await d.stopItem(zz("0002"));

      // own tag and the untagged stray die — only the foreign run survives
      await waitUntil(
        () => markedPids(zz("0002")).length === 1 && markedPids(zz("0002"))[0] === foreign.pid,
      );
      expect(markedPids(zz("0002"))).toEqual([foreign.pid]);
      expect(alive(foreign.pid!)).toBe(true);
    } finally {
      foreign.kill();
      stray.kill();
      for (const pid of markedPids(zz("0002"))) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });
});

describe("dispatch state persists across a restart (TE-0223)", () => {
  const stateFile = () => join(home, "dispatch", "ws.json");
  const readState = () =>
    JSON.parse(readFileSync(stateFile(), "utf8")) as {
      enabled: boolean;
      max_issues: number;
      filter: string;
      paused: string | null;
      fixes: Record<string, number>;
      tried_versions: Record<string, number>;
      item_failures: Record<string, number>;
      minted_ids: string[];
    };

  it("enabled, max_issues, filter and a pause survive a new Dispatcher on the same home", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.update({ enabled: true, max_issues: 3, filter: "ws-*" });
    d.pause("maintenance");
    expect(readState()).toMatchObject({
      enabled: true,
      max_issues: 3,
      filter: "ws-*",
      paused: "maintenance",
    });
    // a restarted dispatcher reloads the saved state, not the yaml defaults
    const d2 = dispatcher(wsr);
    const st = d2.status();
    expect(st.enabled).toBe(true);
    expect(st.max_issues).toBe(3);
    expect(st.filter).toBe("ws-*");
    expect(st.paused).toBe("maintenance");
    expect(st.why_idle).toBe("paused: maintenance");
    // a lifted pause persists too — the next restart resumes clean
    d2.unpause();
    expect(readState().paused).toBeNull();
  });

  it("tried markers and per-item failure counts survive; resetItem clears them on disk", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "exit 0" }\n`,
    );
    const d = dispatcher(wsr);
    d.tick();
    // a clean exit with no status change marks the item tried and counts one failure
    const deadline = Date.now() + 8000;
    let saved: ReturnType<typeof readState> | undefined;
    while (Date.now() < deadline) {
      try {
        saved = readState();
      } catch {
        saved = undefined;
      }
      if (saved?.tried_versions["WS-0001"] === 1 && saved?.item_failures["WS-0001"] === 1) break;
      await sleep(40);
    }
    expect(saved?.tried_versions["WS-0001"]).toBe(1);
    expect(saved?.item_failures["WS-0001"]).toBe(1);
    // the restarted dispatcher still knows the item was tried — no restart
    const d2 = dispatcher(wsr);
    d2.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    // reset clears the entries in memory AND on disk — a retry is allowed
    await d2.resetItem("WS-0001");
    const after = readState();
    expect(after.tried_versions["WS-0001"]).toBeUndefined();
    expect(after.item_failures["WS-0001"]).toBeUndefined();
    d2.tick();
    await untilEvent("dispatch_start", 2);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(2);
  });

  it("minted session ids and the fix counter survive a restart", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "in_progress" },
        {
          id: "WS-0002",
          status: "in_review",
          aiReview: { verdict: "issues", summary: "broken", note: "fix it" },
        },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    // WS-0001's holder died — the orphan carries its work marker
    ops.index.setClaim({
      item: "WS-0001",
      holder: "sleep@test#dead1",
      actor: "agent",
      machine: "test",
      targets: [],
      claimed_at: new Date(Date.now() - 3_600_000).toISOString(),
      last_seen: new Date(Date.now() - 3_600_000).toISOString(),
    });
    // WS-0002 sits in review under its submitter's claim on this machine
    ops.index.setClaim({
      item: "WS-0002",
      holder: "devin@test#hold1",
      actor: "agent",
      machine: "test",
      targets: [],
      claimed_at: new Date(Date.now() - 3_600_000).toISOString(),
      last_seen: new Date().toISOString(),
    });
    const d = dispatcher(wsr);
    const orphan = spawn("bash", ["-c", "sleep 30"]);
    await waitProcArgv(orphan.pid!);
    try {
      const report = await d.discoverOrphans({
        scan: () => [
          {
            pid: orphan.pid!,
            ppid: process.pid,
            started_at: "",
            item: "WS-0001",
            mode: "work",
            role: "coder",
          },
        ],
      });
      expect(report.reattached).toHaveLength(1);
      const minted = report.reattached[0].session;
      // the fix pick consumes the one fix round and starts a child
      d.tick();
      await untilEvent("dispatch_start", 1);
      const saved = readState();
      expect(saved.minted_ids).toContain(minted);
      expect(saved.fixes["WS-0002"]).toBe(1);
      // the minted session dies — its claim goes dead, adoptable by name only
      // if the restarted dispatcher still knows the minted id (resume needs it)
      sessions.disconnect(minted);
      const d2 = dispatcher(wsr);
      d2.tick();
      await untilEvent("dispatch_start", 2);
      const resume = events.find(
        (e) => e.kind === "dispatch_start" && e.data.id === "WS-0001",
      );
      expect(resume?.data.mode).toBe("resume");
      // the spent fix round refuses a second fix on WS-0002
      await sleep(150);
      expect(
        events.filter((e) => e.kind === "dispatch_start" && e.data.id === "WS-0002"),
      ).toHaveLength(1);
    } finally {
      orphan.kill();
    }
  });

  it("a missing or corrupt state file falls back to workspace.yaml defaults", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    // no file at all — the defaults apply
    const missing = dispatcher(wsr);
    expect(missing.status().enabled).toBe(true);
    expect(missing.status().max_issues).toBe(2);
    // garbage bytes and valid-but-wrong json both fall back, never throw
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(stateFile(), "{ not json");
    const d2 = dispatcher(wsr);
    expect(d2.status().enabled).toBe(true);
    expect(d2.status().max_issues).toBe(2);
    writeFileSync(stateFile(), "42");
    const d3 = dispatcher(wsr);
    expect(d3.status().enabled).toBe(true);
    expect(d3.status().paused).toBeNull();
  });
});

describe("per-item dispatch memory for gone or closed items is pruned (TE-0711)", () => {
  const stateFile = () => join(home, "dispatch", "ws.json");
  const readState = () =>
    JSON.parse(readFileSync(stateFile(), "utf8")) as {
      item_failures?: Record<string, number>;
    };

  it("a saved state with failures for an id the workspace no longer has loads without it", async () => {
    const wsr = await makeWs(`dispatch:\n  enabled: false\n`, [{ id: "WS-0001", status: "ready" }]);
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      stateFile(),
      `${JSON.stringify({
        item_failures: { "WS-0001": 2, "WS-9999": 1 },
        retry_until: { "WS-9999": 123 },
        push_now: ["WS-9999"],
      })}\n`,
    );
    const d = dispatcher(wsr);
    // the gone id's entries never reach memory — the live item's count survives the load
    const report = d.report();
    expect(report.item_failures.find((f) => f.id === "WS-9999")).toBeUndefined();
    expect(report.item_failures.find((f) => f.id === "WS-0001")?.failures).toBe(2);
    expect(d.status().push_now).toEqual([]);
  });

  it("a done item's failure count is removed at the next sweep", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      stateFile(),
      `${JSON.stringify({ item_failures: { "WS-0001": 1, "WS-0002": 2 } })}\n`,
    );
    const d = dispatcher(wsr);
    // both items live at load — both counts are kept
    expect(d.report().item_failures.find((f) => f.id === "WS-0002")?.failures).toBe(2);
    const it = ops.index.get("WS-0002")!;
    await ops.store.perform(
      "WS-0002",
      it.meta.version,
      { kind: "human", session: "human", machine: "test" },
      { type: "complete" },
    );
    expect(ops.index.get("WS-0002")!.meta.status).toBe("done");
    d.tick();
    // the map itself lost the entry — a persist writes the pruned state
    d.pause("writing state");
    const saved = readState();
    expect(saved.item_failures?.["WS-0002"]).toBeUndefined();
    expect(saved.item_failures?.["WS-0001"]).toBe(1);
    expect(d.report().item_failures.find((f) => f.id === "WS-0002")).toBeUndefined();
  });
});

describe("a swept release holds the item's next pick (TE-0423)", () => {
  it("admission refuses the released item until dispatch_retry_after passes", async () => {
    const wsr = await makeWs(
      `dispatch_retry_after: "300ms"\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.noteSwept(["WS-0001"]);
    d.tick();
    await sleep(150);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    // the board shows why the pick is held
    const matched = d.status().matched.find((c) => c.id === "WS-0001");
    expect(matched?.admission?.ok).toBe(false);
    expect(matched?.admission?.reasons.join(" ")).toContain("retry backoff");
    // past the backoff the normal pick runs
    await sleep(300);
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
  });

  it("the retry backoff survives a restart and resetItem clears it", async () => {
    const wsr = await makeWs(
      `dispatch_retry_after: "1h"\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.noteSwept(["WS-0001"]);
    // persisted — a restarted dispatcher still holds the pick
    const saved = JSON.parse(readFileSync(join(home, "dispatch", "ws.json"), "utf8"));
    expect(saved.retry_until["WS-0001"]).toBeGreaterThan(Date.now());
    const d2 = dispatcher(wsr);
    const matched = d2.status().matched.find((c) => c.id === "WS-0001");
    expect(matched?.admission?.ok).toBe(false);
    // reset clears it in memory and on disk — a pick may retry
    await d2.resetItem("WS-0001");
    const cleared = JSON.parse(readFileSync(join(home, "dispatch", "ws.json"), "utf8"));
    expect(cleared.retry_until["WS-0001"]).toBeUndefined();
    const after = d2.status().matched.find((c) => c.id === "WS-0001");
    expect(after?.admission?.ok).toBe(true);
  });

  it("isMintedSession answers from the persisted minted ids — still true after a restart", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      join(home, "dispatch", "ws.json"),
      JSON.stringify({ enabled: true, max_issues: 1, filter: "*", minted_ids: ["coder@test#aa11"] }),
    );
    const d = dispatcher(wsr);
    expect(d.isMintedSession("coder@test#aa11")).toBe(true);
    expect(d.isMintedSession("coder@test#zz99")).toBe(false);
  });
});

describe("coder and reviewer commands picked per item (TE-0225)", () => {
  it("a light item spawns the light coder and a heavy item the heavy coder", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, tier: light, command: "sleep 30 #light" }\n    - { role: coder, tier: heavy, command: "sleep 30 #heavy" }\n`,
      [
        { id: "WS-0001", status: "ready", tier: "light" },
        { id: "WS-0002", status: "ready", tier: "heavy" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    // a work pick holds pendingClaim until the spawned coder claims its
    // item — write the claim straight to the index (the same stand-in the
    // review_models test uses) so the next tick may start the next item
    const claimSpawned = () => {
      const started = events.filter((e) => e.kind === "dispatch_start").at(-1);
      ops.index.setClaim({
        item: String(started?.data.id),
        holder: sessions.hello("sleep").id,
        machine: "test",
        claimed_at: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        targets: [],
      });
    };
    d.tick();
    claimSpawned();
    d.tick();
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(2);
    expect(starts.find((s) => s.data.id === "WS-0001")?.data.command).toBe("sleep 30 #light");
    expect(starts.find((s) => s.data.id === "WS-0002")?.data.command).toBe("sleep 30 #heavy");
    expect(starts.every((s) => s.data.role === "coder")).toBe(true);
  });

  it("an untiered coder entry covers only the tiers no declared entry matches exactly", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 3\n  agents:\n    - { role: coder, command: "sleep 30 #default" }\n    - { role: coder, tier: heavy, command: "sleep 30 #heavy" }\n`,
      [
        { id: "WS-0001", status: "ready", tier: "light" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready", tier: "heavy" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    // same stand-in: pendingClaim releases once the index shows the claim
    for (let i = 0; i < 3; i++) {
      d.tick();
      const started = events.filter((e) => e.kind === "dispatch_start").at(-1);
      if (i < 2) {
        ops.index.setClaim({
          item: String(started?.data.id),
          holder: sessions.hello("sleep").id,
          machine: "test",
          claimed_at: new Date().toISOString(),
          last_seen: new Date().toISOString(),
          targets: [],
        });
      }
    }
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(3);
    // the untiered default takes the ordinary work, the declared heavy its own
    expect(starts.find((s) => s.data.id === "WS-0001")?.data.command).toBe("sleep 30 #default");
    expect(starts.find((s) => s.data.id === "WS-0002")?.data.command).toBe("sleep 30 #default");
    expect(starts.find((s) => s.data.id === "WS-0003")?.data.command).toBe("sleep 30 #heavy");
  });

  it("review_models: a standard item spawns the quick reviewer and a heavy item the deep one", async () => {
    const wsr = await makeWs(
      `review_models:\n  deep: deep-model\n  quick: quick-model\n  deep_from_tier: heavy\ndispatch:\n  enabled: true\n  max_issues: 3\n  filter: "*"\n  agents:\n    - { role: reviewer, command: "true --model quick-model" }\n    - { role: reviewer, command: "true --model deep-model" }\n`,
      [
        { id: "WS-0001", status: "in_review", tier: "standard" },
        { id: "WS-0002", status: "in_review", tier: "heavy" },
        { id: "WS-0003", status: "in_review", tier: "standard", submittedModel: "quick-model" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    for (const [index, id] of ["WS-0001", "WS-0002", "WS-0003"].entries()) {
      ops.index.setClaim({
        item: id,
        holder: `author@test#aa${index}`,
        machine: "test",
        claimed_at: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        targets: [],
      });
    }
    const d = dispatcher(wsr);
    d.tick();
    const starts = events.filter((e) => e.kind === "dispatch_start");
    expect(starts).toHaveLength(3);
    expect(starts.find((s) => s.data.id === "WS-0001")?.data.command).toBe(
      "true --model quick-model",
    );
    expect(starts.find((s) => s.data.id === "WS-0002")?.data.command).toBe(
      "true --model deep-model",
    );
    // submitted by quick-model — the same-model reviewer is refused, deep serves
    expect(starts.find((s) => s.data.id === "WS-0003")?.data.command).toBe(
      "true --model deep-model",
    );
    expect(starts.every((s) => s.data.role === "reviewer")).toBe(true);
  });
});

describe("ordered run.reviewer backups (TE-0872)", () => {
  const writeMachineReviewers = (commands: string[]) => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder: "true --model gemini-3-pro"\n  reviewer:\n${commands
        .map((command) => `    - "${command}"`)
        .join("\n")}\n`,
    );
  };
  const claimReviews = async (wsr: WorkspaceRuntime, ids: string[]) => {
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    for (const [index, id] of ids.entries()) {
      ops.index.setClaim({
        item: id,
        holder: `author@test#rv${index}`,
        machine: "test",
        claimed_at: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        targets: [],
      });
    }
  };
  const dispatchStarts = () => events.filter((entry) => entry.kind === "dispatch_start");
  const failNextRun = async (d: Dispatcher) => {
    const before = events.filter((entry) => entry.kind === "dispatch_fail").length;
    d.tick();
    await untilEvent("dispatch_fail", before + 1);
    expect(events.filter((entry) => entry.kind === "dispatch_fail").length).toBeGreaterThanOrEqual(before + 1);
  };

  it("uses the first reviewer entry the family rule permits for the item", async () => {
    writeMachineReviewers([
      "true --model claude-sonnet-5-6",
      "true --model swe-2-1-high",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n`,
      [
        { id: "WS-0001", status: "in_review", submittedModel: "swe-2-flash-medium" },
        { id: "WS-0002", status: "in_review", submittedModel: "claude-sonnet-5-6" },
      ],
    );
    await claimReviews(wsr, ["WS-0001", "WS-0002"]);
    const d = dispatcher(wsr);
    d.tick();
    const starts = dispatchStarts();
    expect(starts.find((s) => s.data.id === "WS-0001")?.data.command).toBe(
      "true --model claude-sonnet-5-6",
    );
    expect(starts.find((s) => s.data.id === "WS-0002")?.data.command).toBe(
      "true --model swe-2-1-high",
    );
  });

  it("workspace dispatch.agents reviewer entries keep priority over run.reviewer", async () => {
    writeMachineReviewers(["false --model machine-fallback"]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: reviewer, command: "true --model workspace-review" }\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const d = dispatcher(wsr);
    d.tick();
    expect(dispatchStarts()[0]?.data.command).toBe("true --model workspace-review");
  });

  it("a down default lets a permitted backup start, the item names a refused backup, and the down state survives restart", async () => {
    const backup = "true --model swe-2-1-high";
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      backup,
    ]);
    const ids = ["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 3\n`,
      [
        ...ids.slice(0, 4).map((id) => ({ id, status: "in_review", submittedModel: "gemini-3-pro" })),
        { id: "WS-0005", status: "in_review", submittedModel: "swe-2-flash-medium" },
      ],
    );
    await claimReviews(wsr, ids);
    const d = dispatcher(wsr);
    // TE-0877: three parallel first failures keep every item below its
    // two-failure reviewer exhaustion, so the default itself reaches its
    // three-failure command-down streak before any backup run interleaves
    d.tick();
    await untilEvent("dispatch_fail", 3);

    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeUndefined();
    const startsBeforeBackup = dispatchStarts().length;
    d.tick();
    expect(dispatchStarts().length).toBe(startsBeforeBackup + 3);
    expect(dispatchStarts().slice(startsBeforeBackup).every((start) => start.data.command === backup)).toBe(true);

    expect(dispatchStarts().some((start) => start.data.id === "WS-0005")).toBe(false);
    const refused = d
      .status()
      .matched.find((candidate) => candidate.id === "WS-0005")
      ?.admission?.reasons.join(" ");
    expect(refused).toContain("claude-sonnet-5-6");
    expect(refused).toContain("down");
    expect(refused).toContain("swe-2-1-high");
    expect(refused).toContain("not allowed");

    d.stopAll();
    const restarted = dispatcher(wsr);
    const startsBeforeRestart = dispatchStarts().length;
    restarted.tick();
    expect(dispatchStarts().length).toBeGreaterThan(startsBeforeRestart);
    expect(dispatchStarts().at(-1)?.data.command).toBe(backup);
  });

  it("a lone item tries a permitted backup after the default reviewer fails twice, before the breaker blocks", async () => {
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "sleep 30 --model swe-2-1-high",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    await failNextRun(d);
    await failNextRun(d);
    expect(dispatchStarts().map((start) => start.data.command)).toEqual([
      "false --model claude-sonnet-5-6",
      "false --model claude-sonnet-5-6",
    ]);

    // the old breaker write is asynchronous — give it one short window to
    // land, then prove the next pick is the backup rather than a blocked item
    const blockDeadline = Date.now() + 500;
    while (!ops.index.get("WS-0001")?.meta.dispatch_blocked && Date.now() < blockDeadline) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked).toBeUndefined();
    const startsBefore = dispatchStarts().length;
    d.tick();
    await untilEvent("dispatch_start", startsBefore + 1);
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe("sleep 30 --model swe-2-1-high");
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked).toBeUndefined();
  });

  it("a down backup reviewer still counts as untried, and its recovery retries the item", async () => {
    const clock = newLifeClock();
    const gate = join(home, `gate-${Math.random().toString(36).slice(2, 7)}`);
    const script = join(home, `backup-${Math.random().toString(36).slice(2, 7)}.sh`);
    writeFileSync(script, `[ -f "${gate}" ] || exit 1\nexit 0\n`);
    const backup = `sh ${script} --model swe-2-1-high`;
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      backup,
    ]);
    const seedIds = ["WS-0002", "WS-0003", "WS-0004"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [
        ...seedIds.map((id) => ({ id, status: "in_review", submittedModel: "claude-sonnet-5-6" })),
        { id: "WS-0005", status: "in_review", submittedModel: "gemini-3-pro" },
      ],
      clock,
    );
    await claimReviews(wsr, [...seedIds, "WS-0005"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr, { roleDownBackoffMs: [1_000, 2_000, 3_000] });

    // The seed items refuse the default by the family rule, so the backup
    // earns the whole down streak without ever failing WS-0005.
    await failNextRun(d);
    await failNextRun(d);
    await failNextRun(d);
    expect(events.some((entry) => entry.kind === "dispatch_command_down")).toBe(true);

    d.update({ filter: "WS-0005" });
    await failNextRun(d);
    await failNextRun(d);
    expect(dispatchStarts().slice(-2).map((start) => start.data.command)).toEqual([
      "false --model claude-sonnet-5-6",
      "false --model claude-sonnet-5-6",
    ]);

    // A down backup has still never failed this item, so the automatic item
    // breaker must not land while that backup waits for its recovery probe.
    const blockDeadline = Date.now() + 1000;
    while (!ops.index.get("WS-0005")?.meta.dispatch_blocked && Date.now() < blockDeadline) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0005")?.meta.dispatch_blocked).toBeUndefined();

    // Extra ticks must wait too: the down backup is untried, so the exhausted
    // default is not a fallback. Before the fix each tick started that default
    // again and could take its command down for every item.
    const startsWhileDown = dispatchStarts().length;
    const commandDownsWhileDown = events.filter((entry) => entry.kind === "dispatch_command_down").length;
    for (let tick = 0; tick < 2; tick++) {
      d.tick();
      await sleep(200);
    }
    expect(dispatchStarts().length).toBe(startsWhileDown);
    expect(events.filter((entry) => entry.kind === "dispatch_command_down").length).toBe(commandDownsWhileDown);

    // A stale block from the old decision is repaired too: the same untried
    // backup makes it invalid, so the next sweep lifts it before the retry.
    const stale = ops.index.get("WS-0005")!;
    await ops.store.perform(
      "WS-0005",
      stale.meta.version,
      { kind: "daemon", session: "daemon", machine: "test" },
      {
        type: "dispatch_block",
        reason: "two failed dispatch runs — last: exit 1",
      },
    );
    expect(ops.index.get("WS-0005")?.meta.dispatch_blocked).toBeTruthy();
    d.tick();
    const liftDeadline = Date.now() + 8000;
    while (ops.index.get("WS-0005")?.meta.dispatch_blocked && Date.now() < liftDeadline) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0005")?.meta.dispatch_blocked).toBeUndefined();

    writeFileSync(gate, "go");
    clock.advance(1_001);
    const startsBefore = dispatchStarts().length;
    const upsBefore = events.filter((entry) => entry.kind === "dispatch_command_up").length;
    d.tick();
    await untilEvent("dispatch_start", startsBefore + 1);
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.id).toBe("WS-0005");
    expect(dispatchStarts().at(-1)?.data.command).toBe(backup);
    await untilEvent("dispatch_command_up", upsBefore + 1);
    expect(events.filter((entry) => entry.kind === "dispatch_command_up").length).toBe(upsBefore + 1);
    expect(ops.index.get("WS-0005")?.meta.dispatch_blocked).toBeUndefined();
  });

  it("a review item waiting for a down backup does not block the next pick", async () => {
    const gate = join(home, `gate-${Math.random().toString(36).slice(2, 7)}`);
    const backupScript = join(home, `backup-${Math.random().toString(36).slice(2, 7)}.sh`);
    writeFileSync(backupScript, `[ -f "${gate}" ] || exit 1
sleep 30
`);
    const defaultScript = join(home, `default-${Math.random().toString(36).slice(2, 7)}.sh`);
    writeFileSync(defaultScript, `[ "$TE_ITEM" = "WS-0005" ] && exit 1
sleep 30
`);
    const defaultReviewer = `sh ${defaultScript} --model claude-sonnet-5-6`;
    const backup = `sh ${backupScript} --model swe-2-1-high`;
    writeMachineReviewers([defaultReviewer, backup]);
    const seedIds = ["WS-0002", "WS-0003", "WS-0004"];
    const wsr = await makeWs(
      `dispatch:
  enabled: true
  filter: "*"
  max_issues: 1
`,
      [
        ...seedIds.map((id) => ({ id, status: "in_review", submittedModel: "claude-sonnet-5-6" })),
        { id: "WS-0005", status: "in_review", submittedModel: "gemini-3-pro" },
        { id: "WS-0006", status: "in_review", submittedModel: "gemini-3-pro" },
      ],
      newLifeClock(),
    );
    await claimReviews(wsr, [...seedIds, "WS-0005", "WS-0006"]);
    const d = dispatcher(wsr, { roleDownBackoffMs: [1_000, 2_000, 3_000] });

    // The seeds put the backup down without involving WS-0005, then the
    // default fails twice there and is exhausted on that item.
    await failNextRun(d);
    await failNextRun(d);
    await failNextRun(d);
    expect(events.some((entry) => entry.kind === "dispatch_command_down")).toBe(true);
    await failNextRun(d);
    await failNextRun(d);
    expect(dispatchStarts().slice(-2).map((start) => start.data.id)).toEqual(["WS-0005", "WS-0005"]);

    // WS-0005 waits for the untried down backup, but the queue behind it can
    // still use the default reviewer.
    const startsBefore = dispatchStarts().length;
    d.tick();
    await untilEvent("dispatch_start", startsBefore + 1);
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.id).toBe("WS-0006");
    expect(dispatchStarts().at(-1)?.data.command).toBe(defaultReviewer);
  });

  it("keeps the item's reviewer command memory over a restart", async () => {
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "sleep 30 --model swe-2-1-high",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const d = dispatcher(wsr);
    await failNextRun(d);
    await failNextRun(d);

    const restarted = dispatcher(wsr);
    const startsBefore = dispatchStarts().length;
    restarted.tick();
    await untilEvent("dispatch_start", startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe("sleep 30 --model swe-2-1-high");
  });

  it("an item that exhausts every permitted reviewer command still earns its breaker block", async () => {
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "false --model swe-2-1-high",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    await failNextRun(d);
    await failNextRun(d);
    await failNextRun(d);
    await failNextRun(d);
    expect(dispatchStarts().map((start) => start.data.command)).toEqual([
      "false --model claude-sonnet-5-6",
      "false --model claude-sonnet-5-6",
      "false --model swe-2-1-high",
      "false --model swe-2-1-high",
    ]);

    const deadline = Date.now() + 8000;
    while (!ops.index.get("WS-0001")?.meta.dispatch_blocked && Date.now() < deadline) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked?.reason).toContain(
      "two failed dispatch runs",
    );
    const startsBefore = dispatchStarts().length;
    d.tick();
    await sleep(200);
    expect(dispatchStarts().length).toBe(startsBefore);
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked?.reason).toContain("two failed dispatch runs");
  });

  it("a hand-set dispatch_blocked survives the reviewer command-down sweep", async () => {
    writeMachineReviewers(["false --model claude-sonnet-5-6"]);
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "gemini-3-pro" })),
    );
    await claimReviews(wsr, ids);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);

    // WS-0001 must be inside the command's failure streak before the hand
    // block lands; otherwise the sweep never tests its hand-set-block guard.
    await failNextRun(d);
    expect(dispatchStarts().at(-1)?.data.id).toBe("WS-0001");
    await d.blockItem("WS-0001", "keep it out");
    await failNextRun(d);
    await failNextRun(d);

    // The second WS-0002 failure is the command's third in a row, so the
    // command-down sweep runs here. Without its hand-set-block guard the
    // asynchronous lift removes WS-0001's block inside this window.
    expect(events.some((entry) => entry.kind === "dispatch_command_down")).toBe(true);
    await sleep(1000);
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked?.reason).toBe("keep it out");
  });

  it("the reviewer role is down only when every reviewer command is down", async () => {
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "false --model swe-2-1-high",
    ]);
    const ids = ["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005", "WS-0006"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "gemini-3-pro" })),
    );
    await claimReviews(wsr, ids);
    const d = dispatcher(wsr);
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeUndefined();

    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeTruthy();
    const startsBefore = dispatchStarts().length;
    d.tick();
    await sleep(200);
    expect(dispatchStarts().length).toBe(startsBefore);
  });

  it("a replacement reviewer clears the role marker before any clean run", async () => {
    writeMachineReviewers(["false --model claude-sonnet-5-6"]);
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "gemini-3-pro" })),
    );
    await claimReviews(wsr, ids);
    const d = dispatcher(wsr);
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeTruthy();

    writeMachineReviewers(["sleep 30 --model swe-2-1-high"]);
    const roleUpsBefore = events.filter((entry) => entry.kind === "dispatch_role_up").length;
    const startsBefore = dispatchStarts().length;
    d.tick();
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeUndefined();
    expect(events.filter((entry) => entry.kind === "dispatch_role_up").length).toBe(roleUpsBefore + 1);
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe("sleep 30 --model swe-2-1-high");
  });

  it("an added backup reviewer clears the role marker even when no item may use it", async () => {
    writeMachineReviewers(["false --model claude-sonnet-5-6"]);
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "swe-2-flash-medium" })),
    );
    await claimReviews(wsr, ids);
    const d = dispatcher(wsr);
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeTruthy();

    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "sleep 30 --model swe-2-1-high",
    ]);
    const roleUpsBefore = events.filter((entry) => entry.kind === "dispatch_role_up").length;
    const startsBefore = dispatchStarts().length;
    d.tick();
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeUndefined();
    expect(events.filter((entry) => entry.kind === "dispatch_role_up").length).toBe(roleUpsBefore + 1);
    expect(dispatchStarts().length).toBe(startsBefore);
  });

  it("a reviewer edit that leaves only down commands sets the role marker before any run", async () => {
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "sleep 30 --model swe-2-1-high",
    ]);
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 3\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "gemini-3-pro" })),
    );
    await claimReviews(wsr, ids);
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_fail", 3);
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeUndefined();

    writeMachineReviewers(["false --model claude-sonnet-5-6"]);
    const roleDownsBefore = events.filter((entry) => entry.kind === "dispatch_role_down").length;
    const startsBefore = dispatchStarts().length;
    d.tick();
    await sleep(200);
    expect(d.status().role_downs.find((down) => down.role === "reviewer")?.cause).toBe("exit 1");
    expect(events.filter((entry) => entry.kind === "dispatch_role_down").length).toBe(roleDownsBefore + 1);
    expect(dispatchStarts().length).toBe(startsBefore);
  });

  it("startup clears a stale reviewer role marker before any run", async () => {
    writeMachineReviewers(["sleep 30 --model swe-2-1-high"]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      join(home, "dispatch", "ws.json"),
      JSON.stringify({
        enabled: true,
        command_downs: {},
        role_downs: {
          reviewer: {
            cause: "every reviewer command is down",
            since: "2026-12-10T00:00:00.000Z",
            retries: 0,
            next_retry_at: "2099-01-01T00:00:00.000Z",
          },
        },
      }),
    );
    const d = dispatcher(wsr);
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeUndefined();
  });

  it("a legacy reviewer role down still becomes command downs after restart", async () => {
    writeMachineReviewers(["true --model claude-sonnet-5-6"]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      join(home, "dispatch", "ws.json"),
      JSON.stringify({
        enabled: true,
        role_downs: {
          reviewer: {
            cause: "reviewer command failed",
            since: "2026-12-10T00:00:00.000Z",
            retries: 0,
            next_retry_at: "2099-01-01T00:00:00.000Z",
          },
        },
      }),
    );
    const d = dispatcher(wsr);
    d.tick();
    await sleep(200);
    expect(dispatchStarts()).toHaveLength(0);
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeTruthy();
  });

  it("a restart does not revive pruned command downs from a stale role marker", async () => {
    writeMachineReviewers(["true --model claude-sonnet-5-6"]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      join(home, "dispatch", "ws.json"),
      JSON.stringify({
        enabled: true,
        command_downs: {},
        role_downs: {
          reviewer: {
            cause: "every reviewer command is down",
            since: "2026-12-10T00:00:00.000Z",
            retries: 0,
            next_retry_at: "2099-01-01T00:00:00.000Z",
          },
        },
      }),
    );
    const d = dispatcher(wsr);
    d.tick();
    expect(dispatchStarts()[0]?.data.command).toBe("true --model claude-sonnet-5-6");
  });

  it("a replacement reviewer clears the role marker at startup and drops stale command downs", async () => {
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "false --model swe-2-1-high",
    ]);
    const ids = [
      "WS-0001",
      "WS-0002",
      "WS-0003",
      "WS-0004",
      "WS-0005",
      "WS-0006",
      "WS-0007",
    ];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "gemini-3-pro" })),
    );
    await claimReviews(wsr, ids);
    const beforeEdit = dispatcher(wsr);
    for (let failure = 0; failure < 3; failure++) await failNextRun(beforeEdit);
    for (let failure = 0; failure < 3; failure++) await failNextRun(beforeEdit);
    expect(beforeEdit.status().role_downs.find((down) => down.role === "reviewer")).toBeTruthy();

    writeMachineReviewers(["true --model claude-sonnet-5-6"]);
    beforeEdit.stopAll();
    const roleUpsBefore = events.filter((entry) => entry.kind === "dispatch_role_up").length;
    const d = dispatcher(wsr);
    expect(events.filter((entry) => entry.kind === "dispatch_role_up").length).toBe(roleUpsBefore + 1);
    const startsBefore = dispatchStarts().length;
    d.tick();
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe("true --model claude-sonnet-5-6");
    expect(d.status().role_downs.find((down) => down.role === "reviewer")).toBeUndefined();
    const saved = JSON.parse(readFileSync(join(home, "dispatch", "ws.json"), "utf8")) as {
      command_downs?: Record<string, unknown>;
    };
    expect(saved.command_downs ?? {}).toEqual({});

    d.stopAll();
    const restarted = dispatcher(wsr);
    expect(restarted.status().role_downs.find((down) => down.role === "reviewer")).toBeUndefined();
  });

  it("a clean reviewer run refreshes the reviewer failure count", async () => {
    const gate = join(home, `gate-${Math.random().toString(36).slice(2, 7)}`);
    writeMachineReviewers([`test -f ${gate} && true --model claude-sonnet-5-6`]);
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "gemini-3-pro" })),
    );
    await claimReviews(wsr, ids);
    const d = dispatcher(wsr);
    await failNextRun(d);
    await failNextRun(d);
    expect(d.status().failures.reviewer).toBe(2);

    writeFileSync(gate, "go");
    d.tick();
    const deadline = Date.now() + 8000;
    while (d.status().failures.reviewer !== 0 && Date.now() < deadline) await sleep(40);
    expect(d.status().failures.reviewer).toBe(0);
  });
});

describe("ordered run.coder backups (TEO-0005)", () => {
  const writeMachineCoders = (entries: Array<{ command: string; tier?: string }>) => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder:\n${entries
        .map(
          (entry) =>
            `    - command: ${JSON.stringify(entry.command)}${entry.tier ? `\n      tier: ${entry.tier}` : ""}`,
        )
        .join("\n")}\n`,
    );
  };
  const writeCoderScript = (dir: string, name: string, lines: string[]): string => {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, `#!/usr/bin/env bash\nset -euo pipefail\n${lines.join("\n")}\n`, { mode: 0o755 });
    return path;
  };
  const scriptDir = () => mkdtempSync(join(home, "coder-bin-"));
  const dispatchStarts = () => events.filter((entry) => entry.kind === "dispatch_start");
  const failNextRun = async (d: Dispatcher) => {
    const before = events.filter((entry) => entry.kind === "dispatch_fail").length;
    d.tick();
    await untilEvent("dispatch_fail", before + 1);
    expect(events.filter((entry) => entry.kind === "dispatch_fail").length).toBeGreaterThanOrEqual(before + 1);
  };
  const claimLastStarted = (wsr: WorkspaceRuntime) => {
    const started = dispatchStarts().at(-1);
    expect(started).toBeTruthy();
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    ops.index.setClaim({
      item: String(started?.data.id),
      holder: sessions.hello("coder").id,
      machine: "test",
      claimed_at: new Date().toISOString(),
      last_seen: new Date().toISOString(),
      targets: [],
    });
  };

  it("starts the lowest sufficient run.coder tier, with same-tier entries in file order", async () => {
    const bin = scriptDir();
    const opus = writeCoderScript(bin, "opus", ["sleep 30"]);
    const swe = writeCoderScript(bin, "swe", ["sleep 30"]);
    const flash = writeCoderScript(bin, "flash", ["sleep 30"]);
    writeMachineCoders([
      { command: opus, tier: "heavy" },
      { command: swe, tier: "heavy" },
      { command: flash, tier: "standard" },
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n`,
      [
        { id: "WS-0001", status: "ready", tier: "heavy" },
        { id: "WS-0002", status: "ready", tier: "standard" },
      ],
    );
    const d = dispatcher(wsr);
    d.tick();
    claimLastStarted(wsr);
    d.tick();
    const starts = dispatchStarts();
    expect(starts).toHaveLength(2);
    expect(starts.find((start) => start.data.id === "WS-0001")?.data.command).toBe(opus);
    expect(starts.find((start) => start.data.id === "WS-0002")?.data.command).toBe(flash);

    // TEO-0005 review fix: te run reads the same machine.yaml and picks the
    // same coder command for each item the dispatcher picked — one item, one
    // pick in both paths
    const machineRun = loadMachineConfig(home).run!;
    const { actors, actorCommands } = runCommandActors(machineRun, "test");
    const admission: AdmissionContext = {
      machine: "test",
      actors,
      clock: SYSTEM_CLOCK,
      maxAttempts: 5,
      fixRounds: machineRun.fix_rounds,
      fixes: new Map(),
      mintedSessions: new Set(),
      isLive: () => false,
      takeoverGraceMs: 15 * 60_000,
    };
    const runState = (): RunState => ({ running: new Map(), fixes: new Map(), tried: new Set(), started: 0 });
    const runPick = (id: string, tier: RunItem["tier"]) =>
      pickNext(
        machineRun,
        runState(),
        [{ id, status: "ready", title: id, ...(tier ? { tier } : {}) }],
        [id],
        "test",
        Infinity,
        undefined,
        undefined,
        admission,
      );
    const heavyPick = runPick("WS-0001", "heavy");
    const standardPick = runPick("WS-0002", "standard");
    expect(heavyPick?.actor).toBeTruthy();
    expect(standardPick?.actor).toBeTruthy();
    expect(actorCommands.get(heavyPick!.actor!)).toBe(
      starts.find((start) => start.data.id === "WS-0001")?.data.command,
    );
    expect(actorCommands.get(standardPick!.actor!)).toBe(
      starts.find((start) => start.data.id === "WS-0002")?.data.command,
    );
  });

  it("starts the same-tier backup when the default coder command is down", async () => {
    const bin = scriptDir();
    const opus = writeCoderScript(bin, "opus", ["exit 1"]);
    const swe = writeCoderScript(bin, "swe", ["sleep 30"]);
    const flash = writeCoderScript(bin, "flash", ["sleep 30"]);
    writeMachineCoders([
      { command: opus, tier: "heavy" },
      { command: swe, tier: "heavy" },
      { command: flash, tier: "standard" },
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ["WS-0001", "WS-0002", "WS-0003", "WS-0004"].map((id) => ({ id, status: "ready", tier: "heavy" })),
    );
    const d = dispatcher(wsr);
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    expect(d.status().role_downs.find((down) => down.role === "coder")).toBeUndefined();

    const startsBefore = dispatchStarts().length;
    d.tick();
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe(swe);
    expect(dispatchStarts().at(-1)?.data.command).not.toBe(flash);
  });

  it("never starts a weaker backup when every heavy coder is down, and the board names why", async () => {
    const bin = scriptDir();
    const opus = writeCoderScript(bin, "opus", ["exit 1"]);
    const swe = writeCoderScript(bin, "swe", ["exit 1"]);
    const flash = writeCoderScript(bin, "flash", ["sleep 30"]);
    writeMachineCoders([
      { command: opus, tier: "heavy" },
      { command: swe, tier: "heavy" },
      { command: flash, tier: "standard" },
    ]);
    const ids = ["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005", "WS-0006", "WS-0007"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ids.map((id) => ({ id, status: "ready", tier: "heavy" })),
    );
    const d = dispatcher(wsr);
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);

    const startsBefore = dispatchStarts().length;
    d.tick();
    await sleep(200);
    expect(dispatchStarts().length).toBe(startsBefore);
    expect(dispatchStarts().some((start) => start.data.command === flash)).toBe(false);
    const reasons = d
      .status()
      .matched.filter((candidate) => candidate.id === "WS-0007")
      .flatMap((candidate) => candidate.admission?.reasons ?? [])
      .join(" ");
    expect(reasons).toContain("coder command opus down");
    expect(reasons).toContain("exit 1");
  });

  it("a down default's dead claim becomes a backup takeover when only a weaker same-name coder is up", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");
    const bin = scriptDir();
    const defaultDir = mkdtempSync(join(home, "claude-default-"));
    const standardDir = mkdtempSync(join(home, "claude-standard-"));
    const attemptsFile = join(bin, "claude-attempts");
    // only the third run claims — the down streak runs over unclaimed items,
    // so no resume pick interferes before the default command is down
    const claudeDefault = writeCoderScript(defaultDir, "claude", [
      "count=0",
      `if [ -f "${attemptsFile}" ]; then count=$(wc -l < "${attemptsFile}" | tr -d ' '); fi`,
      `echo attempt >> "${attemptsFile}"`,
      'if [ "$count" -ge 2 ] && [ "$TE_MODE" = "work" ]; then',
      '  curl -sf -X POST "$TE_URL/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
      "fi",
      "exit 1",
    ]);
    const claudeStandard = writeCoderScript(standardDir, "claude", ["sleep 30"]);
    const devin = writeCoderScript(bin, "devin", [
      'if [ "$TE_MODE" = "takeover" ]; then',
      '  curl -sf -X POST "$TE_URL/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
      '  curl -sf -X POST "$TE_URL/agent/submit/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" -d \'{"summary":"backup finished","walkthrough":"took over and finished"}\' >/dev/null',
      "fi",
    ]);
    writeMachineCoders([
      { command: claudeDefault, tier: "heavy" },
      { command: devin, tier: "heavy" },
      { command: claudeStandard, tier: "standard" },
    ]);
    const serverHome = mkdtempSync(join(tmpdir(), "te-coder-resume-case1-"));
    const wsr = await makeWs(
      `takeover_grace_after: "0s"\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ["WS-0001", "WS-0002", "WS-0003"].map((id) => ({ id, status: "ready", tier: "heavy" })),
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerAgentRoutes(app, ctx);
      },
    });
    const d = dispatcher(wsr);
    d.setBaseUrl(handle.url);
    try {
      for (let failure = 0; failure < 3; failure++) await failNextRun(d);
      expect(d.status().role_downs.find((down) => down.role === "coder")).toBeUndefined();
      const target = String(dispatchStarts().at(-1)?.data.id);
      const deadClaim = ops.index.get(target)!.claim!;
      expect(deadClaim.holder).toContain("claude@test#");
      expect(d.isMintedSession(deadClaim.holder)).toBe(true);
      expect(ops.claimDead(deadClaim)).toBe(true);
      // an automatic breaker block on a streak item lifts when the command
      // goes down — the failures were the command's fault, not the item's
      const unblockDeadline = Date.now() + 8000;
      while (ops.index.get(target)?.meta.dispatch_blocked && Date.now() < unblockDeadline) {
        await sleep(40);
      }
      expect(ops.index.get(target)?.meta.dispatch_blocked).toBeUndefined();

      const startsBefore = dispatchStarts().length;
      d.tick();
      await untilEvent("dispatch_start", startsBefore + 1);
      const start = dispatchStarts().slice(startsBefore).find((entry) => entry.data.id === target);
      expect(start?.data.mode).toBe("takeover");
      expect(start?.data.command).toBe(devin);
      expect(start?.data.command).not.toBe(claudeStandard);
      const deadline = Date.now() + 8000;
      while (ops.index.get(target)?.meta.status !== "in_review" && Date.now() < deadline) {
        await sleep(40);
      }
      expect(ops.index.get(target)?.meta.status).toBe("in_review");
      expect(ops.index.get(target)?.claim?.holder).toContain("devin@test#");
    } finally {
      d.stopAll();
      await handle.close();
      rmSync(serverHome, { recursive: true, force: true });
    }
  });

  it("resumes a backup's dead claim with the backup command through a real adopt", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");
    const bin = scriptDir();
    const devin = writeCoderScript(bin, "devin", [
      'if [ "$TE_MODE" = "work" ]; then',
      '  curl -sf -X POST "$TE_URL/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
      "  exit 1",
      'elif [ "$TE_MODE" = "resume" ]; then',
      '  curl -sf -X POST "$TE_URL/agent/submit/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" -d \'{"summary":"resumed backup finished","walkthrough":"adopted and finished"}\' >/dev/null',
      "fi",
    ]);
    const claude = writeCoderScript(bin, "claude", ["exit 1"]);
    writeMachineCoders([{ command: devin, tier: "heavy" }]);
    const serverHome = mkdtempSync(join(tmpdir(), "te-coder-resume-case2-"));
    const wsr = await makeWs(
      `takeover_grace_after: "0s"\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "ready", tier: "heavy" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerAgentRoutes(app, ctx);
      },
    });
    const d = dispatcher(wsr);
    d.setBaseUrl(handle.url);
    try {
      d.tick();
      await untilEvent("dispatch_fail", 1);
      const originalClaim = ops.index.get("WS-0001")!.claim!;
      expect(originalClaim.holder).toContain("devin@test#");
      expect(d.isMintedSession(originalClaim.holder)).toBe(true);

      writeMachineCoders([
        { command: claude, tier: "heavy" },
        { command: devin, tier: "heavy" },
      ]);
      const startsBefore = dispatchStarts().length;
      d.tick();
      await untilEvent("dispatch_start", startsBefore + 1);
      const start = dispatchStarts().at(-1);
      expect(start?.data.mode).toBe("resume");
      expect(start?.data.command).toBe(devin);
      expect(start?.data.command).not.toBe(claude);
      const deadline = Date.now() + 8000;
      while (ops.index.get("WS-0001")?.meta.status !== "in_review" && Date.now() < deadline) {
        await sleep(40);
      }
      expect(ops.index.get("WS-0001")?.meta.status).toBe("in_review");
      const finalClaim = ops.index.get("WS-0001")?.claim;
      expect(finalClaim?.holder).not.toBe(originalClaim.holder);
      expect(finalClaim?.holder).toContain("devin@test#");
    } finally {
      d.stopAll();
      await handle.close();
      rmSync(serverHome, { recursive: true, force: true });
    }
  });

  it("uses the backup through the takeover path after the default's dead claim, never a second live holder", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");
    const bin = scriptDir();
    const attemptsFile = join(bin, "opus-attempts");
    const opus = writeCoderScript(bin, "opus", [
      "count=0",
      `if [ -f "${attemptsFile}" ]; then count=$(wc -l < "${attemptsFile}" | tr -d ' '); fi`,
      `echo attempt >> "${attemptsFile}"`,
      'if [ "$count" -ge 2 ] && [ "$TE_MODE" = "work" ]; then',
      '  curl -sf -X POST "$TE_URL/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
      "fi",
      "exit 1",
    ]);
    const swe = writeCoderScript(bin, "swe", [
      'if [ "$TE_MODE" = "takeover" ]; then',
      '  curl -sf -X POST "$TE_URL/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
      '  curl -sf -X POST "$TE_URL/agent/submit/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" -d \'{"summary":"backup finished","walkthrough":"took over and finished"}\' >/dev/null',
      "fi",
    ]);
    writeMachineCoders([
      { command: opus, tier: "heavy" },
      { command: swe, tier: "heavy" },
    ]);
    const serverHome = mkdtempSync(join(tmpdir(), "te-coder-takeover-"));
    const wsr = await makeWs(
      `takeover_grace_after: "0s"\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [
        { id: "WS-0001", status: "ready", tier: "heavy" },
        { id: "WS-0002", status: "ready", tier: "heavy" },
        { id: "WS-0003", status: "ready", tier: "heavy" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerAgentRoutes(app, ctx);
      },
    });
    const d = dispatcher(wsr);
    d.setBaseUrl(handle.url);
    try {
      for (let failure = 0; failure < 3; failure++) await failNextRun(d);
      expect(d.status().role_downs.find((down) => down.role === "coder")).toBeUndefined();
      const target = String(dispatchStarts().at(-1)?.data.id);
      const current = ops.index.get(target)!.claim!;
      ops.index.setClaim({
        ...current,
        last_seen: new Date(Date.now() - 20 * 60_000).toISOString(),
      });
      const defaultClaim = { ...ops.index.get(target)!.claim! };
      expect(defaultClaim.holder).toContain("opus@test#");
      expect(d.isMintedSession(defaultClaim.holder)).toBe(true);
      expect(ops.claimDead(defaultClaim)).toBe(true);
      const unblockDeadline = Date.now() + 8000;
      while (ops.index.get(target)?.meta.dispatch_blocked && Date.now() < unblockDeadline) {
        await sleep(40);
      }
      expect(ops.index.get(target)?.meta.dispatch_blocked).toBeUndefined();

      const startsBefore = dispatchStarts().length;
      d.tick();
      await untilEvent("dispatch_start", startsBefore + 1);
      const takeover = dispatchStarts().slice(startsBefore).find((start) => start.data.id === target);
      expect(takeover?.data.mode).toBe("takeover");
      expect(takeover?.data.command).toBe(swe);
      const deadline = Date.now() + 8000;
      while (ops.index.get(target)?.meta.status !== "in_review" && Date.now() < deadline) {
        await sleep(40);
      }
      expect(ops.index.get(target)?.meta.status).toBe("in_review");
      const finalClaim = ops.index.get(target)!.claim;
      expect(finalClaim?.holder).not.toBe(defaultClaim.holder);
      expect(finalClaim?.holder).toContain("swe@test#");
      expect(ops.claimDead(defaultClaim)).toBe(true);
    } finally {
      d.stopAll();
      await handle.close();
      rmSync(serverHome, { recursive: true, force: true });
    }
  });

  it("starts the default again when its down backoff ends", async () => {
    const bin = scriptDir();
    const gate = join(bin, "opus-ok");
    const opus = writeCoderScript(bin, "opus", [`if [ -f "${gate}" ]; then exit 0; fi`, "exit 1"]);
    const swe = writeCoderScript(bin, "swe", ["sleep 30"]);
    writeMachineCoders([
      { command: opus, tier: "heavy" },
      { command: swe, tier: "heavy" },
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ["WS-0001", "WS-0002", "WS-0003", "WS-0004"].map((id) => ({ id, status: "ready", tier: "heavy" })),
    );
    const d = dispatcher(wsr, { roleDownBackoffMs: [120, 240] });
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    expect(dispatchStarts().some((start) => start.data.command === swe)).toBe(false);

    writeFileSync(gate, "go");
    await sleep(140);
    const startsBefore = dispatchStarts().length;
    d.tick();
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe(opus);
    await untilEvent("dispatch_command_up", 1);
    expect(d.status().failures.coder).toBe(0);
  });

  it("keeps each coder command's down state over a restart", async () => {
    const bin = scriptDir();
    const opus = writeCoderScript(bin, "opus", ["exit 1"]);
    const swe = writeCoderScript(bin, "swe", ["sleep 30"]);
    writeMachineCoders([
      { command: opus, tier: "heavy" },
      { command: swe, tier: "heavy" },
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ["WS-0001", "WS-0002", "WS-0003", "WS-0004"].map((id) => ({ id, status: "ready", tier: "heavy" })),
    );
    const d = dispatcher(wsr);
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    const saved = JSON.parse(readFileSync(join(home, "dispatch", "ws.json"), "utf8")) as {
      command_downs?: Record<string, unknown>;
    };
    expect(Object.keys(saved.command_downs ?? {})).toContain(`coder:${opus}`);

    d.stopAll();
    const restarted = dispatcher(wsr);
    const startsBefore = dispatchStarts().length;
    restarted.tick();
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe(swe);
  });

  it("marks the coder role down only when every coder command is down", async () => {
    const bin = scriptDir();
    const opus = writeCoderScript(bin, "opus", ["exit 1"]);
    const swe = writeCoderScript(bin, "swe", ["exit 1"]);
    writeMachineCoders([
      { command: opus, tier: "heavy" },
      { command: swe, tier: "heavy" },
    ]);
    const ids = ["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005", "WS-0006", "WS-0007"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      ids.map((id) => ({ id, status: "ready", tier: "heavy" })),
    );
    const d = dispatcher(wsr);
    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    expect(d.status().role_downs.find((down) => down.role === "coder")).toBeUndefined();

    for (let failure = 0; failure < 3; failure++) await failNextRun(d);
    expect(d.status().role_downs.find((down) => down.role === "coder")).toBeTruthy();
    const startsBefore = dispatchStarts().length;
    d.tick();
    await sleep(200);
    expect(dispatchStarts().length).toBe(startsBefore);
  });

  it("does not down a coder command for a submission with an issues verdict", async () => {
    writeMachineCoders([{ command: "true" }]);
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 3\n`,
      ids.map((id) => ({
        id,
        status: "in_review",
        aiReview: { verdict: "issues" as const, summary: "needs changes", note: "fix it" },
      })),
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    for (const [index, id] of ids.entries()) {
      ops.index.setClaim({
        item: id,
        holder: `author@test#ix${index}`,
        machine: "test",
        claimed_at: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        targets: [],
      });
    }
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 3);
    expect(dispatchStarts().every((start) => start.data.mode === "fix")).toBe(true);
    await sleep(300);
    expect(events.filter((entry) => entry.kind === "dispatch_fail")).toHaveLength(0);
    expect(d.status().failures.coder ?? 0).toBe(0);
    expect(d.status().role_downs.find((down) => down.role === "coder")).toBeUndefined();
  });

  it("keeps workspace dispatch.agents coder entries ahead of run.coder", async () => {
    const bin = scriptDir();
    const machineCoder = writeCoderScript(bin, "machine-coder", ["sleep 30"]);
    writeMachineCoders([{ command: machineCoder, tier: "heavy" }]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, tier: heavy, command: "sleep 30 #workspace-coder" }\n`,
      [{ id: "WS-0001", status: "ready", tier: "heavy" }],
    );
    const d = dispatcher(wsr);
    d.tick();
    expect(dispatchStarts()[0]?.data.command).toBe("sleep 30 #workspace-coder");
  });
});

describe("reviewer conflict escalation (TE-0873)", () => {
  const writeMachineReviewers = (commands: string[]) => {
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      `name: test\nrun:\n  coder: "true --model gemini-3-pro"\n  reviewer:\n${commands
        .map((command) => `    - "${command}"`)
        .join("\n")}\n`,
    );
  };
  const claimReviews = async (wsr: WorkspaceRuntime, ids: string[]) => {
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    for (const [index, id] of ids.entries()) {
      ops.index.setClaim({
        item: id,
        holder: `author@test#rv${index}`,
        machine: "test",
        claimed_at: new Date().toISOString(),
        last_seen: new Date().toISOString(),
        targets: [],
      });
    }
  };
  const dispatchStarts = () => events.filter((entry) => entry.kind === "dispatch_start");
  const failNextRun = async (d: Dispatcher) => {
    const before = events.filter((entry) => entry.kind === "dispatch_fail").length;
    d.tick();
    await untilEvent("dispatch_fail", before + 1);
    expect(events.filter((entry) => entry.kind === "dispatch_fail").length).toBeGreaterThanOrEqual(before + 1);
  };

  it("makes no inbox entry when the default or a backup reviewer is permitted and available", async () => {
    writeMachineReviewers([
      "sleep 30 --model claude-sonnet-5-6",
      "sleep 30 --model swe-2-1-high",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n`,
      [
        { id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" },
        { id: "WS-0002", status: "in_review", submittedModel: "claude-sonnet-5-6" },
      ],
    );
    await claimReviews(wsr, ["WS-0001", "WS-0002"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    expect(d.reviewerConflicts(ops)).toEqual([]);
  });

  it("makes one inbox entry with the coder model and each refusal reason when every reviewer is refused", async () => {
    writeMachineReviewers([
      "true --model swe-2-high",
      "true --model gemini-3-pro",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\nreview_models:\n  deep: claude-deep\n  quick: claude-quick\n  deep_from_tier: heavy\n`,
      [{ id: "WS-0001", status: "in_review", tier: "standard", submittedModel: "swe-2-flash-medium" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].item_ids).toEqual(["WS-0001"]);
    expect(conflicts[0].coder_model).toBe("swe-2-flash-medium");
    expect(conflicts[0].reviewers).toHaveLength(2);
    expect(conflicts[0].reviewers[0].reason).toContain("same model family");
    expect(conflicts[0].reviewers[0].reason).toContain("swe-2-flash-medium");
    expect(conflicts[0].reviewers[1].reason).toContain("needs the quick or deep model");
    expect(conflicts[0].options.map((option) => option.id)).toEqual(["r1", "r2", "human"]);
  });

  it("groups three items with the same cause and one answer starts the reviews for all three", async () => {
    writeMachineReviewers([
      "sleep 30 --model swe-2-high",
      "sleep 30 --model swe-2-max",
    ]);
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 3\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "swe-2-flash-medium" })),
    );
    await claimReviews(wsr, ids);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].item_ids).toEqual(ids);

    const answer = await ops.applyReviewerSelection(conflicts[0], "r1");
    expect(answer.item_ids).toEqual(ids);
    for (const id of ids) {
      expect(ops.index.get(id)?.meta.reviewer_selection).toMatchObject({
        kind: "agent",
        agent: "sleep",
        model: "swe-2-high",
        by: "human",
      });
    }
    const before = dispatchStarts().length;
    d.tick();
    const started = dispatchStarts().slice(before).filter((start) => ids.includes(String(start.data.id)));
    expect(started).toHaveLength(3);
    expect(started.every((start) => start.data.command === "sleep 30 --model swe-2-high")).toBe(true);
    expect(started.every((start) => start.data.role === "reviewer")).toBe(true);
  });

  it("keeps items outside the dispatch review filter out of the question", async () => {
    writeMachineReviewers(["true --model swe-2-high"]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "WS-0001:inreview"\n  max_issues: 1\n`,
      [
        { id: "WS-0001", status: "in_review", submittedModel: "swe-2-flash-medium" },
        { id: "WS-0002", status: "in_review", submittedModel: "swe-2-flash-medium" },
      ],
    );
    await claimReviews(wsr, ["WS-0001", "WS-0002"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].item_ids).toEqual(["WS-0001"]);
  });

  it("keeps a plan-filtered review item in scope through its parent chain", async () => {
    writeMachineReviewers(["true --model swe-2-high"]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "Plan PL-0001:inreview"\n  max_issues: 1\n`,
      [
        { id: "PL-0001", type: "epic", status: "in_progress" },
        { id: "WS-0001", status: "in_review", parent: "PL-0001", submittedModel: "swe-2-flash-medium" },
      ],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].item_ids).toEqual(["WS-0001"]);
  });

  it("a personal selection closes the entry and keeps every reviewer command off the item", async () => {
    writeMachineReviewers([
      "sleep 30 --model swe-2-high",
      "sleep 30 --model swe-2-max",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [
        { id: "WS-0001", status: "in_review", submittedModel: "swe-2-flash-medium" },
        { id: "WS-0002", status: "in_review" },
      ],
    );
    await claimReviews(wsr, ["WS-0001", "WS-0002"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    const conflict = d.reviewerConflicts(ops)[0];
    expect(conflict).toBeTruthy();
    const answer = await ops.applyReviewerSelection(conflict, "human");
    expect(ops.index.get("WS-0001")?.meta.reviewer_selection?.kind).toBe("human");
    expect(d.reviewerConflicts(ops)).toEqual([]);
    // WS-0002 has no coder model family clash with the configured reviewers:
    // it is the control that would start at once without the personal selection
    await wsr.store.annotate("WS-0002", {
      heading: "Log",
      lines: [],
      metaPatch: { reviewer_selection: answer.selection },
      actor: { kind: "human", session: "human", machine: "test" },
    });
    const before = dispatchStarts().length;
    d.tick();
    expect(dispatchStarts()).toHaveLength(before);
  });

  it("asks again when the stored selection names no configured reviewer", async () => {
    writeMachineReviewers([
      "true --model swe-2-high",
      "true --model swe-2-max",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "swe-2-flash-medium" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);
    expect(d.reviewerConflicts(ops)).toHaveLength(1);

    await wsr.store.annotate("WS-0001", {
      heading: "Log",
      lines: [],
      metaPatch: {
        reviewer_selection: {
          kind: "agent",
          agent: "missing-reviewer",
          session_agent: "missing-reviewer-review",
          model: "swe-2-high",
          by: "human",
          at: new Date().toISOString(),
        },
      },
      actor: { kind: "human", session: "human", machine: "test" },
    });

    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].cause).toContain("the selected reviewer missing-reviewer — model swe-2-high is not configured");
    expect(conflicts[0].options.map((option) => option.id)).toEqual(["r1", "r2", "human"]);
    expect(conflicts[0].reviewers).toHaveLength(2);
    expect(conflicts[0].reviewers.every((reviewer) => reviewer.reason.includes("the human selected another reviewer"))).toBe(true);
  });

  it("asks again when the selected reviewer stays down after a failed retry", async () => {
    writeMachineReviewers([
      "false --model swe-2-high",
      "sleep 30 --model swe-2-max",
    ]);
    const clock = newLifeClock();
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 3\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "swe-2-flash-medium" })),
      clock,
    );
    await claimReviews(wsr, ids);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr, { roleDownBackoffMs: [10, 20, 30] });
    const conflict = d.reviewerConflicts(ops)[0];
    expect(conflict).toBeTruthy();
    await ops.applyReviewerSelection(conflict, "r1");
    expect(d.reviewerConflicts(ops)).toEqual([]);

    // TE-0877: parallel first failures reach the command-down streak before
    // one item can earn its two-failure breaker
    d.tick();
    await untilEvent("dispatch_fail", 3);
    expect(d.reviewerConflicts(ops)).toEqual([]);
    clock.advance(11);
    await failNextRun(d);

    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].cause).toContain("the selected reviewer false — model swe-2-high is down after a failed retry");
    expect(conflicts[0].reviewers[0].reason).toContain("down after a failed retry");
    expect(conflicts[0].reviewers[1].reason).toContain("the human selected another reviewer");
  });

  it("makes no entry before the first retry failure", async () => {
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "sleep 30 --model swe-2-high",
    ]);
    const clock = newLifeClock();
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 3\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "swe-2-flash-medium" })),
      clock,
    );
    await claimReviews(wsr, ids);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr, { roleDownBackoffMs: [10, 20, 30] });

    d.tick();
    await untilEvent("dispatch_fail", 3);
    expect(d.reviewerConflicts(ops)).toEqual([]);

    clock.advance(11);
    await failNextRun(d);
    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].reviewers[0].reason).toContain("down after a failed retry");
    expect(conflicts[0].reviewers[1].reason).toContain("same model family");
  });

  it("asks for a lone item after its only reviewer fails twice, and the selection lifts the block", async () => {
    const countFile = join(home, `reviewer-count-${Math.random().toString(36).slice(2, 7)}`);
    const script = join(home, `reviewer-${Math.random().toString(36).slice(2, 7)}.sh`);
    writeFileSync(
      script,
      `count=0\n[ -f "${countFile}" ] && count=$(cat "${countFile}")\ncount=$((count + 1))\necho "$count" > "${countFile}"\nif [ "$count" -le 2 ]; then\n  exit 1\nfi\nsleep 30\n`,
    );
    const reviewer = `sh ${script} --model claude-sonnet-5-6`;
    writeMachineReviewers([reviewer]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);

    await failNextRun(d);
    expect(d.reviewerConflicts(ops)).toEqual([]);
    await failNextRun(d);
    const blockDeadline = Date.now() + 8000;
    while (!ops.index.get("WS-0001")?.meta.dispatch_blocked && Date.now() < blockDeadline) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked?.reason).toContain("two failed dispatch runs");

    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].item_ids).toEqual(["WS-0001"]);
    expect(conflicts[0].reviewers[0].reason).toContain("failed twice on this item");

    const startsBefore = dispatchStarts().length;
    await d.applyReviewerSelection(ops, conflicts[0], "r1");
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked).toBeUndefined();
    d.tick();
    await untilEvent("dispatch_start", startsBefore + 1);
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe(reviewer);
    expect(d.reviewerConflicts(ops)).toEqual([]);
  });

  it("asks for a lone item after the default and the backup each fail twice, and the selection starts the backup", async () => {
    writeMachineReviewers([
      "false --model claude-sonnet-5-6",
      "false --model swe-2-1-high",
    ]);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: "WS-0001", status: "in_review", submittedModel: "gemini-3-pro" }],
    );
    await claimReviews(wsr, ["WS-0001"]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr);

    await failNextRun(d);
    expect(d.reviewerConflicts(ops)).toEqual([]);
    await failNextRun(d);
    expect(d.reviewerConflicts(ops)).toEqual([]);
    await failNextRun(d);

    const earlyBlockDeadline = Date.now() + 500;
    while (!ops.index.get("WS-0001")?.meta.dispatch_blocked && Date.now() < earlyBlockDeadline) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked).toBeUndefined();
    expect(d.reviewerConflicts(ops)).toEqual([]);

    await failNextRun(d);
    expect(dispatchStarts().map((start) => start.data.command)).toEqual([
      "false --model claude-sonnet-5-6",
      "false --model claude-sonnet-5-6",
      "false --model swe-2-1-high",
      "false --model swe-2-1-high",
    ]);

    const blockDeadline = Date.now() + 8000;
    while (!ops.index.get("WS-0001")?.meta.dispatch_blocked && Date.now() < blockDeadline) {
      await sleep(40);
    }
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked?.reason).toContain("two failed dispatch runs");

    const conflicts = d.reviewerConflicts(ops);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].item_ids).toEqual(["WS-0001"]);
    expect(conflicts[0].reviewers).toHaveLength(2);
    expect(conflicts[0].reviewers[0].reason).toContain("failed twice on this item");
    expect(conflicts[0].reviewers[1].reason).toContain("failed twice on this item");

    const startsBefore = dispatchStarts().length;
    await d.applyReviewerSelection(ops, conflicts[0], "r2");
    expect(ops.index.get("WS-0001")?.meta.dispatch_blocked).toBeUndefined();
    d.tick();
    await untilEvent("dispatch_start", startsBefore + 1);
    expect(dispatchStarts().length).toBe(startsBefore + 1);
    expect(dispatchStarts().at(-1)?.data.command).toBe("false --model swe-2-1-high");
    expect(d.reviewerConflicts(ops)).toEqual([]);
  });

  it("removes the entry when a permitted reviewer becomes available", async () => {
    const gate = join(home, `gate-${Math.random().toString(36).slice(2, 7)}`);
    writeMachineReviewers([
      `test -f ${gate} && true --model claude-sonnet-5-6`,
      "sleep 30 --model swe-2-high",
    ]);
    const clock = newLifeClock();
    const ids = ["WS-0001", "WS-0002", "WS-0003"];
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 3\n`,
      ids.map((id) => ({ id, status: "in_review", submittedModel: "swe-2-flash-medium" })),
      clock,
    );
    await claimReviews(wsr, ids);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const d = dispatcher(wsr, { roleDownBackoffMs: [10, 20, 30] });
    d.tick();
    await untilEvent("dispatch_fail", 3);
    clock.advance(11);
    await failNextRun(d);
    expect(d.reviewerConflicts(ops)).toHaveLength(1);

    writeFileSync(gate, "go");
    clock.advance(21);
    const upsBefore = events.filter((entry) => entry.kind === "dispatch_command_up").length;
    d.tick();
    await untilEvent("dispatch_command_up", upsBefore + 1);
    expect(events.filter((entry) => entry.kind === "dispatch_command_up").length).toBeGreaterThanOrEqual(upsBefore + 1);
    expect(d.reviewerConflicts(ops)).toEqual([]);
  });
});

describe("model family review rule (TE-0871)", () => {
  it("the reviewer queue hides submissions from the reviewer's model family", async () => {
    const wsr = await makeWs(``, [
      { id: "WS-0001", status: "in_review", submittedModel: "swe-2-flash-medium" },
      { id: "WS-0002", status: "in_review", submittedModel: "swe-2-high" },
      { id: "WS-0003", status: "in_review", submittedModel: "claude-sonnet-5-6" },
    ]);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const reviewer = sessions.hello("fam-reviewer", { role: "reviewer", model: "swe-2-max" });
    const otherReviewer = sessions.hello("other-reviewer", { role: "reviewer", model: "claude-sonnet-5-6" });
    const ids = ops.next(50, undefined, reviewer).map((i) => i.meta.id);
    expect(ids).toContain("WS-0003");
    expect(ids).not.toContain("WS-0001");
    expect(ids).not.toContain("WS-0002");
    expect(ops.next(50, undefined, otherReviewer).map((i) => i.meta.id)).toContain("WS-0001");

    // TE-0873: the exact selected reviewer sees its item again; a personal
    // selection takes its item out of every reviewer queue
    const at = new Date().toISOString();
    const humanActor = { kind: "human" as const, session: "human", machine: "test" };
    await wsr.store.annotate("WS-0001", {
      heading: "Log",
      lines: [],
      metaPatch: {
        reviewer_selection: {
          kind: "agent",
          agent: "fam-reviewer",
          session_agent: "fam-reviewer",
          model: "swe-2-max",
          by: "human",
          at,
        },
      },
      actor: humanActor,
    });
    await wsr.store.annotate("WS-0003", {
      heading: "Log",
      lines: [],
      metaPatch: { reviewer_selection: { kind: "human", by: "human", at } },
      actor: humanActor,
    });
    const selectedIds = ops.next(50, undefined, reviewer).map((i) => i.meta.id);
    expect(selectedIds).toContain("WS-0001");
    expect(selectedIds).not.toContain("WS-0003");
    const otherIds = ops.next(50, undefined, otherReviewer).map((i) => i.meta.id);
    expect(otherIds).not.toContain("WS-0001");
    expect(otherIds).not.toContain("WS-0003");
    expect(otherIds).toContain("WS-0002");
  });

  it("auto-accept does not use a review from the submitter's model family", async () => {
    const wsr = await makeWs(
      `autonomy: solo\nauto_accept_after: 1m\nreview_models:\n  deep: claude-sonnet-5-6\n  quick: swe-2-high\n  deep_from_tier: heavy\n`,
      [
        {
          id: "WS-0001",
          status: "in_review",
          tier: "standard",
          submittedModel: "swe-2-flash-medium",
          aiReview: { verdict: "ok", summary: "ok", reviewerModel: "swe-2-high" },
        },
        {
          id: "WS-0002",
          status: "in_review",
          tier: "standard",
          submittedModel: "swe-2-flash-medium",
          aiReview: { verdict: "ok", summary: "ok", reviewerModel: "claude-sonnet-5-6" },
        },
        {
          id: "WS-0003",
          status: "in_review",
          tier: "standard",
          submittedModel: "swe-2-flash-medium",
          aiReview: { verdict: "ok", summary: "ok", reviewerModel: "swe-2-high", humanPermission: true },
        },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const sameFamily = ops.index.get("WS-0001")!;
    const otherFamily = ops.index.get("WS-0002")!;
    const humanPermitted = ops.index.get("WS-0003")!;
    expect(ops.modelRuleOk(sameFamily)).toBe(false);
    expect(ops.modelRuleOk(otherFamily)).toBe(true);
    expect(ops.modelRuleOk(humanPermitted)).toBe(true);
    const reviewModels = wsr.ws.config.review_models;
    wsr.ws.config.review_models = undefined;
    expect(ops.modelRuleOk(sameFamily)).toBe(false);
    expect(ops.modelRuleOk(otherFamily)).toBe(true);
    wsr.ws.config.review_models = reviewModels;
    expect(ops.autoAcceptAt(sameFamily)).toBeUndefined();
    expect(ops.autoAcceptAt(otherFamily)).toBeTruthy();
    expect(ops.autoAcceptDue(Date.now())).toContain("WS-0002");
    expect(ops.autoAcceptDue(Date.now())).not.toContain("WS-0001");

    const res = await ops.batch("accept", { ids: ["WS-0001", "WS-0002"] });
    expect(res.done).toEqual(["WS-0002"]);
    expect(res.skipped).toEqual([{ id: "WS-0001", reason: "no review by a different model" }]);
  });
});

describe("blank filter — no admission without criteria", () => {
  it("update refuses enabled:true while the resulting filter is blank", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    expect(() => d.update({ enabled: true })).toThrow(/blank/);
    expect(d.isEnabled()).toBe(false);
    // enabling is fine once a selector exists — even in the same patch
    d.update({ enabled: true, filter: "WS-*" });
    expect(d.isEnabled()).toBe(true);
  });

  it("clearing the filter while on keeps the dispatcher running but starts nothing", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "WS-*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);

    // the human clears the filter — the running child is untouched, and no
    // new pick happens even though a second ready item exists
    d.update({ filter: "" });
    expect(d.isEnabled()).toBe(true);
    expect(d.status().running).toHaveLength(1);
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
    expect(d.status().why_idle).toBe("no_filter");
  });

  it("a pushed item is still admitted with a blank filter — the push is the criteria", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "WS-NOMATCH"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
    );
    const d = dispatcher(wsr);
    d.update({ filter: "" });
    d.tick();
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(0);
    await d.pushItem("WS-0001");
    d.tick();
    await untilEvent("dispatch_start", 1);
    expect(events.filter((e) => e.kind === "dispatch_start")).toHaveLength(1);
  });
});

describe("resource admission (TE-0273 / B6)", () => {
  it("a claim on work using a full resource is refused — the refusal names the resource, the rule and the holder", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "RS-0001", type: "resource", status: "ready" },
        { id: "WS-0001", status: "ready", uses: ["RS-0001"] },
        { id: "WS-0002", status: "ready", uses: ["RS-0001"] },
        { id: "WS-0003", status: "ready" },
      ],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);

    const holder = sessions.hello("first-claimer");
    await ops.claim("WS-0001", holder); // the only slot on RS-0001

    // the manual claim runs the same admission — refusal names all three
    const second = sessions.hello("second-claimer");
    await expect(ops.claim("WS-0002", second)).rejects.toThrow(/RS-0001/);
    await expect(ops.claim("WS-0002", second)).rejects.toThrow(/capacity 1/);
    await expect(ops.claim("WS-0002", second)).rejects.toThrow(/WS-0001/);

    const d = dispatcher(wsr);
    d.tick();
    const st = d.status();
    // the refused pick's row carries the same reason; the resource node is
    // never a work pick itself
    const refused = st.matched.find((c) => c.id === "WS-0002");
    expect(refused?.admission?.ok).toBe(false);
    expect(refused?.admission?.reasons.join(" ")).toMatch(/RS-0001/);
    expect(refused?.admission?.reasons.join(" ")).toMatch(/capacity 1/);
    expect(st.matched.map((c) => c.id)).not.toContain("RS-0001");
    expect(st.running.map((r) => r.id)).toEqual(["WS-0003"]);

    // releasing the allocation admits the next claim and the next pick
    await ops.release("WS-0001", holder, "done with rpi5");
    await ops.claim("WS-0002", second);
    expect(ops.index.get("RS-0001")!.allocations).toEqual(["WS-0002"]);
  });
});

describe("urgent mail stops and resumes a dispatched child (TE-0289)", () => {
  /**
   * A real daemon + two bash fakes: agent.sh prints a stream-json session_id,
   * claims in work mode and sleeps; resume.sh records the resume env, acks
   * every M-NN its prompt names and sleeps. machine.yaml carries the
   * coder_resume_command — the rest mirrors the e2e takeover test.
   */
  const startMailFixture = async (opts: {
    resume?: boolean;
    wsExtra?: string;
    /** the resume fake answers and exits 0 — the one-shot devin -r shape */
    resumeExits?: boolean;
  }) => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");

    const serverHome = mkdtempSync(join(tmpdir(), "te-dispatch-mail-"));
    const outFile = join(serverHome, "agent.out");
    const resumeFile = join(serverHome, "resume.out");
    const agentScript = join(serverHome, "agent.sh");
    const resumeScript = join(serverHome, "resume.sh");
    writeFileSync(
      agentScript,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'BASE="$1"',
        'OUT="$2"',
        "echo '{\"session_id\":\"conv-test-1\"}'",
        '{ echo "mode=$TE_MODE"; echo "token=$TE_SESSION"; } >> "$OUT"',
        'if [ "$TE_MODE" = "work" ]; then',
        '  curl -sf -X POST "$BASE/agent/claim/$TE_ITEM" -H "X-TE-Session: $TE_SESSION" >/dev/null',
        "fi",
        '# the claim reply may still ride a mail delivery — mark it done so a',
        "# tell after this line always lands on a quiet session",
        'echo "claim_done" >> "$OUT"',
        "exec sleep 60",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      resumeScript,
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'BASE="$1"',
        'OUT="$2"',
        'CONV="$3"',
        '{ echo "mode=$TE_MODE"; echo "token=$TE_SESSION"; echo "conversation=$CONV";',
        '  echo "prompt=$TE_PROMPT"; } >> "$OUT"',
        'for mid in $(printf \'%s\' "$TE_PROMPT" | grep -o \'M-[0-9]*\' | sort -u); do',
        '  curl -sf -X POST "$BASE/agent/ack/$mid" -H "X-TE-Session: $TE_SESSION" -d \'{"reply":"resumed and acked"}\' || true',
        "done",
        opts.resumeExits ? "exit 0" : "exec sleep 60",
      ].join("\n"),
      { mode: 0o755 },
    );

    // unique to this run (the pid makes it so): a parallel run of this
    // file sweeps /proc by item id — fixture cleanup, killMarkedTree, the
    // deliverByResume dead-tree wait — and a shared marker lets a foreign
    // sweep kill this run's child mid-test or stall its resume wait
    const item = `WS-${process.pid}9001`;
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n${opts.wsExtra ?? ""}`,
      [{ id: item, status: "ready" }],
    );
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerAgentRoutes(app, ctx);
      },
    });
    if (opts.resume) {
      mkdirSync(join(home, ".teamengage"), { recursive: true });
      writeFileSync(
        join(home, ".teamengage", "machine.yaml"),
        `name: test\nrun:\n  coder_resume_command: "${resumeScript} ${handle.url} ${resumeFile} {conversation} #"\n`,
      );
    }
    wsr.ws.config.dispatch = {
      enabled: true,
      max_issues: 2,
      filter: "*",
      agents: [{ role: "coder", command: `${agentScript} ${handle.url} ${outFile} #` }],
    };
    const waitFile = async (path: string, needle: string) => {
      const deadline = Date.now() + 8000;
      for (;;) {
        try {
          if (readFileSync(path, "utf8").includes(needle)) return;
        } catch {
          /* not written yet */
        }
        if (Date.now() > deadline) return;
        await sleep(50);
      }
    };
    const d = dispatcher(wsr);
    d.setBaseUrl(handle.url);
    d.tick();
    await untilEvent("dispatch_start", 1);
    const waitClaim = async () => {
      const deadline = Date.now() + 8000;
      while (ops.index.get(item)?.claim == null && Date.now() < deadline) await sleep(40);
    };
    await waitClaim();
    // and until its reply is fully sent — the reply may carry the next mail
    // block, so a tell must land only after every /agent call has finished
    await waitFile(outFile, "claim_done");
    const cleanup = async () => {
      d.stopAll();
      await handle.close();
      for (const proc of scanProcesses()) {
        if (proc.item !== item || proc.pid === process.pid) continue;
        try {
          process.kill(proc.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      rmSync(serverHome, { recursive: true, force: true });
    };
    return { wsr, ops, d, handle, serverHome, outFile, resumeFile, waitFile, cleanup, item };
  };

  it("an urgent message with a resume_command stops the child and starts the resume command with the message and the same TE_SESSION", async () => {
    const fx = await startMailFixture({ resume: true });
    try {
      const before = fx.d.status().running[0];
      const workToken = /token=(\S+)/.exec(readFileSync(fx.outFile, "utf8"))?.[1];
      expect(workToken).toBeTruthy();

      const msg = await fx.ops.tell(fx.item, "human", "hold the deploy", {
        priority: "urgent",
      });
      await fx.d.mailSweep();
      await fx.waitFile(fx.resumeFile, "mode=mail");

      const resumed = fx.d.status().running[0];
      expect(resumed.mode).toBe("mail");
      expect(resumed.pid).not.toBe(before.pid);
      expect(pidAlive(before.pid)).toBe(false);
      const out = readFileSync(fx.resumeFile, "utf8");
      expect(out).toContain(`token=${workToken}`);
      expect(out).toContain("conversation=conv-test-1");
      expect(out).toContain("hold the deploy");
      expect(out).toContain(msg.id);
      const stored = await fx.wsr.store.mailStore.get(msg.id);
      // delivered via resume — the fake's ack may already have moved it on
      expect(stored?.delivered_via).toBe("resume");
      expect(stored?.state).not.toBe("queued");
    } finally {
      await fx.cleanup();
    }
  });

  it("the claim stays and attempts do not change after a resume stop", async () => {
    const fx = await startMailFixture({ resume: true });
    try {
      const claimBefore = fx.ops.index.get(fx.item)!.claim!;
      const attemptsBefore = fx.ops.index.get(fx.item)!.meta.attempts ?? 0;

      await fx.ops.tell(fx.item, "human", "hold the deploy", { priority: "urgent" });
      await fx.d.mailSweep();
      await fx.waitFile(fx.resumeFile, "mode=mail");

      const after = fx.ops.index.get(fx.item)!;
      expect(after.claim?.holder).toBe(claimBefore.holder);
      expect(after.meta.attempts ?? 0).toBe(attemptsBefore);
      expect(after.meta.status).toBe("in_progress");
      expect(after.meta.dispatch_blocked).toBeUndefined();
    } finally {
      await fx.cleanup();
    }
  });

  it("a normal message undelivered past message_resume_after triggers the same resume", async () => {
    const fx = await startMailFixture({ resume: true, wsExtra: `message_resume_after: "1ms"\n` });
    try {
      const msg = await fx.ops.tell(fx.item, "human", "check the logs when free", {
        priority: "normal",
      });
      await sleep(50); // let the message age past the 1ms config
      await fx.d.mailSweep();
      await fx.waitFile(fx.resumeFile, "mode=mail");

      const stored = await fx.wsr.store.mailStore.get(msg.id);
      expect(stored?.delivered_via).toBe("resume");
      expect(stored?.state).not.toBe("queued");
      expect(readFileSync(fx.resumeFile, "utf8")).toContain("check the logs when free");
    } finally {
      await fx.cleanup();
    }
  });

  it("with no resume_command the child keeps running and the message shows cannot deliver now", async () => {
    const fx = await startMailFixture({ resume: false });
    try {
      const before = fx.d.status().running[0];
      expect(before).toBeDefined();
      const msg = await fx.ops.tell(fx.item, "human", "stop now", { priority: "urgent" });
      // the flag lands inside an awaited sweep; re-sweep until it shows —
      // a store enqueue that fails under load is retried only by a new sweep
      let stored = await fx.wsr.store.mailStore.get(msg.id);
      const flagDeadline = Date.now() + 8000;
      while (stored?.delivery_problem === undefined && Date.now() < flagDeadline) {
        await fx.d.mailSweep();
        await sleep(50);
        stored = await fx.wsr.store.mailStore.get(msg.id);
      }

      expect(stored?.state).toBe("queued");
      expect(String(stored?.delivery_problem)).toContain("cannot deliver now");
      const running = fx.d.status().running;
      expect(running).toHaveLength(1);
      expect(running[0].pid).toBe(before.pid);
      expect(pidAlive(before.pid)).toBe(true);
      expect(events.filter((e) => e.kind === "dispatch_resume")).toHaveLength(0);
    } finally {
      await fx.cleanup();
    }
  });

  it("a mail delivery child's clean exit counts no failed run — two messages never block the item", async () => {
    const fx = await startMailFixture({ resume: true, resumeExits: true });
    try {
      const waitNoChildren = async () => {
        const deadline = Date.now() + 8000;
        while (fx.d.status().running.length > 0 && Date.now() < deadline) await sleep(50);
      };
      const waitClaimDead = async () => {
        const deadline = Date.now() + 8000;
        for (;;) {
          const claim = fx.ops.index.get(fx.item)?.claim;
          if (claim && fx.ops.claimDead(claim)) return;
          if (Date.now() > deadline) return;
          await sleep(50);
        }
      };
      const waitChild = async () => {
        const deadline = Date.now() + 8000;
        while (fx.d.status().running.length === 0 && Date.now() < deadline) await sleep(50);
      };

      // first urgent message: the work child stops, the one-shot mail child
      // answers and exits 0 — that exit must not book a failed run
      await fx.ops.tell(fx.item, "human", "first message", { priority: "urgent" });
      await fx.d.mailSweep();
      await fx.waitFile(fx.resumeFile, "mode=mail");
      await waitNoChildren();

      // the mail child's exit closed its session — the claim is dead, so a
      // tick re-picks the item in resume mode and spawns a fresh child
      await waitClaimDead();
      fx.d.tick();
      await waitChild();
      rmSync(fx.resumeFile, { force: true });

      // second urgent message: a second mail child answers and exits 0 —
      // before the fix this booked failure #2 and dispatch_blocked the item
      await fx.ops.tell(fx.item, "human", "second message", { priority: "urgent" });
      await fx.d.mailSweep();
      await fx.waitFile(fx.resumeFile, "mode=mail");
      await waitNoChildren();
      await waitClaimDead();

      // not blocked: the next tick resumes the item's real work again
      fx.d.tick();
      await waitChild();
      expect(fx.d.status().running).toHaveLength(1);
      expect(fx.ops.index.get(fx.item)!.meta.dispatch_blocked).toBeUndefined();
    } finally {
      await fx.cleanup();
    }
  });

  it("a conversation probe already in flight spends no try", async () => {
    // a fake devin that hangs — the 'devin list' probe it answers stays in
    // flight while a second captureConversation call early-returns
    const shimDir = mkdtempSync(join(tmpdir(), "te-devin-shim-"));
    writeFileSync(join(shimDir, "devin"), "#!/usr/bin/env bash\nsleep 3\n", { mode: 0o755 });
    const oldPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${oldPath}`;
    try {
      const wsr = await makeWs(`dispatch:\n  enabled: false\n`, []);
      const d = dispatcher(wsr);
      const entry: Parameters<Dispatcher["captureConversation"]>[0] = {
        id: "WS-0001",
        mode: "work",
        role: "coder",
        pid: 0,
        started_at: new Date().toISOString(),
        command: "devin -p --model swe-2-high --",
      };
      const first = d.captureConversation(entry);
      await sleep(100);
      const second = await d.captureConversation(entry);
      expect(second).toBeUndefined();
      // one started probe = one try; the in-flight early return spends nothing
      expect(entry.conversationTries ?? 0).toBe(1);
      await first;
    } finally {
      process.env.PATH = oldPath;
      rmSync(shimDir, { recursive: true, force: true });
    }
  });
});

describe("agent children do not inherit IDE env (TE-0496)", () => {
  it("strips IDE-integration keys, keeps the agent contract", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/x",
      TE_ITEM: "TE-0496",
      TE_MODE: "work",
      WINDSURF_EXT_HOST_PID: "99999999",
      WINDSURF_CODE: "1",
      VSCODE_PID: "1",
      ELECTRON_RUN_AS_NODE: "1",
      CHROME_DESKTOP: "x",
      SBX_CHROME_USER: "x",
      CODEIUM_ENV: "x",
      DEVIN_FD_PATH: "/tmp/fd",
    };
    const out = stripIdeEnv(env);
    for (const k of Object.keys(env)) {
      if (/^(WINDSURF|VSCODE|ELECTRON|CHROME_DESKTOP|SBX_CHROME|CODEIUM)_/.test(k) || k === "DEVIN_FD_PATH") {
        expect(out[k], k).toBeUndefined();
      } else {
        expect(out[k], k).toBe(env[k]);
      }
    }
    expect(env.WINDSURF_EXT_HOST_PID).toBe("99999999"); // input not mutated
  });
});

describe("spawned agents get TE_URL (TE-0519)", () => {
  it("a dispatcher exports its own bound base URL as TE_URL", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { EventBus } = await import("../api/events.js");

    const serverHome = mkdtempSync(join(tmpdir(), "te-dispatch-teurl-"));
    const outFile = join(serverHome, "env.out");
    const agentScript = join(serverHome, "agent.sh");
    writeFileSync(
      agentScript,
      ["#!/usr/bin/env bash", 'echo "te_url=$TE_URL" > "$1"', "exit 0"].join("\n"),
      { mode: 0o755 },
    );

    const item = `WS-${process.pid}519`;
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n`,
      [{ id: item, status: "ready" }],
    );
    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerAgentRoutes(app, ctx);
      },
    });
    wsr.ws.config.dispatch = {
      enabled: true,
      max_issues: 1,
      filter: "*",
      agents: [{ role: "coder", command: `${agentScript} ${outFile} #` }],
    };
    const d = dispatcher(wsr);
    d.setBaseUrl(handle.url);
    try {
      d.tick();
      const deadline = Date.now() + 8000;
      for (;;) {
        try {
          if (readFileSync(outFile, "utf8").includes("te_url=")) break;
        } catch {
          /* not written yet */
        }
        if (Date.now() > deadline) throw new Error("agent never recorded TE_URL");
        await sleep(50);
      }
      expect(readFileSync(outFile, "utf8").trim()).toBe(`te_url=${handle.url}`);
    } finally {
      d.stopAll();
      await handle.close();
      rmSync(serverHome, { recursive: true, force: true });
    }
  });
});

describe("spawned agents run at a lower CPU priority (TE-0571)", () => {
  it("run.nice defaults to 10 and 0 turns it off", () => {
    expect(RunConfig.parse({}).nice).toBe(10);
    expect(RunConfig.parse({ nice: 0 }).nice).toBe(0);
    expect(RunConfig.parse({ nice: 19 }).nice).toBe(19);
  });

  it("the built spawn script wraps the command in nice -n 10 by default", () => {
    expect(buildSpawnScript("devin -p --model swe-2-high --", "run", 10)).toBe(
      `nice -n 10 bash -c 'devin -p --model swe-2-high -- "$TE_PROMPT"'`,
    );
    // a dispatch command ending in a prompt flag gets the same wrap
    expect(buildSpawnScript("devin -p --", "dispatch", 10)).toBe(
      `nice -n 10 bash -c 'devin -p -- "$TE_PROMPT"'`,
    );
    // a command that places $TE_PROMPT itself is wrapped unchanged
    expect(buildSpawnScript('devin -p "$TE_PROMPT" --model x', "run", 10)).toBe(
      `nice -n 10 bash -c 'devin -p "$TE_PROMPT" --model x'`,
    );
    // compound commands keep their shell meaning inside the nested bash
    expect(buildSpawnScript("while :; do :; done", "dispatch", 10)).toBe(
      `nice -n 10 bash -c 'while :; do :; done'`,
    );
    // a single quote inside the command survives the wrap
    expect(buildSpawnScript("echo 'hi there'", "run", 10)).toBe(
      `nice -n 10 bash -c 'echo '\\''hi there'\\'' "$TE_PROMPT"'`,
    );
  });

  it("nice 0 starts the agent with no nice", () => {
    expect(buildSpawnScript("devin -p --", "run", 0)).toBe('devin -p -- "$TE_PROMPT"');
    expect(buildSpawnScript("devin -p --", "dispatch", 0)).toBe('devin -p -- "$TE_PROMPT"');
  });
});

describe("batch: dispatch filter and item search (TEO-0017)", () => {
  /** Propose and confirm an open batch through the real BatchBook, the way the shipped lifecycle writes it. */
  const openBatch = (wsr: WorkspaceRuntime, seedIds: string[]): string => {
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const batch = ops.batches.propose(
      {
        seeds: seedIds.map((id) => ({ id, reason: "tonight" })),
        end_rules: { on_empty: true },
      },
      { session: "test", machine: "test" },
    );
    ops.batches.confirm(batch.id, { session: "human", machine: "test" });
    return batch.id;
  };

  /** TEO-0016's growth write, shaped by hand here: a grown member joins the record mid-run. */
  const growMember = (wsr: WorkspaceRuntime, batchId: string, id: string, source: string) => {
    const file = join(wsr.ws.plansDir, "batches", `${batchId}.json`);
    const record = JSON.parse(readFileSync(file, "utf8"));
    record.members.push({
      id,
      kind: "grown",
      reason: `found by ${source}`,
      source,
      depth: 1,
      added_by: { session: "test", machine: "test" },
      added_at: new Date().toISOString(),
    });
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
  };

  it("filter 'batch:' matches the open batch's members, and a grown member joins the matched set on the next sweep", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 2\n  filter: "batch:"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
      ],
    );
    const batchId = openBatch(wsr, ["WS-0001", "WS-0002"]);
    const d = dispatcher(wsr);
    expect(d.status().matched.map((entry) => entry.id).sort()).toEqual(["WS-0001", "WS-0002"]);

    growMember(wsr, batchId, "WS-0003", "WS-0001");
    // no write to the item and no restart — the next board build the sweep
    // runs reads the batch record fresh and the grown member is in the set
    expect(d.status().matched.map((entry) => entry.id).sort()).toEqual(["WS-0001", "WS-0002", "WS-0003"]);
  });

  it("with no open batch the filter 'batch:' matches nothing", async () => {
    const wsr = await makeWs(
      `dispatch:\n  enabled: false\n  max_issues: 2\n  filter: "batch:"\n  agents:\n    - { role: coder, command: "sleep 30" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const d = dispatcher(wsr);
    expect(d.status().matched).toEqual([]);
  });

  it("GET /agent/query and the board search accept the batch forms and return the same item sets", async () => {
    const { startDaemon } = await import("../server/server.js");
    const { registerAgentRoutes } = await import("../../agent/http.js");
    const { registerApiRoutes } = await import("../api/api.js");
    const { EventBus } = await import("../api/events.js");

    const serverHome = mkdtempSync(join(tmpdir(), "te-batch-search-"));
    const wsr = await makeWs(`dispatch:\n  enabled: false\n  filter: "batch:"\n`, [
      { id: "WS-0001", status: "ready" },
      { id: "WS-0002", status: "ready" },
      { id: "WS-0003", status: "ready" },
      { id: "WS-0004", status: "ready" },
    ]);
    const batchId = openBatch(wsr, ["WS-0001", "WS-0002"]);
    growMember(wsr, batchId, "WS-0003", "WS-0001");
    // WS-0004 stays outside the batch

    const ctx = {
      home: serverHome,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions,
      bus: new EventBus(),
      dispatchers: new Map(),
    };
    const handle = await startDaemon({
      home: serverHome,
      port: 0,
      health: () => ({ machine: "test", workspaces: ["ws"] }),
      register: async (app) => {
        registerApiRoutes(app, ctx);
        registerAgentRoutes(app, ctx);
      },
    });
    try {
      const boardIds = async (q: string): Promise<string[]> => {
        const r = await fetch(`${handle.url}/api/items?ws=ws&q=${encodeURIComponent(q)}`, {
          headers: { authorization: `Bearer ${handle.token}` },
        });
        expect(r.status).toBe(200);
        const rows = (await r.json()) as Array<{ id: string }>;
        return rows.map((row) => row.id).sort();
      };
      const hello = await fetch(`${handle.url}/agent/hello`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: "batch-search-probe" }),
      });
      const token = /^token (\S+)/m.exec(await hello.text())?.[1];
      expect(token).toBeDefined();
      const agentIds = async (q: string): Promise<string[]> => {
        const r = await fetch(
          `${handle.url}/agent/query?q=${encodeURIComponent(q)}&fields=id`,
          { headers: { "x-te-session": token! } },
        );
        expect(r.status).toBe(200);
        const text = await r.text();
        if (/^no matches/m.test(text)) return [];
        return text
          .split("\n")
          .filter((line) => /^WS-\d/.test(line))
          .sort();
      };

      // every form answers the same set on both seats
      const forms: Array<[string, string[]]> = [
        ["batch:", ["WS-0001", "WS-0002", "WS-0003"]],
        ["batch:seed", ["WS-0001", "WS-0002"]],
        ["batch:grown", ["WS-0003"]],
        [`batch:${batchId}`, ["WS-0001", "WS-0002", "WS-0003"]],
        ["-batch:", ["WS-0004"]],
      ];
      for (const [q, expected] of forms) {
        expect(await boardIds(q), `board search '${q}'`).toEqual(expected);
        expect(await agentIds(q), `agent query '${q}'`).toEqual(expected);
      }
      // case converts on both seats, never refuses
      expect(await boardIds("BATCH:SEED")).toEqual(["WS-0001", "WS-0002"]);
      expect(await agentIds("Batch:Grown")).toEqual(["WS-0003"]);
      // a batch word combines with plain text — every word must hit
      expect(await boardIds("batch: WS-0001")).toEqual(["WS-0001"]);
      // a bad spec is a clear error on both seats
      const badBoard = await fetch(`${handle.url}/api/items?ws=ws&q=${encodeURIComponent("batch:foo")}`, {
        headers: { authorization: `Bearer ${handle.token}` },
      });
      expect(badBoard.status).toBe(400);
      expect(await badBoard.text()).toMatch(/batch:seed, batch:grown, or batch:B-NNNN/);
      const badAgent = await fetch(`${handle.url}/agent/query?q=${encodeURIComponent("batch:foo")}`, {
        headers: { "x-te-session": token! },
      });
      expect(await badAgent.text()).toMatch(/batch:seed, batch:grown, or batch:B-NNNN/);
    } finally {
      await handle.close();
      rmSync(serverHome, { recursive: true, force: true });
    }
  });

  it("the fixed-steward amend planner round-trips a batch: clause in a rewritten scope", async () => {
    const { planExclusiveStewardAmend } = await import("../mandate/exclusive.js");
    const itemOne: RunItem = { id: "WS-0001", status: "ready", title: "WS-0001" };
    const itemTwo: RunItem = { id: "WS-0002", status: "ready", title: "WS-0002" };
    const plan = planExclusiveStewardAmend({
      target: { id: "M-0001", fixed: "light", scope: "WS-0001" },
      stewards: [
        { id: "M-0001", fixed: "light", scope: "WS-0001" },
        { id: "M-0002", fixed: "full", scope: "batch:, WS-0002" },
      ],
      scope: "WS-0002",
      items: [itemOne, itemTwo],
    });
    // the move rewrites M-0002's scope through the canonical spelling — the
    // batch clause survives byte-identical instead of degrading, so a
    // batch-scoped steward keeps its scope through any later amend
    expect(plan.moves.map((move) => move.item)).toEqual(["WS-0002"]);
    expect(plan.scopes["M-0002"]).toBe("batch:, WS-0002, -WS-0002");
    for (const expr of ["batch:seed", "batch:grown", "batch:B-0001"]) {
      const again = planExclusiveStewardAmend({
        target: { id: "M-0001", fixed: "light", scope: "WS-0001" },
        stewards: [
          { id: "M-0001", fixed: "light", scope: "WS-0001" },
          { id: "M-0002", fixed: "full", scope: `${expr}, WS-0002` },
        ],
        scope: "WS-0002",
        items: [itemOne, itemTwo],
      });
      expect(again.scopes["M-0002"]).toBe(`${expr}, WS-0002, -WS-0002`);
    }
  });
});
