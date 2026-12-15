import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { parseDuration } from "../src/core/model/workspace.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0805: when the daemon sweeps a claim whose holder died, the item Log
 * names the commits the dead session left unsubmitted — repo, sha and
 * "submit pending" — so the next claimant does not dig through git.
 * A commit counts when its subject starts with the item id, when it sits
 * on the item's te/<ID> branch outside the base, or when a verify record
 * names its sha; commit time alone never counts.
 */

const T0 = "2026-11-29T00:00:00Z";

let home: string;
let plans: string;
let repo: string;
let emptyRepo: string;
let clock: FakeClock;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let commitSeq = 0;

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const head = (dir: string) => git(dir, "rev-parse", "HEAD");

function commitFile(dir: string, name: string, msg: string): string {
  commitSeq += 1;
  writeFileSync(join(dir, name), `content ${commitSeq}\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-m", msg);
  return head(dir);
}

function item(id: string, touches: string) {
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "items", "WS", `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${id}\n\n**Touches:** ${touches}\n`,
  );
}

const itemText = (id: string) => readFileSync(join(plans, "items", "WS", `${id}.md`), "utf8");
const logBody = (id: string) =>
  itemText(id).split("## Log")[1]?.split("## ")[0] ?? "";

async function sweptClaim(id: string, holderName: string) {
  const holder = sessions.hello(holderName);
  await ops.claim(id, holder);
  sessions.disconnect(holder.id);
  clock.advance(parseDuration("2h") + 1);
  const swept = await ops.autoRelease();
  expect(swept.map((s) => s.id)).toContain(id);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-stranded-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  repo = join(home, "repo");
  emptyRepo = join(home, "empty");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "verify"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(emptyRepo, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\nsync: manual\nauto_release_after: 2h\ndead_session_release_after: "0"\n` +
      `resources:\n` +
      `  code: { kind: git, path: ${JSON.stringify(repo)}, base: main }\n` +
      `  empty: { kind: git, path: ${JSON.stringify(emptyRepo)}, base: main }\n`,
  );
  for (const [cwd, withCommit] of [
    [plans, true],
    [repo, true],
    [emptyRepo, false],
  ] as const) {
    execFileSync("git", ["init", "-b", "main"], { cwd });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd });
    execFileSync("git", ["config", "user.name", "t"], { cwd });
    if (withCommit) {
      writeFileSync(join(cwd, "a.txt"), "one\n");
      execFileSync("git", ["add", "-A"], { cwd });
      execFileSync("git", ["commit", "-m", "init"], { cwd });
    }
  }

  item("WS-0001", "code: src/one.ts");
  item("WS-0002", "code: src/two.ts");
  item("WS-0003", "code: src/three.ts");
  item("WS-0004", "code: src/four.ts");
  item("WS-0005", "code: src/five.ts");
  item("WS-0006", "code: src/six.ts; empty: src/broken.ts");

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock(T0);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("claim sweep names stranded commits (TE-0805)", () => {
  it("a commit whose subject starts with the item id is named with repo, sha and submit pending", async () => {
    const sha = commitFile(repo, "one.ts", "WS-0001: the stranded work");
    await sweptClaim("WS-0001", "sw-1");
    const body = logBody("WS-0001");
    expect(body).toContain(`stranded commit code@${sha.slice(0, 10)}`);
    expect(body).toContain("submit pending");
    expect(body.match(/stranded commit/g)).toHaveLength(1);
    expect(ops.index.get("WS-0001")!.meta.status).toBe("ready");
  });

  it("a commit that only belongs to another item adds no line", async () => {
    commitFile(repo, "foreign.ts", "WS-0099: another item's work");
    await sweptClaim("WS-0002", "sw-2");
    expect(logBody("WS-0002")).not.toContain("stranded commit");
  });

  it("a te/<ID> branch commit and a verify-record sha are each named once", async () => {
    // a commit on the item's work branch whose subject does not start with
    // the id — only the branch rule can find it
    const wt = join(home, "wt-0003");
    git(repo, "worktree", "add", wt, "-b", "te/WS-0003-deadbeef", "main");
    writeFileSync(join(wt, "wip.ts"), "wip\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-m", "wip notes");
    const wipSha = head(wt);
    git(repo, "worktree", "remove", wt);

    // the verify record names the branch commit AND the repo's first
    // commit — the branch commit matches two rules but is named once
    const initSha = git(repo, "rev-list", "--max-parents=0", "HEAD");
    writeFileSync(
      join(plans, "verify", "WS-0003.yaml"),
      `item: WS-0003\nresults:\n` +
        `  - { check: c1, exit_code: 0, passed: true, commit: ${wipSha}, at: "${T0}" }\n` +
        `  - { check: c2, exit_code: 0, passed: true, commit: ${initSha}, at: "${T0}" }\n`,
    );

    await sweptClaim("WS-0003", "sw-3");
    const body = logBody("WS-0003");
    expect(body.match(new RegExp(`code@${wipSha.slice(0, 10)}`, "g"))).toHaveLength(1);
    expect(body.match(new RegExp(`code@${initSha.slice(0, 10)}`, "g"))).toHaveLength(1);
    expect(body.match(/stranded commit/g)).toHaveLength(2);
  });

  it("a dead claim with no new commits adds no line", async () => {
    await sweptClaim("WS-0004", "sw-4");
    expect(logBody("WS-0004")).not.toContain("stranded commit");
  });

  it("uncommitted changes add no line", async () => {
    writeFileSync(join(repo, "dirty.txt"), "not committed\n"); // untracked
    writeFileSync(join(repo, "a.txt"), "modified\n"); // unstaged edit
    await sweptClaim("WS-0005", "sw-5");
    expect(logBody("WS-0005")).not.toContain("stranded commit");
    git(repo, "checkout", "--", "a.txt");
    execFileSync("rm", ["-f", join(repo, "dirty.txt")]);
  });

  it("a git failure in one Touches repo does not stop the release or the sweep", async () => {
    const sha = commitFile(repo, "six.ts", "WS-0006: work in the good repo");
    await sweptClaim("WS-0006", "sw-6");
    // the unborn 'empty' repo fails every git probe — the good repo's
    // commit is still named and the item still went back to ready
    const body = logBody("WS-0006");
    expect(body).toContain(`stranded commit code@${sha.slice(0, 10)}`);
    expect(ops.index.get("WS-0006")!.meta.status).toBe("ready");
  });
});
