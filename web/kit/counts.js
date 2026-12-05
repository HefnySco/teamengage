// TE-0595 — the metrics page's counts panel. The daemon ships per-item
// event timestamps (/api/metrics/counts); this module windows them in the
// browser's local day and applies the inbox search grammar (matchItem)
// so the counts recompute for the items a query selects. Pure like the
// rest of the kit — node tests drive it with a fixture event set.
import * as pack from "../pack.js";
import { matchItem } from "./search.js";

const DAY_MS = 864e5;
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

/**
 * The panel's columns, in order: today (since local midnight), since
 * yesterday (since yesterday's local midnight), this week (7 days), this
 * month (30 days) and all time. `since` is epoch ms; null = no floor.
 */
export const countWindows = (now = new Date()) => {
  const today = startOfDay(now);
  return [
    { key: "today", label: "today", since: today },
    { key: "since_yesterday", label: "since yesterday", since: today - DAY_MS },
    { key: "week", label: "7 days", since: now.getTime() - 7 * DAY_MS },
    { key: "month", label: "30 days", since: now.getTime() - 30 * DAY_MS },
    { key: "all", label: "all", since: null },
  ];
};

const latest = (tsList, since) => {
  let best;
  for (const ts of tsList) {
    const t = Date.parse(ts);
    if (Number.isNaN(t)) continue;
    if (since !== null && t < since) continue;
    if (best === undefined || t > best) best = t;
  }
  return best;
};

/**
 * The panel's rows for one query. `counts` is the endpoint's
 * {id: {processed, done, submitted}} map (ISO ts arrays), `items` the
 * shared item list the search matches against (useItems("all") — archived
 * items keep their events). Returns {windows, rows}; each cell carries
 * the {id, ts} pairs behind the number — ts is the item's latest stamp
 * inside that window — for the drill list. The in-review row counts
 * items submitted inside the window that sit on the review phase now;
 * `now` is the plain count in review now.
 */
export const countPanel = (counts, items, query, now = new Date()) => {
  const list = items ?? [];
  const byId = new Map(list.map((i) => [i.id, i]));
  // the review phase by name — a pack may order its phases differently
  const phases = pack.primaryPack()?.phases ?? [];
  const reviewPhase = phases.includes("in_review") ? "in_review" : undefined;
  const q = query ?? "";
  const hit = (id) => matchItem(byId.get(id) ?? { id }, q, { byId });
  const entries = Object.entries(counts ?? {});
  const windows = countWindows(now);
  const column = (tsOf, keep) =>
    windows.map((w) => {
      const cell = [];
      for (const [id, c] of entries) {
        if (!hit(id) || (keep && !keep(id))) continue;
        const ts = latest(tsOf(c), w.since);
        if (ts !== undefined) cell.push({ id, ts: new Date(ts).toISOString() });
      }
      cell.sort((a, b) => a.id.localeCompare(b.id));
      return { key: w.key, label: w.label, items: cell };
    });
  const inReview = (id) => {
    const s = byId.get(id)?.status;
    return s !== undefined && reviewPhase !== undefined && pack.phaseOf(s) === reviewPhase;
  };
  const itemHit = (i) =>
    reviewPhase !== undefined &&
    pack.phaseOf(i.status) === reviewPhase &&
    matchItem(i, q, { byId });
  return {
    windows,
    rows: [
      { key: "processed", label: "processed", cells: column((c) => c.processed ?? []) },
      { key: "done", label: "done", cells: column((c) => c.done ?? []) },
      {
        key: "in_review",
        label: "in review",
        now: list.filter(itemHit).length,
        cells: column((c) => c.submitted ?? [], inReview),
      },
    ],
  };
};
