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
import { registerAgentRoutes } from "../src/agent/http.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";

/**
 * TE-0774: workspace.yaml `lesson_merge_similarity` sets the word-set
 * threshold — here 0.4, so a ~0.56-similar pair merges where the 0.6
 * default (test/lesson-merge.test.ts) keeps two rows.
 */

let home: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;

const ops = () =>
  new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions, ctx.workspaces.get("ws")!.links, home);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-lesson-merge-thr-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "LT"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: LT\nlesson_merge_similarity: 0.4\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  writeFileSync(
    join(plans, "items", "LT", "LT-0001.md"),
    "---\nid: LT-0001\ntype: task\ntitle: threshold\nstatus: ready\nversion: 1\ndomains: [mem]\n---\n\n## Summary\nx\n",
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

describe("lesson_merge_similarity from workspace.yaml (TE-0774)", () => {
  it("a ~0.56-similar pair merges at 0.4 — under the 0.6 default it stays two rows", async () => {
    const a = ctx.sessions.hello("thr-a");
    const r1 = await ops().remember(a, {
      text: "review the diff before you approve the change",
      domain: "mem",
    });
    const count = (await ops().pendingLessons()).length;
    const b = ctx.sessions.hello("thr-b");
    const r2 = await ops().remember(b, {
      text: "review the diff carefully before approving the change",
      domain: "mem",
    });
    expect(r2).toMatchObject({ merged: `pending #${(r1 as { pending: number }).pending}` });
    expect((await ops().pendingLessons()).length).toBe(count);
    const p = (await ops().pendingLessons()).find(
      (x) => x.n === (r1 as { pending: number }).pending,
    );
    expect(p?.repeats).toBe(1);
  });
});
