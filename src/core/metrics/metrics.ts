import type { Event } from "../model/event.js";
import { PACK } from "../model/item.js";
import {
  protocolTokens,
  type ProtocolToolUsage,
  type SessionProtocolUsage,
} from "./protocol.js";

/** The pack action that records a review verdict — the peer_reviewer gate's action. */
export const REVIEW_ACTION = PACK.transitions.find((t) => t.by === "peer_reviewer")?.action ?? "";

/**
 * Derived metrics from the merged event log (GL-0317). Nothing is stored —
 * every call replays the events in ts order. Per item: claim→submit and
 * submit→accept durations, review rounds (one per submit), bounces and
 * handoffs. `rollUp` then aggregates a set of item stats — the callers use it
 * for per-agent, per-tier, per-domain and per-plan views.
 */

/** Agent name from a session actor (`devin-desktop@mhefnyDT#1419` → `devin-desktop`). */
export function agentName(actor: string): string | undefined {
  if (!actor || actor === "human" || actor === "daemon") return undefined;
  const name = actor.split("@")[0];
  return name || undefined;
}

/** tiny glob: `*` → any run, `?` → one char; anchored, case already folded. */
function globRe(pattern: string): RegExp {
  return new RegExp(
    "^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$",
  );
}

/**
 * Agent kind for a session name (GL-0364). `agent_kinds` in workspace.yaml
 * maps kind → glob patterns; the first matching pattern (config order)
 * wins, compared in lowercase — `Forge` and `forge` are one kind. With no
 * match the kind is the text before the first `-`/`_`, so `devin-sl0005`
 * and `devin-fix-de0040` both roll up to `devin`.
 */
export function agentKind(name: string, kinds?: Record<string, string[]>): string {
  const lower = name.toLowerCase();
  for (const [kind, patterns] of Object.entries(kinds ?? {})) {
    if (patterns.some((p) => globRe(p.toLowerCase()).test(lower))) return kind;
  }
  const cut = lower.search(/[-_]/);
  return cut > 0 ? lower.slice(0, cut) : lower;
}

/**
 * Model id for a session name — `agent_models` in workspace.yaml maps
 * model → globs on the agent name, same rules as agent_kinds (lowercase,
 * first match wins). Fallback for events with no declared model —
 * everything from before GL-0360 and sessions that never declare one.
 * No match → undefined, the caller keeps "unknown".
 */
export function agentModel(name: string, models?: Record<string, string[]>): string | undefined {
  const lower = name.toLowerCase();
  for (const [model, patterns] of Object.entries(models ?? {})) {
    if (patterns.some((p) => globRe(p.toLowerCase()).test(lower))) return model;
  }
  return undefined;
}

/** Declared model on the event, else the actor-name fallback, else "unknown". */
function eventModel(e: Event, models?: Record<string, string[]>): string {
  const declared = e.data?.model as string | undefined;
  if (declared) return declared;
  const name = agentName(e.actor);
  return (name && agentModel(name, models)) || "unknown";
}

export interface ItemMetrics {
  id: string;
  claims: number;
  /** submit events — each submit is one review round */
  review_rounds: number;
  bounces: number;
  handoffs: number;
  rejects: number;
  /** accept + complete events (terminal → done) */
  done: number;
  /** ms from the claim that opened each working round to its submit */
  claim_to_submit_ms: number[];
  /** ms from each submit to the accept/complete that closed the review */
  submit_to_accept_ms: number[];
  /** ms from the last claim before each terminal accept */
  claim_to_accept_ms: number[];
  /** agent name of the most recent submit — the item's work is credited to it */
  worker?: string;
  /** GL-0365: every model that produced a submit (a submit with none counts as "unknown") */
  models: Set<string>;
  /** reported run cost summed over submits (GL-0318) */
  tokens_in: number;
  tokens_out: number;
  usd: number;
}

export function deriveMetrics(events: Event[], agentModels?: Record<string, string[]>): Map<string, ItemMetrics> {
  const per = new Map<string, ItemMetrics>();
  const lastClaimTs = new Map<string, number>();
  const lastSubmitTs = new Map<string, number>();
  const ms = (ts: string) => Date.parse(ts);
  const item = (id: string): ItemMetrics => {
    let m = per.get(id);
    if (!m) {
      m = {
        id,
        claims: 0,
        review_rounds: 0,
        bounces: 0,
        handoffs: 0,
        rejects: 0,
        done: 0,
        claim_to_submit_ms: [],
        submit_to_accept_ms: [],
        claim_to_accept_ms: [],
        models: new Set<string>(),
        tokens_in: 0,
        tokens_out: 0,
        usd: 0,
      };
      per.set(id, m);
    }
    return m;
  };
  for (const e of events) {
    if (!e.item || !e.ts) continue;
    const m = item(e.item);
    switch (e.action) {
      case "claim":
        m.claims++;
        lastClaimTs.set(e.item, ms(e.ts));
        break;
      case "submit": {
        m.review_rounds++;
        const c = lastClaimTs.get(e.item);
        if (c !== undefined) m.claim_to_submit_ms.push(ms(e.ts) - c);
        lastSubmitTs.set(e.item, ms(e.ts));
        const w = agentName(e.actor);
        if (w) m.worker = w;
        m.models.add(eventModel(e, agentModels));
        const cost = e.data?.cost as { tokens_in?: number; tokens_out?: number; usd?: number } | undefined;
        if (cost) {
          if (typeof cost.tokens_in === "number") m.tokens_in += cost.tokens_in;
          if (typeof cost.tokens_out === "number") m.tokens_out += cost.tokens_out;
          if (typeof cost.usd === "number") m.usd += cost.usd;
        }
        break;
      }
      case "accept":
      case "complete": {
        m.done++;
        const s = lastSubmitTs.get(e.item);
        if (s !== undefined) m.submit_to_accept_ms.push(ms(e.ts) - s);
        const c = lastClaimTs.get(e.item);
        if (c !== undefined) m.claim_to_accept_ms.push(ms(e.ts) - c);
        break;
      }
      case "bounce":
        m.bounces++;
        break;
      case REVIEW_ACTION:
        // TE-0175: an issues verdict is the send-back now — it counts as a bounce
        if ((e.note ?? "").startsWith("issues")) m.bounces++;
        break;
      case "handoff":
        m.handoffs++;
        break;
      case "reject":
        m.rejects++;
        break;
    }
  }
  return per;
}

/**
 * TE-0198: submits that came after a failed attempt (issues verdict,
 * bounce or handoff) — the "hard tasks" — and how many of them the same
 * session followed with a `lesson` or `repo_context` event. Shown as
 * `lessons after hard tasks: X of Y` in `te metrics`.
 */
export function deriveLessonNudges(events: Event[]): { hard_submits: number; lessons_left: number } {
  const attempts = new Map<string, number>();
  const learnedAt = new Map<string, number>();
  const hard: { actor: string; ts: number }[] = [];
  for (const e of events) {
    if (!e.ts) continue;
    switch (e.action) {
      case REVIEW_ACTION:
        if (e.item && (e.note ?? "").startsWith("issues")) {
          attempts.set(e.item, (attempts.get(e.item) ?? 0) + 1);
        }
        break;
      case "bounce":
      case "handoff":
        if (e.item) attempts.set(e.item, (attempts.get(e.item) ?? 0) + 1);
        break;
      case "submit":
        if (e.item && (attempts.get(e.item) ?? 0) > 0) {
          hard.push({ actor: e.actor, ts: Date.parse(e.ts) });
        }
        break;
      case "lesson":
      case "repo_context": {
        const t = Date.parse(e.ts);
        if (t > (learnedAt.get(e.actor) ?? 0)) learnedAt.set(e.actor, t);
        break;
      }
    }
  }
  const lessons_left = hard.filter((s) => (learnedAt.get(s.actor) ?? 0) >= s.ts).length;
  return { hard_submits: hard.length, lessons_left };
}

export function median(ns: number[]): number | undefined {
  if (!ns.length) return undefined;
  const s = [...ns].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export interface Rollup {
  items: number;
  done: number;
  claims: number;
  review_rounds: number;
  bounces: number;
  handoffs: number;
  rejects: number;
  /** bounces / review_rounds, 0..1 — undefined when nothing was submitted */
  bounce_rate?: number;
  median_claim_to_submit_ms?: number;
  median_submit_to_accept_ms?: number;
  median_claim_to_accept_ms?: number;
  /** reported run cost summed over the items' submits (GL-0318) */
  tokens_in: number;
  tokens_out: number;
  usd: number;
}

/** Aggregate a set of per-item stats into one row. */
export function rollUp(stats: ItemMetrics[]): Rollup {
  const flat = (key: "claim_to_submit_ms" | "submit_to_accept_ms" | "claim_to_accept_ms") =>
    stats.flatMap((m) => m[key]);
  const sums = stats.reduce(
    (a, m) => ({
      items: a.items + 1,
      done: a.done + m.done,
      claims: a.claims + m.claims,
      review_rounds: a.review_rounds + m.review_rounds,
      bounces: a.bounces + m.bounces,
      handoffs: a.handoffs + m.handoffs,
      rejects: a.rejects + m.rejects,
      tokens_in: a.tokens_in + m.tokens_in,
      tokens_out: a.tokens_out + m.tokens_out,
      usd: a.usd + m.usd,
    }),
    {
      items: 0,
      done: 0,
      claims: 0,
      review_rounds: 0,
      bounces: 0,
      handoffs: 0,
      rejects: 0,
      tokens_in: 0,
      tokens_out: 0,
      usd: 0,
    },
  );
  return {
    ...sums,
    bounce_rate: sums.review_rounds ? sums.bounces / sums.review_rounds : undefined,
    median_claim_to_submit_ms: median(flat("claim_to_submit_ms")),
    median_submit_to_accept_ms: median(flat("submit_to_accept_ms")),
    median_claim_to_accept_ms: median(flat("claim_to_accept_ms")),
  };
}

/* --- Protocol cost (TE-0358) ---------------------------------------------
 * Flush points (submit, review, handoff, bye) stamp the session's protocol
 * meter onto an event's `data.protocol` — calls, characters in and out per
 * tool, and the tools/list size. deriveProtocol replays those events into
 * per-item detail and per-role / per-agent-kind roll-ups. */

/** One item's metered protocol cost — the union of every flush it saw. */
export interface ItemProtocol {
  id: string;
  calls: number;
  /** chars_in + chars_out + tools_list_chars — the protocol's text bill */
  chars: number;
  /** chars / 4 — the approximate token cost */
  tokens: number;
  tools: Record<string, ProtocolToolUsage>;
  /** distinct sessions that flushed onto this item */
  sessions: string[];
}

/** One roll-up row — a role or an agent kind. */
export interface ProtocolRow {
  key: string;
  /** calls each item in the bucket cost — the web UI's per-item list */
  items: { id: string; calls: number }[];
  calls: number;
  chars: number;
  tokens: number;
  /** the three most expensive tools by characters */
  top_tools: { tool: string; calls: number; chars: number }[];
}

export interface ProtocolMetrics {
  /** per-item detail — `te metrics --protocol <ID>` reads this */
  items: Map<string, ItemProtocol>;
  totals: Omit<ProtocolRow, "key">;
  roles: ProtocolRow[];
  kinds: ProtocolRow[];
}

/** Internal accumulator — one bucket's running meter. */
interface ProtocolBucket {
  calls: number;
  chars: number;
  perTool: Map<string, ProtocolToolUsage>;
  itemCalls: Map<string, number>;
}

const protocolBucket = (): ProtocolBucket => ({
  calls: 0,
  chars: 0,
  perTool: new Map(),
  itemCalls: new Map(),
});

function addUsage(
  b: ProtocolBucket,
  u: SessionProtocolUsage,
  item: string | undefined,
  sessions?: Set<string>,
): void {
  const chars = u.chars_in + u.chars_out + (u.tools_list_chars ?? 0);
  b.calls += u.calls;
  b.chars += chars;
  if (item) b.itemCalls.set(item, (b.itemCalls.get(item) ?? 0) + u.calls);
  sessions?.add(u.agent);
  for (const [tool, t] of Object.entries(u.tools)) {
    const cur = b.perTool.get(tool) ?? { calls: 0, chars_in: 0, chars_out: 0 };
    cur.calls += t.calls;
    cur.chars_in += t.chars_in;
    cur.chars_out += t.chars_out;
    b.perTool.set(tool, cur);
  }
}

function topTools(perTool: Map<string, ProtocolToolUsage>): ProtocolRow["top_tools"] {
  return [...perTool.entries()]
    .map(([tool, u]) => ({ tool, calls: u.calls, chars: u.chars_in + u.chars_out }))
    .sort((a, b) => b.chars - a.chars || a.tool.localeCompare(b.tool))
    .slice(0, 3);
}

function protocolRow(key: string, b: ProtocolBucket): ProtocolRow {
  return {
    key,
    items: [...b.itemCalls.entries()]
      .map(([id, calls]) => ({ id, calls }))
      .sort((a, b) => b.calls - a.calls || a.id.localeCompare(b.id)),
    calls: b.calls,
    chars: b.chars,
    tokens: protocolTokens(b.chars),
    top_tools: topTools(b.perTool),
  };
}

/**
 * Protocol cost per item and per session grouping (TE-0358). Any event may
 * carry `data.protocol` — submit/review/handoff carry it on their own
 * event, bye writes a `protocol` action event; a bye with no held item is
 * itemless and counts only into the role/kind rows. Roles with no declared
 * role land in "unset"; kinds roll the session agent through `agentKinds`.
 */
export function deriveProtocol(
  events: Event[],
  agentKinds?: Record<string, string[]>,
): ProtocolMetrics {
  const items = new Map<string, ItemProtocol>();
  const itemTools = new Map<string, Map<string, ProtocolToolUsage>>();
  const itemSessions = new Map<string, Set<string>>();
  const roleBuckets = new Map<string, ProtocolBucket>();
  const kindBuckets = new Map<string, ProtocolBucket>();
  const total = protocolBucket();

  const mergeItemTool = (id: string, tool: string, u: ProtocolToolUsage) => {
    let m = itemTools.get(id);
    if (!m) {
      m = new Map();
      itemTools.set(id, m);
    }
    const cur = m.get(tool) ?? { calls: 0, chars_in: 0, chars_out: 0 };
    cur.calls += u.calls;
    cur.chars_in += u.chars_in;
    cur.chars_out += u.chars_out;
    m.set(tool, cur);
  };

  for (const e of events) {
    const u = e.data?.protocol as SessionProtocolUsage | undefined;
    if (!u || typeof u.calls !== "number") continue;
    addUsage(total, u, e.item);
    const role = u.role ?? "unset";
    let rb = roleBuckets.get(role);
    if (!rb) {
      rb = protocolBucket();
      roleBuckets.set(role, rb);
    }
    addUsage(rb, u, e.item);
    const kind = agentKind(u.agent, agentKinds);
    let kb = kindBuckets.get(kind);
    if (!kb) {
      kb = protocolBucket();
      kindBuckets.set(kind, kb);
    }
    addUsage(kb, u, e.item);
    if (e.item) {
      const it =
        items.get(e.item) ??
        (() => {
          const created: ItemProtocol = {
            id: e.item!,
            calls: 0,
            chars: 0,
            tokens: 0,
            tools: {},
            sessions: [],
          };
          items.set(e.item!, created);
          itemSessions.set(e.item!, new Set());
          return created;
        })();
      const chars = u.chars_in + u.chars_out + (u.tools_list_chars ?? 0);
      it.calls += u.calls;
      it.chars += chars;
      itemSessions.get(e.item)!.add(u.agent);
      for (const [tool, t] of Object.entries(u.tools)) mergeItemTool(e.item, tool, t);
    }
  }
  for (const it of items.values()) {
    it.tokens = protocolTokens(it.chars);
    it.tools = Object.fromEntries(itemTools.get(it.id) ?? []);
    it.sessions = [...(itemSessions.get(it.id) ?? [])].sort();
  }
  const sortRows = (m: Map<string, ProtocolBucket>): ProtocolRow[] =>
    [...m.entries()]
      .map(([key, b]) => protocolRow(key, b))
      .sort((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
  const totalsRow = protocolRow("totals", total);
  return {
    items,
    totals: {
      items: totalsRow.items,
      calls: totalsRow.calls,
      chars: totalsRow.chars,
      tokens: totalsRow.tokens,
      top_tools: totalsRow.top_tools,
    },
    roles: sortRows(roleBuckets),
    kinds: sortRows(kindBuckets),
  };
}

/** One verdict event behind a reviewer count — the drill-down lists these. */
export interface ReviewRef {
  item: string;
  /** the verdict's ts — for wrong_ok the reject that caught it */
  ts: string;
  /** session that wrote the verdict */
  actor?: string;
}

export interface ReviewerRow {
  model: string;
  ok: number;
  issues: number;
  /** ok verdicts the human later rejected — the wrong calls (GL-0365) */
  wrong_ok: number;
  /** the item ids behind each count — the UI's drill-down lists */
  ok_items: string[];
  issues_items: string[];
  wrong_ok_items: string[];
  /** the verdict events behind each count — one row per verdict, items repeat */
  ok_events: ReviewRef[];
  issues_events: ReviewRef[];
  wrong_ok_events: ReviewRef[];
}

/**
 * Per-reviewer-model verdict counts (GL-0365). `review` events carry the
 * verdict in the note ("ok", "issues", optionally ": note"); a `bounce`
 * counts as an issues verdict. An `ok` verdict the human later rejects —
 * before any resubmit — is a wrong ok. Events with no declared model fall
 * back to `agent_models` on the actor name, then land in "unknown".
 */
export function deriveReviewers(events: Event[], agentModels?: Record<string, string[]>): ReviewerRow[] {
  const rows = new Map<
    string,
    {
      ok: number;
      issues: number;
      wrong_ok: number;
      ok_items: Set<string>;
      issues_items: Set<string>;
      wrong_ok_items: Set<string>;
      ok_events: ReviewRef[];
      issues_events: ReviewRef[];
      wrong_ok_events: ReviewRef[];
    }
  >();
  const lastReview = new Map<string, { ok: boolean; model: string; actor?: string }>();
  const row = (model: string) => {
    let r = rows.get(model);
    if (!r) {
      r = {
        ok: 0,
        issues: 0,
        wrong_ok: 0,
        ok_items: new Set<string>(),
        issues_items: new Set<string>(),
        wrong_ok_items: new Set<string>(),
        ok_events: [],
        issues_events: [],
        wrong_ok_events: [],
      };
      rows.set(model, r);
    }
    return r;
  };
  for (const e of events) {
    if (!e.item || !e.ts) continue;
    const model = eventModel(e, agentModels);
    switch (e.action) {
      case REVIEW_ACTION: {
        const ok = (e.note ?? "").split(":")[0].trim() === "ok";
        lastReview.set(e.item, { ok, model, actor: e.actor });
        const r = row(model);
        const ref = { item: e.item, ts: e.ts, actor: e.actor };
        if (ok) {
          r.ok++;
          r.ok_items.add(e.item);
          r.ok_events.push(ref);
        } else {
          r.issues++;
          r.issues_items.add(e.item);
          r.issues_events.push(ref);
        }
        break;
      }
      case "bounce": {
        lastReview.set(e.item, { ok: false, model, actor: e.actor });
        const r = row(model);
        r.issues++;
        r.issues_items.add(e.item);
        r.issues_events.push({ item: e.item, ts: e.ts, actor: e.actor });
        break;
      }
      case "submit":
        lastReview.delete(e.item);
        break;
      case "reject": {
        const lr = lastReview.get(e.item);
        if (lr?.ok && e.actor === "human") {
          const r = row(lr.model);
          r.wrong_ok++;
          r.wrong_ok_items.add(e.item);
          r.wrong_ok_events.push({ item: e.item, ts: e.ts, actor: lr.actor });
        }
        lastReview.delete(e.item);
        break;
      }
      case "accept":
      case "complete":
        lastReview.delete(e.item);
        break;
    }
  }
  return [...rows.entries()]
    .map(([model, r]) => ({
      model,
      ok: r.ok,
      issues: r.issues,
      wrong_ok: r.wrong_ok,
      ok_items: [...r.ok_items].sort(),
      issues_items: [...r.issues_items].sort(),
      wrong_ok_items: [...r.wrong_ok_items].sort(),
      ok_events: r.ok_events,
      issues_events: r.issues_events,
      wrong_ok_events: r.wrong_ok_events,
    }))
    .sort((a, b) => b.ok + b.issues - (a.ok + a.issues) || a.model.localeCompare(b.model));
}

/* --- Advice trust (TE-0368) ------------------------------------------------
 * A human action on an item that held a current advice writes one
 * `advice_outcome` event carrying the whole advice type in data.advice
 * (action, item type, tier, project, risk) plus the outcome — followed when
 * the applied action was the advised one, overridden on any other. The rows
 * below are a pure replay of those events: no stored counter, so a daemon
 * restart changes nothing. An action with no current advice writes nothing
 * and counts as neither.
 */

/** The advice outcome the ops layer stamps onto an `advice_outcome` event. */
export interface AdviceOutcome {
  /** the action the advice recommended */
  action: string;
  /** the action the human actually applied */
  applied: string;
  outcome: "followed" | "overridden";
  risk: string;
  item_type: string;
  tier: string;
  project: string;
}

/** One trust row — a distinct advice type. */
export interface AdviceTrustRow {
  action: string;
  item_type: string;
  tier: string;
  project: string;
  risk: string;
  followed: number;
  overridden: number;
  /** length of the current run of followed outcomes with no override */
  run: number;
}

/** The advice's own outcome record off an event, or undefined. */
export function adviceOutcomeOf(e: Event): AdviceOutcome | undefined {
  if (e.action !== "advice_outcome") return undefined;
  const a = e.data?.advice as AdviceOutcome | undefined;
  return a && typeof a.action === "string" && (a.outcome === "followed" || a.outcome === "overridden")
    ? a
    : undefined;
}

/**
 * Follow counts per advice type — the tuple (action, item type, tier,
 * project, risk). `run` is the current streak: a followed outcome grows it,
 * an overridden one zeroes it. Rows sort by total outcomes, then the tuple.
 */
export function deriveAdviceTrust(events: Event[]): AdviceTrustRow[] {
  const rows = new Map<string, AdviceTrustRow>();
  for (const e of events) {
    const a = adviceOutcomeOf(e);
    if (!a) continue;
    const key = `${a.action}\n${a.item_type ?? ""}\n${a.tier ?? ""}\n${a.project ?? ""}\n${a.risk ?? ""}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        action: a.action,
        item_type: a.item_type ?? "",
        tier: a.tier ?? "",
        project: a.project ?? "",
        risk: a.risk ?? "",
        followed: 0,
        overridden: 0,
        run: 0,
      };
      rows.set(key, row);
    }
    if (a.outcome === "followed") {
      row.followed++;
      row.run++;
    } else {
      row.overridden++;
      row.run = 0;
    }
  }
  return [...rows.values()].sort(
    (a, b) =>
      b.followed + b.overridden - (a.followed + a.overridden) ||
      a.action.localeCompare(b.action) ||
      a.item_type.localeCompare(b.item_type) ||
      a.tier.localeCompare(b.tier) ||
      a.project.localeCompare(b.project) ||
      a.risk.localeCompare(b.risk),
  );
}
