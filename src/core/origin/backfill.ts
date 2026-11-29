import type { ItemMeta } from "../model/item.js";
import { metaRefs } from "../model/refs.js";
import { isProblemItem, DEP_EDGE, ORIGIN_EDGE } from "../index/index.js";

/** One problem item whose old origin link sits in the blocking field. */
export interface BackfillRow {
  id: string;
  status: string;
  title: string;
  /** ids that move to the problem-origin field */
  move: string[];
  /** ids that stay in the blocking field */
  keep: string[];
}

export interface BackfillPlan {
  /** problem items with blocking refs and no origin ref */
  candidates: BackfillRow[];
  /** problem items with neither blocking nor origin refs: the human sets these */
  unlinked: { id: string; status: string; title: string }[];
}

type Meta = Pick<ItemMeta, "id" | "status" | "title" | "type" | "domains">;

/**
 * Pure rule. `keep` lists ids that stay in the blocking relation's field
 * (real ordering); every other blocking ref of a candidate moves to the
 * problem-origin relation's field.
 */
export function planOriginBackfill(items: Meta[], keep: string[] = []): BackfillPlan {
  const keepSet = new Set(keep.map((k) => k.toUpperCase()));
  const plan: BackfillPlan = { candidates: [], unlinked: [] };
  for (const m of items) {
    const meta = m as ItemMeta;
    if (!isProblemItem(meta)) continue;
    const deps = metaRefs(meta, DEP_EDGE.field);
    if (metaRefs(meta, ORIGIN_EDGE.field).length) continue;
    if (!deps.length) {
      plan.unlinked.push({ id: m.id, status: m.status, title: m.title });
      continue;
    }
    plan.candidates.push({
      id: m.id,
      status: m.status,
      title: m.title,
      move: deps.filter((d) => !keepSet.has(d.toUpperCase())),
      keep: deps.filter((d) => keepSet.has(d.toUpperCase())),
    });
  }
  return plan;
}
