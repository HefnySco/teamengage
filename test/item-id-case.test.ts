import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";

/**
 * TE-0813 — item ids resolve without regard to case. Task ids are
 * uppercase; document nodes (skills, Apps, guidelines) keep their own
 * case, and the item page uppercased the id before a case-sensitive
 * lookup — every kebab-case skill and lowercase App 404'd. The exact
 * stored id still wins, and a node with no title (a SKILL.md carries
 * `name`, not `title`) briefs instead of crashing the context ranker.
 *
 * Fixture: one workspace, one no-title skill, one lowercase-id App, and
 * tasks WS-0001/WS-0002 — plus a second skill `ws-0001` that collides
 * with WS-0001 under case folding, proving the exact match wins.
 */

let home: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

function taskFile(plans: string, id: string, status: string) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n---\n\n## Summary\nx\n`,
  );
}

function doc(root: string, rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

async function httpCall(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown; bearer?: boolean } = {},
): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers[SESSION_HEADER] = opts.token;
  if (opts.bearer) headers.authorization = `Bearer ${daemon.token}`;
  const res = await fetch(`${daemon.url}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

async function hello(agent: string): Promise<string> {
  const r = await httpCall("POST", "/agent/hello", {
    body: { agent, workspace: "ws" },
  });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-item-id-case-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    ["name: ws", "prefix: WS", "packs: [teamengage, apps]", ""].join("\n"),
  );

  // a skill document: `name`, no `title` — the brief crash fixture
  doc(
    root,
    "skills/de-cpp-engineer/SKILL.md",
    "---\nname: de-cpp-engineer\ndescription: The C++ engineer.\n---\n# de-cpp-engineer\n\nBody.\n",
  );
  // a second skill whose id case-folds onto task WS-0001
  doc(
    root,
    "skills/ws-0001/SKILL.md",
    "---\nname: ws-0001\ndescription: Collides with WS-0001 under case folding.\n---\n# ws-0001\n\nBody.\n",
  );
  // an App with a lowercase id
  doc(
    root,
    "apps/cool.app.md",
    "---\nid: app-cool\ntitle: cool app\nstatus: active\nkind: module\nrepo: cool\n---\n\nthe app\n",
  );

  taskFile(plans, "WS-0001", "ready");
  taskFile(plans, "WS-0002", "ready");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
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
      registerApiRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("TE-0813 — item ids resolve without regard to case", () => {
  it("GET /api/items/<id> returns the stored kebab-case skill id, lower or upper", async () => {
    for (const id of ["de-cpp-engineer", "DE-CPP-ENGINEER"]) {
      const r = await httpCall("GET", `/api/items/${id}?ws=ws`, { bearer: true });
      expect(r.status).toBe(200);
      const b = JSON.parse(r.text);
      expect(b.item.meta.id).toBe("de-cpp-engineer");
      expect(b.item.meta.type).toBe("skill");
    }
  });

  it("GET /api/items/<id> returns the stored lowercase App id, lower or upper", async () => {
    for (const id of ["app-cool", "APP-COOL"]) {
      const r = await httpCall("GET", `/api/items/${id}?ws=ws`, { bearer: true });
      expect(r.status).toBe(200);
      const b = JSON.parse(r.text);
      expect(b.item.meta.id).toBe("app-cool");
      expect(b.item.meta.type).toBe("app");
    }
  });

  it("the agent brief of a skill with no title gives 200", async () => {
    const token = await hello("case-brief");
    for (const id of ["de-cpp-engineer", "DE-CPP-ENGINEER"]) {
      const r = await httpCall("GET", `/agent/brief/${id}`, { token });
      expect(r.status).toBe(200);
      expect(r.text).toContain("de-cpp-engineer");
    }
  });

  it("an exact id match wins over a case-insensitive one", async () => {
    const skill = await httpCall("GET", "/api/items/ws-0001?ws=ws", { bearer: true });
    expect(skill.status).toBe(200);
    const sb = JSON.parse(skill.text);
    expect(sb.item.meta.id).toBe("ws-0001");
    expect(sb.item.meta.type).toBe("skill");

    const task = await httpCall("GET", "/api/items/WS-0001?ws=ws", { bearer: true });
    expect(task.status).toBe(200);
    const tb = JSON.parse(task.text);
    expect(tb.item.meta.id).toBe("WS-0001");
    expect(tb.item.meta.type).toBe("task");
  });

  it("an unknown id still gives 404", async () => {
    const r = await httpCall("GET", "/api/items/no-such-node?ws=ws", { bearer: true });
    expect(r.status).toBe(404);
  });

  it("a lowercase task id still finds the task", async () => {
    const r = await httpCall("GET", "/api/items/ws-0002?ws=ws", { bearer: true });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    expect(b.item.meta.id).toBe("WS-0002");
    expect(b.item.meta.type).toBe("task");
  });
});

describe("TE-0814 — item action routes resolve the id without regard to case", () => {
  // the human-seat actions need no session token; the bearer token only
  // opens the API — a session header would flip some routes to agent rules
  const post = (id: string, action: string, body: unknown = {}) =>
    httpCall("POST", `/api/items/${id}/${action}?ws=ws`, {
      bearer: true,
      body,
    });

  it("star, domains and relate on a kebab-case skill do not give NOT_FOUND, lower or upper", async () => {
    for (const id of ["de-cpp-engineer", "DE-CPP-ENGINEER"]) {
      for (const [action, body] of [
        ["star", {}],
        ["domains", { domains: ["teamengage"] }],
        ["relate", { relates: [] }],
      ] as const) {
        const r = await post(id, action, body);
        expect(r.status, `${action} ${id}: ${r.text}`).not.toBe(404);
      }
    }
  });

  it("star, domains and relate on a lowercase App do not give NOT_FOUND, lower or upper", async () => {
    for (const id of ["app-cool", "APP-COOL"]) {
      for (const [action, body] of [
        ["star", {}],
        ["domains", { domains: ["teamengage"] }],
        ["relate", { relates: [] }],
      ] as const) {
        const r = await post(id, action, body);
        expect(r.status, `${action} ${id}: ${r.text}`).not.toBe(404);
      }
    }
  });

  it("star with a lowercase task id stars the stored uppercase task", async () => {
    const r = await post("ws-0002", "star", {});
    expect(r.status, r.text).toBe(200);
    const got = await httpCall("GET", "/api/items/WS-0002?ws=ws", { bearer: true });
    expect(got.status).toBe(200);
    const meta = JSON.parse(got.text).item.meta;
    expect(meta.id).toBe("WS-0002");
    expect(meta.star_color ?? meta.starred).toBeTruthy();
  });

  it("an unknown id still gives 404 on an action route", async () => {
    const r = await post("no-such-node", "star", {});
    expect(r.status).toBe(404);
  });
});
