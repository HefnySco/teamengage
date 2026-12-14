import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { WorkspaceOps } from "./ops.js";
import { PlansWatcher } from "../watch/watch.js";
import { OverlayTracker } from "../overlay/tracker.js";
import type { WorkspaceRuntime } from "../server/context.js";

/**
 * TE-0755: a chokidar 'error' (ELOOP symlink loop, …) no longer kills the
 * daemon — the bad path is logged once and surfaces as a watcher_error
 * finding that names it, from both the plans watcher and the overlay
 * tracker.
 */

let home: string;
let root: string;
let plans: string;
let wsr: WorkspaceRuntime;
let watcher: PlansWatcher;
let tracker: OverlayTracker;
let ops: WorkspaceOps;

async function waitFor(fn: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-watch-errors-"));
  root = join(home, "Tasks");
  plans = join(root, ".teamengage");
  mkdirSync(join(root, "global"), { recursive: true });
  mkdirSync(join(plans, "items", "GL"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: tasks\nprefix: TK\nmode: overlay\ncommit: false\nprojects:\n  global: { prefix: GL }\n",
  );
  writeFileSync(join(root, "global", "TASK-01-first.md"), "# TASK-01: First\n\nBody.\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  watcher = new PlansWatcher(store, { debounceMs: 30 });
  await watcher.start();
  tracker = new OverlayTracker(store, { debounceMs: 50 });
  await tracker.start();
  wsr = { ws, store, watcher, overlay: tracker };
  ops = new WorkspaceOps(wsr, new SessionRegistry("test"), undefined, home);
});

afterAll(async () => {
  await watcher.close();
  await tracker.close();
  rmSync(home, { recursive: true, force: true });
});

describe("watcher errors as findings (TE-0755)", () => {
  it("a symlink loop in the plans dir and one in the task folder each become one watcher_error finding", async () => {
    const plansLoop = join(plans, "loop-self");
    const taskLoop = join(root, "global", "loop-self");
    const lines: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return orig(chunk as never, ...(rest as never[]));
    }) as typeof process.stderr.write;
    try {
      symlinkSync("loop-self", plansLoop);
      symlinkSync("loop-self", taskLoop);
      await waitFor(() => watcher.errors().length === 1 && tracker.errors().length === 1);

      const findings = (await ops.findings()).filter((f) => f.kind === "watcher_error");
      expect(findings).toHaveLength(2);
      const byPath = new Map(findings.map((f) => [f.path, f]));
      expect(byPath.get(plansLoop)?.message).toContain("ELOOP");
      expect(byPath.get(taskLoop)?.message).toContain("ELOOP");
      expect(byPath.get(plansLoop)?.owner).toBe("human");

      // one stderr line per bad path — rescans must not repeat them
      writeFileSync(join(root, "global", "TASK-02-new.md"), "# TASK-02: New\n\nBody.\n");
      await waitFor(() =>
        tracker.findings().some((f) => f.kind === "untracked_task_file" && f.path?.includes("TASK-02")),
      );
      const again = (await ops.findings()).filter((f) => f.kind === "watcher_error");
      expect(again).toHaveLength(2);
      expect(lines.filter((l) => l.includes("loop-self") && l.includes("ELOOP"))).toHaveLength(2);
    } finally {
      process.stderr.write = orig;
      rmSync(plansLoop, { force: true });
      rmSync(taskLoop, { force: true });
    }
  });
});
