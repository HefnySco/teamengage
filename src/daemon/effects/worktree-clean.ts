import { existsSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { expandTilde, type LoadedWorkspace } from "../../core/config/config.js";
import type { Index } from "../../core/index/index.js";
import { eventFileName } from "../../core/events/log.js";
import { SYSTEM_CLOCK, type Clock } from "../../core/clock/clock.js";
import { ForbiddenError, NotFoundError, ValidationError } from "../../core/model/errors.js";
import { git, GitError, worktreeList, worktreeRemove, type WorktreeEntry } from "../../resources/git/git.js";
import { itemOfWorkBranch } from "./effects.js";
import { isTerminal } from "../pack.js";
import type { WorkspaceRuntime } from "../server/context.js";

/**
 * TE-0889: `te worktrees clean` — the scan, the safe removal and the manual
 * override in one module. The scan covers the linked worktrees of every git
 * repository the workspace names in `resources:` and `repos:`; the main
 * checkout is never touched. A worktree leaves only when every check passes:
 * clean tree, HEAD inside the base branch, finished item, no live claim, no
 * process inside, not locked, older than the grace time and no ignored file
 * outside build output. Every removal lands in the event log with the data
 * `git worktree add` needs to restore it.
 */

export const DEFAULT_GRACE_MS = 24 * 3_600_000;

/** Ignored files below these directory names are disposable build output. */
export const BUILD_OUTPUT_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".next",
  ".nuxt",
  ".cache",
  ".turbo",
  "__pycache__",
]);

export interface WorktreeRow {
  repo: string;
  repo_path: string;
  path: string;
  head: string;
  branch?: string;
  item?: string;
  decision: "remove" | "keep";
  reason: string;
  size_bytes?: number;
  missing: boolean;
  locked: boolean;
  foreign: boolean;
  removed?: boolean;
  branch_deleted?: boolean;
  error?: string;
}

export interface WorktreeCleanReport {
  apply: boolean;
  grace_ms: number;
  rows: WorktreeRow[];
  /** repo-level scan failures — a repo that cannot be read keeps every worktree */
  errors: string[];
  removed: number;
  kept: number;
}

export interface CleanOptions {
  apply?: boolean;
  graceMs?: number;
  home?: string;
  now?: number;
  actor?: string;
  session?: string;
  clock?: Clock;
  /** test seam — process working directories, replacing the live /proc scan */
  cwds?: string[];
  /** test seam — a process-scan failure, replacing the live /proc scan */
  cwdsError?: string;
  /** test seam — a hook that runs before each candidate's removal re-check, so a test can simulate a file appearing after the scan */
  beforeRemove?: (row: WorktreeRow) => void | Promise<void>;
}

interface RepoScan {
  name: string;
  path: string;
  /** the resource-configured base, if the repo came from resources: */
  configuredBase?: string;
}

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function samePath(a: string, b: string): boolean {
  return realPath(a) === realPath(b);
}

/** `<prefix><digits>` or `<prefix>-<digits>` at the start of a folder name — te0880-parity is TE-0880. */
function itemIdFromName(name: string): string | undefined {
  const separated = /^([A-Za-z][A-Za-z0-9]*)[-_](\d+)(?:[-_]|$)/.exec(name);
  const compact = separated ? undefined : /^([A-Za-z]+)(\d+)(?:[-_]|$)/.exec(name);
  const m = separated ?? compact;
  if (!m) return undefined;
  return `${m[1].toUpperCase()}-${m[2]}`;
}

/** The item a worktree belongs to — the te/<ID> branch first, then the folder names. */
export function itemIdOfWorktree(branch: string | undefined, path: string): string | undefined {
  if (branch) {
    const fromBranch = itemOfWorkBranch(branch);
    if (fromBranch) return fromBranch.toUpperCase();
  }
  const base = basename(path);
  const fromBase = itemIdFromName(base);
  if (fromBase) return fromBase;
  return itemIdFromName(basename(dirname(path)));
}

/** /proc/<pid>/cwd of every readable process — Linux only; an error keeps every worktree. */
export function scanProcessCwds(procRoot = "/proc"): { cwds: string[]; error?: string } {
  if (process.platform === "win32" && procRoot === "/proc") {
    return { cwds: [], error: "process scan needs /proc (linux)" };
  }
  let names: string[];
  try {
    names = readdirSync(procRoot);
  } catch (e) {
    return { cwds: [], error: `process scan failed: ${(e as Error).message}` };
  }
  const cwds: string[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cwd = readlinkSync(join(procRoot, name, "cwd"));
      if (cwd.endsWith(" (deleted)")) continue;
      cwds.push(realPath(cwd));
    } catch {
      // gone mid-scan or owned by another uid — unreadable, not evidence
    }
  }
  return { cwds };
}

interface TreeScan {
  size_bytes: number;
  newest_ms: number;
  error?: string;
}

/** Recursive size + newest mtime. Symlinks count themselves, never their target. */
export async function scanTree(root: string): Promise<TreeScan> {
  let size = 0;
  let newest = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const ent of entries) {
      const p = join(dir, ent.name);
      let st;
      try {
        st = await lstat(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw e;
      }
      size += st.size;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (ent.isDirectory()) await walk(p);
    }
  };
  try {
    const st = await lstat(root);
    size += st.size;
    newest = st.mtimeMs;
    if (st.isDirectory()) await walk(root);
    return { size_bytes: size, newest_ms: newest };
  } catch (e) {
    return { size_bytes: size, newest_ms: newest, error: (e as Error).message };
  }
}

export interface StatusEntry {
  /** porcelain xy — "??" untracked, "!!" ignored, everything else a tracked change */
  xy: string;
  path: string;
}

interface StatusScan {
  entries: StatusEntry[];
  error?: string;
}

/** One `git status` read, `-z` so spaces survive; ignored entries included. */
export async function scanStatus(wt: string): Promise<StatusScan> {
  try {
    const out = await git(wt, ["status", "--porcelain", "--ignored=matching", "-z"]);
    const entries: StatusEntry[] = [];
    for (const rec of out.split("\0")) {
      if (rec.length < 4) continue;
      entries.push({ xy: rec.slice(0, 2), path: rec.slice(3) });
    }
    return { entries };
  } catch (e) {
    return { entries: [], error: (e as Error).message };
  }
}

/** True when the ignored entry sits inside build output at any depth. */
export function isBuildOutput(rel: string): boolean {
  return rel.split("/").some((seg) => BUILD_OUTPUT_DIRS.has(seg));
}

/**
 * The repositories in scope: git resources (a local checkout, or a managed
 * clone that already exists — scanning never clones) plus the `repos:` paths
 * and one-level globs, deduplicated by the real git common dir so a linked
 * worktree caught by a glob never scans the same repository twice.
 */
export async function scopedRepos(ws: LoadedWorkspace, home?: string): Promise<RepoScan[]> {
  const candidates: RepoScan[] = [];
  for (const [name, r] of ws.resources) {
    if (r.config.kind !== "git") continue;
    let path = r.path;
    if (!path && r.config.url) {
      const clone = join(home ?? process.env.HOME ?? "", ".teamengage", "clones", ws.name, name);
      if (existsSync(join(clone, ".git"))) path = clone;
    }
    if (path) candidates.push({ name, path, configuredBase: r.config.base });
  }
  for (const pat of ws.config.repos ?? []) {
    const abs = resolve(ws.root, expandTilde(pat, home));
    try {
      if (abs.endsWith("*")) {
        for (const d of readdirSync(dirname(abs), { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const dir = join(dirname(abs), d.name);
          if (existsSync(join(dir, ".git"))) candidates.push({ name: d.name, path: dir });
        }
      } else if (existsSync(abs)) {
        candidates.push({ name: basename(abs), path: abs });
      }
    } catch {
      // a repos glob whose parent is missing — same tolerance as sync
    }
  }
  const seen = new Map<string, RepoScan>();
  for (const cand of candidates) {
    let key: string;
    try {
      const common = (await git(cand.path, ["rev-parse", "--git-common-dir"])).trim();
      key = realPath(resolve(cand.path, common));
    } catch {
      key = realPath(cand.path);
    }
    if (!seen.has(key)) seen.set(key, cand);
  }
  return [...seen.values()];
}

interface EvalContext {
  index: Index;
  repo: RepoScan;
  base?: string;
  cwds: string[];
  cwdsError?: string;
  graceMs: number;
  now: number;
}

function keep(row: WorktreeRow, reason: string): WorktreeRow {
  row.decision = "keep";
  row.reason = reason;
  return row;
}

/**
 * Grade one linked worktree. Order is cheap safety first, then the git
 * reads; any single keep reason ends the grading — removal needs every
 * condition true at the same time.
 */
async function gradeWorktree(entry: WorktreeEntry, ctx: EvalContext): Promise<WorktreeRow> {
  const item = itemIdOfWorktree(entry.branch, entry.path);
  const missing = !existsSync(entry.path);
  const row: WorktreeRow = {
    repo: ctx.repo.name,
    repo_path: ctx.repo.path,
    path: entry.path,
    head: entry.head ?? "",
    ...(entry.branch ? { branch: entry.branch } : {}),
    ...(item ? { item } : {}),
    decision: "keep",
    reason: "",
    missing,
    locked: entry.locked === true,
    foreign: item === undefined,
  };

  let tree: TreeScan | undefined;
  if (!missing) {
    tree = await scanTree(entry.path);
    row.size_bytes = tree.size_bytes;
  }

  if (row.foreign) return keep(row, "not a TeamEngage worktree");
  if (row.locked) return keep(row, "locked");
  if (missing) {
    // the folder is already gone — removal only drops git's entry for it
    row.decision = "remove";
    row.reason = "missing folder — remove the git entry";
    return row;
  }

  const rec = ctx.index.getInsensitive(item!);
  if (!rec) return keep(row, `item ${item} is not in the index`);
  if (rec.claim) return keep(row, `in use — live claim by ${rec.claim.holder}`);
  if (!isTerminal(rec.meta.status)) return keep(row, `item ${rec.meta.status} — not finished`);

  if (ctx.cwdsError) {
    row.error = ctx.cwdsError;
    return keep(row, `check failed: ${ctx.cwdsError}`);
  }
  const wtReal = realPath(entry.path);
  const inside = ctx.cwds.some((cwd) => cwd === wtReal || cwd.startsWith(wtReal + sep));
  if (inside) return keep(row, "in use — a process working directory is inside");

  if (!tree || tree.error) {
    row.error = `size scan failed: ${tree?.error ?? "no scan"}`;
    return keep(row, `check failed: ${row.error}`);
  }
  if (tree.newest_ms >= ctx.now - ctx.graceMs) return keep(row, "too new — inside the grace time");

  const status = await scanStatus(entry.path);
  if (status.error) {
    row.error = `git status failed: ${status.error}`;
    return keep(row, `check failed: ${row.error}`);
  }
  const dirty = status.entries.filter((e) => e.xy !== "!!");
  if (dirty.length > 0) return keep(row, "uncommitted files");
  const unsafeIgnored = status.entries.filter((e) => e.xy === "!!" && !isBuildOutput(e.path));
  if (unsafeIgnored.length > 0) return keep(row, `ignored files (${unsafeIgnored[0].path})`);

  if (!ctx.base) {
    row.error = "no base branch — the merged check cannot run";
    return keep(row, `check failed: ${row.error}`);
  }
  try {
    await git(ctx.repo.path, ["merge-base", "--is-ancestor", entry.head, ctx.base]);
  } catch (e) {
    if (e instanceof GitError && e.exitCode === 1) return keep(row, "commits not in the base");
    row.error = `merged check failed: ${(e as Error).message}`;
    return keep(row, `check failed: ${row.error}`);
  }

  row.decision = "remove";
  row.reason = "clean, merged, finished and older than the grace time";
  return row;
}

async function baseOf(scan: RepoScan, mainPath?: string): Promise<string | undefined> {
  if (scan.configuredBase) return scan.configuredBase;
  try {
    const branch = (await git(mainPath ?? scan.path, ["branch", "--show-current"])).trim();
    return branch || undefined;
  } catch {
    return undefined;
  }
}

interface RepoEntries {
  scan: RepoScan;
  entries: WorktreeEntry[];
  base?: string;
}

async function listRepoEntries(wsr: WorkspaceRuntime, opts: CleanOptions): Promise<{ repos: RepoEntries[]; errors: string[] }> {
  const errors: string[] = [];
  const repos: RepoEntries[] = [];
  for (const scan of await scopedRepos(wsr.ws, opts.home)) {
    let entries: WorktreeEntry[];
    try {
      entries = await worktreeList(scan.path);
    } catch (e) {
      errors.push(`${scan.name}: worktree list failed: ${(e as Error).message}`);
      continue;
    }
    if (entries.length === 0) continue;
    repos.push({ scan, entries, base: await baseOf(scan, entries[0]?.path) });
  }
  return { repos, errors };
}

function evalContext(
  wsr: WorkspaceRuntime,
  repo: RepoScan,
  base: string | undefined,
  scan: { cwds: string[]; error?: string },
  opts: CleanOptions,
): EvalContext {
  return {
    index: wsr.store.idx,
    repo,
    base,
    cwds: scan.cwds,
    ...(scan.error ? { cwdsError: scan.error } : {}),
    graceMs: opts.graceMs ?? DEFAULT_GRACE_MS,
    now: opts.now ?? (opts.clock ?? SYSTEM_CLOCK).now(),
  };
}

function failedRow(repo: RepoScan, entry: WorktreeEntry, message: string): WorktreeRow {
  return {
    repo: repo.name,
    repo_path: repo.path,
    path: entry.path,
    head: entry.head ?? "",
    decision: "keep",
    reason: `check failed: ${message}`,
    missing: !existsSync(entry.path),
    locked: entry.locked === true,
    foreign: false,
    error: message,
  };
}

function scanCwdsOption(opts: CleanOptions): { cwds: string[]; error?: string } {
  if (opts.cwdsError !== undefined) return { cwds: [], error: opts.cwdsError };
  if (opts.cwds !== undefined) return { cwds: opts.cwds };
  return scanProcessCwds();
}

/**
 * Scan every in-scope repository and grade each linked worktree. Read-only —
 * the report is what --apply then re-checks and acts on.
 */
export async function scanWorkspaceWorktrees(
  wsr: WorkspaceRuntime,
  opts: CleanOptions = {},
): Promise<WorktreeCleanReport> {
  const graceMs = opts.graceMs ?? DEFAULT_GRACE_MS;
  const rows: WorktreeRow[] = [];
  const scan = scanCwdsOption(opts);
  const { repos, errors } = await listRepoEntries(wsr, opts);
  for (const { scan: repo, entries, base } of repos) {
    const ctx = evalContext(wsr, repo, base, scan, opts);
    for (const entry of entries.slice(1)) {
      try {
        rows.push(await gradeWorktree(entry, ctx));
      } catch (e) {
        rows.push(failedRow(repo, entry, (e as Error).message));
      }
    }
  }
  rows.sort((a, b) => a.path.localeCompare(b.path));
  return {
    apply: opts.apply === true,
    grace_ms: graceMs,
    rows,
    errors,
    removed: 0,
    kept: rows.length,
  };
}

/** Re-grade one candidate immediately before its removal — the race guard. */
async function regrade(
  wsr: WorkspaceRuntime,
  row: WorktreeRow,
  opts: CleanOptions,
): Promise<WorktreeRow | undefined> {
  const scan = scanCwdsOption(opts);
  const found = (await scopedRepos(wsr.ws, opts.home)).find((r) => samePath(r.path, row.repo_path));
  const repo: RepoScan = found ?? { name: row.repo, path: row.repo_path };
  let entries: WorktreeEntry[];
  try {
    entries = await worktreeList(row.repo_path);
  } catch (e) {
    return failedRow(repo, { path: row.path, head: row.head }, (e as Error).message);
  }
  const entry = entries.slice(1).find((e) => samePath(e.path, row.path));
  if (!entry) return undefined;
  const base = await baseOf(repo, entries[0]?.path);
  const ctx = evalContext(wsr, repo, base, scan, opts);
  try {
    return await gradeWorktree(entry, ctx);
  } catch (e) {
    return failedRow(repo, entry, (e as Error).message);
  }
}

/** Log one removal so `git worktree add` can restore it: path, HEAD, branch, item. */
async function logRemoval(
  wsr: WorkspaceRuntime,
  row: WorktreeRow,
  actor: string,
  session: string | undefined,
  clock: Clock,
): Promise<void> {
  const ts = clock.iso();
  await wsr.store.enqueue(async () => {
    const ev = await wsr.store.logEvent({
      ts,
      actor,
      ...(session ? { session } : {}),
      ...(row.item ? { item: row.item } : {}),
      action: "worktree_remove",
      note: `${row.path} — ${row.branch ?? "detached"} @ ${row.head.slice(0, 12)}`,
      data: {
        path: row.path,
        head: row.head,
        ...(row.branch ? { branch: row.branch } : {}),
        ...(row.item ? { item: row.item } : {}),
        repo: row.repo_path,
      },
    });
    await wsr.store.commitPlanFiles(
      [join("events", wsr.store.machine, eventFileName(ev.ts))],
      `te: worktree cleanup ${basename(row.path)}`,
    );
  });
}

/**
 * The scan plus the removal pass. Each removal candidate is graded a second
 * time immediately before `git worktree remove` (never --force): a file that
 * appears between the list and the removal flips the grade back to keep.
 * The local te/ branch goes only through `git branch -d`, which itself
 * refuses an unmerged branch.
 */
export async function cleanWorkspaceWorktrees(
  wsr: WorkspaceRuntime,
  opts: CleanOptions = {},
): Promise<WorktreeCleanReport> {
  const report = await scanWorkspaceWorktrees(wsr, opts);
  if (!opts.apply) return report;
  const actor = opts.actor ?? "human";
  const clock = opts.clock ?? SYSTEM_CLOCK;
  let removed = 0;

  for (const row of report.rows) {
    if (row.decision !== "remove") continue;
    await opts.beforeRemove?.(row);
    // re-check all conditions immediately before the removal
    const again = await regrade(wsr, row, opts);
    if (!again) {
      row.decision = "keep";
      row.reason = "gone from the worktree list before removal";
      continue;
    }
    if (again.decision !== "remove") {
      row.decision = "keep";
      row.reason = again.reason;
      if (again.error) row.error = again.error;
      continue;
    }
    try {
      await worktreeRemove(row.repo_path, row.path);
    } catch (e) {
      row.decision = "keep";
      row.reason = `git worktree remove failed: ${(e as Error).message}`;
      row.error = (e as Error).message;
      continue;
    }
    row.removed = true;
    removed += 1;
    if (row.branch?.startsWith("te/")) {
      try {
        await git(row.repo_path, ["branch", "-d", row.branch]);
        row.branch_deleted = true;
      } catch {
        // an unmerged or checked-out branch stays — git branch -d is the only deletion
      }
    }
    try {
      await logRemoval(wsr, row, actor, opts.session, clock);
    } catch (e) {
      row.error = `removed but the event log write failed: ${(e as Error).message}`;
    }
  }
  report.removed = removed;
  report.kept = report.rows.length - removed;
  return report;
}

/** The daemon setting's runner: report scans, auto applies — both under the daemon actor. */
export async function runWorkspaceWorktreeCleanup(
  wsr: WorkspaceRuntime,
  mode: "off" | "report" | "auto",
  opts: CleanOptions = {},
): Promise<WorktreeCleanReport> {
  return cleanWorkspaceWorktrees(wsr, {
    ...opts,
    apply: mode === "auto",
    actor: "daemon",
    session: "daemon",
  });
}

export interface RemovalInspection {
  path: string;
  repo: string;
  repo_path: string;
  head: string;
  branch?: string;
  item?: string;
  is_main: boolean;
  in_use?: string;
  missing: boolean;
  locked: boolean;
  size_bytes?: number;
  /** what the removal loses — the human confirms this list */
  loss: {
    changed: string[];
    untracked: string[];
    ignored_unsafe: string[];
    commits: string[];
  };
  error?: string;
}

async function locateWorktree(
  wsr: WorkspaceRuntime,
  target: string,
  home?: string,
): Promise<{ repo: RepoScan; entries: WorktreeEntry[]; index: number; base?: string }> {
  const wanted = realPath(resolve(target));
  for (const scan of await scopedRepos(wsr.ws, home)) {
    let entries: WorktreeEntry[];
    try {
      entries = await worktreeList(scan.path);
    } catch {
      continue;
    }
    const at = entries.findIndex((e) => realPath(e.path) === wanted);
    if (at !== -1) {
      return { repo: scan, entries, index: at, base: await baseOf(scan, entries[0]?.path) };
    }
  }
  throw new NotFoundError(`${target} is not a linked worktree of a workspace repository`);
}

/** Inspect one worktree for the manual remove command — what exists, what is lost. */
export async function inspectWorktreeRemoval(
  wsr: WorkspaceRuntime,
  target: string,
  opts: { home?: string; cwds?: string[]; cwdsError?: string } = {},
): Promise<RemovalInspection> {
  const { repo, entries, index, base } = await locateWorktree(wsr, target, opts.home);
  const entry = entries[index];
  const item = itemIdOfWorktree(entry.branch, entry.path);
  const missing = !existsSync(entry.path);
  const inspection: RemovalInspection = {
    path: entry.path,
    repo: repo.name,
    repo_path: repo.path,
    head: entry.head ?? "",
    ...(entry.branch ? { branch: entry.branch } : {}),
    ...(item ? { item } : {}),
    is_main: index === 0,
    missing,
    locked: entry.locked === true,
    loss: { changed: [], untracked: [], ignored_unsafe: [], commits: [] },
  };
  if (inspection.is_main) return inspection;

  // in use: a live claim on the item, or a process working directory inside
  if (item) {
    const rec = wsr.store.idx.getInsensitive(item);
    if (rec?.claim) inspection.in_use = `live claim by ${rec.claim.holder}`;
  }
  const checkErrors: string[] = [];
  if (!inspection.in_use && !missing) {
    const scan =
      opts.cwdsError !== undefined
        ? { cwds: [], error: opts.cwdsError }
        : opts.cwds !== undefined
          ? { cwds: opts.cwds }
          : scanProcessCwds();
    if (scan.error) checkErrors.push(scan.error);
    const wtReal = realPath(entry.path);
    if ((scan.cwds ?? []).some((cwd) => cwd === wtReal || cwd.startsWith(wtReal + sep))) {
      inspection.in_use = "a process working directory is inside";
    }
  }

  if (!missing) {
    const tree = await scanTree(entry.path);
    inspection.size_bytes = tree.size_bytes;
    if (tree.error) checkErrors.push(`size scan failed: ${tree.error}`);
    const status = await scanStatus(entry.path);
    if (status.error) checkErrors.push(`git status failed: ${status.error}`);
    for (const ent of status.entries) {
      if (ent.xy === "!!") {
        if (!isBuildOutput(ent.path)) inspection.loss.ignored_unsafe.push(ent.path);
      } else if (ent.xy === "??") {
        inspection.loss.untracked.push(ent.path);
      } else {
        inspection.loss.changed.push(ent.path);
      }
    }
  }
  if (checkErrors.length > 0) inspection.error = checkErrors.join("; ");
  if (base && entry.head) {
    try {
      const out = await git(repo.path, [
        "log",
        "--format=%h %s",
        "--max-count=20",
        `${base}..${entry.head}`,
      ]);
      inspection.loss.commits = out.split("\n").filter(Boolean);
    } catch {
      // a missing base or head — the commit list stays empty, the removal is still offered
    }
  }
  return inspection;
}

export interface RemovalResult {
  removed: boolean;
  needs_confirmation?: boolean;
  branch_deleted?: boolean;
  inspection: RemovalInspection;
}

/**
 * `te worktrees remove <path>` — the human's override for one kept worktree.
 * Refused for the main checkout and a worktree in use; without `confirm`
 * nothing changes and the inspection says what the removal loses. Uses
 * `git worktree remove` without --force: a tree git itself calls unclean is
 * the human's to empty first. Never uses rm.
 */
export async function removeWorkspaceWorktree(
  wsr: WorkspaceRuntime,
  target: string,
  opts: { confirm?: boolean; home?: string; cwds?: string[]; cwdsError?: string; clock?: Clock } = {},
): Promise<RemovalResult> {
  const first = await inspectWorktreeRemoval(wsr, target, opts);
  if (first.is_main) throw new ForbiddenError("the main checkout is never removed");
  if (first.in_use) throw new ForbiddenError(`the worktree is in use — ${first.in_use}`);
  if (first.error) throw new ValidationError(`worktree inspection failed: ${first.error}`);
  if (!opts.confirm) return { removed: false, needs_confirmation: true, inspection: first };

  // re-check between the confirmation read and the write
  const fresh = await inspectWorktreeRemoval(wsr, target, opts);
  if (fresh.is_main) throw new ForbiddenError("the main checkout is never removed");
  if (fresh.in_use) throw new ForbiddenError(`the worktree is in use — ${fresh.in_use}`);
  if (fresh.error) throw new ValidationError(`worktree inspection failed: ${fresh.error}`);
  const { repo } = await locateWorktree(wsr, target, opts.home);
  await worktreeRemove(repo.path, fresh.path);
  let branchDeleted = false;
  if (fresh.branch?.startsWith("te/")) {
    try {
      await git(repo.path, ["branch", "-d", fresh.branch]);
      branchDeleted = true;
    } catch {
      // unmerged — the branch stays, no commit is lost
    }
  }
  await logRemoval(
    wsr,
    {
      repo: repo.name,
      repo_path: repo.path,
      path: fresh.path,
      head: fresh.head,
      ...(fresh.branch ? { branch: fresh.branch } : {}),
      ...(fresh.item ? { item: fresh.item } : {}),
      decision: "remove",
      reason: "human remove",
      missing: fresh.missing,
      locked: fresh.locked,
      foreign: false,
    },
    "human",
    undefined,
    opts.clock ?? SYSTEM_CLOCK,
  );
  return { removed: true, branch_deleted: branchDeleted, inspection: fresh };
}
