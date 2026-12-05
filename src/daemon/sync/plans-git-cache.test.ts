import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import type { WorkspaceRuntime } from "../server/context.js";
import { plansGitStatus } from "./sync.js";

/**
 * TE-0570 (LC5): /api/plans-git is polled on every nav-badge tick — the
 * status is cached on the repo's git mtimes plus the scope tree's, so a
 * repeat call with no change spawns no git process, while a commit or an
 * edit in the plans folder still surfaces at the next call.
 */

let home: string;
let repo: string;
let wsr: WorkspaceRuntime;

let realGit: string;
let gitBinDir: string;
let gitCountFile: string;
let savedPath: string;

function git(args: string[], cwd = repo): string {
  return execFileSync(realGit, args, { cwd, encoding: "utf8" }).trim();
}

function resetGitCount() {
  writeFileSync(gitCountFile, "");
}

function gitCalls(): number {
  if (!existsSync(gitCountFile)) return 0;
  return readFileSync(gitCountFile, "utf8").split("\n").filter(Boolean).length;
}

beforeAll(async () => {
  realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

  home = mkdtempSync(join(tmpdir(), "te-plansgit-cache-"));
  repo = join(home, "desktop");
  const remote = join(home, "remote.git");
  execFileSync(realGit, ["init", "-q", "--bare", "-b", "main", remote]);

  mkdirSync(join(repo, "Tasks", ".teamengage", "items"), { recursive: true });
  writeFileSync(join(repo, "Tasks", ".teamengage", "workspace.yaml"), "name: t\nprefix: TK\nmode: overlay\ncommit: false\n");
  writeFileSync(join(repo, "Tasks", "TASK-01-x.md"), "# one\n");
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "t@t"]);
  git(["config", "user.name", "t"]);
  git(["add", "-A"]);
  git(["commit", "-qm", "init"]);
  git(["remote", "add", "origin", remote]);
  git(["push", "-q", "-u", "origin", "main"]);

  const ws = resolveWorkspace(join(repo, "Tasks"), { home });
  const store = new PlansStore(ws, "desktop");
  await store.init();
  wsr = { ws, store };

  // count every git spawn through a PATH shim; fixture git calls use realGit
  gitBinDir = mkdtempSync(join(tmpdir(), "te-gitbin-"));
  gitCountFile = join(home, "git-calls.log");
  writeFileSync(gitCountFile, "");
  const shim = join(gitBinDir, "git");
  writeFileSync(shim, `#!/bin/sh\necho "$*" >> "${gitCountFile}"\nexec "${realGit}" "$@"\n`);
  chmodSync(shim, 0o755);
  savedPath = process.env.PATH ?? "";
  process.env.PATH = `${gitBinDir}:${savedPath}`;
});

afterAll(() => {
  process.env.PATH = savedPath;
  rmSync(home, { recursive: true, force: true });
  rmSync(gitBinDir, { recursive: true, force: true });
});

describe("plans-git status cache (TE-0570)", () => {
  it("a repeat call with no git change spawns no git process", async () => {
    const s1 = await plansGitStatus(wsr);
    expect(gitCalls()).toBeGreaterThan(0);
    expect(s1.scope).toBe("Tasks");

    resetGitCount();
    const s2 = await plansGitStatus(wsr);
    expect(gitCalls()).toBe(0);
    expect(s2).toEqual(s1);
  });

  it("an edit in the plans folder shows at the next call", async () => {
    resetGitCount();
    writeFileSync(join(repo, "Tasks", "TASK-02-y.md"), "# two\n");
    const s = await plansGitStatus(wsr);
    expect(gitCalls()).toBeGreaterThan(0);
    expect(s.changes.map((c) => c.path)).toContain("Tasks/TASK-02-y.md");
  });

  it("a commit shows at the next call", async () => {
    git(["add", "Tasks/TASK-02-y.md"]);
    git(["commit", "-qm", "add two", "--", "Tasks"]);
    resetGitCount();
    const s = await plansGitStatus(wsr);
    expect(gitCalls()).toBeGreaterThan(0);
    expect(s.changes.map((c) => c.path)).not.toContain("Tasks/TASK-02-y.md");
    expect(s.ahead).toBe(1); // committed locally, not pushed
  });

  it("event-log appends do not bust the cache; the file still commits with the next real change", async () => {
    const eventsDir = join(repo, "Tasks", ".teamengage", "events", "desktop");
    mkdirSync(eventsDir, { recursive: true });
    const log = join(eventsDir, "2026-12.jsonl");
    writeFileSync(log, '{"kind":"event"}\n');
    await plansGitStatus(wsr); // absorb the state once
    writeFileSync(log, '{"kind":"event"}\n{"kind":"event"}\n');
    resetGitCount();
    await plansGitStatus(wsr);
    expect(gitCalls()).toBe(0);

    // a real change busts once — and the event file is in the fresh list,
    // so it rides along into the next commit instead of hiding forever
    writeFileSync(join(repo, "Tasks", "TASK-03-z.md"), "# three\n");
    const s = await plansGitStatus(wsr);
    expect(s.changes.map((c) => c.path)).toEqual(
      expect.arrayContaining(["Tasks/TASK-03-z.md", "Tasks/.teamengage/events/desktop/2026-12.jsonl"]),
    );
  });

  it("a new remote shows at the next call — config is part of the key", async () => {
    const backup = join(home, "backup.git");
    execFileSync(realGit, ["init", "-q", "--bare", "-b", "main", backup]);
    git(["remote", "add", "backupDT", backup]); // moves no ref — only .git/config
    resetGitCount();
    const s = await plansGitStatus(wsr);
    expect(gitCalls()).toBeGreaterThan(0);
    expect(s.remotes.map((r) => r.name)).toContain("backupDT");
  });

  it("?fetch=1 always runs git — it is the call that moves refs", async () => {
    resetGitCount();
    const s = await plansGitStatus(wsr, { fetch: true });
    expect(gitCalls()).toBeGreaterThan(0);
    expect(s.remotes.find((r) => r.name === "origin")?.fetched).toBe(true);
  });
});
