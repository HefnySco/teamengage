/**
 * TE-0699: the reply queue. A pack declares an ordered `reply:` list of
 * kernel rank rules beside `now:`; this module ranks the conversations
 * that wait on the human's answer (`state: needs_reply`) by that order
 * and gives each row a one-line reason. Pure — no store, no clock beyond
 * the `now` option the caller passes.
 *
 * The candidate builder resolves the conversation's `participants`
 * through the pack's resolve relations onto the person cards — a
 * participant's `weight` and `relation` come from the person type — and
 * collects the open items that name the conversation: a `resolve`
 * relation targeting the conversation type (the digest's `source` link)
 * or a `depends_on` entry.
 *
 * `replyNowCandidate` maps one ranked row onto the Now? candidate shape
 * — `reply_by` lands on `due`, so the pack's own `now:` order decides
 * when a reply outranks the items (an overdue reply beats a due-today
 * item the same way an overdue item does).
 */
import { parseToType, type Pack } from "../pack/load.js";
import { keyValues, resolveStrings } from "../model/refs.js";
import type { ReplyRule } from "../pack/schema.js";
import type { NowCandidate } from "./now.js";

export type { ReplyRule } from "../pack/schema.js";

/** The order a pack gets when it declares no `reply:` key (TE-0699). */
export const DEFAULT_REPLY_RULES: readonly ReplyRule[] = [
  "reply_overdue",
  "reply_due_today",
  "person_weight",
  "blocks_my_item",
  "wait_age",
];

/** The state value that marks a conversation as waiting on the human's answer. */
export const NEEDS_REPLY = "needs_reply";

const DAY_MS = 86_400_000;
/** Sort key for "this rule says nothing about the row" — always loses. */
const NONE = Number.MAX_SAFE_INTEGER;

/** The minimal node shape the candidate builder reads — IndexedItem fits it. */
export interface ReplySource {
  id: string;
  title: string;
  status: string;
  /** the node's stored fields (ItemMeta is a Record) */
  meta: Record<string, unknown>;
  /** date-driven flags the index derived off the Clock */
  date_flags?: string[];
  /** the pack the node belongs to */
  pack?: Pack;
}

/** The person-card fields a resolved participant contributes. */
export interface ReplyPerson {
  name?: string;
  relation?: string;
  weight?: number;
}

export interface ReplyCandidate extends ReplySource {
  /** the participants' resolved person cards (unresolved names drop out) */
  persons: ReplyPerson[];
  /** the open items that name this conversation — ids, sorted */
  blocks: string[];
}

export interface ReplyOptions {
  /** the ordered rules — defaults to the pack's `reply:` or DEFAULT_REPLY_RULES */
  rules?: readonly ReplyRule[];
  /** fallback pack when a candidate carries none */
  pack?: Pack;
  /** the Clock reading in epoch ms — defaults to Date.now() */
  now?: number;
}

export interface ReplyRow {
  id: string;
  title: string;
  /** the one-line reason — the matched rule fragments, comma-joined */
  reason: string;
  /** the row's own fields — the caller shows the row's data */
  meta: Record<string, unknown>;
  persons: ReplyPerson[];
  blocks: string[];
  /** the node's date flags and pack — the Now? merge reads them back */
  date_flags?: string[];
  pack?: Pack;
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

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** UTC day bounds — reply dates compare by day, not by clock time. */
function dayStart(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

type ReplyDue = "reply_overdue" | "reply_due_today";

/**
 * The reply-by signal: the pack's date flags win (`overdue`/`due_today`
 * armed by a `drives` block on `reply_by`), then the plain `reply_by`
 * field against today's UTC bounds.
 */
function replyDueState(c: ReplySource, nowMs: number): { kind?: ReplyDue; dueMs?: number } {
  const flags = c.date_flags ?? [];
  const dueMs = msOf(c.meta.reply_by);
  if (flags.includes("overdue")) return { kind: "reply_overdue", dueMs };
  if (flags.includes("due_today")) return { kind: "reply_due_today", dueMs };
  if (dueMs === undefined) return {};
  const start = dayStart(nowMs);
  if (dueMs < start) return { kind: "reply_overdue", dueMs };
  if (dueMs < start + DAY_MS) return { kind: "reply_due_today", dueMs };
  return { dueMs };
}

/** The participant with the highest person weight — the queue's "who". */
function topPerson(c: ReplyCandidate): ReplyPerson | undefined {
  return c.persons.reduce<ReplyPerson | undefined>(
    (top, p) => (top === undefined || (p.weight ?? 0) > (top.weight ?? 0) ? p : top),
    undefined,
  );
}

function signal(rule: ReplyRule, c: ReplyCandidate, nowMs: number): Signal {
  switch (rule) {
    case "reply_overdue": {
      const d = replyDueState(c, nowMs);
      if (d.kind !== "reply_overdue") return NO_SIGNAL;
      const days = d.dueMs !== undefined ? Math.max(1, Math.ceil((nowMs - d.dueMs) / DAY_MS)) : 0;
      return {
        // the earliest reply date is the most overdue — it sorts first
        key: d.dueMs ?? 0,
        fragment: days ? `overdue by ${plural(days, "day")}` : "overdue",
      };
    }
    case "reply_due_today": {
      const d = replyDueState(c, nowMs);
      if (d.kind !== "reply_due_today") return NO_SIGNAL;
      return { key: d.dueMs ?? 0, fragment: "due today" };
    }
    case "person_weight": {
      const top = topPerson(c);
      if (top === undefined || top.weight === undefined) return NO_SIGNAL;
      return {
        // the heaviest person sorts first — negate the weight
        key: -top.weight,
        fragment: text(top.relation) ?? text(top.name),
      };
    }
    case "blocks_my_item":
      return c.blocks.length
        ? { key: 0, fragment: `blocks ${c.blocks.join(", ")}` }
        : NO_SIGNAL;
    case "wait_age": {
      // the longest wait sorts first — the wait reads the node's last
      // update, falling back to its capture date
      const since = msOf(c.meta.updated) ?? msOf(c.meta.created);
      const days = since !== undefined ? Math.max(0, Math.floor((nowMs - since) / DAY_MS)) : 0;
      return {
        key: since ?? NONE,
        fragment: days ? `waiting ${plural(days, "day")}` : undefined,
      };
    }
  }
}

/** True when the row belongs in the queue at all — it needs the human's answer. */
function eligible(c: ReplyCandidate, pack: Pack | undefined): boolean {
  if (text(c.meta.state) !== NEEDS_REPLY) return false;
  if (c.meta.archived === true || text(c.meta.archived_at) !== undefined) return false;
  if (pack !== undefined && pack.terminal.has(c.status)) return false;
  return true;
}

/**
 * Rank the reply candidates by the pack's `reply:` order and answer the
 * whole sorted list — `pickReply` is the first row. Same key-vector
 * scheme as the Now? rank: the first rule that discriminates decides,
 * later rules break ties.
 */
export function rankReplies(items: Iterable<ReplyCandidate>, opts: ReplyOptions = {}): ReplyRow[] {
  const nowMs = opts.now ?? Date.now();
  const rules = opts.rules ?? opts.pack?.reply ?? DEFAULT_REPLY_RULES;
  const ranked: { c: ReplyCandidate; keys: number[]; fragments: string[] }[] = [];
  for (const c of items) {
    const pack = c.pack ?? opts.pack;
    if (!eligible(c, pack)) continue;
    const keys: number[] = [];
    const fragments: string[] = [];
    for (const rule of rules) {
      const s = signal(rule, c, nowMs);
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
    reason: fragments.length ? fragments.join(", ") : "needs a reply",
    meta: c.meta,
    persons: c.persons,
    blocks: c.blocks,
    date_flags: c.date_flags,
    pack: c.pack ?? opts.pack,
  }));
}

/** The queue's first row — or undefined when nothing waits on an answer. */
export function pickReply(items: Iterable<ReplyCandidate>, opts: ReplyOptions = {}): ReplyRow | undefined {
  return rankReplies(items, opts)[0];
}

/**
 * Build the reply candidates off the indexed nodes. A conversation node
 * is a files type whose field set declares `participants` (the same
 * shape `listConversations` reads); a person node is a type the
 * `participants` relation resolves to. An open node "blocks" on a
 * conversation when a declared relation field (the digest's `source`) or
 * its `depends_on` names the conversation's keys.
 */
export function collectReplyCandidates(
  nodes: Iterable<{ source: ReplySource; pack: Pack }>,
): ReplyCandidate[] {
  const all = [...nodes];
  // per pack: the conversation type, the person types it names, and the
  // relation fields that point back at a conversation
  const convTypes = new Map<Pack, string>();
  const personTypes = new Map<Pack, Set<string>>();
  const backRefs = new Map<Pack, string[]>();
  for (const { pack } of all) {
    if (convTypes.has(pack)) continue;
    const conv = pack.types.find(
      (t) => t.files !== undefined && (t.fields ?? []).includes("participants"),
    );
    if (conv === undefined) {
      convTypes.set(pack, "");
      continue;
    }
    convTypes.set(pack, conv.id);
    const persons = new Set<string>();
    const refs: string[] = [];
    for (const rel of pack.relations ?? []) {
      const targets = (rel.to ?? []).map((e) => parseToType(e));
      for (const q of targets) {
        if (q.pack !== undefined && q.pack !== pack.name) continue;
        if (rel.field === "participants") persons.add(q.type);
        else if (q.type === conv.id && rel.resolve !== undefined && rel.field) refs.push(rel.field);
      }
    }
    personTypes.set(pack, persons);
    backRefs.set(pack, refs);
  }
  // person key → its card's reply fields, per pack
  const personsByKey = new Map<Pack, Map<string, ReplyPerson>>();
  for (const { source, pack } of all) {
    const wanted = personTypes.get(pack);
    if (wanted === undefined || !wanted.has(text(source.meta.type) ?? "")) continue;
    let byKey = personsByKey.get(pack);
    if (!byKey) personsByKey.set(pack, (byKey = new Map()));
    const w = source.meta.weight;
    const person: ReplyPerson = {
      name: text(source.meta.name) ?? text(source.meta.title),
      relation: text(source.meta.relation),
      weight: typeof w === "number" && Number.isFinite(w) ? w : undefined,
    };
    for (const key of keyValues(pack, source.meta as never)) {
      if (!byKey.has(key.toLowerCase())) byKey.set(key.toLowerCase(), person);
    }
  }
  const convs = all.filter(
    ({ source, pack }) => text(source.meta.type) === convTypes.get(pack),
  );
  const blocking = all.filter(({ source, pack }) => {
    if (text(source.meta.type) === convTypes.get(pack)) return false;
    if (pack.terminal.has(source.status)) return false;
    if (source.meta.archived === true || text(source.meta.archived_at) !== undefined) return false;
    return true;
  });
  return convs.map(({ source, pack }) => {
    const byKey = personsByKey.get(pack) ?? new Map<string, ReplyPerson>();
    const persons: ReplyPerson[] = [];
    const seen = new Set<ReplyPerson>();
    for (const p of Array.isArray(source.meta.participants) ? source.meta.participants : []) {
      const person = byKey.get(String(p).toLowerCase());
      if (person === undefined || seen.has(person)) continue;
      seen.add(person);
      persons.push(person);
    }
    const keys = new Set(keyValues(pack, source.meta as never).map((k) => k.toLowerCase()));
    const refs = backRefs.get(pack) ?? [];
    const blocks = new Set<string>();
    for (const { source: b } of blocking) {
      const hit =
        refs.some((field) => {
          const rel = (pack.relations ?? []).find((r) => r.field === field);
          return (
            rel !== undefined &&
            resolveStrings(b.meta as never, rel).some((s) => keys.has(s.toLowerCase()))
          );
        }) ||
        (Array.isArray(b.meta.depends_on) &&
          b.meta.depends_on.some((d) => keys.has(String(d).toLowerCase())));
      if (hit) blocks.add(b.meta.id ? String(b.meta.id) : b.id);
    }
    return { ...source, persons, blocks: [...blocks].sort() };
  });
}

/**
 * Map a reply row onto the Now? candidate shape — `reply_by` lands on
 * `due` so the pack's `now:` rules rank it against the items, and the
 * conversation marker plus the queue reason ride along on `meta` for the
 * caller to show. `type` clears so the non-claimable document type does
 * not drop the row out of the pick.
 */
export function replyNowCandidate(row: ReplyRow): NowCandidate {
  return {
    id: row.id,
    title: row.title,
    status: String(row.meta.status ?? ""),
    meta: {
      ...row.meta,
      type: undefined,
      due: row.meta.reply_by,
      reply: true,
      reply_reason: row.reason,
    },
    date_flags: row.date_flags,
    pack: row.pack,
  };
}
