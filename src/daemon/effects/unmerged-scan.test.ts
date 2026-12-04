import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { unmergedItemBranches } from "./effects.js";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { WorkspaceOps } from "../api/ops.js";
import type { WorkspaceRuntime } from "../server/context.js";

/**
 * TE-0548 (PF1): the unmerged done-branch scan is cached per repo on the
 * repo's branch-state mtimes — a second findings() call with no ref change
 * must not spawn git inside the scanned repos.
 */

let home: string;
let repo: string;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;

let realGit: string;
let gitBinDir: string;
let gitCountFile: string;
let savedPath: string;

function git(args: string[], cwd = repo): string {
  return execFileSync(realGit, args, { cwd, encoding: "utf8" });
}

function resetGitCount() {
  writeFileSync(gitCountFile, "");
}

/** Git spawns the scan itself makes: isRepo, --show-current, --no-merged. */
function scanGitCalls(): number {
  if (!existsSync(gitCountFile)) return 0;
  return readFileSync(gitCountFile, "utf8")
    .split("\n")
    .filter((l) => /is-inside-work-tree|branch --show-current|branch --no-merged/.test(l)).length;
}

const specs = () => [{ resource: "code", repo, base: "main" }];

beforeAll(async () => {
  realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

  home = mkdtempSync(join(tmpdir(), "te-scan-"));
  repo = join(home, "repo");
  const wsRoot = join(home, "ws");
  const plans = join(wsRoot, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(repo, { recursive: true });

  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "t@t"], repo);
  git(["config", "user.name", "t"], repo);
  writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
  git(["add", "-A"], repo);
  git(["commit", "-m", "init"], repo);

  // an unmerged work branch for the done item
  git(["checkout", "-b", "te/WS-0001-dev"], repo);
  writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
  git(["add", "-A"], repo);
  git(["commit", "-m", "work"], repo);
  git(["checkout", "main"], repo);

  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\nresources:\n  code: { kind: git, path: ${repo}, base: main }\n`,
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    "---\nid: WS-0001\ntype: task\ntitle: WS-0001\nstatus: done\nversion: 1\n---\n\n## Summary\nWS-0001\n",
  );
  git(["init", "-b", "main"], plans);
  git(["config", "user.email", "t@t"], plans);
  git(["config", "user.name", "t"], plans);
  git(["add", "-A"], plans);
  git(["commit", "-m", "init"], plans);

  const ws = resolveWorkspace(wsRoot, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  wsr = { ws, store };
  ops = new WorkspaceOps(wsr, new SessionRegistry("test"), undefined, home);

  // count every git spawn through a PATH shim; fixture git calls use realGit
  gitBinDir = mkdtempSync(join(tmpdir(), "te-gitbin-"));
  gitCountFile = join(home, "git-calls.log");
  writeFileSync(gitCountFile, "");
  const shim = join(gitBinDir, "git");
  writeFileSync(
    shim,
    `#!/bin/sh\necho "$*" >> "${gitCountFile}"\nexec "${realGit}" "$@"\n`,
  );
  chmodSync(shim, 0o755);
  savedPath = process.env.PATH ?? "";
  process.env.PATH = `${gitBinDir}:${savedPath}`;
});

afterAll(() => {
  process.env.PATH = savedPath;
  rmSync(home, { recursive: true, force: true });
  rmSync(gitBinDir, { recursive: true, force: true });
});

describe("unmerged done-branch scan cache (TE-0548)", () => {
  it("a second scan with no ref change spawns no git", async () => {
    const r1 = await unmergedItemBranches(specs(), { minIntervalMs: 0 });
    expect(r1).toEqual([
      { item: "WS-0001", resource: "code", repo, base: "main", branch: "te/WS-0001-dev" },
    ]);
    expect(scanGitCalls()).toBeGreaterThan(0);

    resetGitCount();
    const r2 = await unmergedItemBranches(specs(), { minIntervalMs: 0 });
    expect(scanGitCalls()).toBe(0);
    expect(r2).toEqual(r1);
  });

  it("claim_on_done findings keep their text and the second findings() spawns no scan git", async () => {
    const f1 = await ops.findings();
    const row = f1.find((x) => x.kind === "claim_on_done" && x.item === "WS-0001");
    expect(row?.severity).toBe("error");
    expect(row?.message).toBe(
      "WS-0001: done, branch not merged — te/WS-0001-dev in code has commits not on main",
    );
    expect(row?.fix).toBe("merge te/WS-0001-dev into main, or reopen WS-0001");

    resetGitCount();
    const f2 = await ops.findings();
    expect(scanGitCalls()).toBe(0);
    expect(f2.find((x) => x.kind === "claim_on_done" && x.item === "WS-0001")).toEqual(row);
  });

  it("a merge into the base changes the result once the 60 s interval passes", async () => {
    git(["merge", "--no-ff", "-m", "merge te", "te/WS-0001-dev"]);
    let now = Date.now();
    const clock = { now: () => now };

    // the key changed but the repo scanned moments ago — stale rows, no git
    const stale = await unmergedItemBranches(specs(), clock);
    expect(stale.map((r) => r.branch)).toContain("te/WS-0001-dev");
    expect(scanGitCalls()).toBe(0);

    now += 61_000;
    const fresh = await unmergedItemBranches(specs(), clock);
    expect(fresh).toEqual([]);
    expect(scanGitCalls()).toBeGreaterThan(0);
  });

  it("a new commit on a te branch forces a rescan and a deleted branch drops the row", async () => {
    git(["checkout", "-b", "te/WS-0002-dev"]);
    writeFileSync(join(repo, "c.ts"), "export const c = 1;\n");
    git(["add", "-A"]);
    git(["commit", "-m", "work2"]);
    git(["checkout", "main"]);

    const r1 = await unmergedItemBranches(specs(), { minIntervalMs: 0 });
    expect(r1.map((r) => r.branch)).toContain("te/WS-0002-dev");

    // a commit on the branch (no checkout) changes refs/heads/te/WS-0002-dev
    const head = git(["rev-parse", "te/WS-0002-dev"]).trim();
    const tree = git(["rev-parse", "te/WS-0002-dev^{tree}"]).trim();
    const sha = git(["commit-tree", tree, "-p", head, "-m", "more"]).trim();
    git(["update-ref", "refs/heads/te/WS-0002-dev", sha]);

    resetGitCount();
    const r2 = await unmergedItemBranches(specs(), { minIntervalMs: 0 });
    expect(scanGitCalls()).toBeGreaterThan(0);
    expect(r2.map((r) => r.branch)).toContain("te/WS-0002-dev");

    // deleting the branch changes the result at the next call
    git(["branch", "-D", "te/WS-0002-dev"]);
    resetGitCount();
    const r3 = await unmergedItemBranches(specs(), { minIntervalMs: 0 });
    expect(scanGitCalls()).toBeGreaterThan(0);
    expect(r3.map((r) => r.branch)).not.toContain("te/WS-0002-dev");
  });

  it("a commit on a te branch under the default throttle shows after the interval", async () => {
    git(["checkout", "-b", "te/WS-0003-dev"]);
    writeFileSync(join(repo, "d.ts"), "export const d = 1;\n");
    git(["add", "-A"]);
    git(["commit", "-m", "work3"]);
    git(["checkout", "main"]);
    git(["merge", "--no-ff", "-m", "merge te3", "te/WS-0003-dev"]);

    let now = Date.now();
    const clock = { now: () => now };

    // merged into main — no row; the default 60 s throttle applies
    const r1 = await unmergedItemBranches(specs(), clock);
    expect(r1.map((r) => r.branch)).not.toContain("te/WS-0003-dev");

    // a commit on the merged branch (no checkout) makes its tip unmerged
    const head = git(["rev-parse", "te/WS-0003-dev"]).trim();
    const tree = git(["rev-parse", "te/WS-0003-dev^{tree}"]).trim();
    const sha = git(["commit-tree", tree, "-p", head, "-m", "more"]).trim();
    git(["update-ref", "refs/heads/te/WS-0003-dev", sha]);

    // inside the interval the key change is throttled: stale rows, no git
    resetGitCount();
    const stale = await unmergedItemBranches(specs(), clock);
    expect(scanGitCalls()).toBe(0);
    expect(stale.map((r) => r.branch)).not.toContain("te/WS-0003-dev");

    now += 61_000;
    const fresh = await unmergedItemBranches(specs(), clock);
    expect(fresh.map((r) => r.branch)).toContain("te/WS-0003-dev");
    expect(scanGitCalls()).toBeGreaterThan(0);
  });
});
