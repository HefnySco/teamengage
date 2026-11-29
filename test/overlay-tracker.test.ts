import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { OverlayTracker } from "../src/daemon/overlay/tracker.js";
import { resolveWorkspace } from "../src/core/config/config.js";

/**
 * TE-0348: the overlay 'tagged te: X, which is not in this workspace'
 * finding names the item that now holds the file, when one does — a stale
 * tag is no missing pull.
 */

let home: string;
let root: string;
let store: PlansStore;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-ovt-"));
  root = join(home, "Tasks");
  mkdirSync(join(root, "global"), { recursive: true });
  mkdirSync(join(root, ".teamengage", "items"), { recursive: true });
  writeFileSync(
    join(root, ".teamengage", "workspace.yaml"),
    "name: tasks\nprefix: TK\nmode: overlay\ncommit: false\nprojects:\n  global: { prefix: GL }\n",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
  await store.init();
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("overlay tracker — unknown tag on a held file", () => {
  it("names the item holding the file", async () => {
    // an item with a task file tagged te: <id>
    const r = await store.createItems(
      [{ type: "task", title: "held file", project: "global", domains: ["sync"] }],
      { kind: "human", session: "human", machine: "test" },
    );
    const id = r.ids[0];
    const source = store.idx.get(id)!.meta.source!;
    const file = join(root, source);
    const original = readFileSync(file, "utf8");
    expect(original).toContain(`te: ${id}`);

    const tracker = new OverlayTracker(store, {});
    try {
      // an unknown tag on a file no item holds — the old finding stands
      writeFileSync(join(root, "global", "TASK-99-foreign.md"), "---\nte: GL-0999\n---\n# TASK-99\n");
      // the repair renamed the item but the file kept the pre-rename tag
      writeFileSync(file, original.replace(`te: ${id}`, "te: GL-0998"));
      await tracker.rescan();

      const held = tracker
        .findings()
        .find((f) => f.kind === "unknown_tag" && f.path === source);
      expect(held?.item).toBe(id);
      expect(held?.message).toContain("te: GL-0998");
      expect(held?.message).toContain(`${id} holds this file now`);

      const foreign = tracker
        .findings()
        .find((f) => f.kind === "unknown_tag" && f.path === "global/TASK-99-foreign.md");
      expect(foreign?.item).toBeUndefined();
      expect(foreign?.message).toContain("pull the plans first?");
    } finally {
      await tracker.close();
      writeFileSync(file, original);
      rmSync(join(root, "global", "TASK-99-foreign.md"));
    }
  });
});
