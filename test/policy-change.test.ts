import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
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
 * TE-0802 — the human changes a delegation policy and every change keeps
 * a record: POST /api/policy/set merges fields into workspace.yaml
 * (app_policies / domain_policies), POST /api/policy/clear removes the
 * entry, and each changed field writes one processed D-record
 * ('policy change: <target> <field> <old> → <new>', decided_by human)
 * so `te why D-NNNN` shows who changed what. Both routes are human-only —
 * an agent session is refused. One App's change leaves the other Apps'
 * effective policy untouched.
 *
 * Fixture: one workspace, two Apps (selfapp aliased self_alias, otherapp
 * plain), an app_policies entry per App name, a group policy reaching
 * selfapp and a domain policy on #security; WS-0001 sits on selfapp,
 * WS-0002 on otherapp.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

function taskFile(id: string, touches?: string, domains?: string) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  const body = `## Summary\nx\n` + (touches ? `\n**Touches:** ${touches}\n` : "");
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n` +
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
  if (opts.body !== undefined) headers["content-type"] = "application/json";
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

const post = (path: string, body: unknown, token?: string) =>
  httpCall("POST", path, { body, bearer: true, ...(token ? { token } : {}) });

const workspaceYaml = () =>
  YAML.parse(readFileSync(join(plans, "workspace.yaml"), "utf8")) as {
    app_policies?: Record<string, Record<string, string>>;
    domain_policies?: Record<string, Record<string, string>>;
    app_groups?: Record<string, string[]>;
  };

const decisionFiles = () =>
  existsSync(join(plans, "decisions"))
    ? readdirSync(join(plans, "decisions"))
        .filter((f) => /^D-\d+\.md$/.test(f))
        .sort()
    : [];

const decisionText = (id: string) =>
  readFileSync(join(plans, "decisions", `${id}.md`), "utf8");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-policy-change-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    [
      "name: ws",
      "prefix: WS",
      "packs: [teamengage, apps]",
      "autonomy: strict",
      "resources:",
      "  self: { kind: git, path: ., worktree: false }",
      "  other: { kind: git, path: ., worktree: false }",
      "app_policies:",
      "  selfapp: { autonomy: approve_each, min_tier: standard, review: deep }",
      "  self_alias: { autonomy: human_only }",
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

  taskFile("WS-0001", "self: src/a.ts");
  taskFile("WS-0002", "other: src/b.ts");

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

describe("TE-0802 — policy set/clear is human-only", () => {
  it("GET /api/policy/options lists the field values the editors offer", async () => {
    const r = await httpCall("GET", "/api/policy/options?ws=ws", { bearer: true });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    expect(b.autonomy).toContain("approve_each");
    expect(b.review).toEqual(["quick", "deep"]);
    expect(b.min_tier).toContain("standard");
  });

  it("refuses an agent session on both write routes", async () => {
    const token = await hello("pol-agent", "standard");
    const set = await post("/api/policy/set?ws=ws", { target: "selfapp", fields: { autonomy: "auto_accept" } }, token);
    expect(set.status).toBe(403);
    const clear = await post("/api/policy/clear?ws=ws", { target: "selfapp" }, token);
    expect(clear.status).toBe(403);
    // nothing landed
    expect(workspaceYaml().app_policies?.selfapp?.autonomy).toBe("approve_each");
  });

  it("rejects an unknown field, a bad value and an unknown target", async () => {
    const badField = await post("/api/policy/set?ws=ws", { target: "selfapp", fields: { bogus: "x" } });
    expect(badField.status).toBe(400);
    const badValue = await post("/api/policy/set?ws=ws", { target: "selfapp", fields: { autonomy: "yolo" } });
    expect(badValue.status).toBe(400);
    const badTarget = await post("/api/policy/set?ws=ws", { target: "no-such-app", fields: { autonomy: "auto_accept" } });
    expect(badTarget.status).toBe(404);
  });
});

describe("TE-0802 — set writes workspace.yaml and one D-record per field", () => {
  it("set on an App merges the given fields into every key naming it", async () => {
    // WS-0002's effective policy before the write — the isolation check
    const before = await httpCall("GET", "/api/items/WS-0002?ws=ws", { bearer: true });
    expect(before.status).toBe(200);
    const policyBefore = JSON.parse(before.text).policy;
    // otherapp's own policy really reaches the item — not the default
    expect(policyBefore.autonomy.value).toBe("auto_approve");
    expect(policyBefore.autonomy.sources).toEqual([{ kind: "app", name: "otherapp" }]);

    const r = await post("/api/policy/set?ws=ws", {
      target: "selfapp",
      fields: { autonomy: "auto_accept", review: "quick" },
    });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    expect(b.target).toBe("selfapp");
    expect(b.kind).toBe("app");
    expect(b.keys.sort()).toEqual(["self_alias", "selfapp"]);
    // selfapp's entry changes autonomy + review; the alias entry changes
    // autonomy + gains review — min_tier is untouched on both
    expect(b.changes).toEqual([
      { field: "autonomy", old: "approve_each", new: "auto_accept" },
      { field: "review", old: "deep", new: "quick" },
      { field: "autonomy", old: "human_only", new: "auto_accept" },
      { field: "review", new: "quick" },
    ]);
    expect(b.decisions).toHaveLength(4);

    // workspace.yaml carries the merged policies
    const y = workspaceYaml();
    expect(y.app_policies?.selfapp).toEqual({
      autonomy: "auto_accept",
      min_tier: "standard",
      review: "quick",
    });
    expect(y.app_policies?.self_alias).toEqual({ autonomy: "auto_accept", review: "quick" });

    // one D-record per changed field, born processed, human as decider
    const files = decisionFiles();
    expect(files).toHaveLength(4);
    const texts = files.map((f) => decisionText(f.slice(0, -3)));
    expect(texts[0]).toContain("policy change: selfapp autonomy approve_each → auto_accept");
    expect(texts[1]).toContain("policy change: selfapp review deep → quick");
    expect(texts[2]).toContain("policy change: self_alias autonomy human_only → auto_accept");
    expect(texts[3]).toContain("policy change: self_alias review unset → quick");
    for (const t of texts) {
      expect(t).toContain("decided_by: human");
      expect(t).toContain("processed:");
      expect(t).toContain("item: WS-0000");
    }

    // one App's change leaves the other App's effective policy alone
    const after = await httpCall("GET", "/api/items/WS-0002?ws=ws", { bearer: true });
    expect(JSON.parse(after.text).policy).toEqual(policyBefore);
  });

  it("an alias target resolves to the App and reports the canonical id", async () => {
    const r = await post("/api/policy/set?ws=ws", {
      target: "self_alias",
      fields: { review: "deep" },
    });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    expect(b.target).toBe("selfapp");
    expect(b.kind).toBe("app");
    const y = workspaceYaml();
    expect(y.app_policies?.selfapp?.review).toBe("deep");
    expect(y.app_policies?.self_alias?.review).toBe("deep");
  });

  it("set on a group and on a domain target their own maps", async () => {
    const g = await post("/api/policy/set?ws=ws", {
      target: "group:robotics",
      fields: { min_tier: "heavy" },
    });
    expect(g.status).toBe(200);
    expect(workspaceYaml().app_policies?.["group:robotics"]?.min_tier).toBe("heavy");

    const d = await post("/api/policy/set?ws=ws", {
      target: "#security",
      fields: { review: "deep" },
    });
    expect(d.status).toBe(200);
    const yd = workspaceYaml();
    expect(yd.domain_policies?.security).toEqual({ autonomy: "human_only", review: "deep" });
    const bd = JSON.parse(d.text);
    expect(bd.kind).toBe("domain");
    expect(bd.target).toBe("#security");
    expect(decisionText(bd.decisions[0])).toContain("policy change: security review unset → deep");
  });

  it("a set that changes nothing writes no yaml diff and no D-record", async () => {
    const filesBefore = decisionFiles().length;
    const r = await post("/api/policy/set?ws=ws", {
      target: "selfapp",
      fields: { autonomy: "auto_accept" },
    });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    // both keys already carry auto_accept — the set names only autonomy
    expect(b.changes).toEqual([]);
    expect(b.decisions).toEqual([]);
    expect(decisionFiles()).toHaveLength(filesBefore);
  });
});

describe("TE-0802 — clear removes the entry and records old → unset", () => {
  it("clear on a group removes its policy and records every stored field", async () => {
    const r = await post("/api/policy/clear?ws=ws", { target: "group:robotics" });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    expect(b.kind).toBe("group");
    expect(b.keys).toEqual(["group:robotics"]);
    expect(b.changes).toEqual([
      { field: "autonomy", old: "approve_each" },
      { field: "min_tier", old: "heavy" },
      { field: "review", old: "quick" },
    ]);
    expect(b.decisions).toHaveLength(3);
    expect(workspaceYaml().app_policies?.["group:robotics"]).toBeUndefined();
    // the other policies are untouched
    const y = workspaceYaml();
    expect(y.app_policies?.selfapp?.autonomy).toBe("auto_accept");
    expect(y.app_policies?.otherapp?.autonomy).toBe("auto_approve");
    expect(y.domain_policies?.security?.autonomy).toBe("human_only");
    expect(decisionText(b.decisions[0])).toContain(
      "policy change: group:robotics autonomy approve_each → unset",
    );
  });

  it("clear on an App removes every key naming it; a second clear refuses", async () => {
    const r = await post("/api/policy/clear?ws=ws", { target: "selfapp" });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    expect(b.keys.sort()).toEqual(["self_alias", "selfapp"]);
    const y = workspaceYaml();
    expect(y.app_policies?.selfapp).toBeUndefined();
    expect(y.app_policies?.self_alias).toBeUndefined();
    expect(y.app_policies?.otherapp?.autonomy).toBe("auto_approve");

    const again = await post("/api/policy/clear?ws=ws", { target: "selfapp" });
    expect(again.status).toBe(404);
  });

  it("clear on a domain removes its domain_policies entry", async () => {
    const r = await post("/api/policy/clear?ws=ws", { target: "#security" });
    expect(r.status).toBe(200);
    const b = JSON.parse(r.text);
    expect(b.kind).toBe("domain");
    expect(workspaceYaml().domain_policies?.security).toBeUndefined();
  });
});
