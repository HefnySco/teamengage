import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "./store/store.js";
import { PlansWatcher } from "./watch/watch.js";
import { resolveWorkspace } from "../core/config/config.js";
import { startDaemon, type DaemonHandle } from "./server/server.js";
import type { DaemonCtx } from "./server/context.js";
import { SessionRegistry } from "./sessions/sessions.js";
import { EventBus, registerEventRoutes } from "./api/events.js";
import { registerMcpRoutes } from "../mcp/server/mcp.js";
import { registerReadTools } from "../mcp/tools/read.js";
import { registerWriteTools } from "../mcp/tools/write.js";
import { registerApiRoutes } from "./api/api.js";

/**
 * E2E: real daemon + real watcher + real MCP transport (StreamableHTTP).
 * Reconnecting an agent must keep its claims usable, the daemon's own writes
 * must not be re-detected as human edits, and the plans repo must stay clean.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

const dirty = () =>
  execFileSync("git", ["status", "--porcelain"], { cwd: plans, encoding: "utf8" }).trim();

const settle = (ms = 900) => new Promise((r) => setTimeout(r, ms));

async function mcpClient(name: string): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const c = new Client({ name, version: "0.0.1" });
  // TE-0353: a bare connect serves `core` — these tests drive write tools
  const tr = new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
    requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
  });
  await c.connect(tr);
  return { client: c, transport: tr };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-e2e-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: . }\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    `---\nid: WS-0001\ntype: task\ntitle: t1\nstatus: ready\nversion: 1\ntargets: ["@self:src/a.ts"]\n---\n\n## Summary\nx\n`,
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0002.md"),
    `---\nid: WS-0002\ntype: task\ntitle: t2\nstatus: ready\nversion: 1\ntargets: ["@self:src/b.ts"]\n---\n\n## Summary\ny\n`,
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  store.onEvent = (ev) => ctx.bus.publish(ev);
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
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      });
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
    },
  });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("e2e daemon + watcher + MCP", () => {
  it("an agent's claim survives an MCP reconnect — hello rebinds it to the new session", async () => {
    const c1 = await mcpClient("first");
    await c1.client.callTool({ name: "hello", arguments: { agent: "claude" } });
    const claim = await c1.client.callTool({ name: "claim", arguments: { id: "WS-0001" } });
    expect(text(claim as never)).toMatch(/^claimed WS-0001/);
    await settle();
    expect(dirty()).toBe(""); // daemon writes are committed, not re-detected
    // graceful disconnect: DELETE terminates the MCP session → the te
    // session is dead → a later hello may rebind its claims
    await c1.transport.terminateSession();
    await c1.client.close();

    // reconnect: new MCP transport + new te session for the same agent
    const c2 = await mcpClient("second");
    const h = await c2.client.callTool({ name: "hello", arguments: { agent: "claude", label: "WS-0001" } });
    expect(text(h as never)).toContain("resume: WS-0001");
    // without rebinding this is FORBIDDEN: held by claude@test#<old-hex>
    const l = await c2.client.callTool({ name: "log", arguments: { id: "WS-0001", note: "resumed" } });
    expect(text(l as never)).toBe("logged WS-0001");
    await settle();
    expect(dirty()).toBe("");
    const claimFile = ctx.workspaces.get("ws")!.store.idx.claims.get("WS-0001")!;
    expect(claimFile.holder).toContain("claude@test#");
    await c2.client.close();
  });

  it("a second live window of the same agent does not steal the first's claims", async () => {
    // two simultaneous MCP connections as the same agent on one machine —
    // a normal multi-window IDE setup
    const w1 = await mcpClient("w1");
    await w1.client.callTool({ name: "hello", arguments: { agent: "codex" } });
    const c = await w1.client.callTool({ name: "claim", arguments: { id: "WS-0002" } });
    expect(text(c as never)).toMatch(/^claimed WS-0002/);
    await settle();
    expect(dirty()).toBe("");

    const w2 = await mcpClient("w2");
    const h = await w2.client.callTool({ name: "hello", arguments: { agent: "codex" } });
    // the live claim is NOT 'resumed' onto the second window's session
    expect(text(h as never)).not.toContain("WS-0002");
    expect(ctx.workspaces.get("ws")!.store.idx.claims.get("WS-0002")!.holder).toContain(
      "codex@test#",
    );
    // w1 still holds it; w2 is refused
    const l1 = await w1.client.callTool({ name: "log", arguments: { id: "WS-0002", note: "mine" } });
    expect(text(l1 as never)).toBe("logged WS-0002");
    const l2 = await w2.client.callTool({ name: "log", arguments: { id: "WS-0002", note: "steal" } });
    expect(text(l2 as never)).toContain("FORBIDDEN");
    await settle();
    expect(dirty()).toBe("");
    await w1.client.close();
    await w2.client.close();
  });

  it("discussions end to end: capture → search → plan with relates → promote → approve (TE-0162)", async () => {
    const c = await mcpClient("discuss");
    await c.client.callTool({ name: "hello", arguments: { agent: "devin" } });
    const call = async (tool: string, args: Record<string, unknown>) =>
      text((await c.client.callTool({ name: tool, arguments: args })) as never);

    // save two chats — distilled sections plus the raw transcript
    const cap1 = await call("capture", {
      title: "Latch design chat",
      summary: "We chose the latch.",
      sections: {
        "Key points": "- the flimflam latch survives a replay",
        Guidelines: "- always clear latched events on restart",
      },
      transcript_text: "user: latch or counter?\nassistant: the flimflam latch\n",
    });
    const cap2 = await call("capture", {
      title: "Paging chat",
      summary: "Transcripts come in pages.",
      sections: { "Key points": "- page the transcript, not the summary" },
      transcript_text: "user: how big?\nassistant: 200-line pages\n",
    });
    const d1 = /captured (\S+)/.exec(cap1)![1];
    const d2 = /captured (\S+)/.exec(cap2)![1];
    await settle();

    // a key-point word finds the discussion; a transcript-only word does
    // not — unless the transcript search is asked for
    const found = await call("search", { text: "flimflam" });
    expect(found).toContain(d1);
    expect(found).not.toContain(d2);
    const miss = await call("search", { text: "counter" });
    expect(miss).not.toContain(d1);
    const tHit = await call("search", { text: "counter", in: "transcript" });
    expect(tHit).toContain(d1);

    // plan from both — relates is a reference, no gate
    const prop = await call("propose", {
      items: [
        {
          type: "task",
          title: "Clear latched events on restart",
          summary: "Implement the latch design the saved chats settled on.",
          relates: [d1, d2],
          domains: ["test"],
        },
      ],
    });
    expect(prop).toContain("proposed");
    await settle();
    const store = ctx.workspaces.get("ws")!.store;
    expect(store.idx.get(d1)!.idea_state).toBe("ready");
    expect(store.idx.get(d2)!.idea_state).toBe("ready");

    // a guideline line → a pending lesson candidate; nothing is written
    const promo = await call("promote", {
      id: d1,
      section: "guidelines",
      line: "always clear latched events on restart",
      to: "lesson",
      domain: "test",
    });
    expect(promo).toContain("promotion #1 pending");
    const lessonsFile = join(plans, "lessons", "test.md");
    expect(existsSync(lessonsFile)).toBe(false);

    // the human approves — the lesson line names the discussion
    const res = await fetch(`${daemon.url}/api/items/${d1}/promotions/1`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ verdict: "approved" }),
    });
    const settled = (await res.json()) as { verdict?: string; result?: string };
    expect(settled.verdict).toBe("approved");
    expect(settled.result).toBe("lesson for #test");
    expect(readFileSync(lessonsFile, "utf8")).toContain(
      `always clear latched events on restart (from ${d1})`,
    );
    await settle();
    await c.client.close();
  });

  it("daemon writes produce no human_edit version bumps or duplicate findings", async () => {
    await settle();
    const store = ctx.workspaces.get("ws")!.store;
    // every daemon write so far was committed by the store — nothing pending
    expect(dirty()).toBe("");
    // watcher never re-detected them as human edits → version stays at 2
    // (init v1 → claim v2 → log v3)
    expect(store.idx.get("WS-0001")!.meta.version).toBe(3);
    const findings = watcher.findings();
    expect(findings.filter((f) => f.kind === "duplicate_id")).toEqual([]);
  });
});
