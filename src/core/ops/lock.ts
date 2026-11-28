import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { resolveEarlierWins, type EarlierWinsKey } from "../claims/claims.js";

/**
 * Target locks (DESIGN §14.4): `.teamengage/ops/locks/<target>/<machine>.yaml`
 * — one live job per target, across sessions and machines. A job start
 * takes the lock; `succeeded`, `stopped` and `aborted` release it; a
 * `failed` job keeps it until resume or abort. The remote half of the
 * check (fetch the plans repo, read the pushed lock) lives in
 * src/daemon/sync/sync.ts — same fetch-before pattern claims use.
 *
 * SC-10: the per-machine path is why two machines locking one target
 * while offline can never collide on one file — a pull merges both
 * records, and reconcile marks the later take `conflicted`. The pre-SC-10
 * single file `ops/locks/<target>.yaml` is still read for compatibility.
 */

export const TargetLock = z.object({
  target: z.string().min(1),
  /** job id holding the lock, e.g. laptop-0007 */
  job: z.string().min(1),
  machine: z.string().min(1),
  session: z.string().optional(),
  ts: z.string(),
  /** taken while the plans remote was unreachable */
  unsynced: z.boolean().optional(),
  /** lost a double-lease reconcile to an earlier lock (SC-10) — the job stops at a human gate */
  conflicted: z.boolean().optional(),
});
export type TargetLock = z.infer<typeof TargetLock>;

/** earlier-wins key for a lock: ts, then machine, then the job id (the holder) */
export function lockOrderKey(lock: TargetLock): EarlierWinsKey {
  return { at: lock.ts, machine: lock.machine, holder: lock.job };
}

/** The pre-SC-10 single-file path — still read so old locks keep working. */
export function lockFilePath(locksDir: string, target: string): string {
  return join(locksDir, `${target}.yaml`);
}

/** The per-machine lock path (SC-10) — no two machines share one file. */
export function machineLockPath(locksDir: string, target: string, machine: string): string {
  return join(locksDir, target, `${machine}.yaml`);
}

/** Parse a lock file's text — undefined when malformed (used for remote reads too). */
export function parseLockText(text: string): TargetLock | undefined {
  const parsed = TargetLock.safeParse(YAML.parse(text));
  return parsed.success ? parsed.data : undefined;
}

export interface LockFileEntry {
  /** absolute path of the record file */
  path: string;
  lock: TargetLock;
}

function readLockAt(path: string): LockFileEntry | undefined {
  try {
    const lock = parseLockText(readFileSync(path, "utf8"));
    return lock ? { path, lock } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every lock record a target holds: the per-machine files under
 * `locks/<target>/` and the legacy single file `locks/<target>.yaml`.
 */
export function readLockFiles(locksDir: string, target: string): LockFileEntry[] {
  const out: LockFileEntry[] = [];
  try {
    const dir = join(locksDir, target);
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".yaml")) continue;
      const e = readLockAt(join(dir, ent.name));
      if (e) out.push(e);
    }
  } catch {
    /* no per-machine dir for this target */
  }
  const legacy = readLockAt(lockFilePath(locksDir, target));
  if (legacy) out.push(legacy);
  return out;
}

/** Every lock record in the store — per-machine files and legacy single files. */
export function listLockFiles(locksDir: string): LockFileEntry[] {
  const out: LockFileEntry[] = [];
  if (!existsSync(locksDir)) return out;
  for (const ent of readdirSync(locksDir, { withFileTypes: true })) {
    if (ent.isFile() && ent.name.endsWith(".yaml")) {
      const e = readLockAt(join(locksDir, ent.name));
      if (e) out.push(e);
    } else if (ent.isDirectory()) {
      for (const f of readdirSync(join(locksDir, ent.name)).filter((x) => x.endsWith(".yaml"))) {
        const e = readLockAt(join(locksDir, ent.name, f));
        if (e) out.push(e);
      }
    }
  }
  return out;
}

/**
 * The lock a target resolves to: earlier-wins among the records not marked
 * conflicted — the same ordering claims use (SC-10). undefined when no
 * live record exists.
 */
export function readLockFile(locksDir: string, target: string): TargetLock | undefined {
  const live = readLockFiles(locksDir, target)
    .map((e) => e.lock)
    .filter((l) => !l.conflicted);
  if (!live.length) return undefined;
  return resolveEarlierWins(live, lockOrderKey).winner;
}

export function writeLockFile(locksDir: string, lock: TargetLock): string {
  const p = machineLockPath(locksDir, lock.target, lock.machine);
  mkdirSync(join(locksDir, lock.target), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, YAML.stringify(lock));
  renameSync(tmp, p);
  return p;
}

/**
 * Delete the lock record(s) naming `job` — all of them when `job` is
 * omitted. Returns the removed path, undefined when nothing went. A job
 * id carries its machine name, so a record another machine owns is never
 * matched (SC-08).
 */
export function removeLockFile(locksDir: string, target: string, job?: string): string | undefined {
  let removed: string | undefined;
  for (const { path, lock } of readLockFiles(locksDir, target)) {
    if (job !== undefined && lock.job !== job) continue;
    unlinkSync(path);
    removed = path;
  }
  try {
    const dir = join(locksDir, target);
    if (existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
  } catch {
    /* an empty-dir sweep is cosmetic — never fail a release on it */
  }
  return removed;
}
