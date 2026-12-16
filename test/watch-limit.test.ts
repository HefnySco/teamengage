import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { scanTaskTree } from "../src/core/files/source.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { WorkspaceOps, type WorkspaceRuntime } from "../src/daemon/api/ops.js";
import { OverlayTracker } from "../src/daemon/overlay/tracker.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { PlansStore } from "../src/daemon/store/store.js";
import {
  recordWatchError,
  WATCH_LIMIT_PATH,
  type WatchPathError,
} from "../src/daemon/watch/watch.js";

/**
 * TE-0812: the overlay tracker skips code checkouts and dependency trees,
 * and a full inotify limit becomes one finding, not one per file.
 */

let home: string;
let root: string;
let store: PlansStore;
let tracker: OverlayTracker;

const fsError = (code: string, path: string) =>
  Object.assign(new Error(`${code}: watch '${path}'`), { code, path });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-watch-limit-"));
  root = join(home, "Tasks");
  for (const d of [
    ".teamengage/items",
    "global/node_modules/pkg",
    "global/worktrees",
    "worktrees/TE-0001/repo",
  ])
    mkdirSync(join(root, d), { recursive: true });
  writeFileSync(
    join(root, ".teamengage/workspace.yaml"),
    "name: tasks\nprefix: TK\nmode: overlay\ncommit: false\nprojects:\n  global: { prefix: GL }\n",
  );
  for (const f of [
    "global/TASK-01-first.md",
    "global/node_modules/pkg/README.md",
    "global/worktrees/TASK-02-nested.md",
    "worktrees/TE-0001/repo/README.md",
  ])
    writeFileSync(join(root, f), "# A title\n\nBody.\n");
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root });
  store = new PlansStore(resolveWorkspace(root, { home }), "test");
  await store.init();
  tracker = new OverlayTracker(store, { debounceMs: 50 });
  await tracker.start();
});

afterAll(async () => {
  await tracker.close();
  rmSync(home, { recursive: true, force: true });
});

describe("foreign folders in the task folder (TE-0812)", () => {
  it("scans neither <root>/worktrees nor any node_modules", async () => {
    const scan = await scanTaskTree(root);
    expect(scan.untracked).toEqual([
      "global/TASK-01-first.md",
      "global/worktrees/TASK-02-nested.md",
    ]);
  });

  it("lists none of their files as untracked and watches none of them", () => {
    const paths = tracker.findings().map((f) => f.path);
    expect(paths).toContain("global/TASK-01-first.md");
    expect(paths.some((p) => p?.startsWith("worktrees/"))).toBe(false);
    const { watcher } = tracker as unknown as {
      watcher: { getWatched(): Record<string, string[]> };
    };
    const dirs = Object.keys(watcher.getWatched());
    expect(dirs).toContain(join(root, "global"));
    expect(
      dirs.some((d) => d.includes("node_modules") || d.startsWith(join(root, "worktrees"))),
    ).toBe(false);
  });
});

describe("a full watch limit (TE-0812)", () => {
  it("gets one entry that names the limit; other codes keep one per path", () => {
    const seen = new Map<string, WatchPathError>();
    expect(recordWatchError(seen, fsError("ENOSPC", "/a"))?.message).toContain(
      "fs.inotify.max_user_watches",
    );
    expect(recordWatchError(seen, fsError("ENOSPC", "/b"))).toBeUndefined();
    recordWatchError(seen, fsError("ELOOP", "/c"));
    recordWatchError(seen, fsError("ELOOP", "/d"));
    expect([...seen.keys()]).toEqual([WATCH_LIMIT_PATH, "/c", "/d"]);
  });

  it("gives one finding when both watchers hit it", async () => {
    const entry = recordWatchError(new Map(), fsError("ENOSPC", "/a"))!;
    const errors = { errors: () => [entry] };
    const clock = new FakeClock();
    const wsr = { ws: store.ws, store, watcher: errors, overlay: errors };
    const ops = new WorkspaceOps(
      wsr as unknown as WorkspaceRuntime,
      new SessionRegistry("test", undefined, clock),
      undefined,
      home,
      clock,
    );
    const hits = await (
      ops as unknown as { watchErrorFindings(): { message: string; fix?: string }[] }
    ).watchErrorFindings();
    expect(hits).toHaveLength(1);
    expect(hits[0]!.message).toContain("fs.inotify.max_user_watches");
    expect(hits[0]!.fix).toContain("sysctl");
  });
});
