import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rm, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, type Dirent } from "node:fs";
import { join, dirname, relative, resolve } from "node:path";
import { parseTargetRef } from "../../core/address/refs.js";
import { staticBase, normPath } from "../../core/claims/claims.js";
import type { Claim } from "../../core/model/claim.js";
import type { LoadedWorkspace } from "../../core/config/config.js";
import { TeError } from "../../core/model/errors.js";
import {
  git,
  GitError,
  isRepo,
  isDirty,
  worktreeAdd,
  worktreeRemove,
  mergeNoFF,
  mergeAbort,
} from "../../resources/git/git.js";

const execFileP = promisify(execFile);

/**
 * Resource effects executor (RS-0002/3/5/6/7): runs the external effects the
 * state machine emits — worktrees on claim, snapshots for ssh/folder targets,
 * auto-merge + worktree cleanup on accept/release. Everything is local git /
 * rsync subprocesses; nothing ever pushes (principle 7).
 */

/** `te/WS-0001-claude-test-aa01` — branch-safe claim branch name. */
export function claimBranch(itemId: string, holder: string): string {
  const slug = holder.replace(/[^A-Za-z0-9_-]/g, "-").replace(/-+/g, "-").slice(0, 40);
  return `te/${itemId}-${slug}`;
}

/** Deterministic worktree path — machine-local, gitignored. */
export function worktreePath(ws: LoadedWorkspace, itemId: string, res: string): string {
  return join(ws.plansDir, "worktrees", itemId, res);
}

function snapshotsRoot(home?: string): string {
  const base = home ?? process.env.HOME ?? "";
  return join(base, ".teamengage", "snapshots");
}

function clonesRoot(home?: string): string {
  const base = home ?? process.env.HOME ?? "";
  return join(base, ".teamengage", "clones");
}

/** Local repo path backing a git resource (local path, or managed clone of a url). */
export async function repoForResource(
  ws: LoadedWorkspace,
  res: string,
  home?: string,
): Promise<string | undefined> {
  const r = ws.resources.get(res);
  if (!r || r.config.kind !== "git") return undefined;
  if (r.config.url) {
    // managed clone (RS-0005): ~/.teamengage/clones/<ws>/<res>
    const dir = join(clonesRoot(home), ws.name, res);
    if (!existsSync(join(dir, ".git"))) {
      mkdirSync(dir, { recursive: true });
      await git(dir, ["clone", r.config.url, "."], { timeoutMs: 120_000 });
    }
    return dir;
  }
  return r.path;
}

/**
 * Compute the working path each target resource resolves to BEFORE the claim
 * file is written (RS-0002): worktree path for git, remote path for ssh,
 * snapshot dir for folder/url nothing.
 */
export async function plannedPaths(
  ws: LoadedWorkspace,
  itemId: string,
  targets: string[],
): Promise<Record<string, string>> {
  const paths: Record<string, string> = {};
  for (const t of targets) {
    const { resource } = parseTargetRef(t);
    if (paths[resource]) continue;
    const r = ws.resources.get(resource);
    if (!r) continue;
    switch (r.config.kind) {
      case "git":
        paths[resource] = r.config.worktree === false ? (r.path ?? "") : worktreePath(ws, itemId, resource);
        break;
      case "ssh":
        paths[resource] = `${r.config.host}:${r.config.path}`;
        break;
      case "folder":
        paths[resource] = r.path ?? "";
        break;
      default:
        break; // url: reference only
    }
  }
  return paths;
}

/**
 * Execute `setup_work` after the claim is committed: create worktrees and
 * snapshots at the paths already recorded in the claim.
 */
export async function setupWork(
  ws: LoadedWorkspace,
  itemId: string,
  claim: Claim,
  home?: string,
): Promise<{ resumed: Array<{ resource: string; branch: string }> }> {
  const resumed: Array<{ resource: string; branch: string }> = [];
  for (const t of claim.targets) {
    const { resource } = parseTargetRef(t);
    const r = ws.resources.get(resource);
    if (!r) continue;
    if (r.config.kind === "git" && r.config.worktree !== false) {
      const repo = await repoForResource(ws, resource, home);
      if (!repo || !(await isRepo(repo))) continue;
      const wt = worktreePath(ws, itemId, resource);
      if (existsSync(wt)) continue; // resume after restart
      mkdirSync(join(ws.plansDir, "worktrees", itemId), { recursive: true });
      const branch = claimBranch(itemId, claim.holder);
      // a branch may survive from a released claim — resume on it. Any
      // holder's branch counts: work released by one agent is continued by
      // the next, not restarted from base.
      let resume = (await git(repo, ["branch", "--list", branch])).trim() ? branch : "";
      if (!resume) {
        resume = (
          await git(repo, [
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname:short)",
            `refs/heads/te/${itemId}-*`,
          ])
        )
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean)[0] ?? "";
      }
      if (resume) {
        await git(repo, ["worktree", "add", wt, resume]);
        resumed.push({ resource, branch: resume });
      } else {
        await worktreeAdd(repo, wt, branch, r.config.base ?? "main");
      }
    } else if (r.config.kind === "ssh" && r.config.snapshot !== false) {
      const root = join(snapshotsRoot(home), ws.name, itemId);
      const bases = snapshotBases(claim.targets, resource, r.config.path);
      for (const e of bases) {
        if (e.b) {
          e.missing = !(await existsOn(ws, resource, e.b));
          // a bare path can be a file or a dir — the pattern can't tell
          if (!e.missing && e.file) e.file = !(await isDirOn(ws, resource, e.b));
        }
      }
      await writeBases(root, resource, bases);
      for (const e of bases) {
        if (e.missing) continue;
        if (e.file) {
          const dest = join(root, resource, dirname(e.b));
          mkdirSync(dest, { recursive: true });
          await rsyncSnapshot(
            `${r.config.host}:${join(r.config.path, e.b)}`,
            `${dest}/`,
            r.config.exclude,
            r.config.ssh_opts,
            false,
          );
        } else {
          const dest = join(root, resource, e.b);
          mkdirSync(dest, { recursive: true });
          await rsyncSnapshot(
            `${r.config.host}:${join(r.config.path, e.b)}/`,
            dest,
            r.config.exclude,
            r.config.ssh_opts,
          );
        }
      }
    } else if (r.config.kind === "folder" && r.config.snapshot && r.path) {
      const root = join(snapshotsRoot(home), ws.name, itemId);
      const bases = snapshotBases(claim.targets, resource, r.path);
      for (const e of bases) {
        if (e.b) {
          e.missing = !(await existsOn(ws, resource, e.b));
          if (!e.missing && e.file) e.file = !(await isDirOn(ws, resource, e.b));
        }
      }
      await writeBases(root, resource, bases);
      for (const e of bases) {
        if (e.missing) continue;
        if (e.file) {
          const dest = join(root, resource, dirname(e.b));
          mkdirSync(dest, { recursive: true });
          await rsyncSnapshot(join(r.path, e.b), `${dest}/`, undefined, undefined, false);
        } else {
          const dest = join(root, resource, e.b);
          mkdirSync(dest, { recursive: true });
          await rsyncSnapshot(`${join(r.path, e.b)}/`, dest);
        }
      }
    }
  }
  return { resumed };
}

/**
 * The branch the claim's work is actually on — a resumed claim may sit on a
 * previous holder's `te/<id>-*` branch. Look at the worktree first, then the
 * newest `te/<id>-*` ref, then the synthesized holder branch.
 */
async function resolveClaimBranch(
  repo: string,
  itemId: string,
  holder: string,
  wt: string,
): Promise<string> {
  if (existsSync(wt)) {
    const cur = (await git(wt, ["branch", "--show-current"]).catch(() => "")).trim();
    if (cur) return cur;
  }
  const prior = await newestItemBranch(repo, itemId);
  return prior || claimBranch(itemId, holder);
}

/**
 * `cleanup_work`: remove worktrees; delete claim branches unless keepBranches.
 * A dirty worktree is never destroyed — uncommitted work is WIP-committed
 * onto the claim branch first; if that commit fails the worktree is kept.
 */
export async function cleanupWork(
  ws: LoadedWorkspace,
  itemId: string,
  claim: Claim,
  opts: { keepBranches?: boolean; home?: string } = {},
): Promise<void> {
  const seen = new Set<string>();
  for (const t of claim.targets) {
    const { resource } = parseTargetRef(t);
    if (seen.has(resource)) continue;
    seen.add(resource);
    const r = ws.resources.get(resource);
    if (!r || r.config.kind !== "git" || r.config.worktree === false) continue;
    const repo = await repoForResource(ws, resource, opts.home);
    if (!repo || !(await isRepo(repo))) continue;
    const wt = worktreePath(ws, itemId, resource);
    const branch = await resolveClaimBranch(repo, itemId, claim.holder, wt);
    let keepBranch = opts.keepBranches ?? false;
    if (existsSync(wt) && (await isDirty(wt))) {
      try {
        await git(wt, ["add", "-A"]);
        await git(wt, ["commit", "-q", "-m", `wip: uncommitted work on ${itemId}`]);
        keepBranch = true;
      } catch {
        // the safety commit failed (hook, identity) — keep the whole
        // worktree rather than force-removing uncommitted work
        continue;
      }
    }
    try {
      if (existsSync(wt)) await worktreeRemove(repo, wt, true);
    } catch {
      await rm(wt, { recursive: true, force: true });
      await git(repo, ["worktree", "prune"]).catch(() => {});
    }
    if (!keepBranch) {
      await git(repo, ["branch", "-D", branch]).catch(() => {});
    }
  }
}

export interface MergeOutcome {
  merged: Array<{ resource: string; repo: string; mergeCommit: string; branch: string }>;
  conflicts: Array<{ resource: string; files: string[] }>;
  dirty: string[];
  /** branch exists and is already contained in its base — nothing to merge */
  alreadyMerged: Array<{ resource: string; branch: string }>;
  /** a repo had no usable work branch; required means the claim itself named that repo */
  missing: Array<{ resource: string; reason: string; required?: boolean }>;
  /** every repo mergeWork inspected, with the base it used */
  scanned: Array<{ resource: string; repo: string; base: string }>;
}

/** A plain `repos:` checkout accept may scan for a `te/<ID>` branch. */
export interface MergeRepoSpec {
  resource: string;
  repo: string;
  /** undefined = the checkout's current branch, the same base code sync uses */
  base?: string;
}

/** The item a `te/<ID>` or `te/<ID>-…` branch belongs to. */
export function itemOfWorkBranch(branch: string): string | undefined {
  return /^te\/([A-Za-z][A-Za-z0-9]*-\d+)(?:-|$)/.exec(branch)?.[1];
}

/** Newest local work branch for an item — exact `te/<ID>` and holder-suffixed branches both count. */
export async function newestItemBranch(repo: string, itemId: string): Promise<string | undefined> {
  const out = await git(repo, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname:short)",
    "refs/heads/te/",
  ]).catch(() => "");
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .find((b) => itemOfWorkBranch(b) === itemId);
}

async function hasBranch(repo: string, branch: string): Promise<boolean> {
  return git(repo, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).then(
    () => true,
    () => false,
  );
}

async function branchContained(repo: string, branch: string, base: string): Promise<boolean> {
  return git(repo, ["merge-base", "--is-ancestor", branch, base]).then(
    () => true,
    () => false,
  );
}

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export interface UnmergedItemBranch {
  item: string;
  resource: string;
  repo: string;
  base: string;
  branch: string;
}

/**
 * TE-0548: a repo's branch state as filesystem mtimes — HEAD (per worktree),
 * packed-refs and every loose ref under refs/heads (shared via commondir for
 * linked worktrees). Computing it spawns no git process.
 */
function repoBranchStateKey(repo: string): string {
  const dotgit = join(repo, ".git");
  let gitDir: string | undefined;
  try {
    if (statSync(dotgit).isDirectory()) gitDir = dotgit;
    else {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, "utf8"));
      if (m) gitDir = resolve(repo, m[1].trim());
    }
  } catch {
    /* no .git — not a repo (yet) */
  }
  if (!gitDir) {
    try {
      return `norepo:${statSync(repo).mtimeMs}`;
    } catch {
      return "norepo";
    }
  }
  let commonDir = gitDir;
  try {
    const cd = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (cd) commonDir = resolve(gitDir, cd);
  } catch {
    /* a plain checkout has no commondir file */
  }
  const parts = [gitDir, commonDir];
  for (const f of [join(gitDir, "HEAD"), join(commonDir, "packed-refs")]) {
    try {
      parts.push(String(statSync(f).mtimeMs));
    } catch {
      parts.push("-");
    }
  }
  const heads = join(commonDir, "refs", "heads");
  const refs: string[] = [];
  const walk = (dir: string): void => {
    let ents: Dirent[];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        walk(p);
        continue;
      }
      try {
        refs.push(`${relative(heads, p)}=${statSync(p).mtimeMs}`);
      } catch {
        /* a ref vanished mid-scan */
      }
    }
  };
  walk(heads);
  refs.sort();
  return `${parts.join("|")}#${refs.join(",")}`;
}

/** TE-0548: findings() scans every repo on each inbox request — cache per repo. */
const UNMERGED_SCAN_MIN_INTERVAL_MS = 60_000;

interface UnmergedScanEntry {
  stateKey: string;
  base: string;
  branches: string[];
  at: number;
}

const unmergedScans = new Map<string, UnmergedScanEntry>();

export interface UnmergedScanOptions {
  /** Least time between two git scans of one repo (default 60 s). */
  minIntervalMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

/**
 * Scan repos for work branches whose tips are not contained in their base.
 * One `git branch --no-merged` per repo — findings runs this read-only.
 * TE-0548: the per-repo rows are cached on the repo's branch-state key; git
 * runs again only when the key changes, at most once per minIntervalMs.
 */
export async function unmergedItemBranches(
  specs: MergeRepoSpec[],
  opts: UnmergedScanOptions = {},
): Promise<UnmergedItemBranch[]> {
  const minIntervalMs = opts.minIntervalMs ?? UNMERGED_SCAN_MIN_INTERVAL_MS;
  const now = opts.now?.() ?? Date.now();
  const out: UnmergedItemBranch[] = [];
  const seen = new Set<string>();
  for (const spec of specs) {
    const real = realPath(spec.repo);
    if (seen.has(real)) continue;
    seen.add(real);
    const stateKey = repoBranchStateKey(spec.repo);
    const cached = unmergedScans.get(real);
    const baseMismatch = spec.base !== undefined && cached !== undefined && cached.base !== spec.base;
    const emit = (base: string, branches: string[]) => {
      for (const branch of branches) {
        const item = itemOfWorkBranch(branch);
        if (item) out.push({ item, resource: spec.resource, repo: spec.repo, base, branch });
      }
    };
    if (cached && cached.stateKey === stateKey && !baseMismatch) {
      emit(spec.base ?? cached.base, cached.branches);
      continue;
    }
    // the branch state moved, but a repo is scanned at most once per interval
    // (a negative elapsed means the clock moved back — don't trust the throttle)
    const elapsed = now - (cached?.at ?? 0);
    if (cached && !baseMismatch && elapsed >= 0 && elapsed < minIntervalMs) {
      emit(spec.base ?? cached.base, cached.branches);
      continue;
    }
    let entry: UnmergedScanEntry;
    if (!(await isRepo(spec.repo))) {
      entry = { stateKey, base: spec.base ?? "", branches: [], at: now };
    } else {
      const base =
        spec.base ?? (await git(spec.repo, ["branch", "--show-current"]).catch(() => "")).trim();
      if (!base) {
        entry = { stateKey, base: "", branches: [], at: now };
      } else {
        const raw = await git(spec.repo, ["branch", "--no-merged", base, "--list", "te/*"]).catch(() => "");
        const branches = raw
          .split("\n")
          .map((l) => l.replace(/^\*?\s+/, "").trim())
          .filter(Boolean);
        entry = { stateKey, base, branches, at: now };
      }
    }
    unmergedScans.set(real, entry);
    emit(entry.base, entry.branches);
  }
  return out;
}

/** Dry-run merge check via `git merge-tree` — no working-tree changes. */
async function mergeTreeCheck(
  repo: string,
  base: string,
  branch: string,
): Promise<{ ok: boolean; files: string[] }> {
  try {
    await git(repo, ["merge-tree", "--write-tree", "--name-only", base, branch]);
    return { ok: true, files: [] };
  } catch (e) {
    // a conflict exits 1 with the merged tree OID on stdout line 1 and the
    // conflicted paths after it. Other failures (missing ref, corrupt repo)
    // have no OID — those are real errors, not conflicts.
    if (!(e instanceof GitError) || e.exitCode !== 1) throw e;
    const lines = (e.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    if (!/^[0-9a-f]{40,64}$/.test(lines[0] ?? "")) throw e;
    // after the tree OID come conflicted paths; git may also print
    // informational messages ("CONFLICT (content)…", "Auto-merging …")
    const files = lines
      .slice(1)
      .filter((l) => !l.startsWith("CONFLICT") && !l.startsWith("Auto-merging"));
    return { ok: false, files: files.length ? files : ["(conflicted — no file list)"] };
  }
}

/**
 * `merge_required` (RS-0003): merge each work branch into its resource's
 * `base` with --no-ff — all-or-nothing. Claimed git resources use the
 * claim's actual worktree branch; plain `repos:` checkouts use the newest
 * `te/<ID>` family branch, so a lost claim file does not strand submitted
 * work. Every repo is preflighted with `git merge-tree` first; a conflict,
 * a dirty checkout or a missing required branch anywhere merges nothing.
 * The user's current branch is restored after each merge.
 */
export async function mergeWork(
  ws: LoadedWorkspace,
  itemId: string,
  claim: Claim | undefined,
  home?: string,
  opts: { targets?: string[]; repos?: MergeRepoSpec[] } = {},
): Promise<MergeOutcome> {
  const out: MergeOutcome = { merged: [], conflicts: [], dirty: [], alreadyMerged: [], missing: [], scanned: [] };
  const specs: Array<MergeRepoSpec & { required: boolean; useClaimBranch: boolean }> = [];
  const seen = new Set<string>();
  const targets = [...new Set([...(claim?.targets ?? []), ...(opts.targets ?? [])])];
  for (const t of targets) {
    const { resource } = parseTargetRef(t);
    const r = ws.resources.get(resource);
    if (!r || r.config.kind !== "git" || r.config.worktree === false) continue;
    const repo = await repoForResource(ws, resource, home);
    if (!repo || !(await isRepo(repo))) continue;
    const real = realPath(repo);
    if (seen.has(real)) continue;
    seen.add(real);
    specs.push({
      resource,
      repo,
      base: r.config.base ?? "main",
      required: claim !== undefined,
      useClaimBranch: claim !== undefined,
    });
  }
  for (const spec of opts.repos ?? []) {
    if (!(await isRepo(spec.repo))) continue;
    const real = realPath(spec.repo);
    if (seen.has(real)) continue;
    seen.add(real);
    specs.push({ ...spec, required: false, useClaimBranch: false });
  }

  const jobs: Array<{ resource: string; repo: string; base: string; prev: string; branch: string }> = [];
  for (const spec of specs) {
    const base = spec.base ?? (await git(spec.repo, ["branch", "--show-current"]).catch(() => "")).trim();
    if (!base) {
      out.missing.push({ resource: spec.resource, reason: "no base branch (detached HEAD)", required: spec.required });
      continue;
    }
    out.scanned.push({ resource: spec.resource, repo: spec.repo, base });
    const branch = spec.useClaimBranch
      ? await resolveClaimBranch(spec.repo, itemId, claim!.holder, worktreePath(ws, itemId, spec.resource))
      : await newestItemBranch(spec.repo, itemId);
    if (!branch) {
      out.missing.push({
        resource: spec.resource,
        reason: `no te/${itemId} branch`,
        required: spec.required,
      });
      continue;
    }
    if (!(await hasBranch(spec.repo, branch))) {
      out.missing.push({
        resource: spec.resource,
        reason: `branch ${branch} not found`,
        required: spec.required,
      });
      continue;
    }
    if (await branchContained(spec.repo, branch, base)) {
      out.alreadyMerged.push({ resource: spec.resource, branch });
      continue;
    }
    if (await isDirty(spec.repo, false)) {
      out.dirty.push(spec.resource);
      continue;
    }
    const pre = await mergeTreeCheck(spec.repo, base, branch);
    if (!pre.ok) {
      out.conflicts.push({ resource: spec.resource, files: pre.files });
      continue;
    }
    // current ref: branch name, or the HEAD sha when detached
    const cur = (await git(spec.repo, ["branch", "--show-current"])).trim();
    const prev = cur || (await git(spec.repo, ["rev-parse", "HEAD"])).trim();
    jobs.push({ resource: spec.resource, repo: spec.repo, base, prev, branch });
  }
  if (out.conflicts.length || out.dirty.length || out.missing.some((m) => m.required)) return out; // atomic: nothing merged
  for (const j of jobs) {
    try {
      if (j.prev !== j.base) await git(j.repo, ["checkout", j.base]);
      const m = await mergeNoFF(j.repo, j.branch, `te: ${itemId} merge ${j.branch}`);
      if (!m.ok) {
        await mergeAbort(j.repo).catch(() => {});
        out.conflicts.push({ resource: j.resource, files: m.conflicts });
        continue;
      }
      out.merged.push({ resource: j.resource, repo: j.repo, mergeCommit: m.mergeCommit!, branch: j.branch });
    } finally {
      if (j.prev && j.prev !== j.base) {
        await git(j.repo, ["checkout", j.prev]).catch(() => {});
      }
    }
  }
  return out;
}

interface SnapshotBase {
  /** path under the resource root ("" = whole resource) */
  b: string;
  /** target was an exact file path, not a subtree */
  file?: boolean;
  /** path didn't exist at claim time — rollback deletes it */
  missing?: boolean;
}

/** Static path prefixes a claim covers for one resource — scopes snapshots/rollback. */
function snapshotBases(targets: string[] | undefined, resource: string, root: string): SnapshotBase[] {
  const bases = new Map<string, SnapshotBase>();
  for (const raw of targets ?? []) {
    const t = parseTargetRef(raw);
    if (t.resource !== resource) continue;
    if (t.pattern === undefined) return [{ b: "" }];
    let pat = t.pattern;
    if (t.absolute) {
      // absolute targets are resolved against the resource root — the same
      // normalization the overlap check uses
      const rr = normPath(root.replace(/\/+$/, ""));
      const abs = normPath(pat);
      if (abs === rr) return [{ b: "" }];
      if (!abs.startsWith(`${rr}/`)) return [{ b: "" }]; // outside root: conservative
      pat = abs.slice(rr.length + 1);
    }
    const base = staticBase({ ...t, pattern: pat });
    if (base === "") return [{ b: "" }];
    bases.set(base, { b: base, file: !/[*?[\]{}]/.test(pat) });
  }
  return bases.size ? [...bases.values()] : [{ b: "" }];
}

/** Record which subtrees were snapshotted — sibling marker so it never restores. */
async function writeBases(dir: string, res: string, bases: SnapshotBase[]): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await writeFile(join(dir, `${res}.bases`), JSON.stringify(bases));
}

async function readBases(dir: string, res: string): Promise<SnapshotBase[]> {
  try {
    const raw = JSON.parse(await readFile(join(dir, `${res}.bases`), "utf8")) as unknown[];
    return raw.map((e) => (typeof e === "string" ? { b: e } : (e as SnapshotBase)));
  } catch {
    return [{ b: "" }]; // legacy whole-resource snapshot
  }
}

/** POSIX shell-quote: 'a'b' → 'a'\''b' — safe for remote command strings. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Does `base` exist on a snapshot-able resource? */
async function existsOn(ws: LoadedWorkspace, res: string, base: string): Promise<boolean> {
  const r = ws.resources.get(res);
  if (!r) return false;
  if (r.config.kind === "folder" && r.path) return existsSync(join(r.path, base));
  if (r.config.kind === "ssh") {
    try {
      await execFileP(
        "ssh",
        [...(r.config.ssh_opts ?? []), r.config.host, `test -e ${shq(join(r.config.path, base))}`],
        { timeout: 30_000, windowsHide: true },
      );
      return true;
    } catch (e) {
      // exit 1 = "does not exist"; 255 unreachable / 2 error → the claim must
      // fail, not record a real path as "missing" for a later rm -rf
      if ((e as { code?: number }).code === 1) return false;
      throw new TeError("INTERNAL", `probe failed on ${r.config.host}: ${(e as Error).message}`);
    }
  }
  return false;
}

/** Is `base` a directory on the resource? (decides file-vs-dir snapshot kind) */
async function isDirOn(ws: LoadedWorkspace, res: string, base: string): Promise<boolean> {
  const r = ws.resources.get(res);
  if (!r) return false;
  if (r.config.kind === "folder" && r.path) {
    try {
      return statSync(join(r.path, base)).isDirectory();
    } catch {
      return false;
    }
  }
  if (r.config.kind === "ssh") {
    try {
      await execFileP(
        "ssh",
        [...(r.config.ssh_opts ?? []), r.config.host, `test -d ${shq(join(r.config.path, base))}`],
        { timeout: 30_000, windowsHide: true },
      );
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/** Delete `base` on the resource — rollback of a path that didn't exist at claim. */
async function deleteOn(ws: LoadedWorkspace, res: string, base: string): Promise<void> {
  const r = ws.resources.get(res);
  if (!r) return;
  if (r.config.kind === "folder" && r.path) {
    await rm(join(r.path, base), { recursive: true, force: true });
  } else if (r.config.kind === "ssh") {
    await execFileP(
      "ssh",
      [...(r.config.ssh_opts ?? []), r.config.host, `rm -rf -- ${shq(join(r.config.path, base))}`],
      { timeout: 60_000, windowsHide: true },
    );
  }
}

/** Ensure the parent directory of `base` exists on the resource (file restores). */
async function ensureParentOn(ws: LoadedWorkspace, res: string, base: string): Promise<void> {
  const parent = dirname(base);
  if (parent === "." || parent === "") return;
  const r = ws.resources.get(res);
  if (!r) return;
  if (r.config.kind === "folder" && r.path) {
    mkdirSync(join(r.path, parent), { recursive: true });
  } else if (r.config.kind === "ssh") {
    await execFileP(
      "ssh",
      [...(r.config.ssh_opts ?? []), r.config.host, `mkdir -p ${shq(join(r.config.path, parent))}`],
      { timeout: 30_000, windowsHide: true },
    ).catch(() => {});
  }
}

/** rsync a target into a local snapshot dir (RS-0006/7). */
async function rsyncSnapshot(
  src: string,
  dest: string,
  exclude?: string[],
  sshOpts?: string[],
  /** --delete mirrors a dir; file copies must not delete siblings */
  del = true,
): Promise<void> {
  const args = [
    "-a",
    "--checksum", // quick-check misses same-size same-mtime edits → wrong bytes restored
    "-s", // --protect-args: remote path isn't re-evaluated by a remote shell
    ...(del ? ["--delete"] : []),
    ...(exclude ?? []).flatMap((e) => ["--exclude", e]),
    ...(sshOpts?.length ? ["-e", `ssh ${sshOpts.join(" ")}`] : []),
    src,
    dest,
  ];
  try {
    await execFileP("rsync", args, { timeout: 120_000, windowsHide: true });
  } catch (e) {
    const err = e as { stderr?: string };
    throw new TeError("INTERNAL", `snapshot failed: ${err.stderr ?? (e as Error).message}`);
  }
}

/** Live path a snapshot-able resource points at (`host:path/` or local dir). */
function liveSource(ws: LoadedWorkspace, res: string): string | undefined {
  const r = ws.resources.get(res);
  if (!r) return undefined;
  if (r.config.kind === "ssh") return `${r.config.host}:${r.config.path}/`;
  if (r.config.kind === "folder" && r.path) return `${r.path}/`;
  return undefined;
}

/**
 * Diff of the live target vs its claim snapshot — evidence for ssh/folder
 * claims (RS-0006/7). rsync dry-run lists files that differ.
 */
export async function snapshotDiff(
  ws: LoadedWorkspace,
  itemId: string,
  resource: string,
  home?: string,
): Promise<string> {
  const root = join(snapshotsRoot(home), ws.name, itemId);
  const dest = join(root, resource);
  const src = liveSource(ws, resource);
  if (!src || !existsSync(dest)) return "";
  const parts: string[] = [];
  const resCfg = ws.resources.get(resource)?.config;
  const sshOpts = resCfg?.kind === "ssh" ? resCfg.ssh_opts : undefined;
  const srcRoot = src.replace(/\/+$/, "");
  for (const e of await readBases(root, resource)) {
    if (e.missing) {
      // didn't exist at claim — noteworthy only if it exists now
      if (await existsOn(ws, resource, e.b)) parts.push(`# ${e.b}\n+ created since claim`);
      continue;
    }
    const src = e.file ? join(srcRoot, e.b) : `${join(srcRoot, e.b)}/`;
    const dst = e.file ? `${join(dest, dirname(e.b))}/` : `${join(dest, e.b)}/`;
    const d = await rsyncDryDiff(src, dst, sshOpts);
    if (d) parts.push(e.b ? `# ${e.b}\n${d}` : d);
  }
  return formatDiff(parts);
}

/** rsync dry-run diff of one subtree; "" when identical or failed silently. */
async function rsyncDryDiff(src: string, dest: string, sshOpts?: string[]): Promise<string> {
  try {
    const { stdout } = await execFileP(
      "rsync",
      [
        "-arcn",
        "-s", // --protect-args
        "--out-format=%n %l",
        ...(sshOpts?.length ? ["-e", `ssh ${sshOpts.join(" ")}`] : []),
        src,
        dest,
      ],
      { timeout: 60_000, windowsHide: true },
    );
    return stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("./") && !l.startsWith("sending"))
      .join("\n");
  } catch (e) {
    const err = e as { stderr?: string };
    return `diff failed: ${err.stderr?.trim() ?? (e as Error).message}`;
  }
}

function formatDiff(parts: string[]): string {
  const body = parts.join("\n").split("\n");
  return parts.length
    ? `changed vs snapshot:\n${body.slice(0, 100).join("\n")}${body.length > 100 ? `\n… ${body.length - 100} more` : ""}`
    : "no changes vs snapshot";
}

/**
 * `te rollback` (RS-0006/7): restore a claim's snapshots back onto the live
 * targets, byte-for-byte (`rsync -a --delete` preserves modes). Returns the
 * resources restored.
 */
export async function rollbackWork(
  ws: LoadedWorkspace,
  itemId: string,
  resources: string[],
  home?: string,
): Promise<string[]> {
  const restored: string[] = [];
  const root = join(snapshotsRoot(home), ws.name, itemId);
  for (const res of resources) {
    const snap = join(root, res);
    const dest = liveSource(ws, res);
    if (!dest) continue;
    const bases = await readBases(root, res);
    // a snap dir that was never written (all targets missing at claim) still
    // has a .bases marker — deletions count as restoration
    if (!existsSync(snap) && !bases.some((b) => b.missing)) continue;
    const rc = ws.resources.get(res)?.config;
    const sshOpts = rc?.kind === "ssh" ? rc.ssh_opts : undefined;
    const destRoot = dest.replace(/\/+$/, "");
    let touched = false;
    for (const e of bases) {
      if (e.missing) {
        await deleteOn(ws, res, e.b);
        touched = true;
        continue;
      }
      if (e.file) {
        await ensureParentOn(ws, res, e.b);
        await rsyncSnapshot(join(snap, e.b), `${join(destRoot, dirname(e.b))}/`, undefined, sshOpts, false);
      } else {
        await rsyncSnapshot(
          `${join(snap, e.b)}/`,
          `${join(destRoot, e.b)}/`,
          rc?.kind === "ssh" ? rc.exclude : undefined,
          sshOpts,
        );
      }
      touched = true;
    }
    if (touched) restored.push(res);
  }
  return restored;
}

/** Delete an item's snapshots — called after a successful accept. */
export async function cleanupSnapshots(
  ws: LoadedWorkspace,
  itemId: string,
  home?: string,
): Promise<void> {
  await rm(join(snapshotsRoot(home), ws.name, itemId), { recursive: true, force: true });
}

/** Snapshot dirs that exist for an item — used to offer rollback. */
export async function itemSnapshots(
  ws: LoadedWorkspace,
  itemId: string,
  home?: string,
): Promise<string[]> {
  const dir = join(snapshotsRoot(home), ws.name, itemId);
  const names = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return names.filter((e) => e.isDirectory()).map((e) => e.name);
}
