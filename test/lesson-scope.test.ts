import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { appendLesson } from "../src/core/files/lessons.js";

/**
 * TE-0428: a lesson may bind to app ids and machine ids — the lesson call
 * and the harvest question accept the scope and refuse an unknown id with
 * the call that lists the known ids; brief ranks a scoped lesson above the
 * domain lessons for an item whose Touches resolve to that app or whose
 * targets name that machine; an unscoped lesson behaves as before.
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
    headers: { ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}) },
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

const NOW = () => new Date().toISOString();

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-lesson-scope-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "LS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: LS\npacks: [teamengage, ops, apps]\n" +
      "resources:\n  self: { kind: git, path: ., worktree: false }\n" +
      "targets:\n  m1t: { machine: m1 }\n",
  );
  // the App LS-0001's Touches resolves (`self:` → the repo key), and the
  // machine LS-0002's target names
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "apps", "selfapp.app.md"),
    "---\nid: selfapp\ntitle: self app\nstatus: active\nkind: server\nrepo: self\n---\n\nthe app\n",
  );
  mkdirSync(join(root, "machines"), { recursive: true });
  writeFileSync(
    join(root, "machines", "m1.machine.md"),
    "---\nid: m1\nstatus: active\nhost: m1.local\n---\n\nthe machine\n",
  );
  // LS-0001's Touches resolve to the app; LS-0002's target names machine
  // m1; LS-0003 names nothing; LS-0004 is the harvest-question target
  writeFileSync(
    join(plans, "items", "LS", "LS-0001.md"),
    "---\nid: LS-0001\ntype: task\ntitle: scope 0001\nstatus: ready\nversion: 1\ndomains: [scoped]\n---\n\n## Summary\nx\n\n**Touches:** self: src/**\n",
  );
  writeFileSync(
    join(plans, "items", "LS", "LS-0002.md"),
    "---\nid: LS-0002\ntype: task\ntitle: scope 0002\nstatus: ready\nversion: 1\ndomains: [scoped]\ntargets: [\"@m1t:src/x.ts\"]\n---\n\n## Summary\nx\n",
  );
  for (const n of ["0003", "0004"]) {
    writeFileSync(
      join(plans, "items", "LS", `LS-${n}.md`),
      `---\nid: LS-${n}\ntype: task\ntitle: scope ${n}\nstatus: ready\nversion: 1\ndomains: [scoped]\n---\n\n## Summary\nx\n`,
    );
  }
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
    register: (app) => registerAgentRoutes(app, ctx),
  });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("the lesson call's scope (TE-0428)", () => {
  it("apps/machines bind a lesson — the stored line carries the scope suffix", async () => {
    const t = await hello("scoped-1");
    const ok = await call("POST", "/agent/lesson", {
      token: t,
      body: {
        domain: "scoped",
        text: "the build cache on this box goes stale on a branch switch",
        apps: "selfapp",
        machines: "M1",
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("waits in the inbox for the human");

    const wsr = ctx.workspaces.get("ws")!;
    const o = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    const p = (await o.pendingLessons()).find((x) => x.text.includes("branch switch"));
    expect(p).toBeDefined();
    const settled = await o.settleLesson(p!.n, "approved");
    expect(settled.domain).toBe("scoped");
    const file = readFileSync(join(plans, "lessons", "scoped.md"), "utf8");
    expect(file).toContain("stale on a branch switch (for apps:[selfapp]; machines:[m1])");
  });

  it("an unknown app or machine id is refused with the call that lists the ids", async () => {
    const t = await hello("scoped-2");
    const badApp = await call("POST", "/agent/lesson", {
      token: t,
      body: { domain: "scoped", text: "x", apps: "no-such-app" },
    });
    expect(badApp.status).toBeGreaterThanOrEqual(400);
    expect(badApp.text).toContain("unknown app 'no-such-app'");
    expect(badApp.text).toContain("query type=app");

    const badMachine = await call("POST", "/agent/lesson", {
      token: t,
      body: { domain: "scoped", text: "x", machines: "no-such-box" },
    });
    expect(badMachine.status).toBeGreaterThanOrEqual(400);
    expect(badMachine.text).toContain("unknown machine 'no-such-box'");
    expect(badMachine.text).toContain("te machines");
  });

  it("a lesson with no scope behaves as before — the line carries no suffix", async () => {
    const t = await hello("scoped-3");
    const ok = await call("POST", "/agent/lesson", {
      token: t,
      body: { domain: "scoped", text: "a plain lesson for the domain" },
    });
    expect(ok.status).toBe(200);
    const p = (await ops().pendingLessons()).find((x) => x.text.includes("a plain lesson"));
    expect(p).toBeDefined();
    expect(p!.text).not.toContain("(for ");
  });
});

describe("brief selects scoped lessons (TE-0428)", () => {
  beforeAll(async () => {
    // the bound lessons live in another domain — only the scope match can
    // surface them; a plain domain lesson stays the ranked baseline
    await appendLesson(plans, "build", "seed@test#0", "an app-bound build trap (for apps:selfapp)", NOW(), { machine: "test" });
    await appendLesson(plans, "build", "seed@test#0", "a machine-bound deploy trap (for machines:m1)", NOW(), { machine: "test" });
    await appendLesson(plans, "scoped", "seed@test#0", "a plain domain lesson", NOW(), { machine: "test" });
  });

  it("an item whose Touches resolve to the app sees its lesson above the domain lessons", async () => {
    const t = await hello("scoped-brief-app");
    const brief = await call("GET", "/agent/brief/LS-0001", { token: t });
    expect(brief.status).toBe(200);
    expect(brief.text).toMatch(/an app-bound build trap.*\(for app selfapp\)/);
    const scoped = brief.text.indexOf("an app-bound build trap");
    const domain = brief.text.indexOf("a plain domain lesson");
    expect(domain).toBeGreaterThan(-1);
    expect(scoped).toBeLessThan(domain);
    // the machine-bound lesson does not apply — LS-0001 names no machine
    expect(brief.text).not.toContain("a machine-bound deploy trap");
  });

  it("an item whose targets name the machine sees its lesson", async () => {
    const t = await hello("scoped-brief-mc");
    const brief = await call("GET", "/agent/brief/LS-0002", { token: t });
    expect(brief.status).toBe(200);
    expect(brief.text).toMatch(/a machine-bound deploy trap.*\(for machine m1\)/);
    const scoped = brief.text.indexOf("a machine-bound deploy trap");
    const domain = brief.text.indexOf("a plain domain lesson");
    expect(domain).toBeGreaterThan(-1);
    expect(scoped).toBeLessThan(domain);
    // the app-bound lesson does not apply — LS-0002 resolves no app
    expect(brief.text).not.toContain("an app-bound build trap");
  });

  it("an item with no matching app or machine does not show a scoped lesson", async () => {
    const t = await hello("scoped-brief-none");
    const brief = await call("GET", "/agent/brief/LS-0003", { token: t });
    expect(brief.status).toBe(200);
    expect(brief.text).not.toContain("an app-bound build trap");
    expect(brief.text).not.toContain("a machine-bound deploy trap");
    // the unscoped domain lesson still ranks as before
    expect(brief.text).toContain("a plain domain lesson");
  });
});

describe("the harvest question's scope (TE-0428)", () => {
  it("submit's lesson answer accepts the scope; an unknown id refuses before the action runs", async () => {
    const t = await hello("scoped-harvest");
    expect((await call("POST", "/agent/claim/LS-0004", { token: t })).text).toMatch(/^claimed/);
    const bad = await call("POST", "/agent/submit/LS-0004", {
      token: t,
      body: {
        summary: "made the change",
        tests: "n/a",
        lesson: { text: "x", apps: "no-such-app" },
      },
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(bad.text).toContain("unknown app 'no-such-app'");

    // the refusal ran before the action — the claim still holds, a scoped
    // answer submits and stores the scope on the pending text
    const r = await call("POST", "/agent/submit/LS-0004", {
      token: t,
      body: {
        summary: "made the change",
        tests: "n/a",
        lesson: { text: "the box reboots during the nightly build", machines: "m1" },
      },
    });
    expect(r.status).toBe(200);
    const p = (await ops().pendingLessons()).find((x) => x.text.includes("reboots during the nightly"));
    expect(p).toBeDefined();
    expect(p!.text).toContain("(for machines:[m1])");
  });
});
