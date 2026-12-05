import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";

/**
 * TE-0607 / RL3: one lifecycle for every memory record kind — an agent
 * proposes with POST /agent/remember (no claim), the human settles with
 * te memory approve/drop/edit and retires with te memory retire. A
 * supersedes proposal becomes the target's next version; a retired
 * record is never delivered but GET /agent/rule/<id> prints its mark.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;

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

const ops = () =>
  new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions, ctx.workspaces.get("ws")!.links, home);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-remember-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "RM"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: RM\npacks: [teamengage, ops, apps]\n" +
      "resources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  writeFileSync(
    join(plans, "items", "RM", "RM-0001.md"),
    "---\nid: RM-0001\ntype: task\ntitle: remember 0001\nstatus: ready\nversion: 1\ndomains: [mem]\n---\n\n## Summary\nx\n",
  );
  for (const a of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", a, { cwd: plans });
  }
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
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
    register: (app) => registerAgentRoutes(app, ctx),
  });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("POST /agent/remember (TE-0607 / RL3)", () => {
  it("a kind:rule proposal with no claim waits pending — no brief shows it", async () => {
    const t = await hello("remember-1");
    const r = await call("POST", "/agent/remember", {
      token: t,
      body: { text: "never edit generated files by hand", kind: "rule", domain: "mem" },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("waits for the human");

    // pending, not live: the pending view carries kind/scope/version fields
    const views = await ops().pendingLessonViews();
    const p = views.find((x) => x.text.includes("generated files"));
    expect(p).toBeDefined();
    expect(p!.kind).toBe("rule");
    expect(p!.update).toBeUndefined();

    // no delivery path shows it — brief and the live rule list stay clean
    const brief = await call("GET", "/agent/brief/RM-0001", { token: t });
    expect(brief.text).not.toContain("generated files");
    expect((await ops().liveRules()).map((x) => x.text)).not.toContain("never edit generated files by hand");

    // the human approves — the rule goes live
    const settled = await ops().settleLesson(p!.n, "approved");
    expect(settled.verdict).toBe("approved");
    const rules = await ops().liveRules();
    const live = rules.find((x) => x.text.includes("generated files"));
    expect(live).toBeDefined();
    expect(live!.id).toMatch(/^#mem:\d+$/);
  });

  it("a duplicate text is refused and the reply names the existing id", async () => {
    const t = await hello("remember-2");
    const r = await call("POST", "/agent/remember", {
      token: t,
      body: { text: "never edit generated files by hand", kind: "rule", domain: "mem" },
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.text).toMatch(/duplicate of #mem:\d+/);
  });

  it("a supersedes proposal becomes the record's next version; show prints the diff", async () => {
    const t = await hello("remember-3");
    // the live rule from the first test is #mem:1 — propose its replacement
    const before = await ops().memoryRecords();
    const target = before.find((x) => x.text.includes("generated files"));
    expect(target).toBeDefined();
    const r = await call("POST", "/agent/remember", {
      token: t,
      body: {
        text: "never edit generated files; regenerate them instead",
        kind: "rule",
        domain: "mem",
        supersedes: target!.id,
      },
    });
    expect(r.status).toBe(200);

    // the pending view resolves the update: target id, next version, both texts
    const views = await ops().pendingLessonViews();
    const p = views.find((x) => x.supersedes === target!.id);
    expect(p).toBeDefined();
    expect(p!.update?.id).toBe(target!.id);
    expect(p!.update?.version).toBe(target!.version + 1);
    expect(p!.update?.from).toContain("generated files by hand");
    expect(p!.update?.to).toContain("regenerate them instead");

    const settled = await ops().settleLesson(p!.n, "approved");
    expect(settled.updated).toBe(target!.id);

    // same id, version bumped, live text replaced — the diff stays readable
    const after = await ops().memoryShow(target!.id);
    expect(after?.record).toBeDefined();
    expect(after!.record!.version).toBe(target!.version + 1);
    expect(after!.record!.text).toContain("regenerate them instead");
    expect(after!.record!.diff?.from).toContain("generated files by hand");
    expect(after!.record!.diff?.to).toContain("regenerate them instead");
    const rules = await ops().liveRules();
    expect(rules.filter((x) => x.id === target!.id)).toHaveLength(1);
    expect(rules.find((x) => x.id === target!.id)!.text).toContain("regenerate them instead");
  });

  it("retire stops delivery; GET /agent/rule/<id> still prints it marked retired", async () => {
    const o = ops();
    const rec = (await o.memoryRecords()).find((x) => x.text.includes("regenerate them instead"));
    expect(rec).toBeDefined();
    const r = await o.retireRecord(rec!.id, "the rule moved to the style guide");
    expect(r.id).toBe(rec!.id);

    // never delivered again
    expect((await o.liveRules()).map((x) => x.id)).not.toContain(rec!.id);
    const brief = await call("GET", "/agent/brief/RM-0001", { token: await hello("remember-4") });
    expect(brief.text).not.toContain("regenerate them instead");

    // but the record still resolves, marked
    const detail = await call("GET", `/agent/rule/${encodeURIComponent(rec!.id)}`, {
      token: await hello("remember-4b"),
    });
    expect(detail.status).toBe(200);
    expect(detail.text).toContain("retired: the rule moved to the style guide");
    const shown = await o.memoryShow(rec!.id);
    expect(shown?.record?.retired).toBe("the rule moved to the style guide");

    // a second retire and a supersedes of a retired record both refuse
    await expect(o.retireRecord(rec!.id, "again")).rejects.toThrow(/already retired/);
    const t = await hello("remember-5");
    const sup = await call("POST", "/agent/remember", {
      token: t,
      body: { text: "replacement text", supersedes: rec!.id },
    });
    expect(sup.status).toBeGreaterThanOrEqual(400);
    expect(sup.text).toContain("retired");
  });

  it("selector input is validated — a bad kind or scope refuses before queueing", async () => {
    const t = await hello("remember-6");
    const bad = await call("POST", "/agent/remember", {
      token: t,
      body: { text: "x", kind: "bogus!", domain: "mem" },
    });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    const badScope = await call("POST", "/agent/remember", {
      token: t,
      body: { text: "x", domain: "mem", scope: { nonsense: ["a"] } },
    });
    expect(badScope.status).toBeGreaterThanOrEqual(400);
    expect(badScope.text).toContain("unknown axis");
  });
});
