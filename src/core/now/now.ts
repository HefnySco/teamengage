/**
 * TE-0628: the human next-pick. A pack declares an ordered `now:` list of
 * kernel rank rules; this module ranks open items by that order and
 * answers one item plus a one-line reason. Pure — no store, no clock
 * beyond the `now` option the caller passes.
 *
 * An open item is not terminal, not archived, and not waiting on another
 * person: an awaiting-flagged status whose `for` field names someone
 * other than the human drops out of the pick entirely. `for` absent or
 * "me" means the item waits on the human — the `waiting_on_me_oldest`
 * rule's set.
 *
 * `overdue`/`due_today` read the same-named date-driven flags first (the
 * pack's `drives` block arms them), then a plain `due` field as the
 * fallback. `fits_minutes` only has an effect when the caller passes
 * `minutes` — then it filters the pick list to items whose `size` fits
 * (no-size items stay, ranked after the fitting ones). `energy: "low"`
 * promotes items whose `size` is up to 30
 * minutes ahead of every other signal.
 *
 * TE-0648 adds `priority` (a pack enum ranks by the pack's declared
 * order; a number ranks by value; absent falls back to the field's
 * declared default), `start_on` (a filter — an item whose start date is
 * still ahead is not a pick) and `deps_open` (a caller-supplied
 * eligibility flag — an item whose depends_on refs are still open drops
 * out of the pick).
 */
import { flagOf, phaseOf, typeSpec, type Pack } from "../pack/load.js";
import { KERNEL_PHASES, type NowRule } from "../pack/schema.js";
import { parseDuration } from "../model/workspace.js";

/** The order a pack gets when it declares no `now:` key (TE-0628). */
export const DEFAULT_NOW_RULES: readonly NowRule[] = [
  "overdue",
  "due_today",
  "waiting_on_me_oldest",
  "parked_started",
  "age",
];

/** The smallest size the low-energy pick still treats as light work. */
const LOW_ENERGY_MINUTES = 30;

const DAY_MS = 86_400_000;
/** Sort key for "this rule says nothing about the item" — always loses. */
const NONE = Number.MAX_SAFE_INTEGER;

/** The minimal item shape the ranking reads — IndexedItem satisfies it. */
export interface NowCandidate {
  id: string;
  title: string;
  /** the stored status id — looked up in the item's pack */
  status: string;
  /** the item's stored fields (ItemMeta is a Record) */
  meta: Record<string, unknown>;
  /** date-driven flags the index derived off the Clock */
  date_flags?: string[];
  /** TE-0648: the caller's read of the item's depends_on — true drops the
   *  item out of the pick; absent means "not checked" */
  deps_open?: boolean;
  /** the pack the item belongs to — status flags, phases, terminal set */
  pack?: Pack;
}

export interface NowOptions {
  /** the ordered rules — defaults to the pack's `now:` or DEFAULT_NOW_RULES */
  rules?: readonly NowRule[];
  /** fallback pack when a candidate carries none */
  pack?: Pack;
  /** the Clock reading in epoch ms — defaults to Date.now() */
  now?: number;
  /** the minutes the human has — feeds fits_minutes when the rule is listed */
  minutes?: number;
  /** "low" promotes size ≤ 30m items first; anything else has no effect */
  energy?: string;
}

export interface NowPick {
  id: string;
  title: string;
  reason: string;
  /** the candidate's stored fields — the caller shows the pick's own data */
  meta: Record<string, unknown>;
}

interface Signal {
  /** lower sorts first; NONE means the rule does not apply */
  key: number;
  /** the plain-words fragment this rule contributes to the reason */
  fragment?: string;
}

const NO_SIGNAL: Signal = { key: NONE };

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

const msOf = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const s = text(v);
  if (s === undefined) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
};

/** `size` → minutes: a number reads as minutes, a duration string parses. */
function sizeMinutes(meta: Record<string, unknown>): number | undefined {
  const v = meta.size;
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  const s = text(v)?.toLowerCase().replace(/\s+/g, "");
  if (s === undefined || !s) return undefined;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = /^(\d+(?:\.\d+)?)(min|mins|minute|minutes|m|h|d|ms|s)$/.exec(s);
  if (!m) return undefined;
  const unit = /^(min|mins|minute|minutes)$/.test(m[2]) ? "m" : m[2];
  try {
    return parseDuration(`${m[1]}${unit}`) / 60_000;
  } catch {
    return undefined;
  }
}

/** UTC day bounds — due dates compare by day, not by clock time. */
function dayStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

type DueKind = "overdue" | "due_today";

/**
 * The due signal: the pack's date flags win (`overdue`/`due_today` armed
 * by a `drives` block), then a plain `due` field against today's UTC
 * bounds. Returns the kind and the due timestamp when one is known.
 */
function dueState(c: NowCandidate, nowMs: number): { kind?: DueKind; dueMs?: number } {
  const flags = c.date_flags ?? [];
  const dueMs = msOf(c.meta.due);
  if (flags.includes("overdue")) return { kind: "overdue", dueMs };
  if (flags.includes("due_today")) return { kind: "due_today", dueMs };
  if (dueMs === undefined) return {};
  const start = dayStart(nowMs);
  if (dueMs < start) return { kind: "overdue", dueMs };
  if (dueMs < start + DAY_MS) return { kind: "due_today", dueMs };
  return { dueMs };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The awaiting-flag state and who it waits on. `for` names the person
 * the item waits on; absent or "me" means the human — any other name is
 * another person and the item is not the human's pick.
 */
function waitingOn(c: NowCandidate, pack: Pack): { onMe: boolean; other: boolean; sinceMs?: number } {
  if (flagOf(pack, c.status) !== "awaiting") return { onMe: false, other: false };
  const forName = text(c.meta.for);
  if (forName !== undefined && forName.toLowerCase() !== "me") {
    return { onMe: false, other: true };
  }
  const q = c.meta.question as { asked_at?: unknown } | undefined;
  return {
    onMe: true,
    other: false,
    sinceMs: msOf(q?.asked_at) ?? msOf(c.meta.updated) ?? msOf(c.meta.created),
  };
}

/** `started` truthy on a parked or pre-work status — the "parked half done" mark. */
function parkedStarted(c: NowCandidate, pack: Pack): boolean {
  const v = c.meta.started;
  if (v !== true && text(v)?.toLowerCase() !== "true") return false;
  if (flagOf(pack, c.status) === "pauses") return true;
  const phase = phaseOf(pack, c.status);
  return phase === KERNEL_PHASES[0] || phase === KERNEL_PHASES[1];
}

function signal(rule: NowRule, c: NowCandidate, pack: Pack, nowMs: number, minutes?: number): Signal {
  switch (rule) {
    case "priority": {
      const spec = pack.fields["priority"];
      const v = c.meta.priority ?? spec?.default;
      if (typeof v === "number" && Number.isFinite(v)) return { key: v };
      const s = text(v);
      if (s === undefined) return NO_SIGNAL;
      const values = spec?.values ?? [];
      const idx = values.indexOf(s);
      // the pack's enum order ranks; an undeclared word sorts last
      return {
        key: idx === -1 ? values.length : idx,
        fragment: idx === 0 ? `Priority ${s}.` : undefined,
      };
    }
    case "start_on":
      // a filter, not a rank — a future start drops the item before
      // ranking; an arrived or absent start says nothing
      return NO_SIGNAL;
    case "overdue": {
      const d = dueState(c, nowMs);
      if (d.kind !== "overdue") return NO_SIGNAL;
      const days = d.dueMs !== undefined ? Math.max(1, Math.ceil((nowMs - d.dueMs) / DAY_MS)) : 0;
      return {
        // the earliest due date is the most overdue — it sorts first
        key: d.dueMs ?? 0,
        fragment: days ? `Overdue by ${plural(days, "day")}.` : "Overdue.",
      };
    }
    case "due_today": {
      const d = dueState(c, nowMs);
      if (d.kind !== "due_today") return NO_SIGNAL;
      return { key: d.dueMs ?? 0, fragment: "Due today." };
    }
    case "waiting_on_me_oldest": {
      const w = waitingOn(c, pack);
      if (!w.onMe) return NO_SIGNAL;
      const days = w.sinceMs !== undefined ? Math.max(0, Math.floor((nowMs - w.sinceMs) / DAY_MS)) : 0;
      return {
        // the longest wait sorts first — negate the day count
        key: w.sinceMs !== undefined ? -days : 0,
        fragment: days ? `Waiting on you for ${plural(days, "day")}.` : "Waiting on you.",
      };
    }
    case "fits_minutes": {
      if (minutes === undefined) return { key: 0 };
      // oversized items are filtered out before ranking — only no-size
      // items reach this signal, and they sort after the fitting ones
      return { key: sizeMinutes(c.meta) === undefined ? 1 : 0 };
    }
    case "parked_started":
      return parkedStarted(c, pack)
        ? { key: 0, fragment: "Parked half done." }
        : NO_SIGNAL;
    case "age":
      // oldest first; an item with no readable date sorts last
      return { key: msOf(c.meta.created) ?? NONE };
  }
}

/** True when the item is a pick candidate at all — open, workable, not archived, not waiting on another person. */
function eligible(c: NowCandidate, pack: Pack): boolean {
  if (pack.terminal.has(c.status)) return false;
  const type = text(c.meta.type);
  if (type !== undefined && typeSpec(pack, type)?.claimable === false) return false;
  if (c.meta.archived === true || text(c.meta.archived_at) !== undefined) return false;
  if (c.deps_open === true) return false;
  return !waitingOn(c, pack).other;
}

/**
 * Rank the open items by the pack's `now:` order and answer the whole
 * sorted list — `pickNow` is the first row. Each candidate's sort key is
 * the per-rule signal vector in rule order; the first rule that
 * discriminates decides, later rules break ties. `energy: "low"` prepends
 * a small-size key so ≤30-minute items lead.
 */
export function rankNow(items: Iterable<NowCandidate>, opts: NowOptions = {}): NowPick[] {
  const nowMs = opts.now ?? Date.now();
  const rules = opts.rules ?? opts.pack?.now ?? DEFAULT_NOW_RULES;
  const lowEnergy = opts.energy?.toLowerCase() === "low";
  // fits_minutes filters the list when minutes is given: an item whose
  // size is above minutes is never a pick; no-size items stay
  const fitMinutes =
    opts.minutes !== undefined && rules.includes("fits_minutes") ? opts.minutes : undefined;
  // start_on filters the list when the rule is listed: an item whose
  // start date is still ahead is never a pick
  const gateOnStart = rules.includes("start_on");
  const ranked: { c: NowCandidate; keys: number[]; fragments: string[] }[] = [];
  for (const c of items) {
    const pack = c.pack ?? opts.pack;
    if (pack === undefined || !eligible(c, pack)) continue;
    if (gateOnStart) {
      const start = msOf(c.meta.start_on);
      if (start !== undefined && start > nowMs) continue;
    }
    if (fitMinutes !== undefined) {
      const size = sizeMinutes(c.meta);
      if (size !== undefined && size > fitMinutes) continue;
    }
    const keys: number[] = [];
    const fragments: string[] = [];
    if (lowEnergy) {
      const size = sizeMinutes(c.meta);
      keys.push(size !== undefined && size <= LOW_ENERGY_MINUTES ? 0 : 1);
    }
    for (const rule of rules) {
      const s = signal(rule, c, pack, nowMs, opts.minutes);
      keys.push(s.key);
      if (s.fragment !== undefined) fragments.push(s.fragment);
    }
    ranked.push({ c, keys, fragments });
  }
  ranked.sort((a, b) => {
    for (let i = 0; i < a.keys.length; i++) {
      const d = a.keys[i] - b.keys[i];
      if (d !== 0) return d;
    }
    return a.c.id.localeCompare(b.c.id);
  });
  return ranked.map(({ c, fragments }) => ({
    id: c.id,
    title: c.title,
    reason: reasonOf(fragments),
    meta: c.meta,
  }));
}

/** The one-line reason: the matched rule fragments, or the age fallback. */
function reasonOf(fragments: string[]): string {
  const line = fragments.slice(0, 3).join(" ").replace(/\s+/g, " ").trim();
  if (!line) return "Oldest open item.";
  return /[.!?]$/.test(line) ? line : `${line}.`;
}

/** The top pick — `{id, title, reason}` — or undefined on an empty bank. */
export function pickNow(items: Iterable<NowCandidate>, opts: NowOptions = {}): NowPick | undefined {
  return rankNow(items, opts)[0];
}

