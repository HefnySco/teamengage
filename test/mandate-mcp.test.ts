import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";

/**
 * TEO-0022 — the mandate_propose MCP tool stays registered but refuses a
 * new one-off mandate with the kernel's fixed-steward message.
 */

let home: string;
let plans: string;
let daemon: DaemonHandle;

const text = (reply: { content: Array<{ type: string; text?: string }> }) =>
  reply.content.map((part) => part.text ?? "").join("");

async function connect(profile: string): Promise<Client> {
  const client = new Client({
    name: `mandate-test-${Math.random().toString(36).slice(2, 8)}`,
    version: "0.0.1",
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=${profile}`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    }),
  );
  return client;
}

const mandateFiles = () => {
  const dir = join(plans, "mandates");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mandate-mcp-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage]\n");
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    `---\nid: WS-0001\ntype: task\ntitle: WS-0001 title\nstatus: ready\nversion: 1\n---\n\n## Summary\nWS-0001\n`,
  );

  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ] as const) {
    execFileSync("git", [...args], { cwd: plans });
  }

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, daemonContext) => {
          registerReadTools(server, binding, daemonContext);
          registerWriteTools(server, binding, daemonContext);
        },
      });
      registerApiRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("mandate_propose MCP refusal (TEO-0022)", () => {
  it("stays registered and returns the one-off refusal without writing a mandate", async () => {
    const client = await connect("coder");
    try {
      await client.callTool({ name: "hello", arguments: { agent: "mandate-scan" } });
      const tools = await client.listTools();
      expect(tools.tools.some((tool) => tool.name === "mandate_propose")).toBe(true);

      const before = mandateFiles();
      const reply = await client.callTool({
        name: "mandate_propose",
        arguments: {
          request: "watch the queue",
          scope: "*",
          powers: ["answer"],
        },
      });
      expect((reply as { isError?: boolean }).isError).toBe(true);
      const replyText = text(reply as never);
      expect(replyText).toContain("ERROR VALIDATION: one-off mandates are legacy");
      expect(replyText).toContain("light, full or custom");
      expect(mandateFiles()).toEqual(before);
    } finally {
      await client.close();
    }
  });
});
