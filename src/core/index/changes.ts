import type { IndexedItem } from "./index.js";

/**
 * TE-0566 / LC1: the workspace change log. The index commits one delta per
 * derive() that actually changed something; `since(v)` answers what a
 * client holding version `v` still needs — the changed rows and the
 * removed ids. The window is bounded: a `since` older than the oldest
 * retained delta answers `full` so the client reloads once.
 */

/** One committed delta: item ids whose state changed, and ids removed. */
export interface ItemDelta {
  changed: string[];
  removed: string[];
}

export type DeltaRead =
  | { full: true; version: number }
  | ({ full: false; version: number } & ItemDelta);

export class ChangeLog {
  /** version → delta, insertion-ordered (versions are contiguous). */
  private deltas = new Map<number, ItemDelta>();
  private version = 0;

  constructor(private windowSize = 1000) {}

  /** The workspace version — bumps on every committed change. */
  get current(): number {
    return this.version;
  }

  /**
   * Record one delta. Empty deltas do not burn a version — the version
   * only goes up on a real change. Returns the new version.
   */
  commit(delta: ItemDelta): number {
    const changed = [...new Set(delta.changed)];
    const removed = [...new Set(delta.removed)];
    if (!changed.length && !removed.length) return this.version;
    const v = ++this.version;
    this.deltas.set(v, { changed, removed });
    while (this.deltas.size > this.windowSize) {
      const oldest = this.deltas.keys().next().value;
      if (oldest === undefined) break;
      this.deltas.delete(oldest);
    }
    return v;
  }

  /**
   * What changed after `since`. `full` means the window no longer reaches
   * back that far — or the version is not one this log issued (a client
   * ahead of the server, e.g. after a daemon restart) — reload once.
   * An id changed and later removed reports removed; removed then
   * re-added reports changed — the last operation wins.
   */
  since(since: number): DeltaRead {
    if (!Number.isInteger(since) || since < 0 || since > this.version) {
      return { full: true, version: this.version };
    }
    if (since === this.version) {
      return { full: false, version: this.version, changed: [], removed: [] };
    }
    let oldest = Number.POSITIVE_INFINITY;
    for (const k of this.deltas.keys()) oldest = Math.min(oldest, k);
    if (this.deltas.size > 0 && since + 1 < oldest) {
      return { full: true, version: this.version };
    }
    const lastOp = new Map<string, "changed" | "removed">();
    for (const [v, d] of this.deltas) {
      if (v <= since) continue;
      for (const id of d.changed) lastOp.set(id, "changed");
      for (const id of d.removed) lastOp.set(id, "removed");
    }
    const changed: string[] = [];
    const removed: string[] = [];
    for (const [id, op] of lastOp) (op === "changed" ? changed : removed).push(id);
    changed.sort();
    removed.sort();
    return { full: false, version: this.version, changed, removed };
  }
}

/**
 * A stable fingerprint of everything derive() computes plus the claim —
 * the state a delta consumer can observe. File-owned state (meta,
 * sections, artifacts, checks, stored_fields, preamble) is covered by the
 * mutator's dirty mark instead, so it stays out of the signature.
 * `linked_from` is read loosely: the field lands with the reverse-links
 * pack, and the signature must compile and pick it up on both sides of
 * that merge.
 */
export function itemChangeSignature(it: IndexedItem): string {
  const loose = it as unknown as Record<string, unknown>;
  return JSON.stringify([
    it.path,
    it.pack ?? null,
    it.claim ?? null,
    it.blocked,
    it.paused,
    it.paused_by ?? null,
    it.paused_status ?? null,
    it.ready,
    it.turn,
    it.blocks,
    it.children,
    it.allocations,
    it.found_here,
    it.plan_state ?? null,
    it.plan_progress ?? null,
    it.rollup_state ?? null,
    it.rollup_progress ?? null,
    it.plan_problems ?? null,
    it.idea_state ?? null,
    it.idea_progress ?? null,
    it.idea_refs ?? null,
    it.idea_superseded ?? null,
    it.derived_status ?? null,
    it.feature_plans ?? null,
    it.feature_parts ?? null,
    it.feature_progress ?? null,
    it.resolved ?? null,
    it.effective_values ?? null,
    it.inherited ?? null,
    it.exempted ?? null,
    loose.linked_from ?? null,
    it.date_flags,
    it.invalid ?? null,
  ]);
}

/**
 * The reindex diff's fingerprint: the derived signature plus the
 * file-owned state a pull can change without any mutator marking it —
 * meta (star_color, status, title) and sections (the ## Simple / For the
 * human lines the list rows read).
 */
export function itemSnapshotSignature(it: IndexedItem): string {
  return JSON.stringify([itemChangeSignature(it), it.meta, it.sections]);
}
