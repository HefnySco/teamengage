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
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";

/**
 * TE-0786: the reply names the Apps the knowledge bound by default — the
 * /agent/remember reply after a claim, and the human-seat answer reply.
 * Fixture workspace: overlay mode, `packs: [teamengage, apps]`, one App.
 */

let home: string;
let daemon: DaemonHandle;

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

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

function item(id: string, status: string, extra = "") {
  const plans = join(home, "ws", ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "items", "WS", `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\nsource: tasks/${id}.md\ndomains: [simulation]\n${extra}---\n\n## Summary\nx\n`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(home, "ws", rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-apps-binding-replies-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  doc(
    "apps/studio.app.md",
    "---\nid: droneengage_studio\ntitle: studio sim\nstatus: active\nkind: module\n" +
      "repo: droneengage_studio\ndomains: [simulation]\n---\n\nthe studio app\n",
  );

  item("WS-0001", "ready");
  item(
    "WS-0002",
    "waiting",
    "question:\n  text: which approach?\n  options: [a, b]\n  asked_by: x\n  asked_at: 2026-10-10T00:00:00Z\n",
  );
  for (const id of ["WS-0001", "WS-0002"]) {
    doc(
      `tasks/${id}.md`,
      `---\nte: ${id}\n---\n# ${id} — task\n\n**Depends on:** nothing\n**Touches:** droneengage_studio: src/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`,
    );
  }

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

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
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      });
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("bound-Apps reply naming (TE-0786)", () => {
  it("the remember reply names the claimed item's Apps", async () => {
    const t = await hello("apps-binding-remember");
    const claim = await call("POST", "/agent/claim/WS-0001", { token: t });
    expect(claim.status).toBe(200);
    const r = await call("POST", "/agent/remember", {
      token: t,
      body: { text: "studio retries need jitter", domain: "simulation" },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("remembered");
    expect(r.text).toContain("apps: droneengage_studio");
  });

  it("the human answer reply names the item's Apps", async () => {
    const c = new Client({ name: "apps-binding-human", version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=human`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    try {
      const r = await c.callTool({
        name: "answer",
        arguments: { id: "WS-0002", text: "pick option a" },
      });
      const t = text(r as never);
      expect(t).toContain("WS-0002 answered");
      expect(t).toContain("apps: droneengage_studio");
    } finally {
      await c.close();
    }
  });
});
