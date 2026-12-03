// Pure logic for the advice page (TE-0365) — DOM-free like item-actions.js
// so vitest can exercise it without a browser. The page draws the groups
// GET /api/advice returns — the same groups `te advise` prints — and fires
// one POST /api/batch per group for the checked lines.
import { matchQuery } from "./page-tools.js";

/**
 * The advice actions the page knows, in the order `te advise` shows them.
 * `label` is the human word for the group (approve_plan → "approve",
 * unflag_drop → "keep"); `op` is the POST /api/batch op that applies the
 * group, or null when no batch action exists for it.
 */
const GROUP_ORDER = ["accept", "approve_plan", "drop", "answer", "unflag_drop", "lessons"];
const GROUP_LABEL = { approve_plan: "approve", unflag_drop: "keep", lessons: "lessons" };
const GROUP_OP = {
  accept: "accept",
  approve_plan: "approve",
  drop: "drop",
  answer: "answer",
  reject: "reject",
  archive: "archive",
};

/**
 * TE-0427: the lessons group gets one batch button per action — accept
 * writes the candidate to lessons/<domain>.md, merge folds it into the
 * named existing line (the record's option), drop rejects it. Each button
 * applies to the checked lines.
 */
export const LESSON_OPS = [
  { op: "lesson_accept", label: "accept" },
  { op: "lesson_merge", label: "merge" },
  { op: "lesson_drop", label: "drop" },
];

/** A lesson record's advised action → the batch op that applies it. */
const LESSON_ROW_OP = { accept: "lesson_accept", merge: "lesson_merge", drop: "lesson_drop" };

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
      // the lessons group carries one button per action instead of a single op
      ops: action === "lessons" ? LESSON_OPS : undefined,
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
 * The page search (TE-0451): a record shows when the query hits its id
 * (item id, or lesson:<n> for a pending-lesson record), its text — plain
 * for an item recommendation, text for a lesson candidate — or its reason.
 */
export const adviceRecHit = (rec, q) =>
  matchQuery(`${rec?.n !== undefined ? `lesson:${rec.n}` : (rec?.item ?? "")} ${rec?.plain ?? rec?.text ?? ""} ${rec?.reason ?? ""}`, q);

/**
 * The records one batch op acts on: the checked lines — and inside the
 * lessons group only the lines whose advised action the op names, so the
 * 'accept' button never sends a line advised merge or drop. `checked(rec)`
 * decides a line; the button counts these records.
 */
export const batchRecs = (group, checked, op = group.op) =>
  group.records.filter(
    (r) => checked(r) && (group.action !== "lessons" || LESSON_ROW_OP[r.action] === op),
  );

/**
 * The POST /api/batch body for one group's apply: `{op, ids}` for the
 * id-only ops; `{op: "answer", pairs: [{id, option}]}` for answer — the
 * record's option becomes the answer text. TE-0427: a lessons button
 * passes its op — lesson_merge sends pairs whose option names the target
 * lesson line (a merge-advised record without a target goes with "" and
 * the server skips it with a reason).
 */
export const batchBody = (group, checked, op = group.op) =>
  op === "answer" || op === "lesson_merge"
    ? {
        op,
        pairs: batchRecs(group, checked, op).map((r) => ({ id: r.item, option: r.option ?? "" })),
      }
    : { op, ids: batchRecs(group, checked, op).map((r) => r.item) };

/**
 * TE-0463: one row's apply — the button at the right end of an advised row
 * acts on that row alone, no need to open the item. Returns the POST
 * `{path, body}` for the row, or null when the row's action has no apply
 * (an unknown group with no batch op, an answer row with no option).
 *
 * Item rows fire the same POST /api/batch the group apply fires, narrowed
 * to the one row — the server keeps its staleness pin and names a skip in
 * the reply. Answer rows carry the advised option as the answer text.
 * Lesson rows map the row's own action (accept/merge/drop) onto the lesson
 * op; merge carries the row's option as the target line. unflag_drop has
 * no batch op — its row posts the item's own unflag endpoint, the same
 * call the item page's keep button fires.
 */
export const rowApply = (group, rec) => {
  if (!rec?.item) return null;
  if (group.action === "lessons") {
    const op = LESSON_ROW_OP[rec.action];
    if (!op) return null;
    return {
      path: "/api/batch",
      body:
        op === "lesson_merge"
          ? { op, pairs: [{ id: rec.item, option: rec.option ?? "" }] }
          : { op, ids: [rec.item] },
    };
  }
  if (group.action === "unflag_drop") {
    return { path: `/api/items/${rec.item}/unflag`, body: {} };
  }
  // a row accept is the human's one deliberate decision on that item — fire
  // the item endpoint, the same call the item page's accept button makes.
  // The batch op keeps its auto-accept gates (ok review, needs_human, model
  // rule) for the bulk apply, where one click acts on many rows blind.
  if (group.action === "accept") {
    return { path: `/api/items/${rec.item}/accept`, body: {} };
  }
  if (!group.op) return null;
  if (group.op === "answer" && !rec.option) return null;
  return {
    path: "/api/batch",
    body:
      group.op === "answer"
        ? { op: "answer", pairs: [{ id: rec.item, option: rec.option }] }
        : { op: group.op, ids: [rec.item] },
  };
};

/** The row button's word — a lesson row names its own action, every other row the group's label. */
export const rowLabel = (group, rec) => (group.action === "lessons" ? rec?.action : group.label);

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
