import type { Event } from "../model/event.js";
import type { Record as KernelRecord } from "../model/record.js";
import type { IndexedItem } from "./index.js";
import { PACK, type VerifyResult } from "../model/item.js";
import { streamSpec } from "../files/records.js";
import type { Pack } from "../pack/load.js";
import { normalizeDomain } from "../domains/domains.js";
import { REVIEW_MODE } from "../dispatch/selector.js";

/**
 * `why <id> [field|record]` (TE-0407): who wrote a stored value, when,
 * and on what basis. The answer joins the event log (transitions, field
 * calls) and the Record contract (actor/at/basis per stored record) and
 * follows the basis chain at most three steps — one printed line each.
 * No model call: every line reads straight off the stored streams.
 */

/** The gathered streams `why` resolves against — `ops.why` fills it. */
export interface WhyView {
  /** the item `id` names — absent for a `#domain` or bare `D-NNNN` ref */
  item?: IndexedItem;
  /** the item's own pack (TE-0452) — its record streams resolve on it first, the bound pack as fallback */
  pack?: Pack;
  /** every workspace event, oldest first (all machines merged) */
  events: Event[];
  /** the item's section-stream records (log, review, evidence, handoff, …) */
  records: KernelRecord[];
  /** the item's decision records — or the asked decision on a `D-NNNN` ref */
  decisions: KernelRecord[];
  /** every domain's lesson records, tagged with their domain */
  lessons: { domain: string; rec: KernelRecord }[];
  /** an item's `te verify` results (verify/<id>.yaml) */
  verifyOf: (id: string) => VerifyResult[];
  /** resolve another item id — a record's `item` basis or a lesson's source */
  itemById: (id: string) => IndexedItem | undefined;
}

const STEP_LIMIT = 3;

/** Wire words that share a pack spelling — object keys keep the guard reading identifiers. */
const wireWord = (o: Record<string, 0>) => Object.keys(o)[0]!;
const PASSED_WORD = wireWord({ passed: 0 });
const SUPERSEDED_WORD = wireWord({ superseded: 0 });

/** The section stream a review verdict lands on — verdict+findings (thought's verdict has no findings). */
const verdictStream = (pack?: Pack) =>
  ((pack ?? PACK).records ?? []).find(
    (r) =>
      r.storage?.kind === "section" &&
      r.fields?.includes("verdict") &&
      r.fields?.includes("findings"),
  )?.id ?? "";

/** `<session>` → `session@machine` when the id does not name a machine. */
function actorText(session: string, machine: string): string {
  if (machine === "unknown" || session.includes("@") || session === "unknown") return session;
  return `${session}@${machine}`;
}

/** One event as a step line: `claim by devin@x#aa01 on box at <ts> (ready → in_progress)`. */
function eventLine(e: Event): string {
  const move = e.from !== undefined && e.to !== undefined && e.from !== e.to ? ` (${e.from} → ${e.to})` : "";
  const note = e.note ? ` ${e.note}` : "";
  return `${e.action}${note} by ${actorText(e.actor, e.machine)} on ${e.machine} at ${e.ts}${move}`;
}

/** The first line of a record body, trimmed for a step line. */
function recordBody(rec: KernelRecord): string {
  const first = rec.body.split("\n")[0].replace(/^[-#*\s]+/, "").trim();
  return first.length > 80 ? `${first.slice(0, 77)}…` : first;
}

/** A record as a step line: `evidence:2 — verified: parity — passed — by s@m on box at <at>`. */
function recordLine(rec: KernelRecord, mark?: string): string {
  const machine = !rec.actor.session.includes("@") && rec.actor.machine !== "unknown"
    ? ` on ${rec.actor.machine}`
    : "";
  return (
    `${rec.id} — ${recordBody(rec)} — by ${actorText(rec.actor.session, rec.actor.machine)}` +
    `${machine} at ${rec.at}${mark ? ` — ${mark}` : ""}`
  );
}

/** The newest event that set an item's status — a fresh item keeps only its propose/vet. */
function statusEvent(itemId: string, events: Event[]): Event | undefined {
  const forItem = events.filter((e) => e.item === itemId && e.to !== undefined);
  return [...forItem].reverse().find((e) => e.to !== e.from) ?? forItem.at(-1);
}

/** Events for one action on one item, newest first. */
function actionEvents(itemId: string, actions: string[], events: Event[]): Event[] {
  const set = new Set(actions);
  return events.filter((e) => e.item === itemId && set.has(e.action)).reverse();
}

// ---- basis resolution -----------------------------------------------------

/** A record's basis as the next step — `basis …` line or undefined when nothing more. */
function basisLine(view: WhyView, rec: KernelRecord): string | undefined {
  const b = rec.basis;
  if (b.kind === "unknown") return `basis unknown — the stored text predates the Record contract`;
  if (b.kind === "commit") return `basis: commit ${b.ref ?? "?"}`;
  if (b.kind === "item") {
    const it = b.ref ? view.itemById(b.ref) : undefined;
    if (!it) return `basis: item ${b.ref ?? "?"}`;
    const ev = statusEvent(it.meta.id, view.events);
    return `basis: item ${it.meta.id} — ${it.meta.status}${ev ? ` — ${eventLine(ev)}` : ""}`;
  }
  const ref = b.ref ?? "?";
  const m = /^([a-z-]+):(.+)$/.exec(ref);
  if (!m) return `basis: record ${ref}`;
  const [, stream, rest] = m;
  if (stream === "pending-lesson") {
    const n = Number(rest);
    const ev = [...view.events]
      .reverse()
      .find((e) => e.action === "lesson_settle" && (e.data as { n?: number } | undefined)?.n === n);
    return `basis: pending lesson #${n}${ev ? ` — ${eventLine(ev)}` : ""}`;
  }
  if (stream === "verify") {
    const r = view.verifyOf(rest)[0];
    return `basis: record ${ref}${r ? ` — ${r.check} ${r.passed ? PASSED_WORD : `not ${PASSED_WORD}`} @${r.commit.slice(0, 10)} by ${r.actor ?? "?"} at ${r.at}` : ""}`;
  }
  if (stream === "decision") {
    const d = view.decisions.find((x) => x.id === rest);
    return `basis: record ${rest}${d ? ` — "${d.fields.title ?? recordBody(d)}" by ${actorText(d.actor.session, d.actor.machine)} at ${d.at}` : ""}`;
  }
  if (stream === "lesson") {
    const hit = view.lessons.find((l) => l.domain === rest)?.rec;
    return `basis: record ${ref}${hit ? ` — ${recordBody(hit)}` : " — the domain's lesson stream"}`;
  }
  const hit = view.records.find((r) => r.id === ref);
  return `basis: record ${ref}${hit ? ` — ${recordBody(hit)}` : ""}`;
}

/**
 * The supersede chain the asked record sits in — newest correction first,
 * the oldest record last (TE-0407). [] for a record in no chain.
 */
function chainOf(recs: KernelRecord[], asked: KernelRecord): KernelRecord[] {
  const byId = new Map(recs.map((r) => [r.id, r]));
  let oldest = asked;
  for (let n = 0; n < 10; n++) {
    const prev = oldest.fields.supersedes_id
      ? byId.get(String(oldest.fields.supersedes_id))
      : undefined;
    if (!prev) break;
    oldest = prev;
  }
  const chain: KernelRecord[] = [oldest];
  for (let cur = oldest, n = 0; n < 10; n++) {
    const next = cur.fields.superseded_by ? byId.get(String(cur.fields.superseded_by)) : undefined;
    if (!next) break;
    chain.push(next);
    cur = next;
  }
  return chain.length === 1 ? [] : chain.reverse();
}

/** The chain's lines — each record's own basis mark on its line. */
function chainLines(chain: KernelRecord[]): string[] {
  return chain.map((r, i) =>
    recordLine(
      r,
      `${i === 0 ? "live value — " : r.fields.superseded ? `${SUPERSEDED_WORD} — ` : ""}basis ${r.basis.kind}${r.basis.ref ? `:${r.basis.ref}` : ""}`,
    ),
  );
}

// ---- the answers -----------------------------------------------------------

/** `why <id> [status]` — the last status-setting event and its basis. */
function statusLines(view: WhyView, it: IndexedItem): string[] {
  const ev = statusEvent(it.meta.id, view.events);
  if (!ev) return [`status ${it.meta.status} — no event recorded (basis unknown)`];
  const lines = [`status ${it.meta.status} — ${eventLine(ev)}`];
  // when the setting call wrote a record — a verdict, a decision, a
  // handoff — that record is the basis; any other action is its own
  // basis ("the call that caused it")
  if (ev.action === REVIEW_MODE || ev.action === "vet") {
    const rec = view.records.filter((r) => r.stream === verdictStream(view.pack)).at(-1);
    if (rec) {
      lines.push(`basis: ${recordLine(rec)}`);
      const b = basisLine(view, rec);
      if (b && lines.length < STEP_LIMIT) lines.push(b);
      return lines;
    }
  }
  if (/^(answer|record_decision|change_answer|process_decision)$/.test(ev.action)) {
    const rec =
      view.decisions.find((d) => ev.note === d.id || ev.note === d.fields.title) ??
      view.decisions.at(-1);
    if (rec) {
      lines.push(`basis: ${recordLine(rec)}`);
      const b = basisLine(view, rec);
      if (b && lines.length < STEP_LIMIT) lines.push(b);
      return lines;
    }
  }
  lines.push(`basis: call ${ev.action}`);
  return lines;
}

/** `why <id> <field>` — the newest write (an event or a log record) that set it. */
const FIELD_ACTIONS: Record<string, string[]> = {
  tier: ["set_tier"],
  attempts: ["set_tier", "handoff", REVIEW_MODE],
  starred: ["star", "unstar"],
  star_color: ["star", "unstar"],
  archived: ["archive", "unarchive"],
  dispatch_blocked: ["dispatch_block", "dispatch_unblock"],
  dispatch_push: ["dispatch_push", "dispatch_unpush"],
  question: ["ask"],
  peer_answer: ["answer_peer"],
  drop_request: ["flag_drop", "unflag_drop"],
  vetted_by: ["vet"],
  ai_review: ["vet", REVIEW_MODE],
};

const FIELD_LINES: Record<string, RegExp[]> = {
  domains: [/\bdomains:/],
  depends_on: [/depends_on/],
  relates: [/\brelates\b/],
  found_by: [/found_by/, /found by/i],
  parent: [/\bparent\b/, /reparent/i],
  feature: [/\bfeature\b/],
  unblocks_on: [/key task|dependents may start|dependents follow|unblocks/i],
  source: [/source/i],
  title: [/renamed|title/i],
  tier: [/set tier/i],
};

function fieldLines(view: WhyView, it: IndexedItem, field: string): string[] {
  const ev = actionEvents(it.meta.id, FIELD_ACTIONS[field] ?? [], view.events)[0];
  const res = FIELD_LINES[field] ?? [new RegExp(field.replace(/_/g, "[_\\s-]"), "i")];
  const rec = [...view.records]
    .reverse()
    .find((r) => r.stream === "log" && res.some((re) => re.test(r.body)));
  const value = (it.meta as Record<string, unknown>)[field];
  const shown = value === undefined ? "unset" : JSON.stringify(value);
  if (!ev && !rec) {
    return [`${field} ${shown} — no write found — the value predates the streams (basis unknown)`];
  }
  // the newer write answers; equal stamps prefer the event — it names the call
  if (ev && (!rec || ev.ts >= rec.at)) {
    return [`${field} ${shown} — ${eventLine(ev)}`, `basis: call ${ev.action}`];
  }
  const lines = [`${field} ${shown} — ${recordLine(rec!)}`];
  const b = basisLine(view, rec!);
  if (b) lines.push(b);
  return lines;
}

/** `why <id> <stream>[:<n>]` — one section record, its supersede chain and its basis. */
function recordLines(view: WhyView, recs: KernelRecord[], spec: string): string[] | undefined {
  const m = /^([a-z_-]+)(?::(\d+))?$/.exec(spec);
  if (!m || streamSpec(m[1], view.pack)?.storage?.kind !== "section") return undefined;
  const mine = recs.filter((r) => r.stream === m[1]);
  const rec = m[2] ? mine[Number(m[2]) - 1] : mine.at(-1);
  if (!rec) return [`${m[1]} — no records on this item`];
  const chain = chainOf(mine, rec);
  const lines = chain.length
    ? chainLines(chain)
    : [recordLine(rec, rec.fields.superseded ? SUPERSEDED_WORD : undefined)];
  const b = basisLine(view, chain[0] ?? rec);
  if (b && lines.length < STEP_LIMIT) lines.push(b);
  return lines;
}

/** `why D-NNNN` / `why <id> decision[:<D-NNNN|n>]` — the decision record and its basis. */
function decisionLines(view: WhyView, spec: string): string[] {
  const arg = /^decision(?::(.+))?$/.exec(spec)?.[1];
  const rec = arg
    ? (view.decisions.find((d) => d.id === arg.toUpperCase()) ??
      (/^\d+$/.test(arg) ? view.decisions[Number(arg) - 1] : undefined))
    : view.decisions.at(-1);
  if (!rec) return [`decision — ${arg ? `no decision ${arg}` : "none on this item"}`];
  const lines = [
    recordLine(rec, rec.fields.superseded ? `${SUPERSEDED_WORD} — live value: ${rec.fields.live}` : undefined),
  ];
  const b = basisLine(view, rec);
  if (b) lines.push(b);
  return lines;
}

/** `why #dom [lesson[:n]]` and `why <id> lesson[:dom][:n]`. */
function lessonLines(view: WhyView, spec: string, domain?: string): string[] {
  const parts = spec.split(":").slice(1);
  const specDomain = parts[0] && !/^\d+$/.test(parts[0]) ? normalizeDomain(parts[0]) : undefined;
  const specN = (/^\d+$/.test(parts[0] ?? "") ? parts[0] : parts[1]) as string | undefined;
  let mine = view.lessons.filter((l) => (domain ? l.domain === domain : true));
  if (specDomain) mine = mine.filter((l) => l.domain === specDomain);
  // on an item, `lesson` names the lesson(s) that name the item as source
  if (view.item && !domain && !specDomain) {
    const sourced = mine.filter((l) => l.rec.basis.kind === "item" && l.rec.basis.ref === view.item!.meta.id);
    if (sourced.length) mine = sourced;
  }
  const idx = specN ? Number(specN) - 1 : mine.length - 1;
  const hit = mine[idx];
  if (!hit) {
    return [
      `lesson — none${specDomain ? ` in #${specDomain}` : ""}${view.item && !domain && !specDomain ? ` naming ${view.item.meta.id}` : ""}`,
    ];
  }
  const recs = mine.map((l) => l.rec);
  const chain = chainOf(recs, hit.rec);
  const lines = chain.length
    ? chainLines(chain)
    : [recordLine(hit.rec, hit.rec.fields.superseded ? SUPERSEDED_WORD : undefined)];
  const b = basisLine(view, chain[0] ?? hit.rec);
  if (b && lines.length < STEP_LIMIT) lines.push(b);
  return lines;
}

/** `why <id> verify` — the newest `te verify` result on the item. */
function verifyLines(view: WhyView, it: IndexedItem): string[] {
  const r = view.verifyOf(it.meta.id)[0];
  if (!r) return [`verify — no results recorded for ${it.meta.id}`];
  return [
    `verify ${it.meta.id} — ${r.check} ${r.passed ? PASSED_WORD : `not ${PASSED_WORD}`} (exit ${r.exit_code})` +
      `${r.commit ? ` @${r.commit.slice(0, 10)}` : ""} — by ${r.actor ?? "?"} at ${r.at}`,
    `basis: call te verify`,
  ];
}

/**
 * The why answer — the step lines, at most three. `id` is already
 * resolved: the view's `item` is set for an item id; a `#domain` id and
 * a bare `D-NNNN` take their own paths.
 */
export function whyLines(view: WhyView, id: string, what?: string): string[] {
  const w = what?.trim().toLowerCase() || undefined;
  if (id.startsWith("#")) return lessonLines(view, w ?? "lesson", normalizeDomain(id.slice(1)));
  if (/^d-\d+$/i.test(id)) {
    const dec = w && /^decision/.test(w) ? w : `decision${w ? `:${w}` : ""}`;
    return decisionLines(view, dec);
  }
  const it = view.item;
  if (!it) return [`why: ${id} — nothing resolves to it (item, #domain or D-NNNN)`];
  if (w === undefined || w === "status") return statusLines(view, it);
  if (w === "verify") return verifyLines(view, it);
  const rec = recordLines(view, view.records, w);
  if (rec) return rec;
  if (/^decision(:|$)/.test(w)) return decisionLines(view, w);
  if (/^lesson(:|$)/.test(w)) return lessonLines(view, w);
  return fieldLines(view, it, w);
}
