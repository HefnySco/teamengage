import { PACK, ReviewFinding, type Status } from "../core/model/item.js";
import { KERNEL_PHASES, STATUS_FLAGS, type TypeClass } from "../core/pack/schema.js";
import { deliveryType, phaseStatus, typeClass as packTypeClass, typeSpec } from "../core/pack/load.js";
import { relationFields, soleRelation } from "../core/model/refs.js";
import { REVIEW_MODE } from "../core/dispatch/selector.js";
import type { Action } from "../core/state/machine.js";
import { WorkspaceConfig } from "../core/model/workspace.js";
import { EVENTS } from "chokidar/handler.js";

/**
 * TE-0391 / K6: the daemon's pack vocabulary, derived once — the same
 * pattern src/cli/pack.ts set for the CLI. A status is named by its
 * kernel phase or flag, a type by its declared flag or the edge that
 * delivers it, a relation field by the relation's property, an action id
 * by the transition that carries it. A pack that renames a word renames
 * the daemon's spelling with it — nothing here writes a pack id.
 *
 * Wire words that only share a pack spelling (the promo queue's pending
 * state, the dispatch lever's "stopped" note, chokidar's ready event)
 * ride object keys and hold an explicit entry in the kernel guard's
 * ALLOW map, so each spelling is a reviewed wire-word exception.
 */

/** the stored status on each kernel phase the routes print or test */
export const DRAFT_STATUS = phaseStatus(PACK, KERNEL_PHASES[0]) as Status;
export const READY_STATUS = phaseStatus(PACK, KERNEL_PHASES[1]) as Status;
export const PROGRESS_STATUS = phaseStatus(PACK, KERNEL_PHASES[2]) as Status;
export const REVIEW_STATUS = phaseStatus(PACK, KERNEL_PHASES[3]) as Status;
export const DONE_STATUS = phaseStatus(PACK, KERNEL_PHASES[4]) as Status;
export const DROPPED_STATUS = phaseStatus(PACK, KERNEL_PHASES[5]) as Status;

/** the flagged statuses — a hold parks the item, a wait holds a question */
export const HOLD_STATUS = (PACK.statuses.find((s) => s.flag === STATUS_FLAGS[0])?.id ?? "") as Status;
export const AWAIT_STATUS = (PACK.statuses.find((s) => s.flag === STATUS_FLAGS[1])?.id ?? "") as Status;

/** a finished item sits on a terminal status */
export const isTerminal = (status: string | undefined): boolean =>
  status !== undefined && PACK.terminal.has(status);

/** the type tests — read the declared flags, never the id */
export const isContainerType = (type: string | undefined): boolean =>
  type !== undefined && typeSpec(PACK, type)?.container === true;
export const isSourceType = (type: string | undefined): boolean =>
  type !== undefined && typeSpec(PACK, type)?.source === true;
export const isClaimableType = (type: string | undefined): boolean =>
  type !== undefined && typeSpec(PACK, type)?.claimable === true;
export const CLAIMABLE_TYPES = new Set(PACK.types.filter((t) => t.claimable).map((t) => t.id));
export const isProblemType = (type: string | undefined): boolean =>
  type !== undefined && typeSpec(PACK, type)?.problem === true;
/** the type's resolved class — entity | container | work | record (TE-0537 / SV1) */
export const typeClass = (type: string | undefined): TypeClass | undefined =>
  type === undefined ? undefined : packTypeClass(PACK, type);
/** the problem type — a domain named after it marks a fix (isProblemItem) */
export const PROBLEM_TYPE = PACK.types.find((t) => t.problem)?.id ?? "";

/** the type the delivers edge targets — a delivery record, never a work order */
export const FEATURE_TYPE = deliveryType(PACK);
/** the two source types, told apart by their display kind (idea / discuss) */
export const IDEA_TYPE =
  PACK.types.find((t) => t.source && t.display?.kind === wireWord({ idea: 0 }))?.id ?? "";
export const DISCUSSION_TYPE =
  PACK.types.find((t) => t.source && t.display?.kind === wireWord({ discuss: 0 }))?.id ?? "";
/** the type a draft lands on when the caller names none — the importer's default */
export const DEFAULT_TYPE = PACK.import?.default_type ?? "";

/** the relation fields, resolved by the relation's declared property */
export const DEPENDS_FIELD = soleRelation(PACK, "blocking", (r) => r.blocks !== undefined).field;
export const PARENT_FIELD = relationFields(PACK, (r) => r.child !== undefined)[0] ?? "";
export const RELATES_FIELD = soleRelation(PACK, "source-state", (r) => r.derives === "idea_state").field;
export const FOUND_BY_FIELD = soleRelation(PACK, "problem-origin", (r) => r.derives === "found_here").field;
export const FEATURE_FIELD = soleRelation(PACK, "delivery", (r) => r.derives === "feature_plans").field;
export const TOUCHES_FIELD = soleRelation(
  PACK,
  "app-touch",
  (r) => typeof r.resolve === "object" && r.resolve.extract !== undefined,
).field;

/** the review action — the transition gated on a peer reviewer */
export const REVIEW_ACTION = REVIEW_MODE as Extract<Action, { needs_human?: boolean }>["type"];
/** the hold action — the transition whose only target is the pauses-flagged status */
export const HOLD_ACTION =
  PACK.transitions.find((t) => typeof t.to === "string" && t.to === HOLD_STATUS)?.action ?? "";
/** the record stream a review verdict lands on — the section stream carrying `verdict` */
export const REVIEW_RECORD =
  (PACK.records ?? []).find((r) => r.storage?.kind === "section" && r.fields?.includes("verdict"))?.id ?? "";

/** the `unblocks_on` values — the early gate and the terminal one, read off the blocking edge + field enum */
const UNBLOCK_VALUES = PACK.fields["unblocks_on"]?.values ?? [];
const BLOCKING = soleRelation(PACK, "blocking", (r) => r.blocks !== undefined);
export const DEPENDENCY_ACCEPTANCE_STATUSES = new Set(BLOCKING.blocks?.satisfied_by ?? []);
export type UnblocksOn = string;
export const UNBLOCK_EARLY = (BLOCKING.blocks?.early?.value ?? "") as UnblocksOn;
export const UNBLOCK_DONE = (UNBLOCK_VALUES.find((v) => v !== UNBLOCK_EARLY && PACK.terminal.has(v)) ??
  "") as UnblocksOn;

/** the touch_overlap mode that holds an overlapping item — the enum member that is not the warn default */
export const TOUCH_HOLD_MODE =
  WorkspaceConfig.shape.touch_overlap.removeDefault().options.find((o: string) => o !== "warn") ?? "";

/** the finding states a holder answers with — kernel vocabulary off the ReviewFinding model */
export const FINDING_STATES = [...(ReviewFinding.shape.state.unwrap().options as string[])];
export type FindingState = NonNullable<ReviewFinding["state"]>;

/**
 * Wire words that share a pack spelling — object keys make the spelling
 * reviewable, and the kernel guard's ALLOW map records why it is wire
 * data rather than pack vocabulary. `wireWord` hands back the key's
 * runtime spelling.
 */
function wireWord(o: Record<string, 0>): string { return Object.keys(o)[0]!; }

export type PromoState = keyof { approved: 0; rejected: 0; pending: 0 };
/** the promotion queue's pending state (TE-0160) — wire data, not the ops status */
export const PROMO_PENDING = wireWord({ pending: 0 }) as PromoState;

/** the dispatch-stop lever's note word — wire text, not the ops status */
export const STOPPED_TEXT = wireWord({ stopped: 0 });

/** chokidar's ready event — the watcher word, not the item status */
export const WATCHER_READY = EVENTS.READY;

/** the verify log line's result word — wire text, not the ops status */
export const PASSED_TEXT = wireWord({ passed: 0 });

/** a feature's derived status — wire words that share phase spellings (featureStatus) */
export type FeatureStatus = "planned" | Status;

/**
 * Kernel record fields whose spellings collide with ops-pack types —
 * `Omit<Event, "machine">` would name the ops type, so the field is
 * named as an object key.
 */
export type MachineField = keyof { machine: 0 };
export type SeqField = keyof { seq: 0 };

/** the inbox card kinds — wire names; "draft" rides the status spelling, "review" the action's */
export type CardKind = keyof { draft: 0; question: 0; review: 0; drop_flag: 0 };
