/**
 * TE-0398 / G1 — date-driven flags. A `kind: date` field (or an
 * `array items: object` field whose `drives.member` names each entry's
 * date) declares a `drives` block: flag name → signed offset from the
 * date (or the object form `{offset, attention: true}`), plus an
 * optional `recur` period. The flags derive from the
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

type DateFlagMap = NonNullable<NonNullable<Pack["fields"][string]["drives"]>["flags"]>;
type DateFlagValue = DateFlagMap[string];

export interface DateAttention {
  flag: string;
  field: string;
  /** the occurrence the armed flag drives off, as an ISO timestamp */
  date: string;
}

interface DateFlagHit {
  flag: string;
  field: string;
  dateMs: number;
  attention: boolean;
}

const offsetOf = (v: DateFlagValue): string => (typeof v === "string" ? v : v.offset);
const markedAttention = (v: DateFlagValue): boolean => typeof v !== "string" && v.attention === true;

/**
 * The flags a single date value drives at `nowMs`: a window flag
 * (offset < 0) holds for [next + off, next) — so under `recur` it
 * re-arms before every occurrence; a deadline flag (offset = 0) holds
 * once the latest occurrence has passed — under `recur` only until the
 * next occurrence's earliest approach window opens, so it clears while
 * a `due_soon`-style flag is armed and re-arms at each occurrence; a
 * post flag (offset > 0) holds for [latest + off, latest + recur) —
 * or from latest + off onward without recur. The hit's date is the
 * occurrence the flag drives off: the next occurrence for a window
 * flag, the latest one for a deadline or post flag.
 */
function hitsAt(dateMs: number, offsets: DateFlagMap, nowMs: number, recurMs?: number): Omit<DateFlagHit, "field">[] {
  const out: Omit<DateFlagHit, "field">[] = [];
  // the moment a 0d flag yields under recur: the next occurrence's
  // earliest approach window opens there (or the occurrence itself
  // when the field declares no window flag)
  let deadlineYieldAt = Number.POSITIVE_INFINITY;
  if (recurMs !== undefined && recurMs > 0) {
    let earliestWindow = 0;
    for (const spec of Object.values(offsets)) {
      const offMs = parseOffset(offsetOf(spec));
      if (offMs < 0 && offMs < earliestWindow) earliestWindow = offMs;
    }
    deadlineYieldAt = nextDate(dateMs, nowMs, recurMs) + earliestWindow;
  }
  for (const [flag, spec] of Object.entries(offsets)) {
    const offMs = parseOffset(offsetOf(spec));

    if (offMs < 0) {
      const next = nextDate(dateMs, nowMs, recurMs);
      if (nowMs >= next + offMs && nowMs < next) {
        out.push({ flag, dateMs: next, attention: markedAttention(spec) });
      }
    } else {
      const eff = effectiveDate(dateMs, nowMs, recurMs);
      if (eff === undefined) continue;
      if (offMs === 0) {
        if (nowMs < deadlineYieldAt) out.push({ flag, dateMs: eff, attention: markedAttention(spec) });
      } else if (nowMs >= eff + offMs && (!recurMs || nowMs < eff + recurMs)) {
        out.push({ flag, dateMs: eff, attention: markedAttention(spec) });
      }
    }
  }
  return out;
}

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

/**
 * TE-0460: the recurrence period in milliseconds — either the fixed
 * duration string, or the `{field}` form reading the period off the node
 * itself (the cadence then lives on the node, not in the pack). An
 * absent or unparsable node value means no recurrence — the date stands.
 */
export function recurMsFor(
  recur: NonNullable<Pack["fields"][string]["drives"]>["recur"] | undefined,
  node: Record<string, unknown>,
): number | undefined {
  if (recur === undefined) return undefined;
  if (typeof recur === "string") return parseDuration(recur);
  const v = node[recur.field];
  if (typeof v !== "string" || !v.trim()) return undefined;
  try {
    return parseDuration(v.trim());
  } catch {
    return undefined;
  }
}

/** Every active date-driven flag hit on `node` at `nowMs`, before per-flag deduplication. */
function dateFlagHits(pack: Pack, node: Record<string, unknown>, nowMs: number): DateFlagHit[] {
  const out: DateFlagHit[] = [];
  for (const [name, spec] of fieldsOf(pack)) {
    const d = spec.drives!;
    const recurMs = recurMsFor(d.recur, node);
    const add = (t: number) => {
      for (const hit of hitsAt(t, d.flags, nowMs, recurMs)) out.push({ ...hit, field: name });
    };

    if (spec.kind === "date") {
      const t = dateMs(node[name]);
      if (t !== undefined) add(t);
    } else {
      const list = node[name];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (typeof entry !== "object" || entry === null) continue;
        const t = dateMs((entry as Record<string, unknown>)[d.member!]);
        if (t !== undefined) add(t);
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
export function dateFlags(pack: Pack, node: Record<string, unknown>, nowMs: number): string[] {
  return [...new Set(dateFlagHits(pack, node, nowMs).map((h) => h.flag))];
}

/**
 * The armed attention flags on one node, one entry per flag. Repeated
 * hits of the same flag (several dated entries in one array field, or the
 * same flag declared on two fields) keep the earliest date. The result is
 * ordered by that date, then by flag name, so surfaces are stable.
 */
export function attentionFlags(pack: Pack, node: Record<string, unknown>, nowMs: number): DateAttention[] {
  const best = new Map<string, DateFlagHit>();
  for (const hit of dateFlagHits(pack, node, nowMs)) {
    if (!hit.attention) continue;
    const cur = best.get(hit.flag);
    if (!cur || hit.dateMs < cur.dateMs) best.set(hit.flag, hit);
  }
  return [...best.values()]
    .sort((a, b) => a.dateMs - b.dateMs || a.flag.localeCompare(b.flag))
    .map((h) => ({ flag: h.flag, field: h.field, date: new Date(h.dateMs).toISOString() }));
}

/**
 * TE-0460: the trigger times of one flag on `node` at `nowMs` — for each
 * active occurrence of `flag`, the moment it armed: the window start for
 * an approach flag (offset < 0), the occurrence itself for a deadline
 * flag (offset = 0), or the occurrence plus the offset for a post flag.
 * Under `recur` only the latest occurrence is active, so a clock jump
 * over several periods yields one trigger — never one per missed period.
 */
export function dateFlagTriggers(pack: Pack, node: Record<string, unknown>, nowMs: number, flag: string): number[] {
  const out: number[] = [];
  for (const [name, spec] of fieldsOf(pack)) {
    const d = spec.drives!;
    if (!(flag in d.flags)) continue;
    const offMs = parseOffset(offsetOf(d.flags[flag]));
    const recurMs = recurMsFor(d.recur, node);
    const dates: number[] = [];
    if (spec.kind === "date") {
      const t = dateMs(node[name]);
      if (t !== undefined) dates.push(t);
    } else {
      const list = node[name];
      if (Array.isArray(list)) {
        for (const entry of list) {
          if (typeof entry !== "object" || entry === null) continue;
          const t = dateMs((entry as Record<string, unknown>)[d.member!]);
          if (t !== undefined) dates.push(t);
        }
      }
    }
    for (const t of dates) {
      if (offMs < 0) {
        const next = nextDate(t, nowMs, recurMs);
        if (nowMs >= next + offMs && nowMs < next) out.push(next + offMs);
      } else {
        const eff = effectiveDate(t, nowMs, recurMs);
        if (eff === undefined) continue;
        if (offMs === 0) out.push(eff);
        else if (nowMs >= eff + offMs && (!recurMs || nowMs < eff + recurMs)) out.push(eff + offMs);
      }
    }
  }
  return out.sort((a, b) => a - b);
}

/**
 * TE-0460: the date fields driving `flag` and their recur periods, for a
 * node that must skip missed occurrences without spawning (a paused
 * schedule). The daemon moves the stored date forward in whole periods —
 * the cadence phase is preserved, the flag stands down until the next
 * fresh occurrence. Returns the field names and, for `{field}` recur,
 * the values needed; a field without recur cannot normalize (it never
 * re-arms) and is left out.
 */
export function drivingDateFields(pack: Pack, flag: string): string[] {
  return fieldsOf(pack)
    .filter(([, spec]) => flag in (spec.drives?.flags ?? {}) && spec.drives!.recur !== undefined && spec.kind === "date")
    .map(([name]) => name);
}
