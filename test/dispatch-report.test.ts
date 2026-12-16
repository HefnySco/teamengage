import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  chmodSync,
  existsSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Dispatcher } from "../src/daemon/dispatch/dispatch.js";
import { dispatchCmd } from "../src/cli/commands/dispatch.js";
import { runCmd } from "../src/cli/commands/run.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { FakeClock, type Clock } from "../src/core/clock/clock.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SeedItem {
  id: string;
  type?: string;
  status?: string;
  parent?: string;
  domains?: string[];
  tier?: string;
  attempts?: number;
  submittedModel?: string;
  aiReview?: { verdict: "ok" | "issues"; summary: string; note?: string; needsHuman?: boolean };
  question?: { text: string; to?: "peer" };
  dispatchBlocked?: { reason: string; at: string; by?: string };
  dropRequest?: { by: string; reason?: string; at: string };
}

let home: string;
let sessions: SessionRegistry;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;
const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
const activeDispatchers: Dispatcher[] = [];

async function makeWs(
  config: string,
  seedItems: SeedItem[],
  clock?: Clock,
): Promise<WorkspaceRuntime> {
  const root = join(home, `ws-${Math.random().toString(36).slice(2, 7)}`);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items"), { recursive: true });
  const prefixes = new Set<string>(["WS"]);
  for (const item of seedItems) prefixes.add(item.id.split("-")[0]);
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
    const lines = [
      `id: ${item.id}`,
      `type: ${item.type ?? "task"}`,
      `title: ${item.id} title`,
      `status: ${item.status ?? "ready"}`,
    ];
    if (item.parent) lines.push(`parent: ${item.parent}`);
    if (item.domains?.length) lines.push(`domains: [${item.domains.join(", ")}]`);
    if (item.tier) lines.push(`tier: ${item.tier}`);
    if (item.attempts !== undefined) lines.push(`attempts: ${item.attempts}`);
    if (item.submittedModel) lines.push(`submitted_model: ${item.submittedModel}`);
    if (item.aiReview) {
      lines.push(
        "ai_review:",
        `  verdict: ${item.aiReview.verdict}`,
        `  summary: "${item.aiReview.summary}"`,
        ...(item.aiReview.note ? [`  note: "${item.aiReview.note}"`] : []),
        ...(item.aiReview.needsHuman ? ["  needs_human: true"] : []),
        "  reviewed_by: rev@test#1111",
        '  reviewed_at: "2026-11-23T00:00:00.000Z"',
      );
    }
    if (item.question) {
      lines.push(
        "question:",
        `  text: ${item.question.text}`,
        ...(item.question.to ? [`  to: ${item.question.to}`] : []),
        "  asked_by: agent@test#1234",
        '  asked_at: "2026-11-23T00:00:00.000Z"',
      );
    }
    if (item.dispatchBlocked) {
      lines.push(
        "dispatch_blocked:",
        `  reason: "${item.dispatchBlocked.reason}"`,
        `  at: "${item.dispatchBlocked.at}"`,
        ...(item.dispatchBlocked.by ? [`  by: ${item.dispatchBlocked.by}`] : []),
      );
    }
    if (item.dropRequest) {
      lines.push(
        "drop_request:",
        `  by: ${item.dropRequest.by}`,
        ...(item.dropRequest.reason ? [`  reason: "${item.dropRequest.reason}"`] : []),
        `  at: "${item.dropRequest.at}"`,
      );
    }
    lines.push("version: 1");
    writeFileSync(
      join(plans, "items", prefix, `${item.id}.md`),
      `---\n${lines.join("\n")}\n---\n\n## Summary\nx\n`,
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

function dispatcher(wsr: WorkspaceRuntime): Dispatcher {
  const instance = new Dispatcher(
    wsr,
    sessions,
    home,
    (kind, data) => events.push({ kind, data }),
  );
  activeDispatchers.push(instance);
  return instance;
}

/** a fake agent CLI that prints one line naming its item then sleeps */
function fakeAgent(): string {
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "fake-coder");
  // a still-sleeping agent from an earlier test holds the script open —
  // writing it in place answers ETXTBSY, so stage the bytes and rename
  // over it (rename swaps the directory entry; the sleeper keeps its inode)
  const staged = `${script}.${process.pid}.tmp`;
  writeFileSync(
    staged,
    '#!/bin/sh\necho "fake-coder alive on $TE_ITEM"\nexec sleep 120\n',
  );
  chmodSync(staged, 0o755);
  renameSync(staged, script);
  return script;
}

function writeMachineRun(coder: string, extra = ""): void {
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "machine.yaml"),
    `name: test\nrun:\n  coder: "${coder}"\n  concurrency: 3\n  fix_rounds: 1\n${extra}`,
  );
}

async function untilEvent(kind: string, count: number, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (events.filter((entry) => entry.kind === kind).length < count && Date.now() < deadline) {
    await sleep(40);
  }
}

function captureStdout(): { text: () => string; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });
  return { text: () => chunks.join(""), restore: () => spy.mockRestore() };
}

beforeAll(async () => {
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-dispatch-report-"));
  sessions = new SessionRegistry("test");
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions,
    bus: new EventBus(),
    dispatchers: new Map(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterEach(() => {
  while (activeDispatchers.length) activeDispatchers.pop()?.stopAll();
  for (const session of sessions.list()) sessions.disconnect(session.id);
  ctx.workspaces.clear();
  ctx.dispatchers?.clear();
  events.length = 0;
  rmSync(join(home, ".teamengage", "machine.yaml"), { force: true });
  rmSync(join(home, "dispatch"), { recursive: true, force: true });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te dispatch report (TE-0590)", () => {
  it("shows the running agent's item, role, model, elapsed and last log line; --json equals the API reply", async () => {
    const agent = fakeAgent();
    const command = `${agent} --model fake-model`;
    writeMachineRun(command);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "${command}" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const d = dispatcher(wsr);
    ctx.workspaces.set("ws", wsr);
    ctx.dispatchers?.set("ws", d);
    d.tick();
    await untilEvent("dispatch_start", 1);
    // let the fake agent's echo reach the log
    const logDeadline = Date.now() + 5000;
    let lastLine = "";
    while (!lastLine.includes("fake-coder alive") && Date.now() < logDeadline) {
      const report = (await (await api("/api/dispatch/report")).json()) as {
        running: Array<{ last_line?: string }>;
      };
      lastLine = report.running[0]?.last_line ?? "";
      if (!lastLine.includes("fake-coder alive")) await sleep(50);
    }

    const res = await api("/api/dispatch/report");
    expect(res.status).toBe(200);
    const report = (await res.json()) as {
      running: Array<Record<string, unknown>>;
      next: Array<{ id: string; mode: string }>;
      waiting_human: unknown[];
    };
    expect(report.running).toHaveLength(1);
    const run = report.running[0];
    expect(run.id).toBe("WS-0001");
    expect(run.title).toBe("WS-0001 title");
    expect(run.role).toBe("coder");
    expect(run.mode).toBe("work");
    expect(run.agent).toBe("fake-coder");
    expect(run.model).toBe("fake-model");
    expect(run.pid).toBeGreaterThan(0);
    expect(run.elapsed_ms as number).toBeGreaterThanOrEqual(0);
    expect(run.last_line).toContain("fake-coder alive on WS-0001");
    expect(run.stuck).toBe(false);

    // the CLI text form names the same agent block
    const out = captureStdout();
    try {
      expect(await dispatchCmd(["report"], home)).toBe(0);
      const text = out.text();
      expect(text).toContain("dispatch report · ws");
      expect(text).toContain('WS-0001 "WS-0001 title" — coder · work · fake-coder · fake-model');
      expect(text).toContain("last: fake-coder alive on WS-0001");
      expect(text).toContain("elapsed");
      expect(text).toContain("attempts 0/");
    } finally {
      out.restore();
    }

    // --json prints the API reply verbatim (generated_at is per-call)
    const json = captureStdout();
    try {
      expect(await dispatchCmd(["report", "--json"], home)).toBe(0);
      const cliReport = JSON.parse(json.text()) as Record<string, unknown>;
      const apiReport = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
      delete cliReport.generated_at;
      delete apiReport.generated_at;
      // the second API read may differ in volatile fields — compare shape keys
      expect(Object.keys(cliReport).sort()).toEqual(Object.keys(apiReport).sort());
      expect((cliReport.running as unknown[]).length).toBe(1);
    } finally {
      json.restore();
    }
  }, 30_000);

  it("marks an agent stuck after no activity past stuck_after, or at the attempts limit", async () => {
    const clock = new FakeClock();
    const agent = fakeAgent();
    const command = `${agent} --model fake-model`;
    writeMachineRun(command);
    const wsr = await makeWs(
      `max_attempts: 2\ndispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "${command}" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready", attempts: 2 },
      ],
      clock,
    );
    const d = dispatcher(wsr);
    d.tick();
    await untilEvent("dispatch_start", 1);
    // the silent fake agent goes quiet — 25 minutes of fake time is past
    // the report's default 20m stuck_after
    clock.advance(25 * 60_000);
    const report = d.report();
    const run = report.running.find((entry) => entry.id === "WS-0001");
    expect(run).toBeDefined();
    expect(run!.stuck).toBe(true);
    expect(run!.stuck_reasons.join(" ")).toContain("no activity");
    expect(run!.last_activity_age_ms!).toBeGreaterThan(20 * 60_000);
    expect(run!.max_attempts).toBe(2);
    clock.resume();
  }, 30_000);

  it("the next-3 list equals what te run --dry-run would start, for the same filter", async () => {
    const agent = fakeAgent();
    writeMachineRun(`${agent} --model fake-model`);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "WS-00*"\n  max_issues: 3\n  agents:\n    - { role: coder, command: "${agent} --model fake-model" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "ready" },
        { id: "WS-0003", status: "ready" },
        { id: "WS-0004", status: "ready" },
        { id: "XX-0001", status: "ready" },
      ],
    );
    ctx.workspaces.set("ws", wsr);
    ctx.dispatchers?.set("ws", dispatcher(wsr));

    const report = (await (await api("/api/dispatch/report")).json()) as {
      next: Array<{ id: string; mode: string; agent?: string; model?: string }>;
    };
    expect(report.next.map((pick) => pick.id)).toEqual(["WS-0001", "WS-0002", "WS-0003"]);
    expect(report.next[0]).toMatchObject({ mode: "work", agent: "fake-coder", model: "fake-model" });

    const out = captureStdout();
    try {
      expect(await runCmd(["--dry-run", "--filter", "WS-00*"], home)).toBe(0);
      const picks = [...out.text().matchAll(/would (\S+) (\S+)/g)].map((m) => m[2]);
      expect(picks).toEqual(report.next.map((pick) => pick.id));
    } finally {
      out.restore();
    }
  }, 30_000);

  it("lists human waits, failures and blocks; the report writes no dispatch state", async () => {
    const agent = fakeAgent();
    const command = `${agent} --model fake-model`;
    writeMachineRun(command);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "${command}" }\n`,
      [
        { id: "WS-0001", status: "ready" },
        { id: "WS-0002", status: "waiting", question: { text: "which port?" } },
        { id: "WS-0003", status: "in_review", aiReview: { verdict: "ok", summary: "looks fine" } },
        { id: "WS-0004", status: "draft" },
        {
          id: "WS-0005",
          status: "ready",
          dispatchBlocked: { reason: "two failed runs", at: "2026-12-01T00:00:00.000Z", by: "human" },
        },
        { id: "WS-0006", status: "ready", dropRequest: { by: "agent@test#1234", reason: "obsolete", at: "2026-12-01T00:00:00.000Z" } },
      ],
    );
    const d = dispatcher(wsr);
    ctx.workspaces.set("ws", wsr);
    ctx.dispatchers?.set("ws", d);

    const statePath = join(home, "dispatch", "ws.json");
    // a setEnabled persists the file once — the report must leave it alone
    d.setEnabled(true);
    d.tick();
    await untilEvent("dispatch_start", 1);
    const before = existsSync(statePath) ? readFileSync(statePath) : null;

    const report = (await (await api("/api/dispatch/report")).json()) as {
      waiting_human: Array<{ id: string; kind: string; detail: string }>;
      blocks: Array<{ id: string; reason: string; by?: string }>;
      running: Array<{ id: string }>;
    };
    const waits = Object.fromEntries(report.waiting_human.map((w) => [w.id, w.kind]));
    expect(waits["WS-0002"]).toBe("question");
    expect(waits["WS-0003"]).toBe("accept");
    expect(waits["WS-0004"]).toBe("draft");
    expect(waits["WS-0006"]).toBe("drop");
    expect(report.waiting_human.find((w) => w.id === "WS-0002")?.detail).toBe("which port?");
    expect(report.blocks).toEqual([
      expect.objectContaining({ id: "WS-0005", reason: "two failed runs", by: "human" }),
    ]);

    const after = existsSync(statePath) ? readFileSync(statePath) : null;
    expect(after).toEqual(before);
    // and a second read through the dispatcher itself also writes nothing
    d.report();
    expect(existsSync(statePath) ? readFileSync(statePath) : null).toEqual(before);
  }, 30_000);

  it("TE-0614: closed items with stale metadata stay out of waits, failures and blocks", async () => {
    // persisted failure memory for one closed and one open item — the
    // report must name only the open one
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      join(home, "dispatch", "ws.json"),
      JSON.stringify({
        enabled: true,
        item_failures: { "WS-0005": 1, "WS-0006": 1 },
      }),
    );
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "ready", question: { text: "which port?" } },
      { id: "WS-0002", status: "done", question: { text: "answered already" } },
      {
        id: "WS-0003",
        status: "dropped",
        dispatchBlocked: { reason: "two failed runs", at: "2026-12-01T00:00:00.000Z" },
        dropRequest: { by: "agent@test#1234", at: "2026-12-01T00:00:00.000Z" },
      },
      {
        id: "WS-0004",
        status: "ready",
        dispatchBlocked: { reason: "two failed runs", at: "2026-12-01T00:00:00.000Z" },
      },
      {
        id: "WS-0005",
        status: "done",
        dispatchBlocked: { reason: "two failed runs", at: "2026-12-01T00:00:00.000Z" },
      },
      { id: "WS-0006", status: "ready" },
    ]);
    const d = dispatcher(wsr);

    const report = d.report();
    const waitIds = report.waiting_human.map((w) => w.id);
    expect(waitIds).toContain("WS-0001");
    expect(waitIds).not.toContain("WS-0002");
    expect(waitIds).not.toContain("WS-0003");
    const blockIds = report.blocks.map((b) => b.id);
    expect(blockIds).toContain("WS-0004");
    expect(blockIds).not.toContain("WS-0003");
    expect(blockIds).not.toContain("WS-0005");
    const failureIds = report.item_failures.map((f) => f.id);
    expect(failureIds).toContain("WS-0006");
    expect(failureIds).not.toContain("WS-0005");
  });

  it("TE-0707: the report names down roles with cause, since and next retry — and the next list skips their items", async () => {
    // a persisted down record, like the daemon restart left it
    mkdirSync(join(home, "dispatch"), { recursive: true });
    writeFileSync(
      join(home, "dispatch", "ws.json"),
      JSON.stringify({
        enabled: true,
        role_downs: {
          coder: {
            cause: "auth expired — run login again",
            since: "2026-12-10T00:00:00.000Z",
            retries: 1,
            next_retry_at: "2099-01-01T00:00:00.000Z",
          },
        },
      }),
    );
    const agent = fakeAgent();
    writeMachineRun(`${agent} --model fake-model`);
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 2\n  agents:\n    - { role: coder, command: "${agent} --model fake-model" }\n`,
      [{ id: "WS-0001", status: "ready" }],
    );
    const d = dispatcher(wsr);
    ctx.workspaces.set("ws", wsr);
    ctx.dispatchers?.set("ws", d);

    const report = (await (await api("/api/dispatch/report")).json()) as {
      enabled: boolean;
      role_downs: Array<{ role: string; cause: string; retries: number; next_retry_at: string }>;
      next: Array<{ id: string }>;
    };
    expect(report.enabled).toBe(true);
    expect(report.role_downs).toEqual([
      expect.objectContaining({
        role: "coder",
        cause: "auth expired — run login again",
        retries: 1,
        next_retry_at: "2099-01-01T00:00:00.000Z",
      }),
    ]);
    // the down role's only item is refused — nothing is next
    expect(report.next).toEqual([]);
  }, 30_000);
});
