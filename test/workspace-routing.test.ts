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

let home: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

function item(id: string) {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${id}\n`;
}

async function addWorkspace(
  key: string,
  workspacePrefix: string,
  itemPrefix: string,
  ids: string[],
  project = false,
): Promise<WorkspaceRuntime> {
  const root = join(home, key);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", itemPrefix), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ${key}\nprefix: ${workspacePrefix}\n` +
      (project ? `projects:\n  main: { prefix: ${itemPrefix} }\n` : "") +
      "packs: [teamengage]\n",
  );
  for (const id of ids) writeFileSync(join(plans, "items", itemPrefix, `${id}.md`), item(id));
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

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-ws-routing-"));
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  await addWorkspace("ws", "WS", "WS", ["WS-0001", "WS-0002"]);
  await addWorkspace("tg", "XX", "TG", ["TG-0001", "TG-0002", "TG-0003", "TG-0004"], true);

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

describe("workspace routing by item id prefix (TE-0517)", () => {
  it("routes an unbound MCP start to the workspace that owns the prefix", async () => {
    const c = await mcpClient("mcp-route");
    try {
      const r = await c.callTool({
        name: "start",
        arguments: { agent: "mcp-route", item: "TG-0001" },
      });
      const t = text(r as never);
      expect(r.isError).toBeUndefined();
      expect(t).toMatch(/^claimed TG-0001 /m);
      expect(ctx.workspaces.get("tg")!.store.idx.get("TG-0001")!.meta.status).toBe("in_progress");
    } finally {
      await c.close();
    }
  });

  it("routes an unbound HTTP start to the workspace that owns the prefix", async () => {
    const r = await httpCall("POST", "/agent/start", {
      body: { agent: "http-route", item: "TG-0002" },
    });
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/^token /);
    expect(r.text).toMatch(/^claimed TG-0002 /m);
    expect(ctx.workspaces.get("tg")!.store.idx.get("TG-0002")!.meta.status).toBe("in_progress");
  });

  it("a bound MCP session gets an error naming the owner workspace and keeps its binding", async () => {
    const c = await mcpClient("mcp-bound");
    try {
      await c.callTool({ name: "hello", arguments: { agent: "mcp-bound", workspace: "ws" } });
      const brief = await c.callTool({ name: "brief", arguments: { id: "TG-0003" } });
      const bt = text(brief as never);
      expect(brief.isError).toBe(true);
      expect(bt).toContain("ERROR CONFLICT");
      expect(bt).toContain("workspace 'tg'");
      const start = await c.callTool({ name: "start", arguments: { item: "TG-0003" } });
      const st = text(start as never);
      expect(start.isError).toBe(true);
      expect(st).toContain("workspace 'tg'");
      const own = await c.callTool({ name: "brief", arguments: { id: "WS-0001" } });
      expect(own.isError).toBeUndefined();
      expect(text(own as never)).toMatch(/^WS-0001 ready /m);
    } finally {
      await c.close();
    }
  });

  it("a bound HTTP session gets the same error and keeps its binding", async () => {
    const h = await httpCall("POST", "/agent/hello", {
      body: { agent: "http-bound", workspace: "ws" },
    });
    expect(h.status).toBe(200);
    const token = /^token (\S+)/.exec(h.text)?.[1];
    expect(token).toBeDefined();
    const brief = await httpCall("GET", "/agent/brief/TG-0004", { token: token! });
    expect(brief.status).toBe(409);
    expect(brief.text).toContain("ERROR CONFLICT");
    expect(brief.text).toContain("workspace 'tg'");
    const start = await httpCall("POST", "/agent/start/TG-0004", { token: token! });
    expect(start.status).toBe(409);
    expect(start.text).toContain("workspace 'tg'");
    const own = await httpCall("GET", "/agent/brief/WS-0002", { token: token! });
    expect(own.status).toBe(200);
    expect(own.text).toMatch(/^WS-0002 ready /m);
  });

  it("refuses a prefix two workspaces share and names both on MCP and HTTP", async () => {
    await addWorkspace("dupe", "TG", "TG", ["TG-0005"]);
    try {
      const c = await mcpClient("mcp-ambiguous");
      try {
        const r = await c.callTool({ name: "brief", arguments: { id: "TG-0005" } });
        const t = text(r as never);
        expect(r.isError).toBe(true);
        expect(t).toContain("ERROR AMBIGUOUS");
        expect(t).toContain("'tg'");
        expect(t).toContain("'dupe'");
      } finally {
        await c.close();
      }

      const h = await httpCall("POST", "/agent/hello", {
        body: { agent: "http-ambiguous", workspace: "ws" },
      });
      const token = /^token (\S+)/.exec(h.text)?.[1];
      expect(token).toBeDefined();
      const r = await httpCall("GET", "/agent/brief/TG-0005", { token: token! });
      expect(r.status).toBe(409);
      expect(r.text).toContain("ERROR AMBIGUOUS");
      expect(r.text).toContain("'tg'");
      expect(r.text).toContain("'dupe'");
    } finally {
      ctx.workspaces.delete("dupe");
    }
  });
});
