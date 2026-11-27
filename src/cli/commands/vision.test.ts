import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../../daemon/store/store.js";
import { PlansWatcher } from "../../daemon/watch/watch.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import type { DaemonCtx } from "../../daemon/server/context.js";
import { SessionRegistry } from "../../daemon/sessions/sessions.js";
import { EventBus } from "../../daemon/api/events.js";
import { registerApiRoutes } from "../../daemon/api/api.js";
import { visionCmd } from "./vision.js";

/**
 * `te vision` (TE-0256): one line per feature (headline, progress, open
 * problems, unfinished parts) then the graph's missing links — a feature
 * no plan names, an active plan naming no feature, an unlinked problem,
 * an active work item with no parent, a done item with unfinished deps.
 * Read-only: no state write, no check or runtime command runs.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;
let marker: string;

const item = (id: string, status: string, type: string, extra = "", body = "") =>
  `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}## Summary\n${id}\n`;

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await fn(), text: lines.join("") };
  } finally {
    process.stdout.write = orig;
  }
}

const itemsSnapshot = () => {
  const dir = join(plans, "items");
  const snap: Record<string, string> = {};
  for (const sub of readdirSync(dir))
    for (const f of readdirSync(join(dir, sub)))
      snap[`${sub}/${f}`] = readFileSync(join(dir, sub, f), "utf8");
  return snap;
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-vision-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  marker = join(home, "check-ran.marker");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );

  const put = (id: string, status: string, type: string, extra = "", body = "") =>
    writeFileSync(join(plans, "items", "WS", `${id}.md`), item(id, status, type, extra, body));

  // FE-0001: linked plan, one part done, one in flight → incomplete · in_progress
  put("FE-0001", "ready", "feature");
  put("EP-0001", "ready", "epic", "feature: FE-0001\n");
  put("TS-0001", "done", "task", "parent: EP-0001\n");
  put("TS-0002", "in_progress", "task", "parent: EP-0001\n");
  // FE-0002: no plan names it → feature_no_plan
  put("FE-0002", "ready", "feature");
  // EP-0002: active epic, no feature → plan_no_feature; its child is parented
  put("EP-0002", "ready", "epic");
  put("TS-0003", "ready", "task", "parent: EP-0002\n");
  // EP-0003: draft epic, no feature — not active, no gap
  put("EP-0003", "draft", "epic");
  // BG-0001: problem with no parent and no found_by → problem_unlinked (+ work_no_parent)
  put("BG-0001", "ready", "bug");
  // BG-0002: finished problem — no gap
  put("BG-0002", "done", "bug");
  // WS-0010: active work item with no parent → work_no_parent
  put("WS-0010", "in_progress", "task");
  // TS-0004: held, no parent — not active, no gap
  put("TS-0004", "hold", "task");
  // WS-0020: done while TS-0003 is still ready → done_open_deps
  put("WS-0020", "done", "task", 'depends_on: ["TS-0003"]\n');
  // WS-0030: carries a ## Checks command — vision must never run it
  put(
    "WS-0030",
    "ready",
    "task",
    "parent: EP-0002\n",
    `**Touches:** self: src/a.ts\n## Checks\n- name: side-effect\n  repo: self\n  run: "touch ${marker}"\n`,
  );

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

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
  daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te vision", () => {
  it("prints one line per feature with headline, progress, open problems and unfinished parts", async () => {
    const { code, text } = await capture(() => visionCmd([], home));
    expect(code).toBe(0);
    expect(text).toContain("features\n");
    expect(text).toContain("FE-0001");
    expect(text).toContain("incomplete · in_progress");
    expect(text).toContain("1/2");
    expect(text).toContain("FE-0002");
    expect(text).toContain("unplanned");
    expect(text).toContain("0/0");
  });

  it("--json writes machine-readable feature rows and gap rows", async () => {
    const { code, text } = await capture(() => visionCmd(["--json"], home));
    expect(code).toBe(0);
    const data = JSON.parse(text);
    const fe1 = data.features.find((f: { id: string }) => f.id === "FE-0001");
    expect(fe1.status).toBe("in_progress");
    expect(fe1.quality.progress).toEqual({ done: 1, total: 2 });
    expect(fe1.quality.unfinished_parts.map((p: { id: string }) => p.id)).toEqual(["TS-0002"]);
    expect(fe1.quality.open_problems).toEqual([]);
    expect(Array.isArray(data.gaps)).toBe(true);
  });

  it("reports a feature with no linked epic", async () => {
    const { text } = await capture(() => visionCmd(["--json"], home));
    const gaps = JSON.parse(text).gaps;
    const g = gaps.find((x: { kind: string }) => x.kind === "feature_no_plan");
    expect(g.id).toBe("FE-0002");
    expect(gaps.filter((x: { kind: string }) => x.kind === "feature_no_plan")).toHaveLength(1);
  });

  it("reports an active epic with no feature — a draft epic is not active", async () => {
    const { text } = await capture(() => visionCmd(["--json"], home));
    const rows = JSON.parse(text).gaps.filter(
      (x: { kind: string }) => x.kind === "plan_no_feature",
    );
    expect(rows.map((r: { id: string }) => r.id)).toEqual(["EP-0002"]);
  });

  it("reports a problem item with no parent and no found_by — a done problem is not a gap", async () => {
    const { text } = await capture(() => visionCmd(["--json"], home));
    const rows = JSON.parse(text).gaps.filter(
      (x: { kind: string }) => x.kind === "problem_unlinked",
    );
    expect(rows.map((r: { id: string }) => r.id)).toEqual(["BG-0001"]);
  });

  it("reports active work items with no parent — parented, held and finished items stay out", async () => {
    const { text } = await capture(() => visionCmd(["--json"], home));
    const ids = JSON.parse(text)
      .gaps.filter((x: { kind: string }) => x.kind === "work_no_parent")
      .map((r: { id: string }) => r.id);
    expect(ids).toContain("WS-0010");
    expect(ids).toContain("BG-0001");
    expect(ids).not.toContain("TS-0003"); // parented under EP-0002
    expect(ids).not.toContain("TS-0004"); // held — not active
  });

  it("reports a done item with unfinished dependencies", async () => {
    const { text } = await capture(() => visionCmd(["--json"], home));
    const rows = JSON.parse(text).gaps.filter(
      (x: { kind: string }) => x.kind === "done_open_deps",
    );
    expect(rows.map((r: { id: string }) => r.id)).toEqual(["WS-0020"]);
    expect(rows[0].detail).toContain("TS-0003");
  });

  it("writes no state and runs no check", async () => {
    const before = itemsSnapshot();
    const { code } = await capture(() => visionCmd([], home));
    expect(code).toBe(0);
    expect(itemsSnapshot()).toEqual(before);
    expect(existsSync(marker)).toBe(false);
  });

  it("the human output names each gap kind", async () => {
    const { text } = await capture(() => visionCmd([], home));
    expect(text).toContain("feature with no plan");
    expect(text).toContain("active plan with no feature");
    expect(text).toContain("problem with no parent or found_by");
    expect(text).toContain("active work item with no parent");
    expect(text).toContain("done item with unfinished deps");
  });
});
