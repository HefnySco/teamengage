/**
 * TE-0398 / G1 — date-driven flags. A `kind: date` field (or an
 * `array items: object` field whose `drives.member` names each entry's
 * date) declares a `drives` block: flag name → signed offset from the
 * date, plus an optional `recur` period. The flags derive from the
 * Clock at read time — nothing is stored on the node — so the same
 * node carries no flag, then the approach flag, then the expiry flag,
 * purely because the Clock moved.
 *
 * Flag semantics: offset < 0 arms the flag for the window
 * [date + offset, date); offset = 0 fires once the date has passed
 * (present) — under `recur` it holds from each occurrence until the
 * next occurrence's approach window opens (the earliest negative
 * offset), so an expiry flag and an approach flag never show together;
 * offset > 0 arms the flag only after the date has passed plus
 * the offset (bounded by the next occurrence under `recur`). `recur`
 * moves the effective date forward in whole periods so the flags
 * re-arm for the next occurrence.
 *
 * A value that does not parse never drives a flag — `te validate`
 * reports it; an absent date drives nothing.
 */
import { parseDuration } from "../model/workspace.js";
import { dateFlagNames } from "../pack/load.js";
import type { Pack } from "../pack/load.js";

export { dateFlagNames };

/** A drives offset like `-7d`, `0d`, `+12h` → signed milliseconds. */
export function parseOffset(s: string): number {
  const m = /^([-+]?)(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(s.trim());
  if (!m) throw new Error(`bad offset '${s}' (expected e.g. -7d, 0d, +12h)`);
  return (m[1] === "-" ? -1 : 1) * parseDuration(`${m[2]}${m[3]}`);
}

/**
 * The latest occurrence of `dateMs` under `recurMs` that is not ahead
 * of `nowMs` — undefined while every occurrence is still ahead.
 * Without recur the date stands.
 */
export function effectiveDate(dateMs: number, nowMs: number, recurMs?: number): number | undefined {
  if (dateMs > nowMs) return undefined;
  if (!recurMs || recurMs <= 0) return dateMs;
  const k = Math.max(0, Math.floor((nowMs - dateMs) / recurMs));
  return dateMs + k * recurMs;
}

/**
 * The first occurrence of `dateMs` strictly ahead of `nowMs` — the
 * occurrence a window flag (offset < 0) arms against. Without recur
 * the date stands.
 */
export function nextDate(dateMs: number, nowMs: number, recurMs?: number): number {
  if (!recurMs || recurMs <= 0 || dateMs > nowMs) return dateMs;
  const k = Math.floor((nowMs - dateMs) / recurMs) + 1;
  return dateMs + k * recurMs;
}

/**
 * The flags a single date value drives at `nowMs`: a window flag
 * (offset < 0) holds for [next + off, next) — so under `recur` it
 * re-arms before every occurrence; a deadline flag (offset = 0) holds
 * once the latest occurrence has passed — under `recur` only until the
 * next occurrence's earliest approach window opens, so it clears while
 * a `due_soon`-style flag is armed and re-arms at each occurrence; a
 * post flag (offset > 0) holds for [latest + off, latest + recur) —
 * or from latest + off onward without recur.
 */
function flagsAt(dateMs: number, offsets: Record<string, string>, nowMs: number, recurMs?: number): string[] {
  const out: string[] = [];
  // the moment a 0d flag yields under recur: the next occurrence's
  // earliest approach window opens there (or the occurrence itself
  // when the field declares no window flag)
  let deadlineYieldAt = Number.POSITIVE_INFINITY;
  if (recurMs !== undefined && recurMs > 0) {
    let earliestWindow = 0;
    for (const off of Object.values(offsets)) {
      const offMs = parseOffset(off);
      if (offMs < 0 && offMs < earliestWindow) earliestWindow = offMs;
    }
    deadlineYieldAt = nextDate(dateMs, nowMs, recurMs) + earliestWindow;
  }
  for (const [flag, off] of Object.entries(offsets)) {
    const offMs = parseOffset(off);
    if (offMs < 0) {
      const next = nextDate(dateMs, nowMs, recurMs);
      if (nowMs >= next + offMs && nowMs < next) out.push(flag);
    } else {
      const eff = effectiveDate(dateMs, nowMs, recurMs);
      if (eff === undefined) continue;
      if (offMs === 0) {
        if (nowMs < deadlineYieldAt) out.push(flag);
      } else if (nowMs >= eff + offMs && (!recurMs || nowMs < eff + recurMs)) {
        out.push(flag);
      }
    }
  }
  return out;
}

/**
 * The flag names the pack's date fields derive for `node` at `nowMs`
 * — the union over every `drives` field of its active flags. `node` is
 * the item's meta/field map (ItemMeta is a Record). Unparseable values
 * and absent fields contribute nothing.
 */

/** a stored date value → epoch ms; undefined when it does not parse */
const dateMs = (v: unknown): number | undefined => {
  if (typeof v === "number") return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v !== "string") return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
};

/** the drives-bearing fields, once per pack — a pack with none costs a
 *  map lookup per node */
const drivesFields = new WeakMap<Pack, [string, NonNullable<Pack["fields"][string]>][]>();
const fieldsOf = (pack: Pack) => {
  let list = drivesFields.get(pack);
  if (!list) {
    list = Object.entries(pack.fields).filter(([, s]) => s.drives !== undefined);
    drivesFields.set(pack, list);
  }
  return list;
};

export function dateFlags(pack: Pack, node: Record<string, unknown>, nowMs: number): string[] {
  const out: string[] = [];
  for (const [name, spec] of fieldsOf(pack)) {
    const d = spec.drives!;
    const recurMs = d.recur !== undefined ? parseDuration(d.recur) : undefined;
    if (spec.kind === "date") {
      const t = dateMs(node[name]);
      if (t !== undefined) out.push(...flagsAt(t, d.flags, nowMs, recurMs));
    } else {
      const list = node[name];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (typeof entry !== "object" || entry === null) continue;
        const t = dateMs((entry as Record<string, unknown>)[d.member!]);
        if (t !== undefined) out.push(...flagsAt(t, d.flags, nowMs, recurMs));
      }
    }
  }
  return [...new Set(out)];
}
