import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "./store/store.js";
import { resolveWorkspace } from "../core/config/config.js";
import { startDaemon, type DaemonHandle } from "./server/server.js";
import type { DaemonCtx } from "./server/context.js";
import { SessionRegistry } from "./sessions/sessions.js";
import { EventBus, registerEventRoutes } from "./api/events.js";
import { registerApiRoutes } from "./api/api.js";
import { registerAgentRoutes } from "../agent/http.js";
import { registerMcpRoutes } from "../mcp/server/mcp.js";
import { registerReadTools } from "../mcp/tools/read.js";
import { registerWriteTools } from "../mcp/tools/write.js";
import { readAllEvents } from "../core/events/log.js";
import type { Event } from "../core/model/event.js";
import type { SessionProtocolUsage } from "../core/metrics/protocol.js";

// TE-0358: the daemon meters its own protocol — per session, per tool, the
// calls and the characters in/out; the tools/list or guide reply size rides
// along. Flush points (submit, review, handoff, bye) stamp the meter onto an
// event's data.protocol; te metrics rolls it up. One fixture, both
// transports: HTTP agent routes and MCP.
//
// The flushing call itself lands on the NEXT flush — its reply is not
// rendered when the meter is taken. So a submit event holds hello…log; the
// submit call rides the bye's protocol event.

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

function item(id: string, status = "ready", extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

const protocolOf = (e: Event | undefined): SessionProtocolUsage =>
  e?.data?.protocol as SessionProtocolUsage;

const itemEvents = async (id: string): Promise<Event[]> =>
  (await readAllEvents(join(plans, "events"))).events.filter((e) => e.item === id);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-proto-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: . }\n",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001"));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), item("WS-0002"));
  writeFileSync(join(plans, "items", "WS", "WS-0003.md"), item("WS-0003"));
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
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      });
    },
  });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

const hello = async (agent: string): Promise<string> => {
  const res = await fetch(`${daemon.url}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent }),
  });
  expect(res.status).toBe(200);
  const body = await res.text();
  return body.split("\n")[0].replace(/^token /, "").trim();
};

const httpCall = (token: string, path: string, body?: unknown) =>
  fetch(`${daemon.url}/agent${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-te-session": token },
    body: JSON.stringify(body ?? {}),
  });

describe("protocol metering — HTTP (TE-0358)", () => {
  it("an HTTP fixture session's submit event holds the per-tool counts", async () => {
    const token = await hello("http-agent");
    // GET /agent — the guide is the HTTP tools/list
    const guide = await fetch(`${daemon.url}/agent`, { headers: { "x-te-session": token } });
    expect(guide.status).toBe(200);
    expect((await httpCall(token, "/brief/WS-0001")).status).toBe(200);
    expect((await httpCall(token, "/claim/WS-0001")).status).toBe(200);
    expect((await httpCall(token, "/log/WS-0001", { note: "progress" })).status).toBe(200);
    expect((await httpCall(token, "/submit/WS-0001", { summary: "metered" })).status).toBe(200);

    // the submit event: calls before the submit itself — hello, brief,
    // claim, log — plus the guide's tools/list size
    const submit = (await itemEvents("WS-0001")).find((e) => e.action === "submit");
    expect(submit).toBeDefined();
    const p = protocolOf(submit);
    expect(p).toBeDefined();
    expect(p.agent).toBe("http-agent");
    for (const tool of ["hello", "brief", "claim", "log"]) {
      expect(p.tools[tool]?.calls).toBe(1);
      expect(p.tools[tool]!.chars_in).toBeGreaterThan(0);
      expect(p.tools[tool]!.chars_out).toBeGreaterThan(0);
    }
    expect(p.calls).toBe(4);
    expect(p.tools["tools/list"]?.calls).toBe(1);
    expect(p.tools_list_chars).toBeGreaterThan(0);

    // the submit call rides the bye's flush — a protocol event on the held item
    expect((await httpCall(token, "/bye")).status).toBe(200);
    const ev = (await itemEvents("WS-0001")).find((e) => e.action === "protocol");
    expect(ev).toBeDefined();
    const pb = protocolOf(ev);
    expect(pb.agent).toBe("http-agent");
    expect(pb.calls).toBe(2); // submit + bye
    expect(pb.tools.submit?.calls).toBe(1);
    expect(pb.tools.bye?.calls).toBe(1);
  });

  it("bye flushes the meter onto a protocol event for the held item", async () => {
    const token = await hello("bye-agent");
    expect((await httpCall(token, "/claim/WS-0003")).status).toBe(200);
    expect((await httpCall(token, "/bye")).status).toBe(200);
    const ev = (await itemEvents("WS-0003")).find((e) => e.action === "protocol");
    expect(ev).toBeDefined();
    const p = protocolOf(ev);
    expect(p.agent).toBe("bye-agent");
    expect(p.calls).toBe(3); // hello + claim + bye
    expect(p.tools.claim?.calls).toBe(1);
    expect(p.tools.bye?.calls).toBe(1);
  });
});

describe("protocol metering — MCP (TE-0358)", () => {
  it("an MCP fixture session's submit event holds the per-tool counts + tools/list size", async () => {
    const client = new Client({ name: "mcp-agent", version: "0.0.1" });
    const transport = new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    await client.connect(transport);
    await client.listTools(); // the tools/list reply — metered before hello
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args });
    await call("hello", { agent: "mcp-agent" });
    await call("brief", { id: "WS-0002" });
    await call("claim", { id: "WS-0002" });
    await call("log", { id: "WS-0002", note: "progress" });
    const s = await call("submit", { id: "WS-0002", summary: "metered" });
    expect(s.isError).toBeFalsy();

    const submit = (await itemEvents("WS-0002")).find((e) => e.action === "submit");
    expect(submit).toBeDefined();
    const p = protocolOf(submit);
    expect(p).toBeDefined();
    expect(p.agent).toBe("mcp-agent");
    for (const tool of ["hello", "brief", "claim", "log"]) {
      expect(p.tools[tool]?.calls).toBe(1);
      expect(p.tools[tool]!.chars_in).toBeGreaterThan(0);
      expect(p.tools[tool]!.chars_out).toBeGreaterThan(0);
    }
    // tools/list ran before hello — the pending meter folded into the session's
    expect(p.tools["tools/list"]?.calls).toBe(1);
    expect(p.tools_list_chars).toBeGreaterThan(0);
    expect(p.calls).toBe(4);

    // session end flushes the rest — the submit call — onto a protocol event;
    // terminateSession sends the DELETE that closes the server transport
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
    // the onclose flush is fire-and-forget; give the event write a moment
    for (let i = 0; i < 50; i++) {
      if ((await itemEvents("WS-0002")).some((e) => e.action === "protocol")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const ev = (await itemEvents("WS-0002")).find((e) => e.action === "protocol");
    expect(ev).toBeDefined();
    const pb = protocolOf(ev);
    expect(pb.agent).toBe("mcp-agent");
    expect(pb.tools.submit?.calls).toBe(1);
  });
});

describe("protocol in metrics (TE-0358)", () => {
  it("GET /api/metrics carries the protocol roll-up; drill serves one item", async () => {
    const res = await fetch(`${daemon.url}/api/metrics`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const m = (await res.json()) as {
      protocol: {
        totals: { calls: number; chars: number; tokens: number };
        roles: { key: string; calls: number; items: { id: string; calls: number }[] }[];
        kinds: { key: string; calls: number; top_tools: { tool: string }[] }[];
        items: Record<string, { calls: number; tokens: number }>;
      };
    };
    expect(m.protocol.totals.calls).toBeGreaterThan(0);
    expect(m.protocol.totals.tokens).toBe(Math.round(m.protocol.totals.chars / 4));
    expect(m.protocol.roles.length).toBeGreaterThan(0);
    expect(m.protocol.kinds.length).toBeGreaterThan(0);
    // WS-0001: 4 on the submit event + 2 on the bye flush
    expect(m.protocol.items["WS-0001"].calls).toBe(6);
    // WS-0002: 4 on the submit event + 1 on the close flush
    expect(m.protocol.items["WS-0002"].calls).toBe(5);
    expect(m.protocol.kinds[0].top_tools.length).toBeLessThanOrEqual(3);

    const drill = await fetch(`${daemon.url}/api/metrics/drill?by=protocol&key=WS-0001`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(drill.status).toBe(200);
    const d = (await drill.json()) as {
      item: { calls: number; tokens: number; tools: { tool: string; calls: number }[] };
    };
    expect(d.item.calls).toBe(6);
    expect(d.item.tools.map((t) => t.tool)).toContain("brief");
  });
});
