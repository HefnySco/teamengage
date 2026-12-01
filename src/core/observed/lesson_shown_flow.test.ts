import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../../daemon/store/store.js";
import { PlansWatcher } from "../../daemon/watch/watch.js";
import { resolveWorkspace } from "../config/config.js";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import type { DaemonCtx } from "../../daemon/server/context.js";
import { SessionRegistry } from "../../daemon/sessions/sessions.js";
import { EventBus } from "../../daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../../agent/http.js";
import { WorkspaceOps } from "../../daemon/api/ops.js";
import { LessonShownStore } from "./lesson_shown.js";

/**
 * TE-0429 flow: the reply paths that print lessons are the ones that
 * count them. start's inlined brief is a send like a brief call — the
 * lessons it shows count once for the session; a scoped (app/machine
 * bound) lesson the reply prints counts the same as a ranked domain
 * lesson. Driven over real HTTP so the dispatch path is the one under
 * test.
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

const store = () => new LessonShownStore({ workspace: "ws", home });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-lsn-flow-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "LS"), { recursive: true });
  mkdirSync(join(plans, "lessons"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: LS\npacks: [teamengage, ops, apps]\n" +
      "resources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "apps", "selfapp.app.md"),
    "---\nid: selfapp\ntitle: self app\nstatus: active\nkind: server\nrepo: self\n---\n\nthe app\n",
  );
  // LS-0001's Touches resolve to the app; LS-0002 names nothing
  writeFileSync(
    join(plans, "items", "LS", "LS-0001.md"),
    "---\nid: LS-0001\ntype: task\ntitle: scoped see\nstatus: ready\nversion: 1\ndomains: [scoped]\n---\n\n## Summary\nx\n\n**Touches:** self: src/**\n",
  );
  writeFileSync(
    join(plans, "items", "LS", "LS-0002.md"),
    "---\nid: LS-0002\ntype: task\ntitle: plain see\nstatus: ready\nversion: 1\ndomains: [scoped]\n---\n\n## Summary\nx\n",
  );
  // a domain lesson LS-0001/LS-0002 rank, and a build-domain lesson only
  // the app scope surfaces — its ref is #build:1 like liveLessons reads it
  writeFileSync(
    join(plans, "lessons", "scoped.md"),
    "# lessons — #scoped\n\n- 2026-11-20 seed@test#0 — a plain domain lesson\n",
  );
  writeFileSync(
    join(plans, "lessons", "build.md"),
    "# lessons — #build\n\n- 2026-11-20 seed@test#0 — an app-bound build trap (for apps:selfapp)\n",
  );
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
  const store0 = new PlansStore(ws, "test");
  await store0.init();
  watcher = new PlansWatcher(store0, { debounceMs: 50 });
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store: store0, watcher }]]),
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

describe("the printed lesson is the counted lesson (TE-0429)", () => {
  it("start's inlined brief counts the lessons it prints — the scoped pick too", async () => {
    // the app-bound lesson shows only through the scope pick — it is not
    // one of the ranked context lessons
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
    const b = await ops.brief("LS-0001");
    expect(b.context_lessons.map((l) => l.ref)).not.toContain("#build:1");

    const r = await call("POST", "/agent/start", {
      body: { agent: "devin", item: "LS-0001" },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("a plain domain lesson");
    expect(r.text).toMatch(/an app-bound build trap.*\(for app selfapp\)/);
    const session = /^session (\S+)/m.exec(r.text)?.[1];

    // start's send counted both — once for this session
    expect(store().get("scoped#1")?.value).toMatchObject({
      shown: 1,
      sessions: [session],
      items: ["LS-0001"],
    });
    expect(store().get("build#1")?.value).toMatchObject({
      shown: 1,
      sessions: [session],
      items: ["LS-0001"],
    });

    // a repeat brief in the same session re-shows but does not recount
    const token = /^token (\S+)/.exec(r.text)?.[1];
    const again = await call("GET", "/agent/brief/LS-0001", { token });
    expect(again.status).toBe(200);
    expect(store().get("scoped#1")?.value.shown).toBe(1);
    expect(store().get("build#1")?.value.shown).toBe(1);
  });

  it("a second session's start counts again — the item it saw joins", async () => {
    const r = await call("POST", "/agent/start", {
      body: { agent: "claude", item: "LS-0002" },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("a plain domain lesson");
    // LS-0002 resolves no app — the bound lesson stays unshown
    expect(r.text).not.toContain("an app-bound build trap");
    const session = /^session (\S+)/m.exec(r.text)?.[1];

    const v = store().get("scoped#1")!.value;
    expect(v.shown).toBe(2);
    expect(v.sessions).toContain(session);
    expect(v.items.sort()).toEqual(["LS-0001", "LS-0002"]);
    expect(store().get("build#1")?.value.shown).toBe(1);
  });
});
