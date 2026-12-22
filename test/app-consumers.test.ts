import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { EventBus } from "../src/daemon/api/events.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import { briefReply } from "../src/mcp/tools/read.js";
import { AppConsumers } from "../src/daemon/links/app-consumers.js";

/**
 * TE-0848: the apps pack's `uses` edge resolves App keys and declares the
 * `consumers` reverse facet — an App's direct consumers come from the index,
 * so the brief, `~consumers`/`#~consumers` query fields and the item data
 * all read the same derived list.
 */

let home: string;
let root: string;
let plans: string;
let store: PlansStore;
let ops: WorkspaceOps;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let token: string;

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function appDoc(id: string, repo: string, uses: string[] = []): string {
  const usesLines = uses.length
    ? `uses:\n${uses.map((u) => `  - ${u}\n`).join("")}`
    : "";
  return (
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\nrepo: ${repo}\n${usesLines}` +
    "---\n\nthe app\n"
  );
}

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${daemon.url}${path}`, {
    method,
    headers: {
      ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}),
      ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

const consumerIds = (id: string) =>
  ops.index.get(id)?.linked_from?.consumers?.refs.map((r) => r.id) ?? [];

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-consumers-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  doc("apps/database.app.md", appDoc("app-database", "repo_database"));
  doc(
    "apps/middleware.app.md",
    appDoc("app-middleware", "repo_middleware", ["app-database"]),
  );
  doc("apps/web.app.md", appDoc("app-web", "repo_web", ["app-middleware"]));

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", wsr]]),
    sessions,
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerAgentRoutes(app, ctx),
  });

  const hello = await call("POST", "/agent/hello", {
    body: { agent: "consumer-test", workspace: "ws" },
  });
  expect(hello.status).toBe(200);
  token = /^token (\S+)/.exec(hello.text)?.[1] ?? "";
  expect(token).toBeTruthy();
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("direct App consumers from uses links (TE-0848)", () => {
  it("lists only the direct consumer on the brief, the query fields and the item data", async () => {
    expect(consumerIds("app-database")).toEqual(["app-middleware"]);
    expect(consumerIds("app-middleware")).toEqual(["app-web"]);
    expect(consumerIds("app-web")).toEqual([]);

    const b = await ops.brief("app-database");
    expect(b.linked_from?.consumers?.refs.map((r) => r.id)).toEqual(["app-middleware"]);
    const reply = await briefReply(ops, ctx, b);
    const text = reply.lines.join("\n");
    expect(text).toContain("Consumers:");
    expect(text).toContain('app-middleware active "app-middleware"');

    const q = await call("POST", "/agent/query", {
      token,
      body: { type: "app", fields: "id,~consumers,#~consumers" },
    });
    expect(q.status).toBe(200);
    expect(q.text).toContain("app-database\tapp-middleware\t1");
    expect(q.text).toContain("app-middleware\tapp-web\t1");
    expect(q.text).toContain("app-web\t\t0");
  });

  it("moves the consumer on the next derive when the uses link changes", async () => {
    doc(
      "apps/web.app.md",
      appDoc("app-web", "repo_web", ["app-database", "app-database"]),
    );
    await store.init();

    expect(consumerIds("app-database").sort()).toEqual(["app-middleware", "app-web"]);
    expect(consumerIds("app-middleware")).toEqual([]);
    expect(consumerIds("app-web")).toEqual([]);

    const q = await call("POST", "/agent/query", {
      token,
      body: { type: "app", fields: "id,~consumers,#~consumers" },
    });
    expect(q.status).toBe(200);
    expect(q.text).toContain("app-database\tapp-middleware app-web\t2");
    expect(q.text).toContain("app-middleware\t\t0");
    expect(q.text).toContain("app-web\t\t0");
  });
});

describe("federated consumers over the local index (TE-0866)", () => {
  it("derives the same direct consumers as qualified identities", () => {
    // state after the previous describe: app-web uses app-database twice
    const c = new AppConsumers([{ workspace: "ws", index: () => store.idx }]);
    const consumersOf = (q: string) =>
      c.consumersOf(q).entries.map((e) => e.qualified);
    const usesOf = (q: string) => c.usesOf(q).entries.map((e) => e.qualified);
    expect(consumersOf("ws:app-database")).toEqual(["ws:app-middleware", "ws:app-web"]);
    // a case variant resolves to the same canonical qualified identities
    expect(consumersOf("WS:APP-DATABASE")).toEqual(["ws:app-middleware", "ws:app-web"]);
    expect(consumersOf("ws:app-middleware")).toEqual([]);
    expect(usesOf("ws:app-web")).toEqual(["ws:app-database"]);
    expect(usesOf("WS:APP-DATABASE")).toEqual([]);
    expect(c.consumersOf("ws:app-web").partial).toBe(false);
    // an unknown qualified ref is empty and complete — never partial
    expect(c.consumersOf("ws:nope")).toEqual({ entries: [], partial: false });
  });
});
