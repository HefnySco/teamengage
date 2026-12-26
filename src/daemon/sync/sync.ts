import { join, relative, resolve } from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { readdirSync, readFileSync, statSync } from "node:fs";
import YAML from "yaml";
import { writeFileAtomic } from "../store/atomic.js";
import {
  git,
  isRepo,
  remotes,
  fetch as gitFetch,
  showFile,
  aheadBehind,
  remoteBranchesContaining,
  revParse,
  gitErrorSummary,
} from "../../resources/git/git.js";
import { parseClaimFile, claimToYaml, targetsOverlap, resolveEarlierWins, resolveDoubleClaim } from "../../core/claims/claims.js";
import { resourceRoots } from "../../core/config/config.js";
import { ClaimRefusedError } from "../../core/model/errors.js";
import type { Claim } from "../../core/model/claim.js";
import type { WorkspaceRuntime } from "../server/context.js";
import { isLiveLockRecord, listLockFiles, lockOrderKey, locksDirOf, parseLockText, type LockFileEntry, type TargetLock } from "../../core/ops/lock.js";
import { OpsError } from "../../core/ops/job.js";
import { hasRef, mirrorNotMounted, missingLocalRemotePath, repoMirrors } from "./mirror.js";
import { globToRegExp } from "../../core/files/source.js";
import { teCommand } from "../../core/address/te-command.js";


/**
 * Plans-repo sync (SY-0001/2, RS-0004). TeamEngage pushes nothing on its own (principle
 * 7) — but in `manual` mode a read-only fetch before claim shrinks the
 * double-claim race window, and post-pull reconciliation marks loser claims
 * conflicted rather than letting two agents collide.
 */

/** Current upstream tracking ref (`origin/main`), undefined when unset. */
async function upstreamRef(plansDir: string): Promise<string | undefined> {
  try {
    const u = (
      await git(plansDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
    ).trim();
    return u || undefined;
  } catch {
    return undefined;
  }
}

/** Best-effort fetch of the plans repo. Returns true when a fetch happened. */
export async function fetchPlansRepo(plansDir: string, timeoutMs = 10_000): Promise<boolean> {
  if (!(await isRepo(plansDir))) return false;
  if ((await remotes(plansDir)).length === 0) return false;
  try {
    // fetch the upstream branch explicitly so the tracking ref we read next
    // is the branch this machine actually syncs, not whatever FETCH_HEAD
    // happens to point at
    const upstream = await upstreamRef(plansDir);
    if (upstream) {
      const i = upstream.indexOf("/");
      await git(plansDir, ["fetch", upstream.slice(0, i), upstream.slice(i + 1)], { timeoutMs });
    } else {
      await gitFetch(plansDir, undefined, timeoutMs);
    }
    return true;
  } catch {
    return false; // offline — proceed, mark unsynced
  }
}

/** claims/ files at a ref (upstream tracking ref by default, not FETCH_HEAD). */
export async function remoteClaims(plansDir: string, ref?: string): Promise<Claim[]> {
  const at = ref ?? (await upstreamRef(plansDir)) ?? "FETCH_HEAD";
  let listing: string;
  try {
    listing = await git(plansDir, ["ls-tree", "-r", "--name-only", at, "claims/"]);
  } catch {
    return [];
  }
  const out: Claim[] = [];
  for (const path of listing.split("\n").filter((p) => p.endsWith(".yaml"))) {
    try {
      // `./` = relative to the plans dir, which may sit below the repo root
      // (overlay: drone_engage/Tasks/.teamengage); ls-tree printed it that way
      out.push(parseClaimFile(await showFile(plansDir, at, `./${path}`), `${at}:${path}`));
    } catch {
      /* unparseable remote claim — ignore */
    }
  }
  return out;
}

/**
 * sync:auto — pull the plans repo before a mutation (claim, propose, ops
 * lock; DE-0299). Fast-forward only, task-folder changes stashed around the
 * merge — the same rules `te sync` plays by. A diverged repo is rebased the
 * way the human would (git pull --rebase); a rebase that hits a real
 * conflict aborts and is reported, never merged blind.
 * Returns false when there is no remote or it is unreachable: the caller
 * proceeds and marks the mutation unsynced, like manual mode offline.
 */
export async function pullBeforeMutation(wsr: WorkspaceRuntime): Promise<boolean> {
  if (wsr.ws.config.sync !== "auto") return false;
  const plansDir = wsr.ws.plansDir;
  if (!(await isRepo(plansDir))) return false;
  if ((await remotes(plansDir)).length === 0) return false;
  if (!(await fetchPlansRepo(plansDir))) return false; // offline → unsynced
  const upstream = await upstreamRef(plansDir);
  if (!upstream) return false;
  const ab = await aheadBehind(plansDir, upstream).catch(() => ({ ahead: 0, behind: 0 }));
  if (ab.behind > 0) await pullPlans(wsr, undefined, { stash: true });
  return true;
}

export interface AutoPush {
  /** sync:auto is off, or the branch was published to its upstream. */
  pushed: boolean;
  /** Why it could not be pushed — offline, no upstream, diverged, git error. */
  reason?: string;
  /** The remote moved since the last pull — local is behind it now. */
  diverged?: boolean;
}

/**
 * sync:auto — publish the plans repo after a mutation (DE-0299). The
 * mutation commit already exists (store.commitPaths); this pushes the
 * branch to its upstream remote. Never throws — the report says what
 * happened. A successful push also proves no other machine committed in
 * between (git refuses a non-fast-forward), which is what lets propose
 * trust freshly allocated ids.
 */
export async function pushPlansAuto(wsr: WorkspaceRuntime): Promise<AutoPush> {
  if (wsr.ws.config.sync !== "auto") return { pushed: false };
  return wsr.store.enqueue(async () => {
    const plansDir = wsr.ws.plansDir;
    if (!(await isRepo(plansDir))) return { pushed: false, reason: "the task folder is not a git repository" };
    const branch = (await git(plansDir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
    if (!branch || branch === "HEAD") return { pushed: false, reason: "the task folder is not on a branch" };
    const upstream = await upstreamRef(plansDir);
    const remote = upstream?.slice(0, upstream.indexOf("/"));
    if (!remote) return { pushed: false, reason: "no upstream to push to" };
    const fetched = await git(plansDir, ["fetch", "-q", remote, branch], { timeoutMs: 15_000 })
      .then(() => true)
      .catch(() => false);
    if (!fetched) return { pushed: false, reason: `could not fetch from ${remote} — offline?` };
    const ref = `refs/remotes/${remote}/${branch}`;
    const remoteHas = await git(plansDir, ["rev-parse", "--verify", "-q", ref])
      .then(() => true)
      .catch(() => false);
    if (remoteHas) {
      const ab = await aheadBehind(plansDir, `${remote}/${branch}`).catch(() => ({ ahead: 0, behind: 0 }));
      if (ab.behind > 0) {
        return {
          pushed: false,
          diverged: true,
          reason: `behind ${remote}/${branch} by ${ab.behind} — another machine pushed; pull resolves it`,
        };
      }
      if (ab.ahead === 0) return { pushed: true }; // nothing to publish
    }
    try {
      // DESIGN §6.5: the one daemon-made push — plans repo only, sync:auto
      // workspaces asked for it; the same humanPush lane `te sync` uses.
      await git(plansDir, ["push", remote, `HEAD:refs/heads/${branch}`], { timeoutMs: 30_000, humanPush: true });
    } catch (e) {
      return { pushed: false, reason: `push to ${remote} failed: ${gitErrorSummary(e)}` };
    }
    await git(plansDir, ["fetch", "-q", remote, branch], { timeoutMs: 20_000 }).catch(() => {});
    return { pushed: true };
  });
}

/**
 * Ids already taken on the plans repo's upstream (`items/<P>/<ID>.md`,
 * `decisions/<ID>.md`), read from the last fetched tracking ref — no
 * network. A stale local counter can never see an id another machine
 * pushed; allocation adds these so it cannot hand one out again (DE-0299).
 */
export async function remotePlanIds(plansDir: string, ref?: string | string[]): Promise<Set<string>> {
  if (!(await isRepo(plansDir))) return new Set();
  const refs =
    ref === undefined
      ? [((await upstreamRef(plansDir)) ?? "")].filter(Boolean)
      : Array.isArray(ref)
        ? ref
        : [ref];
  const out = new Set<string>();
  for (const at of refs) {
    let listing: string;
    try {
      listing = await git(plansDir, ["ls-tree", "-r", "--name-only", at, "items/", "decisions/"]);
    } catch {
      continue;
    }
    for (const path of listing.split("\n")) {
      const m = /([A-Z][A-Z0-9]*-[0-9]+)\.md$/.exec(path);
      if (m) out.add(m[1]);
    }
  }
  return out;
}

/** Every `refs/remotes/<remote>/<branch>` tracking ref for the checked-out branch. */
export async function remotePlanRefs(plansDir: string): Promise<string[]> {
  if (!(await isRepo(plansDir))) return [];
  let branch = (await git(plansDir, ["branch", "--show-current"]).catch(() => "")).trim();
  if (!branch) {
    const up = await upstreamRef(plansDir);
    branch = up && up.includes("/") ? up.slice(up.indexOf("/") + 1) : "";
  }
  if (!branch) return [];
  let out = "";
  try {
    out = await git(plansDir, ["for-each-ref", "--format=%(refname)", `refs/remotes/*/${branch}`]);
  } catch {
    return [];
  }
  return out
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface PlanRemotesFetch {
  /** tracking refs now present for the branch — one per remote that has it */
  refs: string[];
  /** remotes whose fetch failed this pass — their ids may be invisible */
  unreachable: string[];
}

/**
 * Fetch the current branch on every remote `te sync` uses (TE-0653): id and
 * task-file minting reads "any fetched remote branch", so propose and import
 * call this before they allocate. Best-effort per remote — a failure is
 * reported in `unreachable`, never thrown.
 */
export async function fetchPlanRemotes(plansDir: string, timeoutMs = 10_000): Promise<PlanRemotesFetch> {
  const none = { refs: [] as string[], unreachable: [] as string[] };
  if (!(await isRepo(plansDir))) return none;
  const names = await remotes(plansDir);
  if (!names.length) return none;
  let branch = (await git(plansDir, ["branch", "--show-current"]).catch(() => "")).trim();
  if (!branch) {
    const up = await upstreamRef(plansDir);
    branch = up && up.includes("/") ? up.slice(up.indexOf("/") + 1) : "";
  }
  const unreachable: string[] = [];
  await Promise.all(
    names.map(async (n) => {
      try {
        // a remote that does not carry this branch still answers a full fetch
        await git(plansDir, branch ? ["fetch", "-q", n, branch] : ["fetch", "-q", n], { timeoutMs }).catch(() =>
          git(plansDir, ["fetch", "-q", n], { timeoutMs }),
        );
      } catch {
        unreachable.push(n);
      }
    }),
  );
  unreachable.sort();
  return { refs: await remotePlanRefs(plansDir), unreachable };
}

const REMOTE_TASK_FILE_RE = /^(TASK|PHASE|IDEA|FE|DISC)-\d+/i;
const REMOTE_TASK_SKIP_RE = /\.(machine|env|app|rule|context)\.md$|\.transcript\.md$/i;

/**
 * Task-file paths (`TASK-NN-…`, `PHASE-NN-…`, `IDEA-…`, `FE-…`, `DISC-…`)
 * under the workspace root seen at the given refs, root-relative (TE-0653).
 * Mirrors nextTaskNumber's local walk: every matching .md counts, dot-dirs
 * and pack document suffixes excluded.
 */
export async function remoteTaskFiles(plansDir: string, refs: string[], root: string): Promise<string[]> {
  if (!refs.length || !(await isRepo(plansDir))) return [];
  const repo = (await git(plansDir, ["rev-parse", "--show-toplevel"]).catch(() => "")).trim();
  if (!repo) return [];
  const rel = relative(repo, root).replace(/\\/g, "/");
  if (rel === ".." || rel.startsWith("../") || rel.startsWith("/")) return [];
  const scope = rel || ".";
  const out = new Set<string>();
  for (const ref of refs) {
    let listing = "";
    try {
      listing = await git(repo, ["ls-tree", "-r", "--name-only", ref, "--", scope]);
    } catch {
      continue;
    }
    for (const p of listing.split("\n")) {
      if (!p.toLowerCase().endsWith(".md")) continue;
      if (p.split("/").some((s) => s.startsWith("."))) continue;
      const base = p.slice(p.lastIndexOf("/") + 1);
      if (!REMOTE_TASK_FILE_RE.test(base) || REMOTE_TASK_SKIP_RE.test(base)) continue;
      out.add(rel ? p.slice(rel.length + 1) : p);
    }
  }
  return [...out];
}

/**
 * fetch-before-claim hook (SY-0001, manual mode). When the plans repo has a
 * reachable remote, fetched claims/ are checked for the same item or
 * overlapping targets; a hit refuses the claim with "pull first" — the local
 * copy is stale by definition. When the remote claim was already released on
 * this machine (deleted locally, not pushed) the refusal instead tells the
 * agent to ask the human to commit+push. Offline → claim proceeds, marked
 * unsynced. In `auto` mode the hook pulls instead (DE-0299): remote claims
 * become local ones, so the claim transition's own claim+overlap checks do
 * the refusing on fresh state.
 */
export async function checkRemoteClaims(wsr: WorkspaceRuntime, claim: Claim): Promise<void> {
  if (wsr.ws.config.sync === "auto") {
    if (!(await pullBeforeMutation(wsr))) claim.unsynced = true;
    return;
  }
  if (wsr.ws.config.sync !== "manual") return;
  const fetched = await fetchPlansRepo(wsr.ws.plansDir);
  if (!fetched) {
    claim.unsynced = true;
    return;
  }
  const remote = await remoteClaims(wsr.ws.plansDir);
  const roots = resourceRoots(wsr.ws);
  // A remote claim missing from the local index while the upstream is already
  // an ancestor of HEAD was released on this machine (deleted locally, not
  // pushed) — pulling can never clear it; the human must commit+push first.
  const upstream = await upstreamRef(wsr.ws.plansDir);
  const behind = upstream
    ? (await aheadBehind(wsr.ws.plansDir, upstream).catch(() => ({ ahead: 0, behind: 0 }))).behind
    : 0;
  const advice = (rc: Claim) =>
    upstream && behind === 0 && !wsr.store.idx.claims.has(rc.item)
      ? "released locally — ask the human to commit+push the task folder"
      : "pull first";
  for (const rc of remote) {
    if (rc.conflicted) continue;
    // our own released-but-unpushed claim: deleted locally, still on remote —
    // it must not refuse a fresh claim (the deletion just isn't pushed yet)
    if (rc.machine === wsr.store.machine && !wsr.store.idx.claims.has(rc.item)) continue;
    if (rc.item === claim.item) {
      // our own machine's claim on this item is authoritative locally —
      // it can never conflict with a takeover of that same claim
      if (rc.machine === wsr.store.machine) continue;
      throw new ClaimRefusedError(
        `claimed on ${rc.machine} by ${rc.holder} — ${advice(rc)} (release it on ${rc.machine} or by the human here)`,
        rc.holder,
        rc.machine,
      );
    }
    const o = targetsOverlap(claim.targets, rc.targets, roots);
    if (o.overlap) {
      throw new ClaimRefusedError(
        `target ${o.via?.[0]} claimed on ${rc.machine} by ${rc.holder} — ${advice(rc)} (release it on ${rc.machine} or by the human here)`,
        rc.holder,
        rc.machine,
        o.via?.[0],
      );
    }
  }
}

/** ops/locks/ files at a ref (upstream tracking ref by default). */
export async function remoteOpsLocks(plansDir: string, ref?: string): Promise<TargetLock[]> {
  const at = ref ?? (await upstreamRef(plansDir)) ?? "FETCH_HEAD";
  let listing: string;
  try {
    listing = await git(plansDir, ["ls-tree", "-r", "--name-only", at, "ops/locks/"]);
  } catch {
    return [];
  }
  const out: TargetLock[] = [];
  for (const path of listing.split("\n").filter((p) => p.endsWith(".yaml"))) {
    const lock = parseLockText(await showFile(plansDir, at, `./${path}`));
    if (lock) out.push(lock);
  }
  return out;
}

/**
 * fetch-before-lock hook for job start (GL-0270) — the lock half of the
 * fetch-before-claim pattern. In manual mode a reachable remote is fetched
 * and its pushed `ops/locks/` are read: a lock for the target from another
 * machine refuses the start with `target busy: job <id> on <machine>`.
 * Offline → the caller proceeds and marks the lock unsynced. In `auto`
 * mode the hook pulls instead (DE-0299): the remote lock file lands on
 * disk, so the job's own lock check refuses a busy target.
 */
export async function checkRemoteTargetLock(
  wsr: WorkspaceRuntime,
  target: string,
): Promise<{ unsynced: boolean }> {
  if (wsr.ws.config.sync === "auto") return { unsynced: !(await pullBeforeMutation(wsr)) };
  if (wsr.ws.config.sync !== "manual") return { unsynced: false };
  const fetched = await fetchPlansRepo(wsr.ws.plansDir);
  if (!fetched) return { unsynced: true };
  const remote = await remoteOpsLocks(wsr.ws.plansDir);
  const upstream = await upstreamRef(wsr.ws.plansDir);
  const behind = upstream
    ? (await aheadBehind(wsr.ws.plansDir, upstream).catch(() => ({ ahead: 0, behind: 0 }))).behind
    : 0;
  for (const l of remote) {
    if (l.target !== target || l.conflicted) continue;
    // our own machine's remote lock: a pushed copy of a lock we hold — or
    // already released — locally; the local state is authoritative
    if (l.machine === wsr.store.machine) continue;
    const hint = behind > 0 ? " — pull first, the lock may already be released" : "";
    throw new OpsError("OPS_TARGET_BUSY", `target busy: job ${l.job} on ${l.machine}${hint}`, {
      job: l.job,
      machine: l.machine,
    });
  }
  return { unsynced: false };
}

/**
 * What an agent (or the human) must know before working on this machine
 * (`hello`): is the plans repo behind its upstream, are there plan changes
 * nobody committed yet (`commit: false`), and which items are held on other
 * machines — locally known claims plus, after a best-effort fetch, claims
 * already on the upstream that were not pulled yet.
 */
export interface Handoff {
  /** false when there is no remote or the fetch failed (counts are last-known) */
  fetched: boolean;
  ahead: number;
  behind: number;
  upstream?: string;
  /** uncommitted files under the plans dir */
  uncommitted: number;
  /** claims held by other machines (deduped by item) */
  foreign: Claim[];
}

export async function handoffStatus(wsr: WorkspaceRuntime, opts: { fetchTimeoutMs?: number } = {}): Promise<Handoff> {
  const plansDir = wsr.ws.plansDir;
  const machine = wsr.store.machine;
  const out: Handoff = { fetched: false, ahead: 0, behind: 0, uncommitted: 0, foreign: [] };
  const byItem = new Map<string, Claim>();
  for (const c of wsr.store.idx.claims.values()) if (c.machine !== machine) byItem.set(c.item, c);
  if (await isRepo(plansDir)) {
    out.uncommitted = (
      await git(plansDir, ["status", "--porcelain", "--untracked-files=all", "--", ".", ":(exclude)worktrees", ":(exclude,glob)worktrees/**"])
    )
      .split("\n")
      .filter(Boolean).length;
    out.fetched = await fetchPlansRepo(plansDir, opts.fetchTimeoutMs ?? 5_000);
    out.upstream = await upstreamRef(plansDir);
    if (out.upstream) {
      const ab = await aheadBehind(plansDir, out.upstream).catch(() => ({ ahead: 0, behind: 0 }));
      out.ahead = ab.ahead;
      out.behind = ab.behind;
      if (out.behind > 0) {
        for (const c of await remoteClaims(plansDir, out.upstream)) {
          if (c.machine !== machine && !byItem.has(c.item)) byItem.set(c.item, c);
        }
      }
    }
  }
  out.foreign = [...byItem.values()].sort((a, b) => a.item.localeCompare(b.item));
  return out;
}

/** hello's machine-handoff report: only lines that need attention. */
export function handoffLines(h: Handoff): string[] {
  const lines: string[] = [];
  if (h.behind > 0) {
    lines.push(`plans behind ${h.upstream} by ${h.behind} — STOP: ask the human to pull before claiming`);
  }
  if (h.ahead > 0) lines.push(`plans ahead of ${h.upstream} by ${h.ahead} (not pushed)`);
  if (h.uncommitted > 0) {
    lines.push(`plans: ${h.uncommitted} uncommitted file(s) — other machines can't see them until the human commits+pushes`);
  }
  if (h.upstream && !h.fetched) lines.push("plans remote unreachable — sync state is last-known");
  // TE-0346: one count per machine — the ids print on request (`te status --held`)
  const held = new Map<string, { n: number; conflicted: number }>();
  for (const c of h.foreign) {
    const m = held.get(c.machine) ?? { n: 0, conflicted: 0 };
    m.n += 1;
    if (c.conflicted) m.conflicted += 1;
    held.set(c.machine, m);
  }
  for (const [machine, m] of [...held.entries()].sort()) {
    lines.push(
      `held on ${machine}: ${m.n} claim(s)${m.conflicted ? ` (${m.conflicted} conflicted)` : ""} — te status --held lists the ids`,
    );
  }
  return lines;
}

/** TE-0346: `te status --held` — the count's expansion, one line per foreign claim. */
export function heldDetailLines(
  foreign: Array<Pick<Claim, keyof { item: 0; holder: 0; machine: 0; claimed_at: 0 }> & { conflicted?: boolean }>,
): string[] {
  return foreign.map(
    (c) =>
      `held on ${c.machine}: ${c.item} by ${c.holder} since ${c.claimed_at}${c.conflicted ? " (conflicted)" : ""}`,
  );
}

export interface SyncStatus {
  repo: { remote: boolean; ahead: number; behind: number; upstream?: string };
  /** claims made locally since the last plans-repo push. */
  unsyncedClaims: string[];
  /** merges recorded on items that no remote branch contains yet (RS-0004). */
  notPushed: Array<{ item: string; resource: string; merge_commit: string; branch?: string }>;
  /** merges that a remote branch now contains (push detected on fetch). */
  pushed: Array<{ item: string; resource: string; merge_commit: string; remotes: string[] }>;
}

interface Delivery {
  resource: string;
  repo?: string;
  branch?: string;
  merge_commit: string;
  at?: string;
}

export async function syncStatus(wsr: WorkspaceRuntime): Promise<SyncStatus> {
  const plansDir = wsr.ws.plansDir;
  const hasRemote = (await isRepo(plansDir)) && (await remotes(plansDir)).length > 0;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  if (hasRemote) {
    try {
      upstream = (
        await git(plansDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
      ).trim();
      const ab = await aheadBehind(plansDir, upstream);
      ahead = ab.ahead;
      behind = ab.behind;
    } catch {
      upstream = undefined;
    }
  }
  const head = await revParse(plansDir, "HEAD").catch(() => "");
  const unsyncedClaims = [...wsr.store.idx.claims.values()]
    .filter((c) => c.unsynced)
    .map((c) => c.item);

  const notPushed: SyncStatus["notPushed"] = [];
  const pushed: SyncStatus["pushed"] = [];
  for (const it of wsr.store.idx.items.values()) {
    const deliveries = (it.meta as unknown as { deliveries?: Delivery[] }).deliveries;
    for (const d of deliveries ?? []) {
      const repo = d.repo;
      if (!repo || !(await isRepo(repo))) continue;
      const containing = await remoteBranchesContaining(repo, d.merge_commit);
      if (containing.length === 0) {
        notPushed.push({ item: it.meta.id, resource: d.resource, merge_commit: d.merge_commit, branch: d.branch });
      } else {
        pushed.push({ item: it.meta.id, resource: d.resource, merge_commit: d.merge_commit, remotes: containing });
      }
    }
  }
  void head;
  return { repo: { remote: hasRemote, ahead, behind, upstream }, unsyncedClaims, notPushed, pushed };
}

/**
 * Post-pull reconciliation (SY-0002, SC-10): two machines can claim
 * overlapping targets — or take the same target lock — between syncs.
 * Claims keep the earlier claimed_at, locks the earlier ts (one shared
 * earlier-wins ordering); the loser's record is marked `conflicted`, never
 * deleted — a claim's agent stops and releases on next call, a lock's job
 * stops at a human gate on its next step. Only locks this machine owns are
 * marked: a record another machine owns is never rewritten (SC-08).
 * The loser's worktree is kept.
 * Runs inside the store's write queue — the pull paths call this directly;
 * `reconcile` wraps it for callers outside the queue.
 * Returns ids newly marked conflicted.
 */
async function reconcileIn(
  wsr: WorkspaceRuntime,
  notify?: (msg: string) => void,
): Promise<string[]> {
    const claims = [...wsr.store.idx.claims.values()].filter((c) => !c.conflicted);
    const roots = resourceRoots(wsr.ws);
    const marked = new Set<string>();
    const touched: string[] = [];
    for (let i = 0; i < claims.length; i++) {
      for (let j = i + 1; j < claims.length; j++) {
        const a = claims[i];
        const b = claims[j];
        const o = targetsOverlap(a.targets, b.targets, roots);
        if (!o.overlap) continue;
        // deterministic on every machine: same rule as resolveDoubleClaim
        const { winner: keep, losers } = resolveDoubleClaim([a, b]);
        const lose = losers[0];
        if (marked.has(lose.item)) continue;
        marked.add(lose.item);
        const rel = join("claims", `${lose.item}.yaml`);
        const path = join(wsr.ws.plansDir, rel);
        const yaml = claimToYaml({ ...lose, conflicted: true });
        await writeFileAtomic(path, yaml);
        wsr.store.onFileWrite?.(path, yaml);
        wsr.store.idx.setClaim({ ...lose, conflicted: true });
        touched.push(rel);
        notify?.(
          `claim conflict: ${lose.item} held by ${lose.holder}@${lose.machine} loses to ${keep.holder}@${keep.machine} (earlier claim) — worktree kept`,
        );
      }
    }
    // SC-10: two machines can take the same target lock between syncs —
    // the per-job paths merge cleanly, then the same earlier-wins
    // ordering decides: earlier ts wins, ties by machine then job. The
    // loser's record is marked conflicted — on its owning machine only
    // (SC-08); the other machine resolves the same winner when it pulls.
    const plansDir = wsr.ws.plansDir;
    // the lease records dir comes off the ops pack's locks relation paths template
    const locksDir = locksDirOf(plansDir);
    const byTarget = new Map<string, LockFileEntry[]>();
    for (const e of listLockFiles(locksDir)) {
      const group = byTarget.get(e.lock.target) ?? [];
      group.push(e);
      byTarget.set(e.lock.target, group);
    }
    for (const [target, entries] of byTarget) {
      // live leases only (SC-09): unmarked record + holder job on a live
      // status — a dead record cannot take the target
      const live = entries.filter((e) => isLiveLockRecord(locksDir, e.lock));
      if (live.length < 2) continue;
      const { winner, losers } = resolveEarlierWins(live.map((e) => e.lock), lockOrderKey);
      for (const e of live) {
        if (!losers.includes(e.lock) || e.lock.machine !== wsr.store.machine) continue;
        const yaml = YAML.stringify({ ...e.lock, conflicted: true });
        await writeFileAtomic(e.path, yaml);
        wsr.store.onFileWrite?.(e.path, yaml);
        touched.push(relative(plansDir, e.path));
        notify?.(
          `lock conflict: ${target} job ${e.lock.job} on ${e.lock.machine} loses to job ${winner.job} on ${winner.machine} (earlier ts) — marked conflicted, the job stops at a gate`,
        );
      }
    }
    // claim-file writes are plans mutations too — commit them so they sync
    // (or only stage them when the workspace leaves committing to the human)
    if (touched.length && (await isRepo(plansDir))) {
      await git(plansDir, ["add", "--", ...touched]).catch(() => {});
      if (wsr.ws.config.commit) {
        await git(plansDir, ["commit", "-m", `te: reconcile marked ${touched.length} conflicted`, "--", ...touched]).catch(() => {});
        wsr.store.onCommit?.();
      }
    }
    return [...marked];
}

/** Reconcile from outside the store's write queue (the watcher's claim_change path). */
export async function reconcile(
  wsr: WorkspaceRuntime,
  notify?: (msg: string) => void,
): Promise<string[]> {
  return wsr.store.enqueue(() => reconcileIn(wsr, notify));
}

// ---- human-triggered sync of the plans (task folder) repo -----------------

const CONFLICT_MARKER_RE = /^(<{7}|={7}|>{7})( |$)/m;

/**
 * Item records under `<plansDir>/items/` that a merge left unreadable
 * (TE-0461): a failed stash pop leaves `<<<<<<<`/`>>>>>>>` markers, and
 * `merge=union` keeps both sides' frontmatter lines — duplicate keys the
 * YAML parser rejects. Detected here, not by the item schema: anything the
 * parser cannot read counts, whatever field went wrong.
 */
async function corruptItemFiles(plansDir: string): Promise<string[]> {
  const files: string[] = [];
  const stack = [join(plansDir, "items")];
  while (stack.length) {
    const d = stack.pop()!;
    const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith(".md")) files.push(p);
    }
  }
  const bad: string[] = [];
  for (const p of files) {
    const text = await readFile(p, "utf8").catch(() => "");
    if (!text) continue;
    if (CONFLICT_MARKER_RE.test(text)) {
      bad.push(p);
      continue;
    }
    const m = /^---\r?\n/.exec(text);
    if (!m) continue;
    const rest = text.slice(m[0].length);
    const end = /^---[ \t]*\r?\n/m.exec(rest) ?? /^---[ \t]*$/m.exec(rest);
    if (!end) continue;
    try {
      YAML.parse(rest.slice(0, end.index));
    } catch {
      bad.push(p);
    }
  }
  return bad;
}

/**
 * The corrupt check's measure: frontmatter between the --- fences parses
 * under the daemon's YAML and the text holds no conflict markers.
 */
function itemRecordParses(text: string): boolean {
  if (CONFLICT_MARKER_RE.test(text)) return false;
  const m = /^---\r?\n/.exec(text);
  if (!m) return false;
  const rest = text.slice(m[0].length);
  const end = /^---[ \t]*\r?\n/m.exec(rest) ?? /^---[ \t]*$/m.exec(rest);
  if (!end) return false;
  try {
    YAML.parse(rest.slice(0, end.index));
    return true;
  } catch {
    return false;
  }
}

/**
 * TE-0513 — repair a union-merged item record in place. `merge=union`
 * keeps both sides' frontmatter lines, so the same top-level key appears
 * twice and the YAML parser refuses the file. The union puts the pulled
 * side's lines first, so the first occurrence of a duplicated key is the
 * copy that wins; nested lines belong to the key above them and stay.
 * Writes only when the result parses — the caller reports the file as
 * unrepairable otherwise.
 */
async function repairItemRecord(absPath: string): Promise<boolean> {
  const text = await readFile(absPath, "utf8").catch(() => "");
  if (!text) return false;
  const m = /^---\r?\n/.exec(text);
  if (!m) return false;
  const rest = text.slice(m[0].length);
  const end = /^---[ \t]*\r?\n/m.exec(rest) ?? /^---[ \t]*$/m.exec(rest);
  if (!end) return false;
  const seen = new Set<string>();
  const kept = rest
    .slice(0, end.index)
    .split("\n")
    .filter((l) => {
      if (l && !/^\s/.test(l) && l.includes(":")) {
        const k = l.slice(0, l.indexOf(":"));
        if (seen.has(k)) return false;
        seen.add(k);
      }
      return true;
    });
  const repaired = text.slice(0, m[0].length) + kept.join("\n") + rest.slice(end.index);
  if (repaired === text || !itemRecordParses(repaired)) return false;
  await writeFileAtomic(absPath, repaired);
  return true;
}

/**
 * TE-0461 + TE-0513 — put a corrupt item record back on its feet. The
 * committed copy wins when it parses (a stale local edit is dropped
 * loudly); when the committed copy is itself corrupt — a replayed merge
 * carried the union damage — the merged file is repaired in place, the
 * pulled side's frontmatter keys first. `restored` names files the
 * checkout fixed, `repaired` the ones the dedupe fixed (still modified —
 * a commit carries them), `unrepairable` the ones still broken.
 */
async function restoreCorruptItems(
  wsr: WorkspaceRuntime,
  repo: string,
): Promise<{ restored: string[]; repaired: string[]; unrepairable: string[] }> {
  const restored: string[] = [];
  const repaired: string[] = [];
  const unrepairable: string[] = [];
  for (const p of await corruptItemFiles(wsr.ws.plansDir)) {
    const rel = relative(repo, p);
    await git(repo, ["checkout", "HEAD", "--", rel]).catch(() => {});
    const text = await readFile(p, "utf8").catch(() => "");
    if (text && itemRecordParses(text)) {
      restored.push(rel);
      continue;
    }
    if (await repairItemRecord(p)) repaired.push(rel);
    else unrepairable.push(rel);
  }
  return { restored, repaired, unrepairable };
}

/** The error-message tail for a restoreCorruptItems result. */
function corruptNote(c: { restored: string[]; repaired: string[]; unrepairable: string[] }): string {
  return (
    (c.restored.length ? `; corrupt item record(s) restored to the pulled copy: ${c.restored.join(", ")}` : "") +
    (c.repaired.length ? `; corrupt item record(s) repaired in place (duplicate frontmatter keys): ${c.repaired.join(", ")}` : "") +
    (c.unrepairable.length ? `; still corrupt, resolve in a terminal: ${c.unrepairable.join(", ")}` : "")
  );
}

/**
 * TE-0513 — machine-local dirs inside the task folder that never enter a
 * plans commit or count as uncommitted work: `.teNNNN-work` claim
 * worktrees the agents create under the workspace root, the daemon's own
 * `worktrees/`, and playwright page dumps. Each holds an embedded repo —
 * `git add -A` records it as a gitlink the other machine cannot resolve,
 * and its dirty content then blocks every later commit with a bare GIT
 * error. The `:(exclude,glob)` form covers a dir that is already tracked.
 */
function localDirExcludes(wsr: WorkspaceRuntime, repo: string): string[] {
  const at = (base: string, name: string) => (base === "" ? name : `${base}/${name}`);
  // a dir outside the repo (standalone layout: the plans dir IS the repo)
  // needs no pathspec — git cannot sweep what it does not track
  const dirs = [
    at(relative(repo, wsr.ws.root).replace(/\\/g, "/"), ".te*-work"),
    at(relative(repo, wsr.ws.plansDir).replace(/\\/g, "/"), "worktrees"),
    at(relative(repo, wsr.ws.root).replace(/\\/g, "/"), ".playwright-mcp"),
  ].filter((d) => d !== "" && !d.startsWith("..") && !d.startsWith("/"));
  return dirs.flatMap((d) => [`:(exclude)${d}`, `:(exclude,glob)${d}/**`]);
}

export interface PlansRemote {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  /** `<remote>/<branch>` tracking ref, when this remote has the branch */
  ref?: string;
  ahead: number;
  behind: number;
  /** true = verified reachable in this call; false = asked and failed; undefined = not asked */
  fetched?: boolean;
}

export interface PlansGitStatus {
  repo: string;
  /** the workspace root inside the repo — the only path pull/commit touch */
  scope: string;
  branch?: string;
  /** the branch's configured upstream (`origin/master`), the default choice */
  upstream?: string;
  /** remote of the upstream — what the UI preselects */
  defaultRemote?: string;
  /** every remote (`git remote -v`) with ahead/behind against its copy of the branch */
  remotes: PlansRemote[];
  /** ahead/behind against the upstream (nav badge) */
  ahead: number;
  behind: number;
  /** uncommitted changes inside the scope: porcelain status + path */
  changes: Array<{ status: string; path: string }>;
  /** this machine's name — the UI puts it in the suggested commit message */
  machine: string;
}

async function plansRepoTop(wsr: WorkspaceRuntime): Promise<string> {
  if (!(await isRepo(wsr.ws.plansDir))) throw new ClaimRefusedError("the task folder is not a git repository");
  return (await git(wsr.ws.plansDir, ["rev-parse", "--show-toplevel"])).trim();
}

/** `git remote -v` → [{name, fetchUrl, pushUrl}] */
async function listRemotes(repo: string): Promise<Array<{ name: string; fetchUrl: string; pushUrl: string }>> {
  const out = new Map<string, { name: string; fetchUrl: string; pushUrl: string }>();
  for (const line of (await git(repo, ["remote", "-v"])).split("\n")) {
    const m = /^(\S+)\s+(\S+)\s+\((fetch|push)\)/.exec(line);
    if (!m) continue;
    const r = out.get(m[1]) ?? { name: m[1], fetchUrl: "", pushUrl: "" };
    if (m[3] === "fetch") r.fetchUrl = m[2];
    else r.pushUrl = m[2];
    out.set(m[1], r);
  }
  return [...out.values()];
}

// ---- plans-git status cache (TE-0570) --------------------------------------
// /api/plans-git runs on every nav-badge poll; with no repo change the answer
// cannot differ, so the status is cached on a filesystem signature — HEAD,
// index, packed-refs and every loose ref (TE-0548's trick) plus the scope
// tree's mtimes — and a repeat call spawns no git at all.

interface PlansGitCacheEntry {
  key: string;
  repo: string;
  /** absolute dir the tree signature covers (repo + scope) */
  scopeDir: string;
  status: PlansGitStatus;
}

const plansGitCache = new Map<string, PlansGitCacheEntry>();

function statMtime(path: string): string {
  try {
    return String(statSync(path).mtimeMs);
  } catch {
    return "-";
  }
}

/**
 * `path:mtime:size` for every file under `dir`, minus the dirs the status
 * porcelain never reports (.git, the claim worktrees under the root,
 * plansDir/worktrees, .playwright-mcp) and the machine-state logs — the
 * append-only event log and the ops job/lock records. Their per-write
 * churn would bust the cache on every daemon event while the files stay
 * listed as changed anyway and ride along into the next commit.
 */
function plansTreeSignature(dir: string, wsr: WorkspaceRuntime): string {
  const root = resolve(wsr.ws.root);
  const skipDirs = new Set(
    [
      join(wsr.ws.plansDir, "worktrees"),
      join(wsr.ws.plansDir, "events"),
      join(wsr.ws.plansDir, "ops/jobs"),
      join(wsr.ws.plansDir, "ops/locks"),
      join(wsr.ws.root, ".playwright-mcp"),
    ].map((p) => resolve(p)),
  );
  const parts: string[] = [];
  const walk = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === ".git") continue;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (skipDirs.has(resolve(p))) continue;
        // .teNNNN-work claim worktrees agents make under the workspace root
        if (resolve(d) === root && /^\.te.*-work$/.test(e.name)) continue;
        walk(p);
      } else if (e.isFile()) {
        const rel = relative(dir, p);
        try {
          const st = statSync(p);
          parts.push(`${rel}:${st.mtimeMs}:${st.size}`);
        } catch {
          parts.push(`${rel}:gone`);
        }
      }
    }
  };
  walk(dir);
  return parts.sort().join("|");
}

/** HEAD + index + packed-refs + loose refs as mtimes — the git half of the cache key. */
function plansGitDirKey(repo: string): string {
  const dotgit = join(repo, ".git");
  let gitDir: string | undefined;
  try {
    if (statSync(dotgit).isDirectory()) gitDir = dotgit;
    else {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotgit, "utf8"));
      if (m) gitDir = resolve(repo, m[1].trim());
    }
  } catch {
    /* no .git — the status call itself reports not-a-repo */
  }
  if (!gitDir) return "nogit";
  let commonDir = gitDir;
  try {
    const cd = readFileSync(join(gitDir, "commondir"), "utf8").trim();
    if (cd) commonDir = resolve(gitDir, cd);
  } catch {
    /* a plain checkout has no commondir file */
  }
  const parts = [
    statMtime(join(gitDir, "HEAD")),
    statMtime(join(gitDir, "index")),
    // remotes and the branch upstream live in config — `git remote add`
    // moves no ref, so without it a cached status misses the new remote
    statMtime(join(gitDir, "config")),
    statMtime(join(commonDir, "config")),
    statMtime(join(commonDir, "packed-refs")),
  ];
  const refsDir = join(commonDir, "refs");
  const refs: string[] = [];
  const walkRefs = (d: string): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walkRefs(p);
      else refs.push(`${relative(refsDir, p)}=${statMtime(p)}`);
    }
  };
  walkRefs(refsDir);
  refs.sort();
  parts.push(refs.join(","));
  return parts.join("|");
}

function plansStatusKey(repo: string, scopeDir: string, wsr: WorkspaceRuntime): string {
  return `${plansGitDirKey(repo)}#${plansTreeSignature(scopeDir, wsr)}`;
}

/** Cached statuses are shared — hand every caller its own copy (markFetched mutates). */
function clonePlansGitStatus(st: PlansGitStatus): PlansGitStatus {
  return { ...st, remotes: st.remotes.map((r) => ({ ...r })), changes: st.changes.map((c) => ({ ...c })) };
}

/**
 * Status of the task folder: branch, every remote with ahead/behind, and
 * uncommitted changes. `fetch`: true = all remotes, a name = only that one.
 */
export async function plansGitStatus(
  wsr: WorkspaceRuntime,
  opts: { fetch?: boolean | string } = {},
): Promise<PlansGitStatus> {
  // a repeat call with no repo change answers from the mtime cache — no git
  // process at all. `fetch` always runs: it is the call that may move the
  // refs the cache keys on.
  const cached = opts.fetch ? undefined : plansGitCache.get(wsr.ws.plansDir);
  if (cached && plansStatusKey(cached.repo, cached.scopeDir, wsr) === cached.key) {
    return clonePlansGitStatus(cached.status);
  }
  const repo = await plansRepoTop(wsr);
  // overlay: the task folder (root) is inside the repo. Standard layout: the
  // plans dir is its own repo and the root sits outside it — scope to plans.
  const rel = relative(repo, wsr.ws.root);
  const scope = (rel.startsWith("..") ? relative(repo, wsr.ws.plansDir) : rel) || ".";
  const scopeDir = resolve(repo, scope);
  const branch = (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim() || undefined;
  const upstream = await upstreamRef(repo);
  const defaultRemote = upstream ? upstream.slice(0, upstream.indexOf("/")) : undefined;
  const remotes: PlansRemote[] = [];
  const listed = await listRemotes(repo);
  // fetch in parallel with a short timeout: one dead remote (an unmounted
  // backup disk, no network) must not stall the page. Only remotes we
  // actually asked get a fetched verdict — "not asked" stays undefined so
  // the UI doesn't cry wolf about a remote nobody contacted this call.
  const fetchedBy = new Map<string, boolean>(
    (
      await Promise.all(
        listed.map(async (r) => {
          const want = Boolean(branch) && (opts.fetch === true || opts.fetch === r.name);
          const ok = want
            ? await git(repo, ["fetch", "-q", r.name, branch!], { timeoutMs: 8_000 }).then(() => true).catch(() => false)
            : undefined;
          return [r.name, ok] as const;
        }),
      )
    ).filter((e): e is [string, boolean] => e[1] !== undefined),
  );
  for (const r of listed) {
    const fetched = fetchedBy.get(r.name);
    const ref = branch ? `${r.name}/${branch}` : undefined;
    const exists = ref ? await git(repo, ["rev-parse", "--verify", "-q", `refs/remotes/${ref}`]).then(() => true).catch(() => false) : false;
    const ab = exists && ref ? await aheadBehind(repo, ref).catch(() => ({ ahead: 0, behind: 0 })) : { ahead: 0, behind: 0 };
    remotes.push({ ...r, ref: exists ? ref : undefined, ...ab, fetched });
  }
  const up = remotes.find((r) => r.name === defaultRemote);
  const porcelain = await git(repo, ["status", "--porcelain", "--untracked-files=all", "--", scope, ...localDirExcludes(wsr, repo)]);
  const changes = porcelain
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ status: l.slice(0, 2).trim(), path: l.slice(3) }));
  const status: PlansGitStatus = { repo, scope, branch, upstream, defaultRemote, remotes, ahead: up?.ahead ?? 0, behind: up?.behind ?? 0, changes, machine: wsr.store.machine };
  if (!opts.fetch) {
    // key after the reads: `git status` can refresh .git/index mid-call
    plansGitCache.set(wsr.ws.plansDir, {
      key: plansStatusKey(repo, scopeDir, wsr),
      repo,
      scopeDir,
      status: clonePlansGitStatus(status),
    });
  }
  return status;
}

function pickRemote(st: PlansGitStatus, name?: string): PlansRemote {
  const want = name || st.defaultRemote;
  if (!want) throw new ClaimRefusedError("choose a remote — this branch has no upstream to default to");
  const r = st.remotes.find((x) => x.name === want);
  if (!r) throw new ClaimRefusedError(`no remote named '${want}' (git remote -v)`);
  return r;
}

/**
 * Refuse early when the chosen remote is a local path that does not exist —
 * an unmounted USB mirror. A fetch/push would only fail with a bare git
 * error; name the cause instead.
 */
async function assertRemoteMounted(repo: string, r: PlansRemote): Promise<void> {
  const missing = await missingLocalRemotePath(repo, r.name);
  if (missing) throw new ClaimRefusedError(`${r.name} is not mounted — ${missing} does not exist`);
}

/** A pull/push contacted `name` — it answered, so the returned status may claim it verified. */
function markFetched(st: PlansGitStatus, name: string, fetched: boolean | undefined): PlansGitStatus {
  const r = st.remotes.find((x) => x.name === name);
  if (r) r.fetched = fetched;
  return st;
}

/**
 * fetch + fast-forward merge of `remote`'s branch; on divergence, rebase the
 * local plan-state commits onto the remote tip (union-merged append-only
 * logs make this clean in practice — a real conflict aborts and reports).
 * `stash`: uncommitted task-folder changes are stashed first and popped
 * after — so a pull that would fail on colliding edits can still land. A
 * failed pop keeps the stash and reports the conflicts.
 */
async function pullIn(
  wsr: WorkspaceRuntime,
  remote: string | undefined,
  stash: boolean,
): Promise<{ remote: string; pulled: number; stashed: boolean; status: PlansGitStatus }> {
  const first = await plansGitStatus(wsr);
  const r0 = pickRemote(first, remote);
  const before = await plansGitStatus(wsr, { fetch: r0.name });
  const r = pickRemote(before, r0.name);
  await assertRemoteMounted(before.repo, r);
  if (!r.fetched) throw new ClaimRefusedError(`could not fetch from ${r.name} (${r.fetchUrl}) — offline?`);
  if (!r.ref) throw new ClaimRefusedError(`${r.name} has no branch ${before.branch}`);
  if (r.behind === 0) return { remote: r.name, pulled: 0, stashed: false, status: before };
  // TE-0660: the same creation-clash refusal syncNow applies — every pull
  // path (auto pull-before-mutation, /api/plans-git/pull, te sync) must not
  // merge=union two records or task files minted under one id/path on two
  // machines. Only a diverged pull can clash: behind-only means HEAD is the
  // merge base, so nothing local was "added".
  const clashes = await planClashes(wsr, r.ref);
  if (clashes.length) {
    throw new ClaimRefusedError(
      `pull refused — ${clashes.length} creation clash(es):\n${clashLines(clashes).join("\n")}`,
    );
  }
  if (r.ahead > 0) {
    // Diverged: replay the local plan-state commits on the remote tip —
    // what the human would do by hand (git pull --rebase). --autostash
    // covers any uncommitted work in the tree (a rebase needs it clean,
    // not just the plans scope). Append-only and store-regenerated files
    // carry merge=union so these rebases apply cleanly; a real conflict
    // aborts back to the pre-rebase state and reports the files.
    try {
      await git(before.repo, ["rebase", "--autostash", r.ref], { timeoutMs: 120_000 });
    } catch (e) {
      const unmerged = await git(before.repo, ["diff", "--name-only", "--diff-filter=U"])
        .then((o) => o.trim().split("\n").filter(Boolean))
        .catch(() => [] as string[]);
      await git(before.repo, ["rebase", "--abort"]).catch(() => {});
      // an autostash pop that fails after the rebase finished leaves markers
      // in the tree; --abort does not reach them — restore the pulled copies
      const corrupt = await restoreCorruptItems(wsr, before.repo);
      throw new ClaimRefusedError(
        `diverged from ${r.name}: ${r.ahead} local and ${r.behind} remote commit(s) — auto-rebase hit a real conflict` +
          (unmerged.length ? ` in ${unmerged.join(", ")}` : "") +
          `; resolve in a terminal (git pull --rebase ${r.name} ${before.branch} in ${before.repo}): ${gitErrorSummary(e)}` +
          corruptNote(corrupt),
      );
    }
    // the rebase's autostash pop can union-merge stale local edits over the
    // newer pulled item records — restore and report, never keep both sides
    const corrupt = await restoreCorruptItems(wsr, before.repo);
    if (corrupt.restored.length + corrupt.repaired.length + corrupt.unrepairable.length) {
      throw new ClaimRefusedError(
        `rebased onto ${r.name} (${r.behind} remote commit(s)), but re-applied local edits corrupt item record(s)` +
          corruptNote(corrupt),
      );
    }
    await wsr.store.reindex();
    void wsr.overlay?.rescan();
    // the pull may have brought a second claim or target lock — settle it now
    await reconcileIn(wsr);
    return { remote: r.name, pulled: r.behind, stashed: false, status: markFetched(await plansGitStatus(wsr), r.name, true) };
  }
  let stashed = false;
  if (stash && before.changes.length) {
    await git(before.repo, ["stash", "push", "-u", "-m", "te: pull stash", "--", before.scope, ...localDirExcludes(wsr, before.repo)]);
    stashed = true;
  }
  try {
    await git(before.repo, ["merge", "--ff-only", r.ref], { timeoutMs: 60_000 });
  } catch (e) {
    throw new ClaimRefusedError(
      `pull refused by git (local uncommitted changes collide?): ${gitErrorSummary(e)}` +
        (stashed ? " — your changes are safe in the stash (git stash pop)" : ""),
    );
  }
  if (stashed) {
    let popFailed = false;
    try {
      await git(before.repo, ["stash", "pop"]);
    } catch {
      popFailed = true;
    }
    // a clean pop can still be corrupt: merge=union keeps both frontmatter
    // lines. A failed pop leaves markers. Either way the pulled copy wins.
    const corrupt = await restoreCorruptItems(wsr, before.repo);
    const fixed = corrupt.restored.length + corrupt.repaired.length + corrupt.unrepairable.length;
    if (popFailed || fixed) {
      throw new ClaimRefusedError(
        `pulled ${r.behind} commit(s) from ${r.name}, but ` +
          (fixed ? `re-applied local edits corrupt ${fixed} item record(s)` + corruptNote(corrupt) : "") +
          (popFailed
            ? `${fixed ? "; " : ""}unstash hit conflicts — resolve in a terminal (git status); the stash is kept (git stash list)`
            : "; the stale local edit was dropped"),
      );
    }
  }
  await wsr.store.reindex();
  void wsr.overlay?.rescan();
  // the pull may have brought a second claim or target lock — settle it now
  await reconcileIn(wsr);
  return { remote: r.name, pulled: r.behind, stashed, status: markFetched(await plansGitStatus(wsr), r.name, true) };
}

/**
 * Pull from the chosen remote (default: the upstream's): fetch, then
 * fast-forward — or rebase when diverged (aborts and reports on real
 * conflicts, never a blind merge of the plans).
 * `opts.stash`: stash task-folder changes around the pull instead of failing.
 */
export async function pullPlans(
  wsr: WorkspaceRuntime,
  remote?: string,
  opts: { stash?: boolean } = {},
): Promise<{ remote: string; pulled: number; stashed: boolean; status: PlansGitStatus }> {
  return wsr.store.enqueue(() => pullIn(wsr, remote, opts.stash ?? false));
}

/** Commit every change inside the task folder (nothing outside it); returns how many. */
async function commitTaskFolder(wsr: WorkspaceRuntime, st: PlansGitStatus, message: string): Promise<number> {
  // pathspec: never sweep machine-local dirs (.teNNNN-work worktrees,
  // worktrees/, .playwright-mcp/) or changes outside the task folder
  const spec = [st.scope, ...localDirExcludes(wsr, st.repo)];
  const dirtyCount = async () =>
    (await git(st.repo, ["status", "--porcelain", "--untracked-files=all", "--", ...spec])).split("\n").filter(Boolean).length;
  // TE-0570: st.changes may be a cache hit — recount live so a change the
  // status signature skips (an event-log append) still commits
  if (!(await dirtyCount())) return 0;
  // TE-0461/TE-0513: never sweep a corrupt item record into a commit — a
  // merge that left markers or duplicated frontmatter keys is repaired
  // first (the pulled copy wins); only what cannot be repaired refuses
  const corrupt = await restoreCorruptItems(wsr, st.repo);
  if (corrupt.unrepairable.length) {
    throw new ClaimRefusedError(
      `task folder holds corrupt item record(s) that could not be repaired — resolve them in a terminal (git conflict markers or duplicate frontmatter keys): ${corrupt.unrepairable.join(", ")}`,
    );
  }
  // a repair may have left the folder clean — recount before committing,
  // an empty `git commit` surfaces as a bare GIT error (TE-0513)
  const dirty = await dirtyCount();
  if (!dirty) return 0;
  await git(st.repo, ["add", "-A", "--", ...spec]);
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  await git(st.repo, ["commit", "-q", "-m", message.trim() || `Tasks: ${wsr.store.machine} — ${stamp}`, "--", ...spec]);
  wsr.store.onCommit?.();
  return dirty;
}

/** Commit (local only, no push): everything in the task folder. */
export async function commitPlans(wsr: WorkspaceRuntime, message: string): Promise<{ committed: number; status: PlansGitStatus }> {
  return wsr.store.enqueue(async () => {
    const st = await plansGitStatus(wsr);
    const committed = await commitTaskFolder(wsr, st, message);
    return { committed, status: await plansGitStatus(wsr) };
  });
}

/**
 * Commit & Push to the chosen remote (default: the upstream's): commit every
 * change inside the task folder (and nothing outside it), then push the
 * branch to the same branch on that remote. Refused while behind that remote.
 */
export async function commitAndPushPlans(
  wsr: WorkspaceRuntime,
  message: string,
  remote?: string,
): Promise<{ remote: string; committed: number; pushed: boolean; status: PlansGitStatus }> {
  return wsr.store.enqueue(async () => {
    const first = await plansGitStatus(wsr);
    const r0 = pickRemote(first, remote);
    if (!first.branch || first.branch === "HEAD") throw new ClaimRefusedError("the task folder is not on a branch");
    const before = await plansGitStatus(wsr, { fetch: r0.name });
    const r = pickRemote(before, r0.name);
    await assertRemoteMounted(before.repo, r);
    if (r.ref && r.behind > 0) throw new ClaimRefusedError(`behind ${r.name} by ${r.behind} commit(s) — pull from ${r.name} first`);
    const committed = await commitTaskFolder(wsr, before, message);
    const now = pickRemote(await plansGitStatus(wsr), r.name);
    if (now.ref && now.ahead === 0) return { remote: r.name, committed, pushed: false, status: markFetched(await plansGitStatus(wsr), r.name, r.fetched) };
    try {
      await git(before.repo, ["push", r.name, `HEAD:refs/heads/${before.branch}`], { timeoutMs: 90_000, humanPush: true });
    } catch (e) {
      throw new ClaimRefusedError(`push to ${r.name} failed: ${gitErrorSummary(e)}`);
    }
    // refresh our view of that remote's branch
    await git(before.repo, ["fetch", "-q", r.name, before.branch!], { timeoutMs: 20_000 }).catch(() => {});
    return { remote: r.name, committed, pushed: true, status: markFetched(await plansGitStatus(wsr), r.name, true) };
  });
}

// ---- mirror remotes (USB etc.) ---------------------------------------------

/** One mirror remote's share of a plans sync. */
export interface PlansMirrorReport {
  remote: string;
  done: string[];
  problems: string[];
  /** set when the mirror was not used on purpose, e.g. "not mounted" */
  skipped?: string;
}

/**
 * The plans repo's mirror pass (`te sync`): each workspace `mirror_remotes`
 * entry the repo has is fetched, fast-forwarded and pushed with the same
 * rules as the primary remote. Per-mirror failures are report lines — a
 * mirror never fails the sync. Never throws.
 */
export async function syncPlansMirrors(
  wsr: WorkspaceRuntime,
  branch: string,
  excludeRemote?: string,
  opts: { home?: string; dryRun?: boolean } = {},
): Promise<PlansMirrorReport[]> {
  const out: PlansMirrorReport[] = [];
  const dry = opts.dryRun ?? false;
  const w = dry ? "[dry run] " : "";
  const names = wsr.ws.config.mirror_remotes ?? [];
  if (!names.length || !branch || branch === "HEAD") return out;
  let repo: string;
  let mirrors: string[];
  try {
    repo = await plansRepoTop(wsr);
    mirrors = await repoMirrors(repo, names, excludeRemote);
  } catch {
    return out;
  }
  for (const name of mirrors) {
    const rep: PlansMirrorReport = { remote: name, done: [], problems: [] };
    out.push(rep);
    try {
      if (await mirrorNotMounted(repo, name, opts.home)) {
        rep.skipped = "not mounted";
        continue;
      }
      const rRef = `refs/remotes/${name}/${branch}`;
      try {
        await git(repo, ["fetch", "-q", "--prune", name, `+refs/heads/${branch}:${rRef}`], { timeoutMs: 60_000 });
      } catch (e) {
        // a fresh (empty) mirror has no branch yet — the push below creates it
        if (!/couldn't find remote ref/i.test((e as Error).message)) throw e;
      }
      const remoteHas = await hasRef(repo, rRef);
      const localHas = await hasRef(repo, `refs/heads/${branch}`);
      if (remoteHas && localHas) {
        const ab = await aheadBehind(repo, rRef, `refs/heads/${branch}`);
        if (ab.ahead > 0 && ab.behind > 0) {
          rep.problems.push(`${branch}: diverged from ${name} (${ab.ahead} local, ${ab.behind} mirror) — resolve it yourself, te sync never merges`);
        } else if (ab.behind > 0) {
          if (dry) {
            rep.done.push(`${w}pulled ${branch} (+${ab.behind}) from ${name}`);
          } else {
            try {
              await git(repo, ["merge", "--ff-only", "-q", rRef], { timeoutMs: 60_000 });
              rep.done.push(`pulled ${branch} (+${ab.behind}) from ${name}`);
              await wsr.store.reindex();
              void wsr.overlay?.rescan();
              await reconcileIn(wsr);
            } catch (e) {
              rep.problems.push(`${branch}: ${name} is ahead (${ab.behind}) but the fast-forward was refused: ${gitErrorSummary(e)}`);
            }
          }
        } else if (ab.ahead > 0) {
          if (!dry) await git(repo, ["push", "-q", name, `HEAD:refs/heads/${branch}`], { timeoutMs: 90_000, humanPush: true });
          rep.done.push(`${w}pushed ${branch} (+${ab.ahead}) to ${name}`);
        } else {
          rep.done.push("up to date");
        }
      } else if (localHas) {
        if (!dry) await git(repo, ["push", "-q", name, `HEAD:refs/heads/${branch}`], { timeoutMs: 90_000, humanPush: true });
        rep.done.push(`${w}pushed ${branch} (new on ${name})`);
      }
    } catch (e) {
      rep.problems.push(`${name}: ${gitErrorSummary(e)}`);
    }
  }
  return out;
}

/**
 * Sync now (human-pressed): pull → commit → push in one run against the
 * chosen remote (default upstream), then the same for each mirror remote.
 * Task-folder changes are stashed around the pull and committed after it.
 * Stops at the first step needing judgment — diverged history or an unstash
 * conflict is reported, never merged.
 */
export async function syncNow(
  wsr: WorkspaceRuntime,
  message: string,
  remote?: string,
  opts: { home?: string } = {},
): Promise<{ remote: string; pulled: number; committed: number; pushed: boolean; status: PlansGitStatus; mirrors: PlansMirrorReport[] }> {
  return wsr.store.enqueue(async () => {
    // TE-0653: refuse before any merge when both sides created the same item
    // id or task file path — the report names both titles and the renumber
    // command; te sync never overwrites a local record or task file.
    const first = await plansGitStatus(wsr);
    const r0 = pickRemote(first, remote);
    const pre = await plansGitStatus(wsr, { fetch: r0.name });
    const preRemote = pickRemote(pre, r0.name);
    if (preRemote.ref) {
      const clashes = await planClashes(wsr, preRemote.ref);
      if (clashes.length) {
        throw new ClaimRefusedError(
          `sync refused — ${clashes.length} creation clash(es):\n${clashLines(clashes).join("\n")}`,
        );
      }
    }
    const p = await pullIn(wsr, remote, true);
    const mid = p.status;
    if (!mid.branch || mid.branch === "HEAD") throw new ClaimRefusedError("the task folder is not on a branch");
    const committed = await commitTaskFolder(wsr, mid, message);
    const st = await plansGitStatus(wsr);
    const r = pickRemote(st, p.remote);
    if (r.ref && r.behind > 0) throw new ClaimRefusedError(`behind ${r.name} again after the pull — someone pushed; press sync now again`);
    let pushed = false;
    if (!(r.ref && r.ahead === 0)) {
      try {
        await git(st.repo, ["push", r.name, `HEAD:refs/heads/${mid.branch}`], { timeoutMs: 90_000, humanPush: true });
        pushed = true;
      } catch (e) {
        throw new ClaimRefusedError(
          `${p.pulled ? `pulled ${p.pulled}, ` : ""}${committed ? `committed ${committed}, ` : ""}but push to ${r.name} failed: ${gitErrorSummary(e)}`,
        );
      }
      await git(st.repo, ["fetch", "-q", r.name, mid.branch], { timeoutMs: 20_000 }).catch(() => {});
    }
    const mirrors = await syncPlansMirrors(wsr, mid.branch, p.remote, opts);
    return { remote: r.name, pulled: p.pulled, committed, pushed, status: markFetched(await plansGitStatus(wsr), r.name, true), mirrors };
  });
}

// ---- creation clashes (TE-0653) ---------------------------------------------

export interface PlanClash {
  /** `item` = an item/decision record, `file` = a task file path, `mandate`/`claim` = shared keyed records */
  kind: "item" | "file" | "mandate" | "claim";
  /** the record name — the item id, the mandate/claim file stem, or the file's te: tag when present */
  id?: string;
  /** repo-relative path both sides created */
  path: string;
  localTitle: string;
  remoteTitle: string;
  /** the `te renumber` command that moves this machine's unpushed item to a free id */
  renumber?: string;
}

const CLASH_FM_RE = /^---\r?\n([\s\S]*?)\r?\n---/;
const CLASH_MD_TITLE_RE = /^#\s+(.+?)\s*$/m;

function clashRecordTitle(text: string): string | undefined {
  const fm = CLASH_FM_RE.exec(text);
  const t = fm && /^title:\s*(.+?)\s*$/m.exec(fm[1]);
  return t?.[1];
}

function clashMandateTitle(text: string): string | undefined {
  try {
    const m = JSON.parse(text) as {
      request?: unknown;
      fixed?: unknown;
      created_by?: { machine?: unknown };
    };
    const parts: string[] = [];
    if (typeof m.request === "string" && m.request) parts.push(m.request);
    if (typeof m.fixed === "string" && m.fixed) parts.push(`fixed ${m.fixed}`);
    if (typeof m.created_by?.machine === "string" && m.created_by.machine) {
      parts.push(`machine ${m.created_by.machine}`);
    }
    return parts.length ? parts.join(" — ") : undefined;
  } catch {
    return undefined;
  }
}

function clashClaimTitle(text: string): string | undefined {
  try {
    const c = YAML.parse(text) as { holder?: unknown; machine?: unknown; claimed_at?: unknown };
    const parts: string[] = [];
    if (typeof c.holder === "string" && c.holder) parts.push(c.holder);
    if (typeof c.machine === "string" && c.machine) parts.push(`machine ${c.machine}`);
    if (typeof c.claimed_at === "string" && c.claimed_at) parts.push(`at ${c.claimed_at}`);
    return parts.length ? parts.join(" — ") : undefined;
  } catch {
    return undefined;
  }
}

function clashFileTitle(text: string): string | undefined {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, "");
  return CLASH_MD_TITLE_RE.exec(body)?.[1];
}

function clashTeTag(text: string): string | undefined {
  const fm = CLASH_FM_RE.exec(text);
  const t = fm && /^te:\s*(\S+)\s*$/m.exec(fm[1]);
  return t?.[1];
}

/**
 * TE-0653: paths both sides created since the merge base with different
 * content — the same item id or the same task file path minted on two
 * machines while sync was manual. Reported before any merge; `te sync`
 * refuses on a non-empty answer, `--dry-run` only lists it. Never reads or
 * writes the working tree — every byte comes from git objects.
 */
export async function planClashes(wsr: WorkspaceRuntime, remoteRef: string): Promise<PlanClash[]> {
  const plansDir = wsr.ws.plansDir;
  if (!(await isRepo(plansDir))) return [];
  const repo = await plansRepoTop(wsr);
  const rel = relative(repo, wsr.ws.root).replace(/\\/g, "/");
  const scope = (rel.startsWith("..") ? relative(repo, plansDir).replace(/\\/g, "/") : rel) || ".";
  const plansRel = relative(repo, plansDir).replace(/\\/g, "/");
  const base = (await git(repo, ["merge-base", "HEAD", remoteRef]).catch(() => "")).trim();
  if (!base) return [];
  const added = async (ref: string) =>
    new Set(
      (await git(repo, ["diff", "--name-only", "--diff-filter=A", base, ref, "--", scope]).catch(() => ""))
        .split("\n")
        .filter(Boolean),
    );
  const [localAdded, remoteAdded] = await Promise.all([added("HEAD"), added(remoteRef)]);
  const candidates = [...localAdded].filter((p) => remoteAdded.has(p));
  if (!candidates.length) return [];

  const inPlans = (p: string) => plansRel === "" || p === plansRel || p.startsWith(`${plansRel}/`);
  const isRecord = (p: string) => /(?:^|\/)(?:items|decisions)\//.test(p) && p.toLowerCase().endsWith(".md") && inPlans(p);
  const isMandate = (p: string) => /(?:^|\/)mandates\/M-\d+\.json$/i.test(p) && inPlans(p);
  const isClaim = (p: string) => /(?:^|\/)claims\/[^/]+\.ya?ml$/i.test(p) && inPlans(p);
  const rootRel = (p: string) => (scope === "." ? p : p.startsWith(`${scope}/`) ? p.slice(scope.length + 1) : p);
  const ignore = (wsr.ws.config.ignore ?? []).map(globToRegExp);
  const isTaskFile = (p: string) => {
    if (inPlans(p)) return false; // .teamengage content is never a task file
    const rr = rootRel(p);
    if (ignore.some((r) => r.test(rr))) return false;
    const base = p.slice(p.lastIndexOf("/") + 1);
    return REMOTE_TASK_FILE_RE.test(base) && !REMOTE_TASK_SKIP_RE.test(base);
  };

  // ids both sides may mint into — the renumber suggestion stays above them
  const localIds = [...wsr.store.idx.items.keys()];
  const remoteIds = [...(await remotePlanIds(plansDir, remoteRef))];
  const allIds = [...localIds, ...remoteIds];

  const out: PlanClash[] = [];
  for (const p of candidates.sort()) {
    const record = isRecord(p);
    const shared = isMandate(p) ? "mandate" : isClaim(p) ? "claim" : undefined;
    const markdown = p.toLowerCase().endsWith(".md");
    if (!record && !shared && !(markdown && isTaskFile(p))) continue;
    const kind = shared ?? (record ? "item" : "file");
    const [localText, remoteText] = await Promise.all([
      git(repo, ["show", `HEAD:${p}`]).catch(() => undefined),
      git(repo, ["show", `${remoteRef}:${p}`]).catch(() => undefined),
    ]);
    if (localText === undefined || remoteText === undefined || localText === remoteText) continue;
    const titleOf = (text: string) =>
      kind === "mandate"
        ? clashMandateTitle(text)
        : kind === "claim"
          ? clashClaimTitle(text)
          : record
            ? clashRecordTitle(text)
            : clashFileTitle(text);
    const localTitle = titleOf(localText) ?? p;
    const remoteTitle = titleOf(remoteText) ?? p;
    const base = p.slice(p.lastIndexOf("/") + 1);
    const id = shared
      ? base.replace(/\.[^.]+$/, "")
      : record
        ? p.slice(p.lastIndexOf("/") + 1, -".md".length)
        : clashTeTag(localText) ?? clashTeTag(remoteText);
    let renumber: string | undefined;
    if ((kind === "item" || kind === "file") && id) {
      const { allocateId, idPrefix } = await import("../../core/address/refs.js");
      renumber = teCommand(`renumber ${id} ${allocateId(idPrefix(id), allIds)}`, wsr.ws.config.name);
    }
    out.push({
      kind,
      id,
      path: p,
      localTitle,
      remoteTitle,
      renumber,
    });
  }
  return out;
}

/** One line per clash — the report `te sync` prints and refuses with. */
export function clashLines(clashes: PlanClash[]): string[] {
  return clashes.map((c) => {
    const keyed = c.kind === "mandate" || c.kind === "claim" ? `, ${c.path}` : "";
    const what = c.id ? `${c.id} (${c.kind}${keyed})` : `${c.kind} ${c.path}`;
    const titles =
      c.localTitle === c.remoteTitle
        ? `title '${c.localTitle}'`
        : `local '${c.localTitle}' vs remote '${c.remoteTitle}'`;
    return `clash: ${what} created on both sides — ${titles}${c.renumber ? ` — run: ${c.renumber}` : ""}`;
  });
}
