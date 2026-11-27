import { compareIds } from "../address/refs.js";
import type { Status } from "../model/item.js";
import { isProblemItem, type IndexedItem } from "./index.js";

/** How far the feature's implementation work got (TE-0254). */
export type FeatureCompletion = "unplanned" | "planned" | "incomplete" | "complete";

/** Whether an open problem item affects the feature (TE-0254). */
export type FeatureCorrectness = "clean" | "buggy";

/** Whether anything can move right now — derived, no claim or runtime state (TE-0254). */
export type FeatureActivity = "idle" | "active" | "blocked";

/** Why an unfinished part is not done — the feature page's reason column. */
export type FeaturePartState = "active" | "ready" | "draft" | "blocked" | "waiting" | "held";

/**
 * A feature's quality, derived from the task graph alone (TE-0254,
 * DESIGN §15.4): the implementation parts are the non-epic descendants
 * of the epics that name the feature; the problem set is the problem
 * items under those epics plus problem items naming an epic or a part
 * in `found_by`. No command, test, probe or runtime state is read.
 */
export interface FeatureQuality {
  completion: FeatureCompletion;
  correctness: FeatureCorrectness;
  activity: FeatureActivity;
  /** one line for the feature page: state words joined by " · " */
  headline: string;
  progress: { done: number; total: number };
  unfinished_parts: { id: string; title: string; status: Status; state: FeaturePartState }[];
  open_problems: { id: string; title: string; status: Status }[];
}

/** done and dropped count finished; every other stored status counts unfinished. */
const finished = (s: Status) => s === "done" || s === "dropped";

/**
 * Why an unfinished part cannot (or can) move: in_progress and in_review
 * count active; a dep-blocked item counts blocked; a held item — its own
 * status or a held ancestor — counts held; a plain ready part is runnable.
 */
function partState(it: IndexedItem): FeaturePartState {
  const s = it.meta.status;
  if (s === "in_progress" || s === "in_review") return "active";
  if (s === "draft") return "draft";
  if (s === "waiting") return "waiting";
  if (s === "hold" || it.paused) return "held";
  if (it.blocked) return "blocked";
  return "ready";
}

/**
 * Pure roll-up: everything comes from the indexed items — the feature's
 * `feature_plans`/`feature_parts` and each item's `found_here`, stored
 * status, `blocked` and `paused` flags. No I/O, no runtime state.
 */
export function featureQuality(
  feature: IndexedItem,
  items: ReadonlyMap<string, IndexedItem>,
): FeatureQuality {
  const parts = (feature.feature_parts ?? [])
    .map((id) => items.get(id))
    .filter((p): p is IndexedItem => p !== undefined);

  // problem set: problem items under the linked epics (parts that are
  // problem items) plus problem items naming an epic or a part in
  // found_by — each counted once
  const problems = new Map<string, { id: string; status: Status }>();
  for (const p of parts) {
    if (isProblemItem(p.meta)) problems.set(p.meta.id, { id: p.meta.id, status: p.meta.status });
  }
  for (const anchor of [...(feature.feature_plans ?? []), ...parts.map((p) => p.meta.id)]) {
    for (const f of items.get(anchor)?.found_here ?? []) {
      problems.set(f.id, { id: f.id, status: items.get(f.id)?.meta.status ?? f.status });
    }
  }
  const open_problems = [...problems.values()]
    .filter((p) => !finished(p.status))
    .map((p) => ({ id: p.id, title: items.get(p.id)?.meta.title ?? p.id, status: p.status }))
    .sort((a, b) => compareIds(a.id, b.id));

  const unfinished_parts = parts
    .filter((p) => !finished(p.meta.status))
    .map((p) => ({ id: p.meta.id, title: p.meta.title, status: p.meta.status, state: partState(p) }))
    .sort((a, b) => compareIds(a.id, b.id));

  const progress = { done: parts.length - unfinished_parts.length, total: parts.length };

  const completion: FeatureCompletion =
    progress.total === 0
      ? "unplanned"
      : progress.done === 0
        ? "planned"
        : unfinished_parts.length === 0
          ? "complete"
          : "incomplete";

  const correctness: FeatureCorrectness = open_problems.length > 0 ? "buggy" : "clean";

  const activity: FeatureActivity = unfinished_parts.some((p) => p.state === "active")
    ? "active"
    : unfinished_parts.length > 0 && unfinished_parts.every((p) => p.state !== "ready")
      ? "blocked"
      : "idle";

  const headline = [
    completion,
    correctness === "buggy" ? "buggy" : "",
    activity === "active" ? "in_progress" : activity === "blocked" ? "blocked" : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return { completion, correctness, activity, headline, progress, unfinished_parts, open_problems };
}
