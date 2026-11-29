import { PACK } from "../core/model/item.js";
import { KERNEL_PHASES } from "../core/pack/schema.js";
import { phaseStatus } from "../core/pack/load.js";
import { relationFields } from "../core/model/refs.js";

/**
 * TE-0393 / K6: the CLI's pack vocabulary, derived once. A status is
 * named by its kernel phase or flag, a relation field by the relation's
 * property, an action id by the transition that lands on the status, a
 * type by the edge that delivers it. A pack that renames a word renames
 * the CLI's spelling with it — nothing here writes a pack id.
 */

/** the stored status on each kernel phase the CLI prints or tests */
export const DRAFT_STATUS = phaseStatus(PACK, KERNEL_PHASES[0]);
export const READY_STATUS = phaseStatus(PACK, KERNEL_PHASES[1]);
export const PROGRESS_STATUS = phaseStatus(PACK, KERNEL_PHASES[2]);
export const REVIEW_STATUS = phaseStatus(PACK, KERNEL_PHASES[3]);
export const DONE_STATUS = phaseStatus(PACK, KERNEL_PHASES[4]);

/** the flagged statuses — a hold parks the item, a wait holds a question */
export const HOLD_STATUS = PACK.statuses.find((s) => s.flag === "pauses")?.id ?? "";
export const AWAIT_STATUS = PACK.statuses.find((s) => s.flag === "awaiting")?.id ?? "";

/** the human action parking an item on the pauses status — `te hold` is named for it */
export const HOLD_ACTION = PACK.transitions.find((t) => t.to === HOLD_STATUS)?.action ?? "";

/**
 * The `unblocks_on` values — the early gate (dependents may start at
 * review) and the terminal one (they wait for acceptance). Read off the
 * field's declared enum: the terminal member is the done-phase status,
 * the other is the early gate.
 */
const UNBLOCK_VALUES = PACK.fields["unblocks_on"]?.values ?? [];
export const UNBLOCK_REVIEW = UNBLOCK_VALUES.find((v) => v !== DONE_STATUS) ?? "";
export const UNBLOCK_DONE = UNBLOCK_VALUES.find((v) => v === DONE_STATUS) ?? "";

/** the meta field a child edge stores — the parent column `te ls` prints */
export const PARENT_FIELD = relationFields(PACK, (r) => !!r.child)[0] ?? "";

/** the type the delivers edge targets — `te feature` is named for it */
export const FEATURE_TYPE = (PACK.relations ?? []).find((r) => r.derives === "feature_plans")?.to?.[0] ?? "";
