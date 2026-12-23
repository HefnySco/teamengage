import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../daemon/store/store.js";
import { resolveWorkspace } from "../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../daemon/server/context.js";
import { SessionRegistry } from "../daemon/sessions/sessions.js";
import { EventBus } from "../daemon/api/events.js";
import { Dispatcher } from "../daemon/dispatch/dispatch.js";
import { WorkspaceOps } from "../daemon/api/ops.js";
import { registerMcpRoutes } from "./server/mcp.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";
import { registerApiRoutes } from "../daemon/api/api.js";
import { registerAgentRoutes, SESSION_HEADER } from "../agent/http.js";

/**
 * TE-0592: the human-seat MCP profile — `te mcp --human` serves the
 * dispatch levers, the inbox status and answer, and only ever answers as
 * the human: no agent session is minted and an agent session token on the
 * connection refuses every human tool.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let wsr: WorkspaceRuntime;
let dispatcher: Dispatcher;
let daemon: DaemonHandle;

const HUMAN_TOOLS = [
  "answer",
  "batch_confirm",
  "dispatch_block",
  "dispatch_pause",
  "dispatch_report",
  "dispatch_resume",
  "dispatch_stop",
  "dispatch_unblock",
  "mandate_ack",
  "mandate_amend",
  "mandate_confirm",
  "mandate_end",
  "mandate_list",
  "mandate_pause",
  "mandate_resume",
  "mandate_show",
  "status",
];

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function item(id: string, status = "ready", extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

async function connect(profile: string, headers: Record<string, string> = {}): Promise<Client> {
  const c = new Client({ name: `human-test-${Math.random().toString(36).slice(2, 8)}`, version: "0.0.1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=${profile}`), {
      requestInit: {
        headers: { authorization: `Bearer ${daemon.token}`, ...headers },
      },
    }),
  );
  return c;
}

async function agentToken(agent: string): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent }),
  });
  const body = await res.text();
  const m = /^token (\S+)/m.exec(body);
  expect(m, body).toBeTruthy();
  return m![1];
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mcp-human-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n" +
      'dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n',
  );
  for (const n of [1, 2]) {
    writeFileSync(join(plans, "items", "WS", `WS-000${n}.md`), item(`WS-000${n}`));
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  wsr = { ws, store };
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", wsr]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  dispatcher = new Dispatcher(wsr, ctx.sessions, home);
  ctx.dispatchers = new Map([["ws", dispatcher]]);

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
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  dispatcher.stopAll();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("human MCP profile (TE-0592)", () => {
  it("te mcp --human lists exactly the human-seat tools", async () => {
    const c = await connect("human");
    try {
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(HUMAN_TOOLS);
    } finally {
      await c.close();
    }
  });

  it("an agent profile lists none of the human-seat tools", async () => {
    const c = await connect("full");
    try {
      const { tools } = await c.listTools();
      const names = new Set(tools.map((t) => t.name));
      for (const t of HUMAN_TOOLS) {
        if (t === "dispatch_block") {
          // the agent self-eject verb owns the name on agent profiles
          expect(names.has(t)).toBe(true);
        } else {
          expect(names.has(t)).toBe(false);
        }
      }
    } finally {
      await c.close();
    }
  });

  it("the profile mints no agent session — hello and start refuse", async () => {
    const c = await connect("human");
    try {
      // hello stays callable as an alias, so the seat refuses it by name;
      // start is out of profile entirely — both answers keep the seat
      // from minting an agent session
      const h = await c.callTool({ name: "hello", arguments: { agent: "nosy" } });
      expect(text(h as never)).toContain("ERROR UNAUTHORIZED");
      const s = await c.callTool({ name: "start", arguments: { item: "WS-0001" } });
      expect(text(s as never)).toMatch(/ERROR (UNAUTHORIZED|NOT_IN_PROFILE)/);
    } finally {
      await c.close();
    }
  });

  it("a human-seat call carrying an agent session token is refused UNAUTHORIZED", async () => {
    const token = await agentToken("seat-poison");
    const c = await connect("human", { [SESSION_HEADER]: token });
    try {
      const r = await c.callTool({ name: "dispatch_report", arguments: {} });
      expect(text(r as never)).toContain("ERROR UNAUTHORIZED");
      const s = await c.callTool({ name: "status", arguments: {} });
      expect(text(s as never)).toContain("ERROR UNAUTHORIZED");
      const a = await c.callTool({ name: "mandate_amend", arguments: { id: "light", scope: "" } });
      expect(text(a as never)).toContain("ERROR UNAUTHORIZED");
    } finally {
      await c.close();
    }
    // the clean human seat still answers
    const clean = await connect("human");
    try {
      const r = await clean.callTool({ name: "dispatch_report", arguments: {} });
      expect(text(r as never)).not.toContain("UNAUTHORIZED");
    } finally {
      await clean.close();
    }
  });

  it("dispatch_report matches GET /api/dispatch/report", async () => {
    const c = await connect("human");
    try {
      const r = await c.callTool({ name: "dispatch_report", arguments: {} });
      const viaTool = JSON.parse(text(r as never)) as Record<string, unknown>;
      const res = await fetch(`${daemon.url}/api/dispatch/report?ws=ws`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      });
      expect(res.status).toBe(200);
      const viaApi = (await res.json()) as Record<string, unknown>;
      // generated_at stamps each call — the report body must match verbatim;
      // elapsed_ms and last_activity_age_ms also sample `now` per call, so a
      // millisecond boundary between the calls must not fail the compare
      delete viaTool.generated_at;
      delete viaApi.generated_at;
      for (const body of [viaTool, viaApi]) {
        for (const entry of (body.running as Array<Record<string, unknown>> | undefined) ?? []) {
          delete entry.elapsed_ms;
          delete entry.last_activity_age_ms;
        }
      }
      expect(viaTool).toEqual(viaApi);
    } finally {
      await c.close();
    }
  });

  it("dispatch_pause / dispatch_resume / dispatch_block / dispatch_unblock steer the dispatcher", async () => {
    const c = await connect("human");
    try {
      const p = await c.callTool({ name: "dispatch_pause", arguments: { reason: "test pause" } });
      expect(text(p as never)).toContain("dispatch paused: test pause");
      expect(dispatcher.status().paused).toBe("test pause");
      const r = await c.callTool({ name: "dispatch_resume", arguments: {} });
      expect(text(r as never)).toContain("dispatch resumed");
      expect(dispatcher.status().paused).toBeNull();

      const b = await c.callTool({ name: "dispatch_block", arguments: { id: "WS-0002", reason: "hold it" } });
      expect(text(b as never)).toContain("WS-0002 blocked");
      expect(wsr.store.idx.get("WS-0002")!.meta.dispatch_blocked?.reason).toBe("hold it");
      const u = await c.callTool({ name: "dispatch_unblock", arguments: { id: "WS-0002" } });
      expect(text(u as never)).toContain("WS-0002 unblocked");
      expect(wsr.store.idx.get("WS-0002")!.meta.dispatch_blocked).toBeUndefined();
    } finally {
      await c.close();
    }
  });

  it("dispatch_stop stops a running fake agent", async () => {
    dispatcher.tick();
    const deadline = Date.now() + 8000;
    while (dispatcher.status().running.length === 0 && Date.now() < deadline) await sleep(40);
    const running = dispatcher.status().running;
    expect(running.length).toBeGreaterThan(0);
    const stoppedId = running[0].id;

    const c = await connect("human");
    try {
      const r = await c.callTool({ name: "dispatch_stop", arguments: { id: stoppedId } });
      expect(text(r as never)).toContain(`${stoppedId} stopped`);
    } finally {
      await c.close();
    }
    const wait = Date.now() + 8000;
    while (dispatcher.status().running.some((x) => x.id === stoppedId) && Date.now() < wait) {
      await sleep(40);
    }
    expect(dispatcher.status().running.some((x) => x.id === stoppedId)).toBe(false);
  });

  it("mandate_amend takes a slot in any case, writes scope and prints the outcome", async () => {
    dispatcher.pause("mandate amend test");
    const c = await connect("human");
    try {
      const list = await c.callTool({ name: "mandate_list", arguments: {} });
      const lightId = /^(M-\d+) \[active\] fixed light steward/m.exec(text(list as never))?.[1];
      if (!lightId)
        throw new Error(`fixed light steward missing from mandate_list: ${text(list as never)}`);

      const amended = await c.callTool({
        name: "mandate_amend",
        arguments: { id: "LIGHT", scope: "WS-0001" },
      });
      const amendedText = text(amended as never);
      expect(amendedText).toContain(`${lightId} amended`);
      expect(amendedText).toContain("no item moves");

      const shown = await c.callTool({ name: "mandate_show", arguments: { id: lightId } });
      const record = JSON.parse(text(shown as never)) as {
        scope: string;
        history?: Array<{ field: string; old_value: unknown; new_value: unknown }>;
      };
      expect(record.scope).toBe("WS-0001");
      expect(record.history?.at(-1)).toMatchObject({
        field: "scope",
        old_value: "",
        new_value: "WS-0001",
      });

      const badPowers = await c.callTool({
        name: "mandate_amend",
        arguments: { id: "full", powers: ["accept"] },
      });
      expect(text(badPowers as never)).toContain("ERROR FORBIDDEN");
      expect(text(badPowers as never)).toContain("only the custom slot amends powers");

      const off = await c.callTool({
        name: "mandate_amend",
        arguments: { id: lightId, scope: "" },
      });
      expect(text(off as never)).toContain(`${lightId} amended`);
      const shownOff = await c.callTool({ name: "mandate_show", arguments: { id: lightId } });
      expect((JSON.parse(text(shownOff as never)) as { scope: string }).scope).toBe("");
    } finally {
      await c.close();
    }
  });

  it("status reports the inbox and answer records the human's reply", async () => {
    // a third item the dispatcher never sees — it is created after the
    // dispatch tests and dispatch is paused for the rest of the file
    writeFileSync(join(plans, "items", "WS", "WS-0003.md"), item("WS-0003"));
    await wsr.store.idx.upsertFile(join(plans, "items", "WS", "WS-0003.md"));
    dispatcher.pause("done dispatching");

    const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, home);
    const { session } = await ops.hello("answer-agent");
    await ops.claim("WS-0003", session);
    await ops.ask("WS-0003", session, "which way?", ["a", "b"]);

    const c = await connect("human");
    try {
      const s = await c.callTool({ name: "status", arguments: {} });
      const st = text(s as never);
      expect(st).toContain("workspace ws");
      expect(st).toContain("WS-0003");

      const a = await c.callTool({ name: "answer", arguments: { id: "WS-0003", text: "use a" } });
      expect(text(a as never)).toContain("WS-0003 answered");
      expect(wsr.store.idx.get("WS-0003")!.meta.status).not.toBe("waiting");
    } finally {
      await c.close();
    }
  });
});
