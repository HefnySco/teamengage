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
 * TE-0801 — the effective delegation policy is visible before work
 * starts: brief, claim and start print one `policy:` line naming the
 * App, what the agent may do alone, the min tier, the review depth and
 * any guideline check (K-f) landing on the item; GET
 * /api/apps/<id>/policy feeds the App page's own/group/default view;
 * /api/items/<id> carries the fold with each field's sources.
 *
 * Fixture: one workspace, two Apps (selfapp aliased, otherapp plain),
 * an app policy on selfapp (approve_each + min_tier standard + deep
 * review), a group policy reaching selfapp, a domain policy on
 * #security, and a guideline whose K-f check lands only inside
 * src/guarded/**.
 */

let home: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

function taskFile(plans: string, id: string, status: string, touches?: string, domains?: string) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  const body = `## Summary\nx\n` + (touches ? `\n**Touches:** ${touches}\n` : "");
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n` +
      (domains ? `domains: [${domains}]\n` : "") +
      `---\n\n${body}`,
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

async function hello(agent: string, tier?: string): Promise<string> {
  const r = await httpCall("POST", "/agent/hello", {
    body: { agent, workspace: "ws", ...(tier ? { tier } : {}) },
  });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-policy-display-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    [
      "name: ws",
      "prefix: WS",
      "packs: [teamengage, apps]",
      "autonomy: solo",
      "resources:",
      "  self: { kind: git, path: ., worktree: false }",
      "app_policies:",
      "  selfapp: { autonomy: approve_each, min_tier: standard, review: deep }",
      "  otherapp: { autonomy: auto_approve }",
      '  "group:robotics": { autonomy: approve_each, review: quick }',
      "app_groups:",
      "  robotics: [selfapp]",
      "domain_policies:",
      "  security: { autonomy: human_only }",
      "",
    ].join("\n"),
  );

  doc(
    root,
    "apps/selfapp.app.md",
    "---\nid: selfapp\ntitle: self app\nstatus: active\nkind: server\nrepo: self\naliases: [self_alias]\n---\n\nthe app\n",
  );
  doc(
    root,
    "apps/otherapp.app.md",
    "---\nid: otherapp\ntitle: other app\nstatus: active\nkind: tool\nrepo: other\n---\n\nthe other app\n",
  );
  doc(
    root,
    "guidelines/guard.guideline.md",
    [
      "---",
      "id: GD-0001",
      "title: guard the packs",
      "status: active",
      "version: 1",
      "applies_to:",
      "  - to: selfapp",
      "    paths: 'src/guarded/**'",
      "check: {name: guard, run: 'echo ok', repo: self}",
      "---",
      "",
      "the rule",
    ].join("\n"),
  );

  // WS-0001 in the guideline's path scope, WS-0002 on the App outside it,
  // WS-0003 App-less (workspace default), WS-0004 a #security domain item
  taskFile(plans, "WS-0001", "ready", "self: src/guarded/a.ts");
  taskFile(plans, "WS-0002", "ready", "self: src/other/b.ts");
  taskFile(plans, "WS-0003", "ready");
  taskFile(plans, "WS-0004", "ready", "self: src/guarded/a.ts", "security");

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

describe("TE-0801 — the policy line on brief, claim and start", () => {
  it("brief of a task on the App prints the policy line with its fields and the guideline check", async () => {
    const token = await hello("pol-brief", "standard");
    const r = await httpCall("GET", "/agent/brief/WS-0001", { token });
    expect(r.status).toBe(200);
    expect(r.text).toContain(
      "policy: selfapp — you may submit; approve and accept are human-only; min tier standard; deep review; check GD-0001: guard",
    );
  });

  it("brief of a task on the App outside the guideline scope names no check", async () => {
    const token = await hello("pol-brief2", "standard");
    const r = await httpCall("GET", "/agent/brief/WS-0002", { token });
    expect(r.status).toBe(200);
    expect(r.text).toContain(
      "policy: selfapp — you may submit; approve and accept are human-only; min tier standard; deep review",
    );
    expect(r.text).not.toContain("check GD-0001");
  });

  it("brief of an App-less task prints the workspace default", async () => {
    const token = await hello("pol-brief3", "standard");
    const r = await httpCall("GET", "/agent/brief/WS-0003", { token });
    expect(r.status).toBe(200);
    expect(r.text).toContain(
      "policy: workspace — you may submit; the daemon may approve and accept",
    );
  });

  it("a domain policy wins over every App policy and names its source", async () => {
    const token = await hello("pol-brief4", "standard");
    const r = await httpCall("GET", "/agent/brief/WS-0004", { token, bearer: true });
    expect(r.status).toBe(200);
    expect(r.text).toContain("policy: selfapp — you may claim and submit; approve, accept and dispatch are human-only");
    const item = await httpCall("GET", "/api/items/WS-0004?ws=ws", { bearer: true });
    const b = JSON.parse(item.text);
    expect(b.policy.autonomy.value).toBe("human_only");
    expect(b.policy.autonomy.sources).toEqual([{ kind: "domain", name: "security" }]);
  });

  it("claim prints the policy line", async () => {
    const token = await hello("pol-claim", "standard");
    const r = await httpCall("POST", "/agent/claim/WS-0002", { token });
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/claimed WS-0002/);
    expect(r.text).toContain("policy: selfapp — you may submit");
  });

  it("start prints the policy line exactly once — the inlined brief carries it", async () => {
    const r = await httpCall("POST", "/agent/start", {
      body: { agent: "pol-start", workspace: "ws", item: "WS-0003" },
    });
    expect(r.status).toBe(200);
    const hits = r.text.match(/^policy: /gm) ?? [];
    expect(hits).toHaveLength(1);
    expect(r.text).toContain("policy: workspace — you may submit; the daemon may approve and accept");
  });
});

describe("TE-0801 — the item page data and the App page view", () => {
  it("/api/items/<id> carries the effective policy with each field's sources", async () => {
    const r = await httpCall("GET", "/api/items/WS-0001?ws=ws", { bearer: true });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    expect(b.policy.autonomy.value).toBe("approve_each");
    expect(b.policy.autonomy.sources).toEqual([
      { kind: "app", name: "selfapp" },
      { kind: "group", name: "group:robotics" },
    ]);
    expect(b.policy.min_tier.value).toBe("standard");
    expect(b.policy.review.value).toBe("deep");
    expect(b.policy_line).toContain("check GD-0001: guard");
  });

  it("/api/apps/<id>/policy shows the App's own policy, its group policies and the default", async () => {
    const r = await httpCall("GET", "/api/apps/selfapp/policy?ws=ws", { bearer: true });
    expect(r.status).toBe(200);
    const p = JSON.parse(r.text);
    expect(p.app.id).toBe("selfapp");
    expect(p.own.map((e: { key: string }) => e.key)).toEqual(["selfapp"]);
    expect(p.groups.map((g: { key: string }) => g.key)).toEqual(["group:robotics"]);
    expect(p.workspace_default.autonomy).toBe("auto_accept");
    expect(p.effective.autonomy.value).toBe("approve_each");
    expect(p.effective.review.value).toBe("deep");
  });

  it("/api/apps/<id>/policy resolves by alias and shows no group policy for the other App", async () => {
    const alias = await httpCall("GET", "/api/apps/self_alias/policy?ws=ws", { bearer: true });
    expect(alias.status).toBe(200);
    expect(JSON.parse(alias.text).app.id).toBe("selfapp");
    const other = await httpCall("GET", "/api/apps/otherapp/policy?ws=ws", { bearer: true });
    expect(other.status).toBe(200);
    const p = JSON.parse(other.text);
    expect(p.own.map((e: { key: string }) => e.key)).toEqual(["otherapp"]);
    expect(p.groups).toEqual([]);
    expect(p.effective.autonomy.value).toBe("auto_approve");
  });
});
