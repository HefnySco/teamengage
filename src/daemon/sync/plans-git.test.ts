import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import type { WorkspaceRuntime } from "../server/context.js";
import { plansGitStatus, pullPlans, commitPlans, commitAndPushPlans, syncNow } from "./sync.js";

/**
 * Human-pressed Pull / Commit & Push of the task folder: two clones of one
 * repo whose task folder (Tasks/) sits below the repo root, next to files
 * that must never be swept into a plans commit.
 */

let home: string;
let a: string;
let b: string;
let wsA: WorkspaceRuntime;
let wsB: WorkspaceRuntime;
const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

async function runtime(repo: string, machine: string): Promise<WorkspaceRuntime> {
  const ws = resolveWorkspace(join(repo, "Tasks"), { home });
  const store = new PlansStore(ws, machine);
  await store.init();
  return { ws, store };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-plansgit-"));
  const remote = join(home, "remote.git");
  a = join(home, "desktop");
  b = join(home, "laptop");
  g(home, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(join(a, "Tasks", ".teamengage", "items"), { recursive: true });
  writeFileSync(join(a, "Tasks", ".teamengage", "workspace.yaml"), "name: t\nprefix: TK\nmode: overlay\ncommit: false\n");
  writeFileSync(
    join(a, "Tasks", ".gitattributes"),
    ".teamengage/**/*.jsonl merge=union\n.teamengage/items/**/*.md merge=union\nmachines/*.trans.md merge=union\n",
  );
  writeFileSync(join(a, "Tasks", "TASK-01-x.md"), "# one\n");
  writeFileSync(join(a, "outside.txt"), "not plans\n");
  g(a, "init", "-q", "-b", "main");
  for (const r of [a]) {
    g(r, "config", "user.email", "t@t");
    g(r, "config", "user.name", "t");
  }
  g(a, "add", "-A");
  g(a, "commit", "-qm", "init");
  g(a, "remote", "add", "origin", remote);
  g(a, "push", "-q", "-u", "origin", "main");
  g(home, "clone", "-q", remote, b);
  g(b, "config", "user.email", "t@t");
  g(b, "config", "user.name", "t");
  wsA = await runtime(a, "desktop");
  wsB = await runtime(b, "laptop");
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("task folder git from the web", () => {
  it("Commit & Push commits only the task folder; the other machine pulls it", async () => {
    writeFileSync(join(a, "Tasks", "TASK-02-y.md"), "# two\n");
    writeFileSync(join(a, "outside.txt"), "changed outside\n");
    g(a, "add", "outside.txt"); // even pre-staged outside changes stay out

    const s = await plansGitStatus(wsA);
    expect(s.scope).toBe("Tasks");
    expect(s.changes.map((c) => c.path)).toEqual(["Tasks/TASK-02-y.md"]);

    const r = await commitAndPushPlans(wsA, "Tasks: add two");
    expect(r).toMatchObject({ committed: 1, pushed: true });
    expect(g(a, "log", "-1", "--format=%s")).toBe("Tasks: add two");
    expect(g(a, "show", "--name-only", "--format=", "HEAD")).toBe("Tasks/TASK-02-y.md");
    expect(g(a, "status", "--porcelain")).toContain("outside.txt"); // still uncommitted, untouched

    const behind = await plansGitStatus(wsB, { fetch: true });
    expect(behind.behind).toBe(1);
    const p = await pullPlans(wsB);
    expect(p.pulled).toBe(1);
    expect(readFileSync(join(b, "Tasks", "TASK-02-y.md"), "utf8")).toBe("# two\n");
    expect((await pullPlans(wsB)).pulled).toBe(0); // up to date
  });

  it("refuses to push while behind, rebases a diverged history, and reports a real conflict", async () => {
    writeFileSync(join(b, "Tasks", "TASK-03-z.md"), "# three\n");
    await commitAndPushPlans(wsB, "Tasks: three from laptop");

    writeFileSync(join(a, "Tasks", "TASK-04-w.md"), "# four\n");
    await expect(commitAndPushPlans(wsA, "x")).rejects.toThrow(/behind origin by 1 commit\(s\) — pull from origin first/);

    g(a, "add", "Tasks/TASK-04-w.md");
    g(a, "commit", "-qm", "local four", "--", "Tasks");
    const p = await pullPlans(wsA); // diverged — local commits replay on the remote tip
    expect(p.pulled).toBe(1);
    expect(readFileSync(join(a, "Tasks", "TASK-03-z.md"), "utf8")).toBe("# three\n");
    expect(readFileSync(join(a, "Tasks", "TASK-04-w.md"), "utf8")).toBe("# four\n");
    expect((await plansGitStatus(wsA, { fetch: true })).remotes.find((r) => r.name === "origin")?.behind).toBe(0);

    // a real conflict still refuses and rolls back to the pre-rebase head
    await commitAndPushPlans(wsA, "Tasks: flush desktop"); // a is caught up
    await pullPlans(wsB); // b picks up a's commits before editing
    writeFileSync(join(b, "Tasks", "TASK-03-z.md"), "# three — laptop edit\n");
    await commitAndPushPlans(wsB, "Tasks: laptop edits three");
    writeFileSync(join(a, "Tasks", "TASK-03-z.md"), "# three — desktop edit\n");
    g(a, "add", "Tasks/TASK-03-z.md");
    g(a, "commit", "-qm", "desktop edits three", "--", "Tasks");
    const headBefore = g(a, "rev-parse", "HEAD");
    await expect(pullPlans(wsA)).rejects.toThrow(/diverged from origin: 1 local and 1 remote/);
    expect(g(a, "rev-parse", "HEAD")).toBe(headBefore); // rebase aborted, nothing applied
    g(a, "reset", "-q", "--hard", "origin/main"); // drop the conflicted local commit — a is synced again
  });
});

describe("choosing the remote", () => {
  it("lists every remote; push and pull go only where chosen", async () => {
    const backup = join(home, "backup.git");
    g(home, "init", "-q", "--bare", "-b", "main", backup);
    // laptop: get in sync with origin first, then add a second remote
    g(b, "remote", "add", "backupDT", backup);
    const st = await plansGitStatus(wsB, { fetch: true });
    expect(st.remotes.map((r) => [r.name, r.fetchUrl])).toEqual([
      ["backupDT", backup],
      ["origin", join(home, "remote.git")],
    ]);
    expect(st.defaultRemote).toBe("origin");
    expect(st.remotes.find((r) => r.name === "backupDT")!.ref).toBeUndefined(); // empty remote, no branch yet

    writeFileSync(join(b, "Tasks", "TASK-05-v.md"), "# five\n");
    const r = await commitAndPushPlans(wsB, "Tasks: five to backup", "backupDT");
    expect(r).toMatchObject({ remote: "backupDT", committed: 1, pushed: true });
    expect(g(home, "--git-dir", backup, "log", "-1", "--format=%s", "main")).toBe("Tasks: five to backup");
    // origin did not get it
    const after = await plansGitStatus(wsB, { fetch: true });
    expect(after.remotes.find((x) => x.name === "origin")).toMatchObject({ ahead: 1 });
    expect(after.remotes.find((x) => x.name === "backupDT")).toMatchObject({ ahead: 0, behind: 0 });

    await expect(pullPlans(wsB, "nope")).rejects.toThrow(/no remote named 'nope'/);
    expect((await pullPlans(wsB, "backupDT")).pulled).toBe(0);
  });

  it("refuses push and pull to a remote whose local path is missing (USB not mounted)", async () => {
    g(b, "remote", "add", "USBgone", join(home, "not-mounted", "Tasks.git"));
    await expect(commitAndPushPlans(wsB, "x", "USBgone")).rejects.toThrow(/USBgone is not mounted/);
    await expect(pullPlans(wsB, "USBgone")).rejects.toThrow(/USBgone is not mounted/);
  });
});

describe("Commit (local only)", () => {
  it("commits the task folder without pushing", async () => {
    const { commitPlans } = await import("./sync.js");
    writeFileSync(join(b, "Tasks", "TASK-06-u.md"), "# six\n");
    const r = await commitPlans(wsB, "Tasks: six, local");
    expect(r.committed).toBe(1);
    expect(g(b, "log", "-1", "--format=%s")).toBe("Tasks: six, local");
    expect(r.status.changes).toEqual([]);
    expect(r.status.remotes.find((x) => x.name === "origin")!.ahead).toBeGreaterThan(0); // not pushed
    expect((await commitPlans(wsB, "again")).committed).toBe(0);
  });
});

describe("stash → pull → unstash and sync now", () => {
  let c: string;
  it("pulls over dirty colliding task files via stash", async () => {
    // flush laptop's local commits to origin — the pull must be behind-only, not diverged
    await commitAndPushPlans(wsB, "Tasks: catch up to origin");
    c = join(home, "c");
    g(home, "clone", "-q", join(home, "remote.git"), c);
    g(c, "config", "user.email", "t@t");
    g(c, "config", "user.name", "t");
    // remote: new line at the TOP of TASK-02-y.md
    writeFileSync(join(c, "Tasks", "TASK-02-y.md"), "remote head\n# two\n");
    g(c, "add", "Tasks/TASK-02-y.md");
    g(c, "commit", "-qm", "remote touches two");
    g(c, "push", "-q", "origin", "main");
    // laptop: same file, appended line, uncommitted — a plain ff merge refuses
    writeFileSync(join(b, "Tasks", "TASK-02-y.md"), "# two\nlocal tail\n");
    await expect(pullPlans(wsB)).rejects.toThrow(/pull refused by git/);
    const r = await pullPlans(wsB, undefined, { stash: true });
    expect(r.pulled).toBe(1);
    expect(r.stashed).toBe(true);
    const content = readFileSync(join(b, "Tasks", "TASK-02-y.md"), "utf8");
    expect(content).toContain("remote head");
    expect(content).toContain("local tail");
    expect(g(b, "stash", "list")).toBe("");
    expect(r.status.changes.map((x) => x.path)).toContain("Tasks/TASK-02-y.md");
  });

  it("sync now pulls, commits and pushes in one run", async () => {
    // remote: another commit on a different file (clean pop for the laptop's stash)
    writeFileSync(join(c, "Tasks", "TASK-03-z.md"), "# three\nremote v2\n");
    g(c, "add", "-A");
    g(c, "commit", "-qm", "remote v2 on three");
    g(c, "push", "-q", "origin", "main");
    // laptop: the dirty TASK-02 from the previous test plus a brand-new file
    writeFileSync(join(b, "Tasks", "TASK-07-t.md"), "# seven\n");
    const r = await syncNow(wsB, "Tasks: seven + local tail");
    expect(r.pulled).toBe(1);
    expect(r.committed).toBe(2); // TASK-02-y.md (unstashed) + TASK-07-t.md
    expect(r.pushed).toBe(true);
    expect(g(home, "--git-dir", join(home, "remote.git"), "log", "-1", "--format=%s", "main")).toBe("Tasks: seven + local tail");
    expect(r.status.changes).toEqual([]);
  });

  it("a stale local edit re-applied over a newer pulled item record cannot corrupt it (TE-0461)", async () => {
    // an item record both machines share (v4)
    const itemRel = join("Tasks", ".teamengage", "items", "TK", "TK-0001.md");
    const v4 = "---\nid: TK-0001\ntype: task\ntitle: one\nstatus: ready\nversion: 4\nupdated: 2026-01-01T00:00:00Z\n---\n## Log\n- created\n";
    mkdirSync(join(b, "Tasks", ".teamengage", "items", "TK"), { recursive: true });
    writeFileSync(join(b, itemRel), v4);
    await commitAndPushPlans(wsB, "Tasks: item v4");
    // c pulls, writes the newer record (v5), pushes
    g(c, "pull", "-q", "origin", "main");
    writeFileSync(
      join(c, itemRel),
      "---\nid: TK-0001\ntype: task\ntitle: one\nstatus: done\nversion: 5\nupdated: 2026-01-02T00:00:00Z\n---\n## Log\n- created\n- finished\n",
    );
    g(c, "add", itemRel);
    g(c, "commit", "-qm", "item v5");
    g(c, "push", "-q", "origin", "main");
    // laptop: a stale uncommitted edit touches the same frontmatter lines —
    // merge=union would keep both sides and duplicate the keys
    writeFileSync(
      join(b, itemRel),
      "---\nid: TK-0001\ntype: task\ntitle: one\nstatus: in_progress\nversion: 4\nupdated: 2026-01-01T06:00:00Z\n---\n## Log\n- created\n",
    );
    await expect(pullPlans(wsB, undefined, { stash: true })).rejects.toThrow(
      /corrupt 1 item record\(s\).*items\/TK\/TK-0001\.md/,
    );
    // the pulled copy is on disk: parses, single keys, no markers
    const text = readFileSync(join(b, itemRel), "utf8");
    expect(text).not.toContain("<<<<<<<");
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(text)![1];
    const meta = YAML.parse(fm) as { version: number; status: string };
    expect(meta.version).toBe(5);
    expect(meta.status).toBe("done");
    expect((fm.match(/^version:/gm) ?? []).length).toBe(1);
    expect(g(b, "status", "--porcelain", "--", itemRel)).toBe("");
  });

  it("commit repairs a corrupt item record instead of refusing (TE-0513)", async () => {
    const itemRel = join("Tasks", ".teamengage", "items", "TK", "TK-0001.md");
    // conflict markers in the working copy — the committed copy is clean
    writeFileSync(
      join(b, itemRel),
      "---\nid: TK-0001\n<<<<<<< Updated upstream\nversion: 5\n=======\nversion: 4\n>>>>>>> Stashed changes\n---\n",
    );
    writeFileSync(join(b, "Tasks", "TASK-08-w.md"), "# wip\n");
    const r = await commitPlans(wsB, "Tasks: wip");
    expect(r.committed).toBe(1);
    expect(g(b, "show", "--name-only", "--format=", "HEAD")).toBe("Tasks/TASK-08-w.md");
    // the item record sits back on the pulled copy: parses, no markers
    const text = readFileSync(join(b, itemRel), "utf8");
    expect(text).not.toContain("<<<<<<<");
    expect((text.match(/^version:/gm) ?? []).length).toBe(1);
  });

  it("commit repairs union-merge damage committed into the record (TE-0513)", async () => {
    const itemRel = join("Tasks", ".teamengage", "items", "TK", "TK-0001.md");
    // merge=union glued both machines' frontmatter — duplicate keys — and
    // the damage itself was committed (the committed copy is corrupt too)
    const union =
      "---\nid: TK-0001\ntype: task\ntitle: one\nstatus: hold\nversion: 6\nupdated: 2026-01-03T00:00:00Z\n" +
      "created: 2026-01-01T00:00:00Z\nversion: 5\nupdated: 2026-01-02T00:00:00Z\ncreated: 2026-01-01T00:00:00Z\n---\n## Log\n- created\n";
    writeFileSync(join(b, itemRel), union);
    g(b, "add", itemRel);
    g(b, "commit", "-qm", "union damage");
    writeFileSync(join(b, "Tasks", "TASK-09-q.md"), "# nine\n");
    const r = await commitPlans(wsB, "Tasks: fix + nine");
    expect(r.committed).toBe(2);
    // the record parses now — first occurrence of each key wins
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(join(b, itemRel), "utf8"))![1];
    const meta = YAML.parse(fm) as { version: number; status: string };
    expect(meta.version).toBe(6);
    expect(meta.status).toBe("hold");
    expect((fm.match(/^version:/gm) ?? []).length).toBe(1);
    expect((fm.match(/^created:/gm) ?? []).length).toBe(1);
    // the repair rode along in the same commit
    expect(g(b, "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(
      ["Tasks/.teamengage/items/TK/TK-0001.md", "Tasks/TASK-09-q.md"],
    );
    g(b, "reset", "-q", "--hard", "origin/main"); // drop the damage + repair commits — clean slate
  });
});

describe("machine-local dirs stay out of the plans repo (TE-0513)", () => {
  it("claim worktrees and playwright dumps are never counted or committed", async () => {
    await commitAndPushPlans(wsB, "Tasks: flush laptop"); // start clean
    const wt = join(b, "Tasks", ".te9001-work", "wt");
    mkdirSync(wt, { recursive: true });
    g(wt, "init", "-q", "-b", "main");
    g(wt, "config", "user.email", "t@t");
    g(wt, "config", "user.name", "t");
    writeFileSync(join(wt, "x.ts"), "export {}\n");
    g(wt, "add", "-A");
    g(wt, "commit", "-qm", "agent work");
    mkdirSync(join(b, "Tasks", ".playwright-mcp"), { recursive: true });
    writeFileSync(join(b, "Tasks", ".playwright-mcp", "page.yml"), "dump\n");
    mkdirSync(join(b, "Tasks", ".teamengage", "worktrees", "TE-9", "res"), { recursive: true });
    g(join(b, "Tasks", ".teamengage", "worktrees", "TE-9", "res"), "init", "-q", "-b", "main");
    writeFileSync(join(b, "Tasks", "TASK-10-m.md"), "# real\n");

    const st = await plansGitStatus(wsB);
    expect(st.changes.map((c) => c.path)).toEqual(["Tasks/TASK-10-m.md"]);
    const r = await commitAndPushPlans(wsB, "Tasks: ten only");
    expect(r.committed).toBe(1);
    expect(g(b, "show", "--name-only", "--format=", "HEAD")).toBe("Tasks/TASK-10-m.md");

    // dirty work inside the embedded repo counts for nothing
    writeFileSync(join(wt, "x.ts"), "export const y = 1\n");
    expect((await plansGitStatus(wsB)).changes).toEqual([]);
    expect((await commitPlans(wsB, "Tasks: nothing real")).committed).toBe(0);
  });

  it("a worktree already swept in as a gitlink stops blocking commits", async () => {
    // the pre-TE-0513 state: an earlier add -A recorded the claim worktree
    const wt = join(b, "Tasks", ".te9002-work", "wt");
    mkdirSync(wt, { recursive: true });
    g(wt, "init", "-q", "-b", "main");
    g(wt, "config", "user.email", "t@t");
    g(wt, "config", "user.name", "t");
    writeFileSync(join(wt, "x.ts"), "export {}\n");
    g(wt, "add", "-A");
    g(wt, "commit", "-qm", "agent work");
    g(b, "add", "-f", "Tasks/.te9002-work/wt"); // the accidental gitlink
    g(b, "commit", "-qm", "swept gitlink");
    // the agent commits more inside — the gitlink wants recording again
    writeFileSync(join(wt, "x.ts"), "export const y = 2\n");
    g(wt, "add", "-A");
    g(wt, "commit", "-qm", "more work");
    expect((await plansGitStatus(wsB)).changes).toEqual([]);
    writeFileSync(join(b, "Tasks", "TASK-11-n.md"), "# real\n");
    const r = await commitPlans(wsB, "Tasks: eleven");
    expect(r.committed).toBe(1);
    expect(g(b, "show", "--name-only", "--format=", "HEAD")).toBe("Tasks/TASK-11-n.md");
    g(b, "rm", "-q", "--cached", "-r", "Tasks/.te9002-work"); // test cleanup: untrack the link
    g(b, "commit", "-qm", "untrack gitlink");
  });
});

describe("mirror_remotes for the plans repo", () => {
  it("sync now pushes to the mirror and fast-forwards from it", async () => {
    const mirror = join(home, "plans-usb.git");
    g(home, "init", "-q", "--bare", "-b", "main", mirror);
    const d = join(home, "d");
    g(home, "clone", "-q", join(home, "remote.git"), d);
    g(d, "config", "user.email", "t@t");
    g(d, "config", "user.name", "t");
    // enable the mirror in the workspace config and add the remote
    const wy = join(d, "Tasks", ".teamengage", "workspace.yaml");
    writeFileSync(wy, `${readFileSync(wy, "utf8")}mirror_remotes: [USB]\n`);
    g(d, "add", "Tasks/.teamengage/workspace.yaml");
    g(d, "commit", "-qm", "mirror config");
    g(d, "remote", "add", "USB", mirror);
    const wsD = resolveWorkspace(join(d, "Tasks"), { home });
    const storeD = new PlansStore(wsD, "desktop-m");
    await storeD.init();
    const wsrD = { ws: wsD, store: storeD } as WorkspaceRuntime;

    // local work → sync now → the mirror receives it
    writeFileSync(join(d, "Tasks", "TASK-08-s.md"), "# eight\n");
    const r1 = await syncNow(wsrD, "Tasks: eight", undefined, { home });
    expect(r1.pushed).toBe(true);
    expect(r1.mirrors.find((m) => m.remote === "USB")?.done).toEqual(["pushed main (new on USB)"]);
    expect(g(home, "--git-dir", mirror, "log", "-1", "--format=%s", "main")).toBe("Tasks: eight");

    // a commit that reaches only the mirror fast-forwards the plans repo
    const e = join(home, "e2");
    g(home, "clone", "-q", mirror, e);
    g(e, "config", "user.email", "t@t");
    g(e, "config", "user.name", "t");
    writeFileSync(join(e, "Tasks", "TASK-09-r.md"), "# nine\n");
    g(e, "add", "-A");
    g(e, "commit", "-qm", "nine via usb");
    g(e, "push", "-q", "origin", "main");
    const r2 = await syncNow(wsrD, "Tasks: noop", undefined, { home });
    expect(r2.pushed).toBe(false);
    expect(r2.mirrors.find((m) => m.remote === "USB")?.done).toEqual(["pulled main (+1) from USB"]);
    expect(existsSync(join(d, "Tasks", "TASK-09-r.md"))).toBe(true);
  });
});
