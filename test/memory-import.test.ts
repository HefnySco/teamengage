import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { memoryCmd } from "../src/cli/commands/memory.js";
import { agentsMdText } from "../src/core/files/template.js";
import { pendingLessons } from "../src/core/files/lessons.js";

/**
 * TE-0588 / MM6: `te memory import <dir>` reads Claude Code memory files
 * (frontmatter name/description/metadata.type) and turns them into
 * team-memory proposals — feedback → preference, user/reference/project →
 * fact, project carrying a review_by date, the body the text cut to 300
 * chars, the source file named. Dry run prints the proposals and changes
 * nothing; --apply queues them in the pending queue for the human.
 */

let home: string;
let root: string;
let plans: string;
let memdir: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;

const FEEDBACK = `---
name: commit-style
description: how the human wants commits written
metadata:
  type: feedback
---

Never add Co-Authored-By or AI attribution lines to commits.
`;

const PROJECT = `---
name: build-host
description: where ARM builds run
metadata:
  type: project
---

rpi5.local is the primary build and test host for ARM modules.
`;

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: unknown) => {
    lines.push(String(s));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((s: unknown) => {
    lines.push(String(s));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await fn(), text: lines.join("\n") };
  } finally {
    process.stdout.write = origWrite;
    process.stderr.write = origErr;
  }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-memimport-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  memdir = join(home, "agent-memory");
  mkdirSync(join(plans, "items", "MI"), { recursive: true });
  mkdirSync(memdir, { recursive: true });
  writeFileSync(join(memdir, "commit-style.md"), FEEDBACK);
  writeFileSync(join(memdir, "build-host.md"), PROJECT);
  writeFileSync(join(memdir, "plain.md"), "# just notes\n\nno frontmatter here\n");
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: MI\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  writeFileSync(
    join(plans, "items", "MI", "MI-0001.md"),
    "---\nid: MI-0001\ntype: task\ntitle: mi 0001\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n",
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
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te memory import (TE-0588 / MM6)", () => {
  it("dry run prints two proposals and changes nothing", async () => {
    const { code, text } = await capture(() => memoryCmd(["import", memdir], home));
    expect(code).toBe(0);
    expect(text).toContain("dry run — 2 proposal(s)");
    expect(text).toContain('preference "Never add Co-Authored-By');
    expect(text).toContain("commit-style.md");
    expect(text).toContain('fact "rpi5.local is the primary');
    expect(text).toContain("build-host.md");
    expect(text).toContain("review_by");
    // the no-frontmatter file is skipped with one line that names it
    expect(text).toContain("skip plain.md — no frontmatter");
    // nothing queued
    expect(await pendingLessons(plans)).toHaveLength(0);
    expect(existsSync(join(plans, "lessons", ".pending.json"))).toBe(false);
  });

  it("--apply lands both in the pending queue with kind and source file", async () => {
    const { code, text } = await capture(() => memoryCmd(["import", memdir, "--apply"], home));
    expect(code).toBe(0);
    const pending = await pendingLessons(plans);
    expect(pending).toHaveLength(2);
    const pref = pending.find((p) => p.kind === "preference");
    const fact = pending.find((p) => p.kind === "fact");
    expect(pref?.text).toContain("Co-Authored-By");
    expect(pref?.source).toBe("commit-style.md");
    expect(fact?.text).toContain("rpi5.local");
    expect(fact?.source).toBe("build-host.md");
    expect((fact as unknown as Record<string, unknown>).review_by).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // the apply output names the pending numbers
    expect(text).toContain("pending #_team:");
    // a second --apply queues nothing new — both are duplicates now
    const again = await capture(() => memoryCmd(["import", memdir, "--apply"], home));
    expect(again.code).toBe(0);
    expect(again.text).toContain("duplicate of pending #");
    expect(await pendingLessons(plans)).toHaveLength(2);
  });

  it("te memory list shows the imported proposals with kind, source and review_by", async () => {
    const { code, text } = await capture(() => memoryCmd(["list"], home));
    expect(code).toBe(0);
    expect(text).toContain("preference");
    expect(text).toContain("from commit-style.md");
    expect(text).toContain("from build-host.md");
    expect(text).toContain("review_by");
  });

  it("te agents-md output and the skills name rules: block and /agent/remember", () => {
    const agentsMd = agentsMdText("http://127.0.0.1:4747");
    expect(agentsMd).toContain("rules: block");
    expect(agentsMd).toContain("/agent/remember");
    for (const skillName of ["te-discuss", "te-work", "te-plan", "te-review"]) {
      const skill = readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "..", "skills", skillName, "SKILL.md"),
        "utf8",
      );
      expect(skill).toContain("/agent/remember");
    }
    for (const skillName of ["te-work", "te-plan", "te-review"]) {
      const skill = readFileSync(
        join(dirname(fileURLToPath(import.meta.url)), "..", "skills", skillName, "SKILL.md"),
        "utf8",
      );
      expect(skill).toContain("rules: block");
    }
  });
});
