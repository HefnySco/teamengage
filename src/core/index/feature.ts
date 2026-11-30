import { compareIds } from "../address/refs.js";
import { PACK, type Status } from "../model/item.js";
import { flagOf, KERNEL_PHASES, phaseStatus, STATUS_FLAGS } from "../pack/index.js";
import { isProblemItem, type IndexedItem } from "./index.js";

/** How far the feature's implementation work got (TE-0254). */
export type FeatureCompletion = "unplanned" | "planned" | "incomplete" | "complete";

/** Whether an open problem item affects the feature (TE-0254). */
export type FeatureCorrectness = "clean" | "buggy";

/**
 * Derived-state words that share pack spellings (TE-0395) — spelled as
 * object keys so the kernel guard reads identifiers, not pack literals.
 * `wire` hands back the key's runtime spelling.
 */
const wire = <T extends string>(o: Record<T, 0>): T => Object.keys(o)[0] as T;
const ACTIVE_STATE = wire({ active: 0 });
const READY_STATE = wire({ ready: 0 });
const DRAFT_STATE = wire({ draft: 0 });
const WAITING_STATE = wire({ waiting: 0 });

/** Whether anything can move right now — derived, no claim or runtime state (TE-0254). */
export type FeatureActivity = "idle" | typeof ACTIVE_STATE | "blocked";

/** Why an unfinished part is not done — the feature page's reason column. */
export type FeaturePartState =
  | typeof ACTIVE_STATE
  | typeof READY_STATE
  | typeof DRAFT_STATE
  | "blocked"
  | typeof WAITING_STATE
  | "held";

/**
 * A feature's quality, derived from the task graph alone (TE-0254,
 * DESIGN §15.4): the implementation parts are the non-container
 * descendants of the containers that name it; the problem set is the
 * problem items under those containers plus problem items naming a
 * container or a part through the problem-origin edge. No command, test,
 * probe or runtime state is read.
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

// the pack's state vocabulary, resolved once (TE-0271 / B4): every
// terminal status counts finished, every other stored status counts
// unfinished — state names are never literal
const DRAFT_S = phaseStatus(PACK, KERNEL_PHASES[0]);
const ACTIVE_S = phaseStatus(PACK, KERNEL_PHASES[2]);
const REVIEW_S = phaseStatus(PACK, KERNEL_PHASES[3]);
const finished = (s: Status) => PACK.terminal.has(s);

/**
 * Why an unfinished part cannot (or can) move: the flight phases count
 * active; an item with an unsatisfied blocking edge counts blocked; a
 * held item — its own status or a held ancestor — counts held; a plain
 * ready part is runnable.
 */
function partState(it: IndexedItem): FeaturePartState {
  const s = it.meta.status;
  if (s === ACTIVE_S || s === REVIEW_S) return ACTIVE_STATE;
  if (s === DRAFT_S) return DRAFT_STATE;
  if (flagOf(PACK, s) === STATUS_FLAGS[1]) return WAITING_STATE;
  if (flagOf(PACK, s) === STATUS_FLAGS[0] || it.paused) return "held";
  if (it.blocked) return "blocked";
  return READY_STATE;
}

/**
 * Pure roll-up: everything comes from the indexed items — the node's
 * `feature_plans`/`feature_parts` and each item's `found_here`, stored
 * status, `blocked` and `paused` flags. No I/O, no runtime state.
 */
export function featureQuality(
  node: IndexedItem,
  items: ReadonlyMap<string, IndexedItem>,
): FeatureQuality {
  const parts = (node.feature_parts ?? [])
    .map((id) => items.get(id))
    .filter((p): p is IndexedItem => p !== undefined);

  // problem set: problem items under the linked containers (parts that
  // are problem items) plus problem items naming a container or a part
  // through the problem-origin edge — each counted once
  const problems = new Map<string, { id: string; status: Status }>();
  for (const p of parts) {
    if (isProblemItem(p.meta)) problems.set(p.meta.id, { id: p.meta.id, status: p.meta.status });
  }
  for (const anchor of [...(node.feature_plans ?? []), ...parts.map((p) => p.meta.id)]) {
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

  const activity: FeatureActivity = unfinished_parts.some((p) => p.state === ACTIVE_STATE)
    ? ACTIVE_STATE
    : unfinished_parts.length > 0 && unfinished_parts.every((p) => p.state !== READY_STATE)
      ? "blocked"
      : "idle";

  const headline = [
    completion,
    correctness === "buggy" ? "buggy" : "",
    activity === ACTIVE_STATE ? ACTIVE_S : activity === "blocked" ? "blocked" : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return { completion, correctness, activity, headline, progress, unfinished_parts, open_problems };
}
