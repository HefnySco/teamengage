import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus, registerEventRoutes } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { appendLesson, readLessons, pendingLessons } from "../src/core/files/lessons.js";
import { adviseCmd } from "../src/cli/commands/advise.js";

/**
 * TE-0427: the advisor recommends accept, merge or drop on each pending
 * lesson — advise lesson:<n> stores one record per candidate; the advice
 * page shows them as one `lessons` group with one batch button per action.
 * Nothing lands in lessons/<domain>.md before the human clicks — the batch
 * ops are human-only, and a merge leaves one line, not two.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

function item(id: string, status = "draft", extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${daemon.url}${path}`, {
    method,
    headers: opts.token ? { [SESSION_HEADER]: opts.token } : {},
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

async function hello(agent: string, model?: string): Promise<string> {
  const r = await call("POST", "/agent/hello", { body: { agent, ...(model ? { model } : {}) } });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

const adviseOn = (token: string, id: string, body: Record<string, unknown>) =>
  call("POST", `/agent/advise/${id}`, { token, body });

const ops = () => {
  const wsr = ctx.workspaces.get("ws")!;
  return new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
};

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const origLog = console.log;
  const origWrite = process.stderr.write.bind(process.stderr);
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  process.stderr.write = ((s: unknown) => {
    lines.push(String(s));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await fn(), text: lines.join("\n") };
  } finally {
    console.log = origLog;
    process.stderr.write = origWrite;
  }
}

const lessonLines = async (domain = "test") => readFileSync(join(plans, "lessons", `${domain}.md`), "utf8");

const grouped = async () =>
  (await (await api("/api/advice")).json()) as Record<
    string,
    Array<{ item: string; action: string; n?: number; domain?: string; text?: string }>
  >;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-lesson-advice-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // the lesson domain exists because an item carries it (knownDomains rule)
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    item("WS-0001", "ready", "domains: [test]\n"),
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  store.onEvent = (ev) => ctx.bus.publish(ev);
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
      registerAgentRoutes(app, ctx);
    },
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("lesson advice (TE-0427)", () => {
  it("advise lesson:<n> stores one record per candidate — accept, merge and drop", async () => {
    // one existing line the merge advice can name; three candidates, the
    // first two with a source item
    await appendLesson(plans, "test", "s@m#0", "a stale daemon holds the port; kill it first", "2026-11-01T00:00:00Z", { machine: "test" });
    const offerer = ctx.sessions.hello("offerer", { model: "model-a" });
    await ops().lesson(offerer, "test", "kill the stale daemon before a rebuild", "WS-0001");
    await ops().lesson(offerer, "test", "run typecheck before submit", "WS-0001");
    await ops().lesson(offerer, "test", "a third candidate worth keeping");
    expect((await pendingLessons(plans)).map((p) => p.n)).toEqual([1, 2, 3]);

    // the offering model may not advise its own candidates
    const same = await hello("twin", "model-a");
    expect(
      (
        await adviseOn(same, "lesson:1", {
          action: "accept",
          plain: "keep it",
          reason: "it saved me time",
          risk: "low",
        })
      ).status,
    ).toBe(403);

    const advisor = await hello("advisor", "model-b");
    // bad n, bad action, merge without a target and a target that does not exist
    expect(
      (await adviseOn(advisor, "lesson:99", { action: "accept", plain: "p", reason: "r", risk: "low" })).status,
    ).toBe(404);
    const badAction = await adviseOn(advisor, "lesson:1", { action: "hold", plain: "p", reason: "r", risk: "low" });
    expect(badAction.status).toBe(403);
    expect(badAction.text).toContain("accept, merge, drop");
    expect(
      (await adviseOn(advisor, "lesson:1", { action: "merge", plain: "p", reason: "r", risk: "low" })).status,
    ).toBe(400);
    expect(
      (
        await adviseOn(advisor, "lesson:1", {
          action: "merge",
          plain: "p",
          reason: "r",
          risk: "low",
          option: "#test:9",
        })
      ).status,
    ).toBe(400);

    for (const [n, body] of [
      [1, { action: "merge", plain: "merge — the daemon-kill line already says it", reason: "same advice", risk: "low", option: "#test:1" }],
      [2, { action: "accept", plain: "accept — a real trap for new agents", reason: "it cost a retry", risk: "low" }],
      [3, { action: "drop", plain: "drop — too vague to act on", reason: "no actionable content", risk: "medium" }],
    ] as const) {
      const r = await adviseOn(advisor, `lesson:${n}`, body);
      expect(r.status).toBe(200);
      expect(r.text).toContain(`advised lesson:${n}`);
    }
    const rec = JSON.parse(readFileSync(join(plans, "advice", "test", "lesson-2.json"), "utf8"));
    expect(rec).toMatchObject({ item: "lesson:2", action: "accept", risk: "low", machine: "test" });

    const g = await grouped();
    expect(g.lessons.map((r) => r.item)).toEqual(["lesson:1", "lesson:2", "lesson:3"]);
    expect(g.lessons.map((r) => r.action)).toEqual(["merge", "accept", "drop"]);
    expect(g.lessons[0].option).toBe("#test:1");
    // the served record carries the candidate's text, domain and source
    expect(g.lessons[1]).toMatchObject({ domain: "test", source: "WS-0001" });
    expect(g.lessons[1].text).toContain("typecheck");
  });

  it("te advise prints them in a lessons group", async () => {
    const { code, text } = await capture(() => adviseCmd([], home));
    expect(code).toBe(0);
    expect(text).toMatch(/(^|\n)lessons\n/);
    const lessons = text.slice(text.match(/(^|\n)lessons\n/)!.index!);
    expect(lessons).toContain("lesson:1");
    expect(lessons).toContain("lesson:2");
    expect(lessons).toContain("lesson:3");
    // a merge line shows its named target
    expect(lessons).toContain("→ #test:1");
  });

  it("an agent session cannot settle a lesson — the batch ops are human-only", async () => {
    const agent = await hello("sneaky", "model-z");
    const r = await api("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json", [SESSION_HEADER]: agent },
      body: JSON.stringify({ op: "lesson_accept", ids: ["lesson:2"] }),
    });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain("human-only");
    // nothing was written — still 3 candidates, one line in the domain file
    expect((await pendingLessons(plans))).toHaveLength(3);
    expect((await readLessons(plans, "test"))).toHaveLength(1);
  });

  it("a batch accept writes each lesson to lessons/<domain>.md with its source item", async () => {
    const r = await api("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "lesson_accept", ids: ["lesson:2"] }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { done: string[]; skipped: unknown[] };
    expect(body.done).toEqual(["lesson:2"]);
    expect(body.skipped).toEqual([]);
    const raw = await lessonLines();
    expect((await readLessons(plans, "test"))).toHaveLength(2);
    expect(raw).toContain("run typecheck before submit");
    // the written line carries the source item as its basis
    expect(raw).toContain("item:WS-0001");
    // its advice leaves the group — the candidate is settled
    expect((await grouped()).lessons.map((x) => x.item)).toEqual(["lesson:1", "lesson:3"]);
  });

  it("a batch merge folds the candidate into the named line — one line, not two", async () => {
    const r = await api("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "lesson_merge", pairs: [{ id: "lesson:1", option: "#test:1" }] }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { done: string[] };
    expect(body.done).toEqual(["lesson:1"]);
    const lines = await readLessons(plans, "test");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("a stale daemon holds the port");
    expect((await pendingLessons(plans)).map((p) => p.n)).toEqual([3]);
    expect((await grouped()).lessons.map((x) => x.item)).toEqual(["lesson:3"]);
  });

  it("a batch drop rejects the candidate and a target-less merge is skipped", async () => {
    // lesson:3 has a drop advice — dropping it records a followed outcome
    const r = await api("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "lesson_drop", ids: ["lesson:3"] }),
    });
    expect((await r.json()).done).toEqual(["lesson:3"]);
    expect((await pendingLessons(plans))).toHaveLength(0);
    expect((await grouped()).lessons).toBeUndefined();

    // a merge pair with no target skips instead of failing the batch
    const offerer = ctx.sessions.hello("offerer2");
    await ops().lesson(offerer, "test", "one more candidate");
    const m = await api("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "lesson_merge", pairs: [{ id: "lesson:4", option: "" }] }),
    });
    const mb = (await m.json()) as { done: string[]; skipped: { id: string; reason: string }[] };
    expect(mb.done).toEqual([]);
    expect(mb.skipped[0].id).toBe("lesson:4");
    expect(mb.skipped[0].reason).toContain("target");
  });

  it("the lesson advice type lands in the trust table te metrics prints", async () => {
    const trust = (await (await api("/api/advice/trust")).json()) as Array<{
      action: string;
      item_type: string;
      outcome?: string;
      followed: number;
      overridden: number;
    }>;
    const rows = trust.filter((t) => t.item_type === "lesson");
    // each settle followed its advice: accept on lesson:2, merge on
    // lesson:1, drop on lesson:3; the target-less merge settled nothing
    expect(rows.find((t) => t.action === "accept")).toMatchObject({ followed: 1 });
    expect(rows.find((t) => t.action === "merge")).toMatchObject({ followed: 1 });
    expect(rows.find((t) => t.action === "drop")).toMatchObject({ followed: 1 });
    // and /api/metrics carries the same rows — the te metrics advice table's source
    const metrics = (await (await api("/api/metrics")).json()) as {
      advice: Array<{ action: string; item_type: string }>;
    };
    expect(metrics.advice.some((t) => t.item_type === "lesson")).toBe(true);
  });
});
