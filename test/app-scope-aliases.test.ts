import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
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
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { appendLesson } from "../src/core/files/lessons.js";

/**
 * TE-0612 / RL6: the apps scope axis matches an App's aliases — a rule or
 * lesson scoped `apps:[fxc]` reaches an item whose Touches resolve to
 * `fx_common` (the App declares `aliases: [fxc]`), `apps:[fx_common]`
 * still does, matching stays case-insensitive, and `te validate` reports
 * an apps entry that is neither an app id nor an alias.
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
  opts: { token?: string; body?: unknown; bearer?: boolean } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(url(path), {
    method,
    headers: {
      ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}),
      ...(opts.bearer ? { authorization: `Bearer ${daemon.token}` } : {}),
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

const NOW = () => new Date().toISOString();

const item = (id: string, title: string, touches: string) =>
  `---\nid: ${id}\ntype: task\ntitle: ${title}\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n\n**Touches:** ${touches}\n`;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-alias-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "AX"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: AX\npacks: [teamengage, ops, apps]\n" +
      "resources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // the App AX-0001's Touches resolves — id fx_common, alias fxc
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "apps", "fx_common.app.md"),
    "---\nid: fx_common\ntitle: fx common\nstatus: active\nkind: common_lib\nrepo: self\naliases: [fxc]\n---\n\nthe app\n",
  );
  writeFileSync(join(plans, "items", "AX", "AX-0001.md"), item("AX-0001", "app item", "fx_common: src/**"));
  writeFileSync(join(plans, "items", "AX", "AX-0002.md"), item("AX-0002", "other item", "zzz: src/**"));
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

describe("the apps axis matches an App's aliases (TE-0612 / RL6)", () => {
  it("rules scoped by alias, id or case reach the item; others do not", async () => {
    await appendLesson(
      plans,
      "al",
      "seed@test#0",
      "alias-scoped rule text (for kind:rule; apps:[fxc])",
      NOW(),
      { machine: "test" },
    );
    await appendLesson(
      plans,
      "al",
      "seed@test#0",
      "id-scoped rule text (for kind:rule; apps:[fx_common])",
      NOW(),
      { machine: "test" },
    );
    await appendLesson(
      plans,
      "al",
      "seed@test#0",
      "upper-scoped rule text (for kind:rule; apps:[FXC])",
      NOW(),
      { machine: "test" },
    );
    const t = await hello("ax-coder");
    const hit = await call("GET", "/agent/brief/AX-0001?full=true", { token: t });
    expect(hit.status).toBe(200);
    // #al:1 alias, #al:2 id, #al:3 upper-case alias — all three reach
    expect(hit.text).toContain("#al:1 v1 — alias-scoped rule text");
    expect(hit.text).toContain("#al:2 v1 — id-scoped rule text");
    expect(hit.text).toContain("#al:3 v1 — upper-scoped rule text");

    const miss = await call("GET", "/agent/brief/AX-0002?full=true", { token: t });
    expect(miss.status).toBe(200);
    expect(miss.text).not.toContain("alias-scoped rule text");
    expect(miss.text).not.toContain("id-scoped rule text");
    expect(miss.text).not.toContain("upper-scoped rule text");
  });

  it("a scoped lesson bound by alias reaches the item too", async () => {
    await appendLesson(
      plans,
      "al",
      "seed@test#0",
      "alias-bound lesson text (for apps:[fxc])",
      NOW(),
      { machine: "test" },
    );
    const t = await hello("ax-lesson");
    const hit = await call("GET", "/agent/brief/AX-0001?full=true", { token: t });
    expect(hit.status).toBe(200);
    expect(hit.text).toContain("alias-bound lesson text");
    expect(hit.text).toContain("(for app fxc)");

    const miss = await call("GET", "/agent/brief/AX-0002?full=true", { token: t });
    expect(miss.status).toBe(200);
    expect(miss.text).not.toContain("alias-bound lesson text");
  });

  it("te validate reports an apps entry that is no app id or alias", async () => {
    await appendLesson(
      plans,
      "al",
      "seed@test#0",
      "unknown-app rule text (for kind:rule; apps:[no_such_app])",
      NOW(),
      { machine: "test" },
    );
    // let the watcher ingest the lesson file, then read the findings feed
    await new Promise((r) => setTimeout(r, 400));
    const f = await call("GET", "/api/findings?ws=ws", { bearer: true });
    expect(f.status).toBe(200);
    const findings = JSON.parse(f.text) as { kind: string; message: string }[];
    const hit = findings.find(
      (x) => x.kind === "lesson_memory" && x.message.includes("no_such_app"),
    );
    expect(hit).toBeDefined();
    expect(hit!.message).toContain("apps entry 'no_such_app'");
    // the alias and id entries are known names — no finding names them
    expect(
      findings.filter((x) => x.kind === "lesson_memory" && /'(fxc|fx_common|FXC)'/.test(x.message)),
    ).toHaveLength(0);
  });
});
