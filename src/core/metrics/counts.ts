import type { Event } from "../model/event.js";
import { PACK } from "../model/item.js";
import { phaseOf } from "../pack/load.js";
import { KERNEL_PHASES } from "../pack/schema.js";
import { agentName, REVIEW_ACTION } from "./metrics.js";

/**
 * TE-0595: the metrics page's counts panel. The endpoint ships per-item
 * event timestamps — the page windows them in the browser's local day and
 * applies the inbox search grammar itself, so nothing here buckets by
 * time. Per item: `processed` stamps every agent claim/submit/review (a
 * bounce counts as a review send-back), `done` stamps every transition
 * into a done-phase status, `submitted` stamps every submit (the
 * in-review row needs the submit times, not the whole processed set).
 */

/** The actions that mark an item as handled — claimed, submitted or reviewed. */
const PROCESSED_ACTIONS = new Set(["claim", "submit", REVIEW_ACTION, "bounce"]);

/** Statuses on the done phase — "moved to a done status" reads `to` off the event. */
const DONE_STATUSES = new Set(
  PACK.statuses.filter((s) => phaseOf(PACK, s.id) === KERNEL_PHASES[4]).map((s) => s.id),
);

export interface ItemCountEvents {
  processed: string[];
  done: string[];
  submitted: string[];
}

export function deriveCounts(events: Event[]): Map<string, ItemCountEvents> {
  const per = new Map<string, ItemCountEvents>();
  const item = (id: string): ItemCountEvents => {
    let c = per.get(id);
    if (!c) {
      c = { processed: [], done: [], submitted: [] };
      per.set(id, c);
    }
    return c;
  };
  for (const e of events) {
    if (!e.item || !e.ts) continue;
    const c = item(e.item);
    if (PROCESSED_ACTIONS.has(e.action) && agentName(e.actor) !== undefined) {
      c.processed.push(e.ts);
    }
    if (e.action === "submit") c.submitted.push(e.ts);
    if (e.to && DONE_STATUSES.has(e.to)) c.done.push(e.ts);
  }
  return per;
}
