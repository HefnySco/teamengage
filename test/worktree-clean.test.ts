import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify from "fastify";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import {
  scanWorkspaceWorktrees,
  cleanWorkspaceWorktrees,
  removeWorkspaceWorktree,
  inspectWorktreeRemoval,
  runWorkspaceWorktreeCleanup,
  itemIdOfWorktree,
  isBuildOutput,
  scanProcessCwds,
  type WorktreeRow,
} from "../src/daemon/effects/worktree-clean.js";
import { formatWorktreeRows, formatSize, worktreesCmd } from "../src/cli/commands/worktrees.js";
import { git, worktreeList } from "../src/resources/git/git.js";
import { ForbiddenError } from "../src/core/model/errors.js";

/**
 * TE-0889: te worktrees clean — the scan reports every linked worktree with
 * a verdict, a reason and a size; --apply removes only a clean, merged,
 * finished, old, unused worktree and writes one event per removal. Each
 * keep case of the acceptance has its own worktree in the big pass.
 */

let home: string;
let plans: string;
let ws: LoadedWorkspace;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;
let repoA: string;
let wtRoot: string;
const spawned: ChildProcess[] = [];

/** Far enough ahead that every fixture is older than the 24h grace time. */
const FUTURE = () => Date.now() + 72 * 3_600_000;

function sh(cmd: string, args: string[], cwd: string) {
  return execFileSync(cmd, args, { cwd }).toString();
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((c: unknown) => ((out += String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => ((err += String(c)), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function itemFile(id: string, status: string, extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

/** `git worktree add` in repoA on a te/<id>-<leaf> branch; returns the path. */
async function addWt(id: string, leaf: string, branch?: string): Promise<string> {
  const path = join(wtRoot, leaf);
  await git(repoA, ["worktree", "add", "-b", branch ?? `te/${id}-${leaf}`, path, "main"]);
  return path;
}

async function branchesInRepo(): Promise<string[]> {
  const out = await git(repoA, ["branch", "--format=%(refname:short)"]);
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
}

function rowOf(rows: WorktreeRow[], leaf: string): WorktreeRow {
  const row = rows.find((r) => r.path.endsWith(leaf));
  expect(row, `row for ${leaf}`).toBeDefined();
  return row!;
}

function removalEvents(): Array<Record<string, unknown>> {
  const dir = join(plans, "events", "test");
  if (!existsSync(dir)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const f of readdirSync(dir)) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.trim()) continue;
      const ev = JSON.parse(line);
      if (ev.action === "worktree_remove") out.push(ev);
    }
  }
  return out;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-wtclean-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  repoA = join(home, "repos", "alpha");
  wtRoot = join(home, "wt");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(repoA, { recursive: true });
  mkdirSync(wtRoot, { recursive: true });

  sh("git", ["init", "-b", "main"], repoA);
  sh("git", ["config", "user.email", "t@t"], repoA);
  sh("git", ["config", "user.name", "t"], repoA);
  writeFileSync(join(repoA, "README.md"), "# alpha\n");
  writeFileSync(join(repoA, ".gitignore"), ".env\ndist/\n");
  sh("git", ["add", "-A"], repoA);
  sh("git", ["commit", "-m", "init"], repoA);

  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\nresources:\n  alpha: { kind: git, path: ${repoA}, base: main }\n`,
  );
  const statuses: Array<[string, string]> = [
    ["WS-0001", "done"],
    ["WS-0002", "done"],
    ["WS-0003", "done"],
    ["WS-0004", "done"],
    ["WS-0005", "ready"],
    ["WS-0006", "in_review"],
    ["WS-0007", "ready"],
    ["WS-0008", "done"],
    ["WS-0009", "done"],
    ["WS-0010", "done"],
    ["WS-0011", "dropped"],
    ["WS-0012", "done"],
    ["WS-0013", "done"],
    ["WS-0014", "done"],
    ["WS-0015", "done"],
    ["WS-0016", "done"],
  ];
  for (const [id, status] of statuses) {
    const targets = id === "WS-0007" ? 'targets: ["@alpha:src/**"]\n' : "";
    writeFileSync(join(plans, "items", "WS", `${id}.md`), itemFile(id, status, targets));
  }
  sh("git", ["init", "-b", "main"], plans);
  sh("git", ["config", "user.email", "t@t"], plans);
  sh("git", ["config", "user.name", "t"], plans);
  sh("git", ["add", "-A"], plans);
  sh("git", ["commit", "-m", "init"], plans);

  ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  wsr = { ws, store };
  ops = new WorkspaceOps(wsr, new SessionRegistry("test"), undefined, home);
});

afterAll(() => {
  for (const c of spawned) {
    try {
      c.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  rmSync(home, { recursive: true, force: true });
});

describe("item inference helpers", () => {
  it("reads the item from te/<ID> branches and folder names", () => {
    expect(itemIdOfWorktree("te/TE-0880-interactive-artifacts", "/x/anything")).toBe("TE-0880");
    expect(itemIdOfWorktree(undefined, "/x/te0880-parity")).toBe("TE-0880");
    expect(itemIdOfWorktree(undefined, "/x/ws0001-manual")).toBe("WS-0001");
    expect(itemIdOfWorktree(undefined, "/x/w2-0001-manual")).toBe("W2-0001");
    expect(itemIdOfWorktree(undefined, "/repo/.teamengage/worktrees/WS-0001/alpha")).toBe("WS-0001");
    expect(itemIdOfWorktree("feature-plain", "/x/plainworktree")).toBeUndefined();
    expect(itemIdOfWorktree(undefined, "/x/.claude/worktrees")).toBeUndefined();
  });

  it("build output detection covers node_modules, dist and nested paths, not .env", () => {
    expect(isBuildOutput("node_modules/")).toBe(true);
    expect(isBuildOutput("node_modules/foo/index.js")).toBe(true);
    expect(isBuildOutput("web/dist/app.js")).toBe(true);
    expect(isBuildOutput(".env")).toBe(false);
    expect(isBuildOutput("config/.env.local")).toBe(false);
  });

  it("formatSize prints B/KB/MB/GB", () => {
    expect(formatSize(undefined)).toBe("-");
    expect(formatSize(500)).toBe("500 B");
    expect(formatSize(2048)).toBe("2.0 KB");
    expect(formatSize(340 * 1024 * 1024)).toBe("340.0 MB");
  });
});

describe("te worktrees clean — dry run", () => {
  it("prints each linked worktree with remove or keep, its reason and its size, and changes nothing", async () => {
    const wt = await addWt("WS-0010", "ws0010-dryrun");
    const before = (await worktreeList(repoA)).length;
    const report = await scanWorkspaceWorktrees(wsr, { now: FUTURE(), cwds: [] });
    const row = rowOf(report.rows, "ws0010-dryrun");
    expect(row.decision).toBe("remove");
    expect(row.reason).toContain("clean");
    expect(row.size_bytes).toBeGreaterThan(0);
    expect(row.item).toBe("WS-0010");
    expect(row.branch).toBe("te/WS-0010-ws0010-dryrun");

    const lines = formatWorktreeRows(report.rows);
    const line = lines.find((l) => l.includes("ws0010-dryrun"))!;
    expect(line).toMatch(/^remove\s+\S+\s+.*ws0010-dryrun — /);
    expect(line).toMatch(/\d+(\.\d+)? (KB|MB|B)\s/);
    expect(lines.every((l) => /^(remove|keep)\s/.test(l))).toBe(true);

    // nothing changed: the folder and the git entry survive
    expect(existsSync(wt)).toBe(true);
    expect((await worktreeList(repoA)).length).toBe(before);
    expect(report.apply).toBe(false);
  });
});

describe("te worktrees clean --apply", () => {
  it("removes only the safe worktrees and keeps every unsafe case with its reason", async () => {
    // the removal candidates: a done item and a dropped item, both clean and merged
    const safeDone = await addWt("WS-0001", "ws0001-safe");
    const safeDropped = await addWt("WS-0011", "ws0011-safe");
    // ignored files inside build output never block a removal
    mkdirSync(join(safeDone, "dist"), { recursive: true });
    writeFileSync(join(safeDone, "dist", "bundle.js"), "x");

    // keep case 1: a changed tracked file
    const dirtyChanged = await addWt("WS-0002", "ws0002-changed");
    writeFileSync(join(dirtyChanged, "README.md"), "changed\n");
    // keep case 2: an untracked file
    const dirtyUntracked = await addWt("WS-0003", "ws0003-untracked");
    writeFileSync(join(dirtyUntracked, "scratch.txt"), "x");
    // keep case 3: a commit that is not in the base
    const unmerged = await addWt("WS-0004", "ws0004-unmerged");
    writeFileSync(join(unmerged, "work.txt"), "x");
    sh("git", ["add", "-A"], unmerged);
    sh("git", ["commit", "-m", "unmerged work"], unmerged);
    // keep case 4: an open item
    await addWt("WS-0005", "ws0005-open");
    // keep case 5: an in_review item
    await addWt("WS-0006", "ws0006-review");
    // keep case 6: a live claim — ops.claim makes the real claim worktree
    const session = (await ops.hello("claim-agent")).session;
    await ops.claim("WS-0007", session);
    const claimWt = join(plans, "worktrees", "WS-0007", "alpha");
    expect(existsSync(claimWt)).toBe(true);
    // keep case 7: a lock
    const locked = await addWt("WS-0008", "ws0008-locked");
    await git(repoA, ["worktree", "lock", locked]);
    // keep case 8: an ignored .env file — git calls the tree clean, the stricter check does not
    const envWt = await addWt("WS-0009", "ws0009-env");
    writeFileSync(join(envWt, ".env"), "SECRET=x\n");
    // keep case 9: no item id — a foreign worktree, clean and merged, is never removed
    const foreign = join(wtRoot, "plainworktree");
    await git(repoA, ["worktree", "add", "-b", "feature-plain", foreign, "main"]);

    const report = await cleanWorkspaceWorktrees(wsr, { apply: true, now: FUTURE(), cwds: [] });

    // the safe ones are gone — folder, git entry and merged branch
    expect(existsSync(safeDone)).toBe(false);
    expect(existsSync(safeDropped)).toBe(false);
    const list = (await worktreeList(repoA)).map((w) => w.path);
    expect(list).not.toContain(safeDone);
    expect(list).not.toContain(safeDropped);
    const branches = await branchesInRepo();
    expect(branches).not.toContain("te/WS-0001-ws0001-safe");
    expect(branches).not.toContain("te/WS-0011-ws0011-safe");

    // the main checkout and the base branch do not change
    expect(sh("git", ["branch", "--show-current"], repoA).trim()).toBe("main");
    expect(existsSync(join(repoA, "README.md"))).toBe(true);
    expect((await worktreeList(repoA))[0].path).toBe(repoA);

    // each keep case carries its own reason
    expect(rowOf(report.rows, "ws0002-changed").reason).toBe("uncommitted files");
    expect(rowOf(report.rows, "ws0003-untracked").reason).toBe("uncommitted files");
    expect(rowOf(report.rows, "ws0004-unmerged").reason).toBe("commits not in the base");
    expect(rowOf(report.rows, "ws0005-open").reason).toContain("not finished");
    expect(rowOf(report.rows, "ws0006-review").reason).toContain("not finished");
    const claimRow = rowOf(report.rows, join("WS-0007", "alpha"));
    expect(claimRow.reason).toContain("live claim");
    expect(rowOf(report.rows, "ws0008-locked").reason).toBe("locked");
    expect(rowOf(report.rows, "ws0009-env").reason).toContain("ignored files");
    expect(rowOf(report.rows, "ws0009-env").reason).toContain(".env");

    // every kept worktree is still on disk
    for (const p of [dirtyChanged, dirtyUntracked, unmerged, locked, envWt, foreign, claimWt]) {
      expect(existsSync(p), `kept ${p}`).toBe(true);
    }

    // the foreign worktree: reported, never removed
    const foreignRow = rowOf(report.rows, "plainworktree");
    expect(foreignRow.decision).toBe("keep");
    expect(foreignRow.reason).toBe("not a TeamEngage worktree");
    expect(foreignRow.foreign).toBe(true);
    // its branch survives too — the unmerged one's as well
    expect(branches).toContain("feature-plain");
    expect(branches).toContain("te/WS-0004-ws0004-unmerged");

    // the verdicts add up
    expect(report.removed).toBeGreaterThanOrEqual(2);
    for (const row of report.rows) {
      if (row.removed) continue;
      expect(row.decision, `${row.path} needs a reason`).not.toBe("");
    }
  });

  it("every removal lands in the event log with path, HEAD, branch and item", async () => {
    const events = removalEvents();
    const ev = events.find((e) => String((e.data as Record<string, unknown>).path).includes("ws0001-safe"));
    expect(ev, "a worktree_remove event for ws0001-safe").toBeDefined();
    const data = ev!.data as Record<string, unknown>;
    expect(String(data.path)).toContain("ws0001-safe");
    expect(String(data.head)).toMatch(/^[0-9a-f]{40}$/);
    expect(data.branch).toBe("te/WS-0001-ws0001-safe");
    expect(data.item).toBe("WS-0001");
    expect(ev!.action).toBe("worktree_remove");
  });
});

describe("the remaining keep cases", () => {
  it("keeps a worktree younger than the grace time", async () => {
    const wt = await addWt("WS-0012", "ws0012-toonew");
    // scanned at the real now: the checkout minutes are inside the grace time
    const report = await scanWorkspaceWorktrees(wsr, { cwds: [] });
    expect(rowOf(report.rows, "ws0012-toonew").reason).toContain("too new");
    // and older than the grace time it would go
    const future = await scanWorkspaceWorktrees(wsr, { now: FUTURE(), cwds: [] });
    expect(rowOf(future.rows, "ws0012-toonew").decision).toBe("remove");
    expect(existsSync(wt)).toBe(true);
  });

  it("keeps a worktree a process works inside", async () => {
    const wt = await addWt("WS-0013", "ws0013-proc");
    const child = spawn("sleep", ["60"], { cwd: wt });
    spawned.push(child);
    await new Promise((r) => setTimeout(r, 300));
    // the real /proc scan, no injection
    const report = await scanWorkspaceWorktrees(wsr, { now: FUTURE() });
    expect(rowOf(report.rows, "ws0013-proc").reason).toContain("process");
    // with the process gone the same worktree is a removal candidate
    child.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 300));
    const after = await scanWorkspaceWorktrees(wsr, { now: FUTURE(), cwds: [] });
    expect(rowOf(after.rows, "ws0013-proc").decision).toBe("remove");
    expect(existsSync(wt)).toBe(true);
  });

  it("removes the git entry of a missing folder but keeps a locked or foreign one", async () => {
    const gone = await addWt("WS-0014", "ws0014-gone");
    const lockedGone = await addWt("WS-0015", "ws0015-lockedgone");
    const foreignGone = join(wtRoot, "foreigngone");
    await git(repoA, ["worktree", "lock", lockedGone]);
    await git(repoA, ["worktree", "add", "-b", "feature-gone", foreignGone, "main"]);
    rmSync(gone, { recursive: true, force: true });
    rmSync(lockedGone, { recursive: true, force: true });
    rmSync(foreignGone, { recursive: true, force: true });

    const dry = await scanWorkspaceWorktrees(wsr, { now: FUTURE(), cwds: [] });
    expect(rowOf(dry.rows, "ws0014-gone").decision).toBe("remove");
    expect(rowOf(dry.rows, "ws0014-gone").reason).toContain("missing folder");
    expect(rowOf(dry.rows, "ws0015-lockedgone").decision).toBe("keep");
    expect(rowOf(dry.rows, "ws0015-lockedgone").reason).toBe("locked");
    expect(rowOf(dry.rows, "foreigngone").decision).toBe("keep");
    expect(rowOf(dry.rows, "foreigngone").reason).toBe("not a TeamEngage worktree");

    await cleanWorkspaceWorktrees(wsr, { apply: true, now: FUTURE(), cwds: [] });
    const list = (await worktreeList(repoA)).map((w) => w.path);
    expect(list).not.toContain(gone);
    expect(list).toContain(lockedGone);
    expect(list).toContain(foreignGone);
  });

  it("keeps every worktree when a check fails, with the error in the report", async () => {
    const wt = await addWt("WS-0016", "ws0016-checkfail");
    const report = await cleanWorkspaceWorktrees(wsr, {
      apply: true,
      now: FUTURE(),
      cwdsError: "proc scan broken in test",
    });
    const row = rowOf(report.rows, "ws0016-checkfail");
    expect(row.decision).toBe("keep");
    expect(row.reason).toContain("check failed");
    expect(row.error).toContain("proc scan broken in test");
    expect(existsSync(wt)).toBe(true);
  });

  it("keeps the worktree when a file appears between the list and the removal", async () => {
    const wt = await addWt("WS-0016", "ws0016-race");
    const before = await scanWorkspaceWorktrees(wsr, { now: FUTURE(), cwds: [] });
    expect(rowOf(before.rows, "ws0016-race").decision).toBe("remove");
    // the file lands after the scan — the removal-time re-check must see it
    const report = await cleanWorkspaceWorktrees(wsr, {
      apply: true,
      now: FUTURE(),
      cwds: [],
      beforeRemove: (row) => {
        if (row.path.endsWith("ws0016-race")) writeFileSync(join(wt, "late.txt"), "x");
      },
    });
    const row = rowOf(report.rows, "ws0016-race");
    expect(row.decision).toBe("keep");
    expect(row.reason).toBe("uncommitted files");
    expect(row.removed).toBeUndefined();
    expect(existsSync(wt)).toBe(true);
    expect(existsSync(join(wt, "late.txt"))).toBe(true);
  });
});

describe("te worktrees remove <path>", () => {
  it("needs a confirmation and changes nothing without one", async () => {
    const target = join(wtRoot, "ws0004-unmerged");
    expect(existsSync(target)).toBe(true);
    const result = await removeWorkspaceWorktree(wsr, target, { cwds: [] });
    expect(result.removed).toBe(false);
    expect(result.needs_confirmation).toBe(true);
    expect(existsSync(target)).toBe(true);
    // the inspection says what the removal loses
    expect(result.inspection.loss.commits.length).toBeGreaterThan(0);
    expect(result.inspection.loss.commits[0]).toContain("unmerged work");
  });

  it("refuses the main checkout", async () => {
    await expect(removeWorkspaceWorktree(wsr, repoA, { confirm: true, cwds: [] })).rejects.toThrow(
      ForbiddenError,
    );
    const inspection = await inspectWorktreeRemoval(wsr, repoA, { cwds: [] });
    expect(inspection.is_main).toBe(true);
  });

  it("refuses a worktree in use", async () => {
    const claimWt = join(plans, "worktrees", "WS-0007", "alpha");
    await expect(removeWorkspaceWorktree(wsr, claimWt, { confirm: true, cwds: [] })).rejects.toThrow(
      /in use/,
    );
  });

  it("refuses removal when an inspection check cannot run", async () => {
    const target = join(wtRoot, "ws0002-changed");
    const inspection = await inspectWorktreeRemoval(wsr, target, {
      cwdsError: "proc scan broken in test",
    });
    expect(inspection.error).toContain("proc scan broken in test");
    await expect(
      removeWorkspaceWorktree(wsr, target, { confirm: true, cwdsError: "proc scan broken in test" }),
    ).rejects.toThrow(/inspection failed/);
    expect(existsSync(target)).toBe(true);
  });

  it("removes a confirmed worktree and keeps an unmerged branch", async () => {
    const target = join(wtRoot, "ws0004-unmerged");
    const sha = sh("git", ["rev-parse", "te/WS-0004-ws0004-unmerged"], repoA).trim();
    const result = await removeWorkspaceWorktree(wsr, target, { confirm: true, cwds: [] });
    expect(result.removed).toBe(true);
    expect(existsSync(target)).toBe(false);
    // git branch -d refuses the unmerged branch — the commit is never lost
    expect(result.branch_deleted).toBeFalsy();
    expect(await branchesInRepo()).toContain("te/WS-0004-ws0004-unmerged");
    expect(sh("git", ["cat-file", "-t", sha], repoA).trim()).toBe("commit");
    // the removal is in the event log with the restore data
    const ev = removalEvents().find((e) => String((e.data as Record<string, unknown>).path).includes("ws0004-unmerged"));
    expect(ev).toBeDefined();
    expect((ev!.data as Record<string, unknown>).head).toBe(sha);
  });

  it("refuses an agent session at the API", async () => {
    const ctx: DaemonCtx = {
      home,
      machine: "test",
      workspaces: new Map([["ws", wsr]]),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    const app = Fastify();
    registerApiRoutes(app, ctx);
    const res = await app.inject({
      method: "POST",
      url: "/api/worktrees/remove",
      headers: { "x-te-session": "agent-token" },
      payload: { path: join(wtRoot, "ws0002-changed"), confirm: true },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().message).toContain("human-only");
    expect(existsSync(join(wtRoot, "ws0002-changed"))).toBe(true);
    // and the same call without the session header reaches the confirmation step
    const human = await app.inject({
      method: "POST",
      url: "/api/worktrees/remove",
      payload: { path: join(wtRoot, "ws0002-changed"), confirm: false },
    });
    expect(human.statusCode).toBe(200);
    expect(human.json().needs_confirmation).toBe(true);
    await app.close();
  });
});

describe("the worktrees CLI confirmation", () => {
  it("json remove prints the preview first and only --yes confirms", async () => {
    const calls: Array<{ body?: unknown }> = [];
    const api = async (_method: string, _path: string, body?: unknown) => {
      calls.push({ body });
      const confirm = (body as { confirm?: boolean }).confirm === true;
      return {
        removed: confirm,
        needs_confirmation: !confirm,
        inspection: {
          path: "/tmp/json-target",
          head: "abc123",
          loss: { changed: [], untracked: [], ignored_unsafe: [], commits: [] },
        },
      };
    };

    const preview = await capture(() => worktreesCmd(["remove", "/tmp/json-target", "--json"], undefined, api));
    expect(preview.code).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ confirm: false });
    expect(preview.out).toContain('"needs_confirmation": true');
    expect(preview.err).toContain("confirmation required");

    calls.length = 0;
    const confirmed = await capture(() =>
      worktreesCmd(["remove", "/tmp/json-target", "--json", "--yes"], undefined, api),
    );
    expect(confirmed.code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ confirm: true });
  });
});

describe("worktree_cleanup workspace setting", () => {
  it("defaults to off and parses report and auto", async () => {
    expect(ws.config.worktree_cleanup).toBe("off");
    const root2 = join(home, "ws2");
    mkdirSync(join(root2, ".teamengage"), { recursive: true });
    writeFileSync(
      join(root2, ".teamengage", "workspace.yaml"),
      `name: ws2\nprefix: W2\nworktree_cleanup: auto\n`,
    );
    const ws2 = resolveWorkspace(root2, { home });
    expect(ws2.config.worktree_cleanup).toBe("auto");
  });

  it("report removes nothing; auto gives the same result as --apply", async () => {
    const wt = await addWt("WS-0012", "ws0012-report");
    const report = await runWorkspaceWorktreeCleanup(wsr, "report", { now: FUTURE(), cwds: [] });
    expect(report.rows.some((r) => r.path.endsWith("ws0012-report") && r.decision === "remove")).toBe(true);
    expect(existsSync(wt)).toBe(true);
    expect(report.removed).toBe(0);

    const auto = await runWorkspaceWorktreeCleanup(wsr, "auto", { now: FUTURE(), cwds: [] });
    const row = rowOf(auto.rows, "ws0012-report");
    expect(row.removed).toBe(true);
    expect(existsSync(wt)).toBe(false);
    // the events name the daemon as the actor
    const ev = removalEvents().find((e) => String((e.data as Record<string, unknown>).path).includes("ws0012-report"));
    expect(ev).toBeDefined();
    expect(ev!.actor).toBe("daemon");
  });
});

describe("scanProcessCwds", () => {
  it("reads the live /proc without an error on linux", () => {
    if (process.platform !== "linux") return;
    const scan = scanProcessCwds();
    expect(scan.error).toBeUndefined();
    expect(scan.cwds.length).toBeGreaterThan(0);
  });
});
