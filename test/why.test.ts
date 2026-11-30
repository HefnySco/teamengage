import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";

/**
 * TE-0407: `why <id> [field|record]` — who wrote a stored value, when, and
 * on what basis. A status answers with the event that set it plus the
 * record the call wrote; a record answers with its actor/at/basis and its
 * supersede chain (newest first, the oldest last); a pre-contract record
 * answers `basis unknown` — never an error. Three printed steps at most.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;

const url = (p: string) => `${daemon.url}${p}`;

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(url(path), {
    method,
    headers: {
      authorization: `Bearer ${daemon.token}`,
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

async function hello(agent: string): Promise<string> {
  const r = await call("POST", "/agent/hello", { body: { agent } });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

const ops = () =>
  new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions, ctx.workspaces.get("ws")!.links, home);

const SUBMIT = { summary: "made the change", tests: "n/a" };
const NONE = { text: "none" };
const AH = {
  problem: "the work misses the checks",
  recommendation: "fix and resubmit",
  options: ["send it back", "I will check"],
};

const claimSubmit = async (id: string, agent: string, body: Record<string, unknown> = {}) => {
  const t = await hello(agent);
  expect((await call("POST", `/agent/claim/${id}`, { token: t })).text).toMatch(/^claimed/);
  const r = await call("POST", `/agent/submit/${id}`, { token: t, body: { ...SUBMIT, ...body } });
  return { token: t, res: r };
};

const why = async (id: string, what?: string) =>
  (await ops().why(id, what)).lines;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-why-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WY"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WY\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  const item = (n: string, extra = "", body = "## Summary\nx\n") =>
    writeFileSync(
      join(plans, "items", "WY", `WY-${n}.md`),
      `---\nid: WY-${n}\ntype: task\ntitle: why ${n}\nstatus: ready\nversion: 1\n${extra}---\n\n${body}`,
    );
  // WY-0001 goes through review; WY-0002 harvests a lesson; WY-0003 holds a
  // check for verify + a supersede; WY-0004 keeps a pre-contract log line;
  // WY-0005 takes a field write and an issues verdict.
  item("0001");
  item("0002", "domains: [whytest]\n");
  item("0003", "", '## Summary\nx\n\n## Checks\n- name: lint\n  run: "true"\n');
  item("0004", "", "## Summary\nx\n\n## Log\n- an old note from before the contract\n");
  item("0005");
  for (const a of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", a, { cwd: plans });
  }
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  watcher = new PlansWatcher(store, { debounceMs: 50 });
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store, watcher }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  await watcher.start();
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("why <id> — the status (TE-0407)", () => {
  it("a submitted item answers with the submit event and the call that caused it", async () => {
    const { res } = await claimSubmit("WY-0001", "why-holder");
    expect(res.status).toBe(200);

    const lines = await why("WY-0001");
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines[0]).toContain("status in_review — submit");
    expect(lines[0]).toContain("by why-holder@test");
    expect(lines[0]).toContain("in_progress → in_review");
    expect(lines[1]).toContain("basis: call submit");
  });

  it("an issues verdict answers with the review event and the review record as basis", async () => {
    const { res } = await claimSubmit("WY-0005", "why-five-holder");
    expect(res.status).toBe(200);
    const reviewer = await hello("why-five-rev");
    const rv = await call("POST", "/agent/review/WY-0005", {
      token: reviewer,
      body: {
        verdict: "issues",
        summary: "The change misses the check.",
        ask_human: AH,
        lesson: NONE,
      },
    });
    expect(rv.status).toBe(200);
    expect(ops().index.get("WY-0005")?.meta.status).toBe("in_progress");

    const lines = await why("WY-0005");
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines[0]).toContain("status in_progress — review");
    expect(lines[0]).toContain("by why-five-rev@test");
    expect(lines[1]).toContain("basis:");
    expect(lines[1]).toContain("review:");
    expect(lines[1]).toContain("issues");
  });

  it("why <id> <field> names the write that set the field", async () => {
    const r = await call("POST", "/api/items/WY-0005/deps", {
      body: { depends_on: ["WY-0001"] },
    });
    expect(r.status).toBe(200);

    const lines = await why("WY-0005", "depends_on");
    expect(lines.length).toBeLessThanOrEqual(3);
    expect(lines[0]).toContain("depends_on");
    expect(lines[0]).toContain("by human");
  });
});

describe("why <id> <record> and the supersede chain (TE-0407)", () => {
  it("a superseded evidence line shows newest correction first, the oldest last", async () => {
    const t = await hello("why-ev-holder");
    expect((await call("POST", "/agent/claim/WY-0003", { token: t })).text).toMatch(/^claimed/);
    const v = await call("POST", "/api/items/WY-0003/verify", {
      body: { check: "lint", exit_code: 0, passed: true, commit: "0123456789abcdef" },
    });
    expect(v.status).toBe(200);

    const s = await ops().supersede("WY-0003", "human", {
      line: "verified: lint — passed",
      correct: "verified: lint — not passed",
      reason: "flaky run",
    });
    expect(s).toBeDefined();

    const lines = await why("WY-0003", "evidence");
    // newest correction first, the superseded verified line last
    expect(lines[0]).toContain("supersedes");
    expect(lines[0]).toContain("not passed");
    const lastRecord = lines.findLast((l) => l.includes("evidence:"));
    expect(lastRecord).toContain("verified: lint — passed");
    expect(lastRecord).toContain("superseded");
    expect(lines.length).toBeLessThanOrEqual(3);
  });

  it("a pre-contract record answers basis unknown — not an error", async () => {
    const lines = await why("WY-0004", "log");
    expect(lines[0]).toContain("an old note from before the contract");
    expect(lines.join("\n")).toContain("basis unknown");
    expect(lines.length).toBeLessThanOrEqual(3);
  });
});

describe("why on a lesson (TE-0407)", () => {
  it("the lesson line shows the source item and the human accept event", async () => {
    const { res } = await claimSubmit("WY-0002", "why-lesson-holder", {
      lesson: { text: "the record stream keeps the writer on every line" },
    });
    expect(res.status).toBe(200);
    // the human accepts the item — the lesson's basis names that event
    const acc = await call("POST", "/api/items/WY-0002/accept", {});
    expect(acc.status).toBe(200);
    const pending = await ops().pendingLessons();
    const p = pending.find((x) => x.text.includes("record stream keeps the writer"))!;
    expect(p.source).toBe("WY-0002");
    const settled = await ops().settleLesson(p.n, "approved");
    expect(settled.domain).toBe("whytest");

    const lines = await why("#whytest");
    expect(lines[0]).toContain("the record stream keeps the writer");
    const joined = lines.join("\n");
    expect(joined).toContain("basis: item WY-0002");
    expect(joined).toContain("accept by human");
    expect(lines.length).toBeLessThanOrEqual(3);
  });
});

describe("the surfaces agree (TE-0407)", () => {
  it("the agent call and `te why` print the same lines", async () => {
    const token = await hello("why-parity");
    const agent = await call("GET", "/agent/why/WY-0001", { token });
    expect(agent.status).toBe(200);

    const cli = resolve("dist/cli/main.js");
    expect(existsSync(cli)).toBe(true);
    // async spawn — the daemon lives in this process; spawnSync would block it
    const out = await new Promise<string>((res, rej) => {
      const p = spawn("node", [cli, "why", "WY-0001"], {
        env: { ...process.env, TEAMENGAGE_HOME: home },
      });
      let o = "";
      p.stdout.on("data", (c) => (o += c));
      p.on("close", (code) => (code === 0 ? res(o) : rej(new Error(`te why exited ${code}`))));
    });

    const norm = (s: string) => s.trim().split("\n").map((x) => x.trim()).filter(Boolean);
    expect(norm(out)).toEqual(norm(agent.text));
  });
});
