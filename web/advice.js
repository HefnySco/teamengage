// Pure logic for the advice page (TE-0365) — DOM-free like item-actions.js
// so vitest can exercise it without a browser. The page draws the groups
// GET /api/advice returns — the same groups `te advise` prints — and fires
// one POST /api/batch per group for the checked lines.

/**
 * The advice actions the page knows, in the order `te advise` shows them.
 * `label` is the human word for the group (approve_plan → "approve",
 * unflag_drop → "keep"); `op` is the POST /api/batch op that applies the
 * group, or null when no batch action exists for it.
 */
const GROUP_ORDER = ["accept", "approve_plan", "drop", "answer", "unflag_drop"];
const GROUP_LABEL = { approve_plan: "approve", unflag_drop: "keep" };
const GROUP_OP = {
  accept: "accept",
  approve_plan: "approve",
  drop: "drop",
  answer: "answer",
  reject: "reject",
  archive: "archive",
};

/**
 * The groups GET /api/advice returns, ordered like `te advise`: known
 * actions first in GROUP_ORDER, then any other advised action by name.
 * Each group is {action, label, op, records} — records keep the API's
 * order (sorted by item id server-side).
 */
export const adviceGroups = (api) =>
  Object.entries(api ?? {})
    .map(([action, records]) => ({
      action,
      label: GROUP_LABEL[action] ?? action,
      op: GROUP_OP[action] ?? null,
      records: records ?? [],
    }))
    .filter((g) => g.records.length > 0)
    .sort((a, b) => {
      const ai = GROUP_ORDER.indexOf(a.action);
      const bi = GROUP_ORDER.indexOf(b.action);
      if (ai !== -1 || bi !== -1) {
        return (ai === -1 ? GROUP_ORDER.length : ai) - (bi === -1 ? GROUP_ORDER.length : bi);
      }
      return a.action.localeCompare(b.action);
    });

/** A line starts checked only when its risk is low — medium and high stay off. */
export const defaultChecked = (rec) => rec?.risk === "low";

/**
 * The POST /api/batch body for one group's apply: `{op, ids}` for the
 * id-only ops; `{op: "answer", pairs: [{id, option}]}` for answer — the
 * record's option becomes the answer text. `checked(rec)` decides a line.
 */
export const batchBody = (group, checked) =>
  group.op === "answer"
    ? {
        op: "answer",
        pairs: group.records.filter(checked).map((r) => ({ id: r.item, option: r.option ?? "" })),
      }
    : { op: group.op, ids: group.records.filter(checked).map((r) => r.item) };

/** The newest record's write time — the page's "last advice run" line. */
export const lastRunAt = (api) => {
  let last;
  for (const records of Object.values(api ?? {})) {
    for (const r of records ?? []) {
      if (r?.at && (last === undefined || r.at > last)) last = r.at;
    }
  }
  return last;
};

/** Advice older than a day is stale enough to hint a fresh `te advise --run`. */
export const ADVICE_STALE_MS = 24 * 60 * 60 * 1000;
export const staleRun = (lastIso, now = Date.now()) =>
  lastIso !== undefined && now - Date.parse(lastIso) > ADVICE_STALE_MS;
