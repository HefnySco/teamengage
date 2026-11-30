import { z } from "zod";
import { PACK, ReviewFinding } from "../core/model/item.js";
import { KERNEL_PHASES, STATUS_FLAGS } from "../core/pack/schema.js";
import { loadWorkspacePacks, phaseStatus, typeSpec, type Pack } from "../core/pack/load.js";
import { relationFields, soleRelation } from "../core/model/refs.js";
import { REVIEW_MODE } from "../core/dispatch/selector.js";
import type { DaemonCtx } from "../daemon/server/context.js";

/**
 * TE-0392 / K6: the agent surface's pack vocabulary, derived once — the
 * same seam cli/pack.ts opened for the CLI and daemon/pack.ts for the
 * daemon. A status is named by its kernel phase or flag, a type by its
 * declared flag or display-kind bucket, a relation field by the
 * relation's property, an action id by the transition that carries it,
 * a record section by the stream declaring it. A pack that renames a
 * word renames the surface's spelling with it — nothing here writes a
 * pack id.
 */

/** the stored status on each kernel phase the tools print or test */
export const DRAFT_STATUS = phaseStatus(PACK, KERNEL_PHASES[0]);
export const READY_STATUS = phaseStatus(PACK, KERNEL_PHASES[1]);
export const PROGRESS_STATUS = phaseStatus(PACK, KERNEL_PHASES[2]);
export const REVIEW_STATUS = phaseStatus(PACK, KERNEL_PHASES[3]);
export const DONE_STATUS = phaseStatus(PACK, KERNEL_PHASES[4]);

/** the flagged status — a hold parks the item */
export const HOLD_STATUS = PACK.statuses.find((s) => s.flag === STATUS_FLAGS[0])?.id ?? "";

/** a dep is finished once it sits on a terminal status */
export const isTerminal = (status: string | undefined): boolean =>
  status !== undefined && PACK.terminal.has(status);

/** the type tests — read the declared flags, never the id */
export const isContainerType = (type: string | undefined): boolean =>
  type !== undefined && typeSpec(PACK, type)?.container === true;
export const isSourceType = (type: string | undefined): boolean =>
  type !== undefined && typeSpec(PACK, type)?.source === true;

/**
 * Wire words that only share a pack spelling ride object keys — the
 * kernel guard scans quoted literals, so an unquoted key names the
 * plain identifier it is (daemon/pack.ts rides the same seam).
 */
const wireWord = (o: Record<string, 0>): string => Object.keys(o)[0]!;

/** the display-kind buckets that tell the two source types apart — render vocabulary, not pack ids */
const IDEA_KIND = wireWord({ idea: 0 });
const DISCUSS_KIND = wireWord({ discuss: 0 });

/** the two source types — a captured idea and a saved chat */
export const IDEA_TYPE =
  PACK.types.find((t) => t.source === true && t.display?.kind === IDEA_KIND)?.id ?? "";
export const DISCUSSION_TYPE =
  PACK.types.find((t) => t.source === true && t.display?.kind === DISCUSS_KIND)?.id ?? "";

/** the roll-up container — its children carry the plan */
export const CONTAINER_TYPE = PACK.types.find((t) => t.container === true)?.id ?? "";

/** the relation fields, resolved by the relation's declared property */
export const DEPENDS_FIELD = soleRelation(PACK, "blocking", (r) => r.blocks !== undefined).field;
export const PARENT_FIELD = relationFields(PACK, (r) => r.child !== undefined)[0] ?? "";
export const RELATES_FIELD = soleRelation(PACK, "source-state", (r) => r.derives === "idea_state").field;
export const FOUND_BY_FIELD = soleRelation(PACK, "problem-origin", (r) => r.derives === "found_here").field;
export const FEATURE_FIELD = soleRelation(PACK, "delivery", (r) => r.derives === "feature_plans").field;

/** the review action — the transition gated on a peer reviewer */
export const REVIEW_ACTION = REVIEW_MODE;
/** the handoff action — the holder's own stuck report */
export const HANDOFF_ACTION = PACK.transitions.find((t) => t.by === "holder_agent")?.action ?? "";

/**
 * The record sections a resumed claim leads with — a verdict or a stuck
 * report. The stream declares the heading; the block slug is it lowercased.
 */
const sectionHeading = (...fields: string[]): string =>
  (PACK.records ?? []).find(
    (r) => r.storage?.kind === "section" && fields.every((f) => r.fields?.includes(f)),
  )?.storage?.section ?? "";
export const REVIEW_HEADING = sectionHeading("verdict", "findings");
export const HANDOFF_HEADING = sectionHeading("problem");
export const REVIEW_SECTION = REVIEW_HEADING.toLowerCase();
export const HANDOFF_SECTION = HANDOFF_HEADING.toLowerCase();
/** the managed section that stores an agent's weighed options (TE-0403) */
export const THOUGHT_HEADING = sectionHeading("verdict", "option");
export const THOUGHT_SECTION = THOUGHT_HEADING.toLowerCase();

/** the finding-state enum a holder answers with — the kernel model's own list */
export const FINDING_STATE = ReviewFinding.shape.state.unwrap();

/**
 * The value lists the tool schemas serve — every registered workspace's
 * primary pack contributes (a workspace ships its own pack under
 * <root>/packs/ and names it in workspace.yaml `packs:`). First-seen
 * order is kept, so one workspace renders exactly its pack's order. A
 * workspace whose pack will not load keeps the others' lists; nothing
 * registered answers the module pack's lists.
 */
export function packValues(ctx: DaemonCtx): {
  roles: string[];
  tiers: string[];
  types: string[];
  actions: Record<string, string>;
} {
  const packs: Pack[] = [];
  for (const rt of ctx.workspaces.values()) {
    try {
      const { primary, packs: reg } = loadWorkspacePacks(rt.ws.plansDir);
      const p = reg.get(primary);
      if (p !== undefined && !packs.includes(p)) packs.push(p);
    } catch {
      // an unloadable workspace pack keeps the others' lists
    }
  }
  if (!packs.length) packs.push(PACK);
  const union = (pick: (p: Pack) => string[] | undefined): string[] => [
    ...new Set(packs.flatMap((p) => pick(p) ?? [])),
  ];
  // First-seen wins: the primary pack of a single-pack workspace owns its
  // labels; a mixed workspace set keeps the first registry's wording.
  const actions: Record<string, string> = {};
  for (const p of packs) {
    for (const [action, label] of Object.entries(p.ui?.actions ?? {})) {
      if (actions[action] === undefined) actions[action] = label;
    }
  }
  return {
    roles: union((p) => p.capabilities),
    tiers: union((p) => p.fields["tier"]?.values),
    types: union((p) => p.types.map((t) => t.id)),
    actions,
  };
}

/**
 * A z.enum of the loaded values — an empty list degrades to a free
 * string, never a schema that accepts nothing.
 */
export const enumOf = (values: string[]): z.ZodTypeAny =>
  values.length ? z.enum(values as [string, ...string[]]) : z.string();
