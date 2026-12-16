import type { Event } from "../model/event.js";
import type { IndexedItem } from "../index/index.js";
import { isStale } from "../model/claim.js";
import { PACK } from "../model/item.js";
import { KERNEL_PHASES } from "../pack/schema.js";
import { typeSpec, flagOf, phaseStatus, expandTo, standingNode, type Pack } from "../pack/load.js";

/**
 * Daily digest for the human (GL-0320). Reads only the event log and the
 * item index — nothing is stored. The window runs from the last human
 * action (or a --since the caller parsed) to now. Three lists:
 * finished (accepted items grouped by plan), stuck (holds, max_attempts,
 * stale claims, open questions) and waits-for-you (flagged submissions,
 * drafts to approve).
 */

export interface DigestLine {
  id: string;
  title: string;
  /** GL-0345: the human's short lines from ## For the human — the digest shows these, not the walkthrough */
  what?: string;
  how?: string;
  /** why the line is in the list ("stale claim", "draft to approve") */
  why?: string;
}

export interface Digest {
  /** ISO ts the window starts at */
  since: string;
  /** accepted/done items in the window, grouped by top-level plan */
  finished: { plan?: string; items: DigestLine[] }[];
  stuck: DigestLine[];
  waits: DigestLine[];
  /** TE-0594: the steward's decisions inside the window, oldest first */
  steward: StewardDecision[];
  warnings: string[];
}

/** TE-0594: one steward_decision event, flattened for the digest and CLI. */
export interface StewardDecision {
  at: string;
  item?: string;
  title?: string;
  mandate?: string;
  event?: string;
  decision?: string;
  recommendation?: string;
  model?: string;
}

/** Live statuses — everything the pack does not mark terminal. */
const OPEN = new Set(PACK.statusIds.filter((s) => !PACK.terminal.has(s)));

/** The status a peer review sits at — the peer_reviewer gate's target. */
const REVIEW_STATUS = PACK.transitions
  .filter((t) => t.by === "peer_reviewer")
  .flatMap((t) => [...(expandTo(t) ?? [])])[0];

/** The status on the draft phase — drafts wait for the human's approval. */
const DRAFT_STATUS = phaseStatus(PACK, KERNEL_PHASES[0]);

/** ts the digest covers — the last human event, or fallback when none. */
export function digestSince(events: Event[], fallback: string): string {
  let last: string | undefined;
  for (const e of events) if (e.actor === "human" && e.ts > (last ?? "")) last = e.ts;
  return last ?? fallback;
}

export function buildDigest(
  events: Event[],
  items: Map<string, IndexedItem>,
  opts: {
    since?: string;
    staleAfterMs: number;
    maxAttempts: number;
    now?: number;
    /** TE-0817: resolves an item's own pack — a `standing` type's nodes
     *  are never finished work, so every list below skips them */
    packOf?: (it: IndexedItem) => Pack | undefined;
  },
): Digest {
  const now = opts.now ?? Date.now();
  const standing = (it: IndexedItem | undefined): boolean =>
    it !== undefined && standingNode(opts.packOf?.(it), it);
  const since = opts.since ?? digestSince(events, new Date(now - 24 * 3600_000).toISOString());
  const fhLine = (id: string, key: "what" | "how"): string | undefined => {
    const body = items
      .get(id)
      ?.sections?.find((s) => s.heading.toLowerCase() === "for the human")
      ?.body.match(new RegExp(`^- ${key}:\\s*(.+)$`, "m"))?.[1]
      ?.trim();
    return body || undefined;
  };
  const line = (id: string, why?: string): DigestLine => ({
    id,
    title: items.get(id)?.meta.title ?? "",
    what: fhLine(id, "what"),
    how: fhLine(id, "how"),
    ...(why ? { why } : {}),
  });
  const topPlan = (id: string): string | undefined => {
    const seen = new Set([id]);
    let p = items.get(id)?.meta.parent;
    while (p && !seen.has(p)) {
      seen.add(p);
      const a = items.get(p);
      if (!a) return undefined;
      if (typeSpec(PACK, a.meta.type)?.container === true) return p;
      p = a.meta.parent;
    }
    return undefined;
  };

  // finished: one line per item accepted/completed inside the window
  const done = new Map<string, string>(); // id → plan id
  for (const e of events) {
    if (!e.item || e.ts < since) continue;
    if (e.action === "accept" || e.action === "complete") done.set(e.item, topPlan(e.item) ?? "");
  }
  const plans = new Map<string, DigestLine[]>();
  for (const [id, plan] of [...done.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (standing(items.get(id))) continue;
    if (!plans.has(plan)) plans.set(plan, []);
    plans.get(plan)!.push(line(id));
  }
  const finished = [...plans.entries()].map(([plan, list]) => ({
    plan: plan || undefined,
    items: list,
  }));

  const stuck: DigestLine[] = [];
  const waits: DigestLine[] = [];
  for (const it of items.values()) {
    const m = it.meta;
    if (m.archived) continue;
    if (standing(it)) continue;
    if (!OPEN.has(m.status)) continue;
    const why: string[] = [];
    if (flagOf(PACK, m.status) === "pauses") why.push("on hold");
    if ((m.attempts ?? 0) >= opts.maxAttempts) why.push(`at max attempts (${opts.maxAttempts})`);
    if (it.claim && isStale(it.claim, opts.staleAfterMs, now)) why.push("stale claim");
    if (flagOf(PACK, m.status) === "awaiting") why.push("question open");
    if (why.length) stuck.push(line(m.id, why.join(", ")));
    if (m.status === REVIEW_STATUS && (m.ai_review?.needs_human || m.ai_review?.verdict === "issues")) {
      waits.push(line(m.id, m.ai_review.needs_human ? "review ok, needs your call" : "review flagged issues"));
    } else if (m.status === DRAFT_STATUS) {
      waits.push(line(m.id, "draft to approve"));
    }
  }
  stuck.sort((a, b) => a.id.localeCompare(b.id));
  waits.sort((a, b) => a.id.localeCompare(b.id));

  // TE-0594: every steward decision in the window — the mandate id rides
  // along so the human can audit which mandate authorized the act
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v ? v : undefined;
  const steward: StewardDecision[] = [];
  for (const e of events) {
    if (e.action !== "steward_decision" || e.ts < since) continue;
    const d = (e.data ?? {}) as Record<string, unknown>;
    const item = e.item ?? str(d.item);
    steward.push({
      at: e.ts,
      ...(item ? { item } : {}),
      ...(item && items.get(item) ? { title: items.get(item)!.meta.title } : {}),
      ...(str(d.mandate) ? { mandate: str(d.mandate) } : {}),
      ...(str(d.event) ? { event: str(d.event) } : {}),
      ...(str(d.decision) ? { decision: str(d.decision) } : {}),
      ...(str(d.recommendation) ? { recommendation: str(d.recommendation) } : {}),
      ...(str(d.model) ? { model: str(d.model) } : {}),
    });
  }
  steward.sort((a, b) => a.at.localeCompare(b.at));
  return { since, finished, stuck, waits, steward, warnings: [] };
}
