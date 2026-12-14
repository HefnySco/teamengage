import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { OverlayTracker, type OverlayEvent } from "./tracker.js";

/**
 * TE-0755: the task-folder watcher gets the same 'error' survival as the
 * plans watcher — a symlink loop (ELOOP) is logged once, named, and the
 * rest of the tree keeps being watched.
 */

let home: string;
let root: string;
let store: PlansStore;
let tracker: OverlayTracker;
let events: OverlayEvent[];

async function waitFor(fn: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-overlay-watch-"));
  root = join(home, "Tasks");
  const plans = join(root, ".teamengage");
  mkdirSync(join(root, "global"), { recursive: true });
  mkdirSync(join(plans, "items"), { recursive: true });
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

  store = new PlansStore(resolveWorkspace(root, { home }), "test");
  await store.init();
  events = [];
  tracker = new OverlayTracker(store, {
    debounceMs: 50,
    onEvent: (e) => events.push(e),
  });
  await tracker.start();
});

afterAll(async () => {
  await tracker.close();
  rmSync(home, { recursive: true, force: true });
});

describe("overlay tracker watcher errors (TE-0755)", () => {
  it("a symlink loop is survived: one entry per path, the tree still scanned", async () => {
    const loop = join(root, "global", "loop-self");
    const lines: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return orig(chunk as never, ...(rest as never[]));
    }) as typeof process.stderr.write;
    try {
      symlinkSync("loop-self", loop);
      await waitFor(() => tracker.errors().length === 1);
      expect(tracker.errors()[0]!.path).toBe(loop);
      expect(tracker.errors()[0]!.code).toBe("ELOOP");
      expect(events.some((e) => e.kind === "watch_error")).toBe(true);

      // more fs activity must not repeat the warning for the same path
      writeFileSync(join(root, "global", "TASK-02-new.md"), "# TASK-02: New\n\nBody.\n");
      await waitFor(() =>
        tracker.findings().some((f) => f.kind === "untracked_task_file" && f.path?.includes("TASK-02")),
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(tracker.errors()).toHaveLength(1);
      expect(lines.filter((l) => l.includes("loop-self") && l.includes("ELOOP"))).toHaveLength(1);
    } finally {
      process.stderr.write = orig;
      rmSync(loop, { force: true });
    }
  });
});
