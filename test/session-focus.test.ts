import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";

/**
 * TE-0793 — a session focus {workspace, apps, locked, set_by, set_at}:
 * POST /agent/focus (and the MCP `focus` tool, hello/start {focus}) pins
 * it; search/query/next/propose default to the focus workspace and the
 * focus Apps filter the item corpus (no-App and cross-cutting items
 * still show) until scope=all widens one call; a claim sets the focus
 * to the item's Apps when the session has none; a locked focus refuses
 * agent changes.
 *
 * Fixture: two workspaces — `side` (the hello/bind workspace, no apps)
 * and `main` (the apps workspace). `main` carries two Apps and items on
 * each plus no-App and cross-cutting ones; the done items share the word
 * "zephyrquixotic" so search has a corpus.
 */

let home: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

const WORD = "zephyrquixotic";

function taskFile(
  plans: string,
  id: string,
  status: string,
  touches?: string,
  word = false,
) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  const body =
    `## Summary\n${word ? `about ${WORD} things\n` : "x\n"}` +
    (touches ? `\n**Touches:** ${touches}\n` : "");
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n---\n\n${body}`,
  );
}

function appDoc(root: string, id: string, repo: string) {
  const abs = join(root, "apps", `${id}.app.md`);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(
    abs,
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\nrepo: ${repo}\n---\n\nthe app\n`,
  );
}

async function addWorkspace(
  key: string,
  prefix: string,
  yamlExtra: string,
  writeItems: (plans: string, root: string) => void,
): Promise<WorkspaceRuntime> {
  const root = join(home, key);
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ${key}\nprefix: ${prefix}\n${yamlExtra}`,
  );
  writeItems(plans, root);
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const wsr = { ws, store };
  ctx.workspaces.set(key, wsr);
  return wsr;
}

async function mcpClient(name: string): Promise<Client> {
  const c = new Client({ name, version: "0.0.1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    }),
  );
  return c;
}

async function httpCall(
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

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

async function hello(agent: string, workspace: string): Promise<string> {
  const r = await httpCall("POST", "/agent/hello", {
    body: { agent, workspace },
  });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-session-focus-"));
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };

  await addWorkspace("side", "SD", "packs: [teamengage]\n", (plans) => {
    taskFile(plans, "SD-0001", "ready");
  });
  await addWorkspace(
    "main",
    "WS",
    "packs: [teamengage, apps]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
    (plans, root) => {
      appDoc(root, "de_comm", "de_comm");
      appDoc(root, "droneengage_mavlink", "droneengage_mavlink");
      taskFile(plans, "WS-0001", "ready", "droneengage_mavlink: src/**");
      taskFile(plans, "WS-0002", "ready", "de_comm: src/**");
      taskFile(plans, "WS-0003", "ready");
      taskFile(plans, "WS-0004", "done", "de_comm: src/**", true);
      taskFile(plans, "WS-0005", "done", "droneengage_mavlink: src/**", true);
      taskFile(plans, "WS-0006", "done", "cross-cutting — spans modules", true);
      taskFile(plans, "WS-0007", "done", undefined, true);
    },
  );

  daemon = await startDaemon({
    home,
    register: (app) => {
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      });
      registerAgentRoutes(app, ctx);
    },
  });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("session focus — set and store (TE-0793)", () => {
  it("POST /agent/focus stores {workspace, apps} on the session", async () => {
    const token = await hello("focus-set", "side");
    const r = await httpCall("POST", "/agent/focus", {
      token,
      body: { workspace: "main", apps: ["droneengage_mavlink"] },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("focus main / droneengage_mavlink");
    const s = ctx.sessions.list().find((x) => x.agent === "focus-set");
    expect(s?.focus?.workspace).toBe("main");
    expect(s?.focus?.apps).toEqual(["droneengage_mavlink"]);
    expect(s?.focus?.set_by).toBe(s?.id);
    expect(s?.focus?.set_at).toBeTruthy();
  });

  it("the MCP focus tool pins the same record", async () => {
    const c = await mcpClient("mcp-focus");
    try {
      await c.callTool({
        name: "hello",
        arguments: { agent: "mcp-focus", workspace: "side" },
      });
      const r = await c.callTool({
        name: "focus",
        arguments: { workspace: "main", apps: ["de_comm"] },
      });
      expect(r.isError).toBeUndefined();
      expect(text(r as never)).toContain("focus main / de_comm");
      const s = ctx.sessions.list().find((x) => x.agent === "mcp-focus");
      expect(s?.focus?.workspace).toBe("main");
      expect(s?.focus?.apps).toEqual(["de_comm"]);
    } finally {
      await c.close();
    }
  });

  it("hello {focus} pins it on the new session", async () => {
    const r = await httpCall("POST", "/agent/hello", {
      body: {
        agent: "focus-hello",
        workspace: "side",
        focus: { workspace: "main", apps: ["de_comm"] },
      },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("focus main / de_comm");
    const s = ctx.sessions.list().find((x) => x.agent === "focus-hello");
    expect(s?.focus?.workspace).toBe("main");
    expect(s?.focus?.apps).toEqual(["de_comm"]);
  });

  it("a locked focus refuses an agent change", async () => {
    const token = await hello("focus-lock", "side");
    const set = await httpCall("POST", "/agent/focus", {
      token,
      body: { workspace: "main", apps: ["de_comm"], locked: true },
    });
    expect(set.status).toBe(200);
    expect(set.text).toContain("locked");
    const again = await httpCall("POST", "/agent/focus", {
      token,
      body: { workspace: "main", apps: ["droneengage_mavlink"] },
    });
    expect(again.status).toBe(403);
    expect(again.text).toContain("ERROR FORBIDDEN");
    const s = ctx.sessions.list().find((x) => x.agent === "focus-lock");
    expect(s?.focus?.apps).toEqual(["de_comm"]);
    expect(s?.focus?.locked).toBe(true);
  });
});

describe("session focus — the filtered defaults (TE-0793)", () => {
  it("search with no workspace runs in the focus workspace, Apps-filtered, with the note", async () => {
    const token = await hello("focus-search", "side");
    await httpCall("POST", "/agent/focus", {
      token,
      body: { workspace: "main", apps: ["droneengage_mavlink"] },
    });
    const r = await httpCall("GET", `/agent/search?text=${WORD}`, { token });
    expect(r.status).toBe(200);
    // mavlink item, no-App item and the cross-cutting item show; de_comm stays out
    expect(r.text).toContain("WS-0005");
    expect(r.text).toContain("WS-0006");
    expect(r.text).toContain("WS-0007");
    expect(r.text).not.toContain("WS-0004");
    expect(r.text).toContain("filtered to focus droneengage_mavlink — scope=all to widen");
    // the decoy workspace's corpus never enters — search ran in main
    expect(r.text).not.toContain("SD-0001");
  });

  it("search with scope=all returns everything and drops the note", async () => {
    const token = await hello("focus-wide", "side");
    await httpCall("POST", "/agent/focus", {
      token,
      body: { workspace: "main", apps: ["droneengage_mavlink"] },
    });
    const r = await httpCall("GET", `/agent/search?text=${WORD}&scope=all`, { token });
    expect(r.status).toBe(200);
    expect(r.text).toContain("WS-0004");
    expect(r.text).toContain("WS-0005");
    expect(r.text).not.toContain("filtered to focus");
  });

  it("query filters to the focus Apps and says so", async () => {
    const token = await hello("focus-query", "side");
    await httpCall("POST", "/agent/focus", {
      token,
      body: { workspace: "main", apps: ["de_comm"] },
    });
    const r = await httpCall("GET", "/agent/query", { token });
    expect(r.status).toBe(200);
    expect(r.text).toContain("WS-0002");
    expect(r.text).toContain("WS-0003"); // no App — still shows
    expect(r.text).not.toContain("WS-0001"); // mavlink only
    expect(r.text).toContain("filtered to focus de_comm — scope=all to widen");
  });

  it("next lists only focus-App items plus the no-App ones", async () => {
    const token = await hello("focus-next", "side");
    await httpCall("POST", "/agent/focus", {
      token,
      body: { workspace: "main", apps: ["droneengage_mavlink"] },
    });
    const r = await httpCall("GET", "/agent/next?limit=10", { token });
    expect(r.status).toBe(200);
    expect(r.text).toContain("WS-0001");
    expect(r.text).toContain("WS-0003");
    expect(r.text).not.toContain("WS-0002");
    expect(r.text).toContain("filtered to focus droneengage_mavlink — scope=all to widen");
  });
});

describe("session focus — claim and the unfocused hello (TE-0793)", () => {
  it("a claim on a session with no focus sets it to the item's Apps", async () => {
    const token = await hello("focus-claim", "main");
    const r = await httpCall("POST", "/agent/start/WS-0002", { token });
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/claimed WS-0002/);
    const s = ctx.sessions.list().find((x) => x.agent === "focus-claim");
    expect(s?.focus?.workspace).toBe("main");
    expect(s?.focus?.apps).toEqual(["de_comm"]);
  });

  it("hello with no workspace and no focus still refuses", async () => {
    const r = await httpCall("POST", "/agent/hello", { body: { agent: "no-focus" } });
    expect(r.status).toBe(400);
    expect(r.text).toContain("workspace required");
  });
});
