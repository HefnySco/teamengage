import type { Claim } from "../model/claim.js";
import type {
  AiReview,
  FindingState,
  ItemMeta,
  Question,
  ReviewFinding,
  StarColor,
  Status,
  SubmitCost,
  Tier,
} from "../model/item.js";
import { nextTier, tierRank } from "../model/item.js";
import { modelFamily } from "../model/model-family.js";
import type { Event } from "../model/event.js";
import type { SessionProtocolUsage } from "../metrics/protocol.js";
import {
  ForbiddenError,
  InvalidTransitionError,
  ClaimRefusedError,
  TeError,
} from "../model/errors.js";
import {
  conditionHolds,
  expandFrom,
  expandTo,
  loadPack,
  PackError,
  parseToType,
  phaseOf as packPhaseOf,
  STATUS_FLAGS,
  typeClass as packTypeClass,
  typeFieldAdmits,
} from "../pack/index.js";
import type { Condition, Gate, LocalizedText, Pack, PackRelation, PackTransition } from "../pack/index.js";
import type { IndexedItem, InheritedProjection } from "../index/index.js";
import { dateFlags, dateFlagNames, dateFlagTriggers, drivingDateFields } from "../clock/dates.js";
import { KERNEL_PHASES } from "../pack/schema.js";
import { relationRefs } from "../model/refs.js";
import { parseDuration } from "../model/workspace.js";
import { mayTakeClaim } from "../claims/takeover.js";
import { planPauseReason } from "../index/pause.js";
import type { Actor } from "../model/actor.js";
import { reviewerSessionPermission } from "../model/reviewer-selection.js";

/**
 * Pure state machine (DESIGN §5). No I/O: side effects the daemon must perform
 * (claim file, merge, worktrees, decision file) are returned as `effects`.
 */

// TE-0385 / K4: the Actor contract lives in the kernel model now — the
// transition signature keeps re-exporting it for existing consumers.
export type { Actor, ActorKind } from "../model/actor.js";

/**
 * Action ids that share pack spellings (TE-0395): the runtime ids come
 * off the pack's transitions (REVIEW_ACTION / HOLD_ACTION below); the
 * literal types are object keys so the kernel guard reads identifiers,
 * not pack words.
 */
export type ReviewActionId = keyof { review: 0 };
export type HoldActionId = keyof { hold: 0 };

export type Action =
  /** `as` names the approving person on a `by: unit_approver` row (TE-0541 / SV5) */
  | { type: "approve_plan"; as?: string }
  | { type: "propose" }
  | { type: "claim"; claim: Claim }
  | { type: "release"; note?: string }
  | { type: "log"; note: string }
  | { type: "ask"; question: Question; to?: "peer" }
  | {
      type: "answer";
      decisionId: string;
      decisionTitle: string;
      /** TE-0786: the Apps the answer's decision is about — stored on the D-record */
      apps?: string[];
    }
  /** GL-0345: an ask_human option click — records a decision, status untouched. */
  | {
      type: "record_decision";
      decisionId: string;
      decisionTitle: string;
      question?: Question;
      /** TE-0768: the Apps the decision is about — stored on the D-record */
      apps?: string[];
    }
  /** A peer session answers a `to: "peer"` question — item stays with its holder (GL-0324). */
  | { type: "answer_peer"; answer: string }
  /** Daemon sweep: a peer question unanswered past peer_answer_after becomes the human's (GL-0324). */
  | { type: "peer_timeout" }
  /** Human revises the answer already given (the item's latest decision). */
  | { type: "change_answer"; decisionId: string; decisionTitle: string; previous: string }
  /** TE-0164: human marks a decision record processed — it leaves the inbox. */
  | { type: "process_decision"; decisionId: string }
  | {
      type: "submit";
      note?: string;
      evidence?: {
        commits?: string[];
        tests?: string;
        /** TE-0178: the one short line for the human — lands under ## For the human */
        summary?: string;
        /** one-release compat (TE-0178): folds into summary at the ops layer */
        notes?: string;
        /** "walk me through this code" — plain-English explanation of the change for the human (required on heavy-tier items) */
        walkthrough?: string;
        /** one-release compat (TE-0178): GL-0343's `what` — folds into summary */
        what?: string;
        /** one-release compat (TE-0178): GL-0343's `how` — folds into summary */
        how?: string;
        /** reported run cost (GL-0318) — one `cost:` line in ## Evidence + event data */
        cost?: SubmitCost;
        /**
         * GL-0349: submit without the checks gate — the reason lands as an
         * `unverified:` line in ## Evidence and the ok review gets
         * needs_human, so the item is never auto-accepted.
         */
        unverified_reason?: string;
        /**
         * Answers to the latest review's findings (GL-0321): `finding` is the
         * 1-based index into meta.findings. Every `must` finding needs an
         * entry — `done` or `skipped` with a reason — or the submit refuses.
         */
        finding_states?: Array<{ finding: number; state: FindingState; reason?: string }>;
        /**
         * What this task now provides (GL-0325): an API, a file, a message
         * id, a command — short lines a dependent task builds on. Written
         * as `provides:` lines in ## Evidence and shown in dependents'
         * brief dep outcomes.
         */
        provides?: string[];
        /**
         * Files the commit touched outside the task's Touches (TE-0183):
         * `repo: path` strings, at most `extra_touches_max`, each an
         * `outside scope:` Evidence line the reviewer judges.
         */
        extra_touches?: string[];
        /** Why the outside-scope files belong in this change. */
        extra_touches_reason?: string;
        /**
         * GF3: graphify blast-radius payload — files the diff reaches that
         * Touches/extra_touches do not name. Lands as a ## Log line; a hint
         * for the reviewer, never a gate.
         */
        impact_warning?: string;
      };
      /** TE-0358: the session's protocol meter snapshot — lands on the event's data */
      protocol?: SessionProtocolUsage;
    }
  /**
   * A second agent session records a peer review of the submission
   * (advisory: no status change, the human still accepts). Not the holder.
   * `summary` is the plain-English line for the human; `note` the technical
   * detail for whoever fixes it. `needs_human` marks an "ok, but…" verdict —
   * it keeps the accept strictly the human's (no auto-accept). `report` is the
   * optional multi-line decision report for the human; nothing parses it.
   */
  | { type: ReviewActionId; verdict: AiReview["verdict"]; note?: string; summary?: string; needs_human?: boolean; report?: string; findings?: ReviewFinding[]; ask_human?: AiReview["ask_human"]; /** TE-0397 / K-f: one answer per inherited review_question — `source` names the projecting node */ answers?: { source: string; answer: string }[]; /** TE-0358: the session's protocol meter snapshot — lands on the event's data */ protocol?: SessionProtocolUsage }
  /**
   * The holder pulls its own submission back to keep working
   * (in_review → in_progress, claim kept) — before the human looks at it.
   */
  | { type: "withdraw" }
  /**
   * The holder is stuck: it stops, writes down the problem, what it tried
   * and where it left off, and gives the item back for a fresh session
   * (claim released, branches kept). Counts as a failed attempt.
   */
  | { type: "handoff"; problem: string; tried: string; state?: string; next?: string; /** TE-0358: the session's protocol meter snapshot — lands on the event's data */ protocol?: SessionProtocolUsage }
  /**
   * A session stronger than the draft's author checks a light-authored
   * draft. Annotation only; under solo the daemon approves an `ok`.
   */
  | { type: "vet"; verdict: "ok" | "issues"; note?: string }
  /** Human sets (or clears) the model tier an item needs; reset clears attempts. */
  | { type: "set_tier"; tier?: Tier; reset?: boolean }
  | { type: "accept" }
  /**
   * Human reject of a submission: back to in_progress, claim kept (the
   * holder fixes and resubmits). `release` instead sends it to ready —
   * the claim is freed for another agent while its branch is kept, so the
   * next claim resumes the same work rather than restarting.
   */
  | { type: "reject"; reason?: string; release?: boolean }
  /**
   * Agent asks the human to drop this item: sets `drop_request` (advisory —
   * the status is untouched). Any session may flag, including the holder.
   */
  | { type: "flag_drop"; reason?: string }
  /** Human dismisses a drop flag — the item stays. */
  | { type: "unflag_drop" }
  | { type: "drop"; reason?: string }
  /** Restore a dropped item to draft (re-approval required before claim). */
  | { type: "undrop" }
  /**
   * Human marks an item done from any status (e.g. work finished outside
   * TeamEngage). No review, no merge: a claim is released, branches kept.
   */
  | { type: "complete"; note?: string }
  /** Human parks an item: not a draft, but not for agents yet. */
  | { type: HoldActionId; reason?: string }
  /** Human releases a hold → ready. */
  | { type: "unhold" }
  /**
   * Human sends a ready, held or done item back to draft (re-approval
   * needed). `done` may have been set by mistake — drafting it reopens the
   * normal draft → ready → in_progress path.
   */
  | { type: "to_draft"; reason?: string }
  /** Human hides an item (any status, unclaimed); the status is kept. */
  | { type: "archive"; reason?: string }
  | { type: "unarchive" }
  /** Human bookmarks an item (any status, even claimed); a different colour re-stars it. */
  | { type: "star"; color?: StarColor }
  | { type: "unstar" }
  /**
   * Internal (daemon only): the sweep found every part and problem of this
   * plan finished — the stored status catches up with the derived
   * plan_state. Forward only: work added later shows `ready` again until
   * the human re-drafts the epic.
   */
  | { type: "dispatch_block"; reason: string }
  | { type: "dispatch_unblock" }
  | { type: "dispatch_push" }
  | { type: "dispatch_unpush" }
  | { type: "dispatch_reset" }
  | { type: "plan_auto_done" }
  /**
   * Internal (daemon only): the sweep found every live referrer of this
   * source finished (≥1 referrer) — the stored status catches up with
   * the derived idea_state.
   */
  | { type: "source_auto_done" }
  /**
   * A saved source lands ready under its capturer's own name (TE-0180).
   * Capture is the gate — not a plan approval — so the actor is whoever
   * saved it (agent, human or daemon); sources only.
   */
  | { type: "source_ready" }
  /** Internal: merge on accept hit conflicts — bounce back to the agent. */
  | { type: "merge_conflict"; conflicts: string[] }
  /**
   * Internal (daemon only): the item is done or dropped but a claim file
   * survived (synced from another machine, a path that missed the delete) —
   * remove it and clean up; branches stay (TE-0192).
   */
  | { type: "drop_orphan_claim" };

export interface TransitionCtx {
  /** ISO timestamp for updated/log lines. */
  now: string;
  /** The item's current claim file, if any. */
  claim?: Claim | null;
  /** Whether all depends_on items are done (needed for claim). */
  depsDone?: boolean;
  /** Id of an ancestor plan on hold or still a draft — a paused plan pauses its subtree, claim refused. */
  planHold?: string;
  /** The pausing ancestor's stored status — draft or a pauses-flagged status; names it in the refusal (TE-0754). */
  planHoldStatus?: string;
  /** Issues verdicts this item already took since the last human action (review cap). */
  priorBounces?: number;
  /** workspace escalate_after / max_attempts (defaults 2 / 5) */
  escalation?: { after: number; max: number };
  /**
   * The claim's holder can't act from this daemon: it lives on another
   * machine or its session is no longer live. An `issues` verdict on a
   * dead local holder releases the claim to `ready` instead of sending it
   * back to a session that will never answer; a holder on another machine
   * keeps its claim — a synced copy may be stale (never set for human claims).
   */
  holderAway?: boolean;
  /** workspace review_models (GL-0361) — which declared model may review which tier */
  reviewModels?: { deep?: string; quick?: string; deep_from_tier: Tier };
  /**
   * TE-0397 / K-f: the scope a `writes` relation needs at the claim's
   * phase entry — the item's own pack (its relations and phases decide
   * what writes and when), the `inherits` projections in force on the
   * item, and the index's node map the `pin` instance fields read their
   * pinned value off. The store fills it; absent, `writes` stays dormant.
   */
  phaseScope?: {
    pack: Pack;
    inherited: InheritedProjection[];
    nodes: Map<string, IndexedItem>;
  };
  /**
   * TE-0764: the ops layer's `app_linked` verdict for approve_plan —
   * `holds` is the condition's answer; on a refusal `reason` names why
   * (no Touches, TBD only, an unknown or ambiguous prefix, no App in the
   * children) and `nearest` the App the refusal suggests. Absent, the
   * condition holds — a caller that never ran the check stays dormant.
   */
  appLink?: AppLinkVerdict;
}

/** TE-0764: the app_linked answer the ops layer computes off the index. */
export interface AppLinkVerdict {
  holds: boolean;
  /** why the link fails — the refusal names it */
  reason?: string;
  /** the nearest App id, ranked against the item's title/summary/domains */
  nearest?: string;
  /** TE-0888: the Touches set resolved only to Apps another workspace owns */
  foreignOnly?: boolean;
}

export type Effect =
  | { type: "write_claim"; claim: Claim }
  | { type: "delete_claim" }
  | { type: "setup_work" } // worktrees / snapshots for the claim's targets
  | { type: "cleanup_work"; keepBranches?: boolean }
  | { type: "merge_required" }
  | { type: "create_decision"; decisionId: string; title: string; question?: Question; apps?: string[] }
  | { type: "update_decision"; decisionId: string; title: string }
  | { type: "decision_processed"; decisionId: string };

export interface TransitionResult {
  meta: ItemMeta;
  log: string[];
  events: Omit<Event, "seq">[];
  effects: Effect[];
  /** Text to append to named body sections (e.g. ## Evidence on submit). */
  sectionWrites: Array<{ heading: string; text: string }>;
}

/**
 * TE-0269 (B2): the rules come from the loaded pack, not from constants —
 * statuses on the SE-0073 phases, the transition table (`from`/`to`/`by`/
 * `when`/`types`), the actor gates on the entry to a phase, and the flags
 * (hold, waiting) that sit on a phase. Same convention as model/item.ts:
 * read once at module load; the daemon validates the pack before it starts.
 */
const PACK = loadPack();

/** the pack status spec of a stored status — its phase and flag */
const statusSpec = (pack: Pack, id: string) => pack.statuses.find((s) => s.id === id);
/** the phase a stored status sits on */
const phaseOf = (pack: Pack, id: string) => statusSpec(pack, id)?.phase;
/** the flag a stored status carries (pauses, awaiting) */
const flagOf = (pack: Pack, id: string) => statusSpec(pack, id)?.flag;
const typeSpec = (pack: Pack, id: string) => pack.types.find((t) => t.id === id);
const isTerminal = (pack: Pack, id: string) => pack.terminal.has(id);

/** the pack's terminal statuses — for the pack parity test */
export const terminalStatuses = (): Set<string> => PACK.terminal;

/** every pack transition for an action, then the subset a node type may use */
const entriesFor = (pack: Pack, action: string) => pack.transitions.filter((t) => t.action === action);

/**
 * The two action ids that share pack spellings (TE-0395), read off the
 * pack's transitions: the review action is the one a peer reviewer may
 * fire, the hold action the one whose sole target carries the pauses
 * flag. The Action union spells their literal types as object keys
 * (ReviewActionId / HoldActionId) — these consts carry the runtime ids.
 */
export const REVIEW_ACTION = (PACK.transitions.find((t) => t.by === "peer_reviewer")?.action ??
  "") as ReviewActionId;
export const HOLD_ACTION = (PACK.transitions.find(
  (t) => typeof t.to === "string" && flagOf(PACK, t.to) === STATUS_FLAGS[0],
)?.action ?? "") as HoldActionId;
/**
 * The rows a node type may take: the `types` allowlist plus the lifecycle
 * bound (TE-0299) — a type that declares the statuses it may hold never
 * takes a row whose targets land it outside the set.
 */
const forType = (pack: Pack, entries: PackTransition[], type: string) => {
  const lifecycle = typeSpec(pack, type)?.statuses;
  return entries.filter(
    (t) =>
      (!t.types || t.types.includes(type)) &&
      (!lifecycle || [...(expandTo(t) ?? [])].every((s) => lifecycle.includes(s))),
  );
};
const fromAllowed = (pack: Pack, e: PackTransition, from: Status) =>
  expandFrom(e.from, pack.statusIds, pack.terminal).has(from);
const needs = (e: PackTransition, c: string) => (e.when ?? []).includes(c);

/**
 * `when` conditions that pick WHICH pack entry applies — failing one means
 * the row does not govern the move, not that the move is refused. The other
 * conditions are refusal checks each case turns into its own error.
 */
export const PATH_WHEN: readonly string[] = [
  "takeover_flagged",
  "takeover_dead_holder",
  "peer_question",
  "open_question",
  "verdict_ok",
  "verdict_issues",
];

/**
 * The `when` evaluators the kernel implements in code — conditions on the
 * action, the actor, the claim or the transition ctx. A condition that
 * reads only the node's own fields is pack-declared (`conditions:` in
 * pack.yaml — TE-0309 / K2) and evaluates through conditionHolds; a
 * table, not a switch: the machine's case labels are the actions alone
 * (the coverage test reads them off this file — two spell as consts).
 */
const HOLDS: Record<
  Condition,
  (meta: ItemMeta, action: Action, actor: Actor, ctx: TransitionCtx) => boolean
> = {
  deps_done: (_m, _a, _x, ctx) => ctx.depsDone !== false,
  unclaimed: (_m, _a, _x, ctx) => !ctx.claim,
  claimed: (_m, _a, _x, ctx) => !!ctx.claim,
  // TE-0385 / K4: both takeover paths answer through the one kernel rule —
  // ctx.holderAway collapses to the holder's liveness (a remote claim fails
  // the rule's same-machine side before liveness is ever read).
  takeover_flagged: (meta, _a, actor, ctx) =>
    meta.ai_review?.verdict === "issues" &&
    !!ctx.claim &&
    mayTakeClaim(actor, ctx.claim, ctx.holderAway === true ? "dead" : "live", { flagged: true }),
  takeover_dead_holder: (_m, _a, actor, ctx) =>
    !!ctx.claim && mayTakeClaim(actor, ctx.claim, ctx.holderAway === true ? "dead" : "live"),
  attempts_left: (meta, _a, _x, ctx) =>
    (meta.attempts ?? 0) + 1 < (ctx.escalation?.max ?? 5),
  peer_question: (_m, action) => action.type === "ask" && action.to === "peer",
  verdict_ok: (_m, action) => action.type === REVIEW_ACTION && action.verdict === "ok",
  verdict_issues: (_m, action) => action.type === REVIEW_ACTION && action.verdict === "issues",
  not_same_star_color: (meta, action) =>
    action.type === "star" && meta.star_color !== (action.color ?? "yellow"),
  // TE-0764: the ops layer resolves the item's App link (Touches prefixes
  // or a container's derived Apps) and hands the verdict in ctx.appLink —
  // absent stays dormant, like deps_done
  app_linked: (_m, _a, _x, ctx) => ctx.appLink?.holds !== false,
};

/**
 * Evaluate a named `when` precondition: a pack-declared condition reads
 * the node's fields only (Markov); a kernel condition is a HOLDS entry
 * reading the action's context.
 */
const holds = (
  pack: Pack,
  c: string,
  meta: ItemMeta,
  action: Action,
  actor: Actor,
  ctx: TransitionCtx,
): boolean => {
  const declared = pack.conditions?.[c];
  if (declared !== undefined) return conditionHolds(declared, meta);
  const impl = HOLDS[c as Condition];
  if (impl !== undefined) return impl(meta, action, actor, ctx);
  // TE-0398 / G1: a date flag reads the node field plus the Clock
  // (ctx.now) — Markov, like a pack-declared condition
  if (dateFlagNames(pack).has(c)) {
    const now = Date.parse(ctx.now);
    if (Number.isNaN(now)) throw new PackError(`pack: date flag '${c}' needs a valid ctx.now`);
    return dateFlags(pack, meta, now).includes(c);
  }
  throw new PackError(`pack: unknown when condition '${c}'`);
};

/** the entry's path conditions hold — this selects a pack row, never refuses */
const pathOk = (
  pack: Pack,
  e: PackTransition,
  meta: ItemMeta,
  action: Action,
  actor: Actor,
  ctx: TransitionCtx,
) =>
  (e.when ?? []).every(
    // TE-0398 / G1: a date flag is a path condition too — it picks WHICH
    // row governs the move; failing it means the row does not govern
    (c) =>
      !(PATH_WHEN.includes(c) || dateFlagNames(pack).has(c)) ||
      holds(pack, c, meta, action, actor, ctx),
  );

/**
 * TE-0299: no row admits this type. A `types` allowlist refuses with "is a
 * X, not a Y"; a lifecycle-bound type refuses with the statuses it may
 * never hold — the target the rows name is outside its declared set.
 */
const refuseNoRow = (pack: Pack, action: Action, meta: ItemMeta, rows: PackTransition[], from: Status): never => {
  const lifecycle = typeSpec(pack, meta.type)?.statuses;
  const bound =
    lifecycle &&
    rows.some(
      (r) =>
        (!r.types || r.types.includes(meta.type)) &&
        [...(expandTo(r) ?? [])].some((s) => !lifecycle.includes(s)),
    );
  throw new InvalidTransitionError(
    bound
      ? `cannot ${action.type}: a ${meta.type} never holds ${[
          ...new Set(
            rows.flatMap((r) => [...(expandTo(r) ?? [])].filter((s) => !lifecycle.includes(s))),
          ),
        ].join(" or ")}`
      : `cannot ${action.type}: ${meta.id} is a ${meta.type}, not ${typeNoun(
          pack,
          // TE-0764: an action can span several rows (approve_plan's gated
          // row plus the resource row) — the noun names every admitted type
          {
            ...rows[0],
            types: [...new Set(rows.flatMap((r) => r.types ?? []))],
          },
        )}`,
    from,
    action.type,
  );
};

/** the pack entry for this move: action + node type + path conditions */
const pathRule = (pack: Pack, action: Action, meta: ItemMeta, actor: Actor, ctx: TransitionCtx) => {
  const rows = entriesFor(pack, action.type);
  const typed = forType(pack, rows, meta.type);
  const e = typed.find((x) => pathOk(pack, x, meta, action, actor, ctx));
  // TE-0299: no row admits this type (allowlist or lifecycle bound) —
  // refuse like a type-restricted row does, never crash on the `!`
  if (!e && !typed.length) refuseNoRow(pack, action, meta, rows, meta.status);
  // TE-0398 / G1: rows exist but no path condition governs — a date flag
  // `when` not yet due — a clean refusal, never a crash on `!`
  if (!e) fail(meta.status, action.type);
  return e;
};

/** pathRule plus the from-status — the entry that admits the move */
const ruleFor = (pack: Pack, action: Action, meta: ItemMeta, actor: Actor, ctx: TransitionCtx) =>
  forType(pack, entriesFor(pack, action.type), meta.type).find(
    (e) => fromAllowed(pack, e, meta.status) && pathOk(pack, e, meta, action, actor, ctx),
  );

/** the single status an entry's `to` names */
function soleTarget(e: PackTransition): Status {
  const t = expandTo(e);
  if (!t || t.size !== 1) {
    throw new PackError(`pack: ${e.action} does not name exactly one target`);
  }
  return [...t][0] as Status;
}

/** the status an action's pack entry lands on — a name-free anchor ("the status submit targets") */
function targetOf(pack: Pack, action: string): Status {
  return soleTarget(entriesFor(pack, action)[0]);
}

/**
 * The noun a type-restricted entry's refusal names: "a source" when the
 * pack marks every allowed type a source, else "an <type>" (or a list).
 */
function typeNoun(pack: Pack, e: PackTransition): string {
  const ts = e.types ?? [];
  if (ts.length && ts.every((t) => typeSpec(pack, t)?.source)) return "a source";
  return ts.map((t) => `an ${t}`).join(" or ");
}

/** the target carrying a flag (pauses → the held status, awaiting → the waiting status) */
function flagTarget(pack: Pack, e: PackTransition, flag: string): Status {
  const s = [...(expandTo(e) ?? [])].find((id) => flagOf(pack, id) === flag);
  if (!s) throw new PackError(`pack: ${e.action} has no ${flag} target`);
  return s as Status;
}

/**
 * The unflagged target on the phase a flag sits on (SE-0073: the flag is on
 * the phase, so `pauses` gives the plain ready status, `awaiting` the plain
 * working status).
 */
function baseOfFlagTarget(pack: Pack, e: PackTransition, flag: string): Status {
  const phase = pack.statuses.find((s) => s.flag === flag)?.phase;
  const s = [...(expandTo(e) ?? [])].find((id) => phaseOf(pack, id) === phase && !flagOf(pack, id));
  if (!s) throw new PackError(`pack: ${e.action} has no plain target on the ${flag} phase`);
  return s as Status;
}

/** After this many consecutive AI bounces the item stays in review for the human. */
export const MAX_AI_BOUNCES = 2;

/**
 * One more failed attempt (issues verdict or handoff). Every `after` attempts the
 * item's tier goes up a step; at `max` it is held for the human.
 */
function recordFailure(
  meta: ItemMeta,
  out: TransitionResult,
  ctx: TransitionCtx,
): { held: boolean; escalated?: Tier } {
  const attempts = (meta.attempts ?? 0) + 1;
  out.meta.attempts = attempts;
  const after = ctx.escalation?.after ?? 2;
  const max = ctx.escalation?.max ?? 5;
  if (attempts >= max) return { held: true };
  if (attempts % after !== 0) return { held: false };
  const base = meta.tier ?? ctx.claim?.tier ?? "standard";
  const up = nextTier(base);
  if (tierRank(up) <= tierRank(meta.tier)) return { held: false };
  out.meta.tier = up;
  return { held: false, escalated: up };
}

function fail(from: Status, action: string): never {
  throw new InvalidTransitionError(`cannot ${action} from ${from}`, from, action);
}

function requireHuman(actor: Actor, action: string): void {
  if (actor.kind !== "human") {
    throw new ForbiddenError(`${action} is a human-only action`);
  }
}

/**
 * Human, or the daemon acting for the human under `autonomy: solo` (the
 * daemon only does so through the solo paths in ops — never on an agent's say).
 */
function requireHumanOrDaemon(actor: Actor, action: string): void {
  if (actor.kind !== "human" && actor.kind !== "daemon") {
    throw new ForbiddenError(`${action} is a human-only action`);
  }
}

/**
 * Peer review of a submission is a *second opinion*: agent-only, never
 * the holder, and never the same model family (DE-0161) — a model reviewing
 * its own output would just manufacture a trust marker. The reviewer key is
 * its declared model, falling back to its agent name when undeclared;
 * the submitter key is meta.submitted_model, falling back to the holder's
 * agent name. Either side unknown → the review stands. TE-0873: the human's
 * stored reviewer selection is the item-scoped exception to the model rules,
 * never to the holder refusal.
 */
function requireReviewer(actor: Actor, ctx: TransitionCtx, action: string, meta: ItemMeta): void {
  if (actor.kind !== "agent") {
    throw new ForbiddenError(`${action} is an agent-only action (the human has accept/reject)`);
  }
  if (ctx.claim && ctx.claim.holder === actor.session) {
    throw new ForbiddenError(`${action}: the holder may not review its own submission`);
  }
  // TE-0873: the human's stored selection permits this reviewer session's
  // model for this item only. It never weakens the holder refusal above.
  const permission = reviewerSessionPermission(meta.reviewer_selection, actor);
  if (!permission) {
    const nameOf = (session: string) => session.split("@")[0];
    const submitter = meta.submitted_model ?? (ctx.claim ? nameOf(ctx.claim.holder) : undefined);
    const reviewer = actor.model ?? nameOf(actor.session);
    if (submitter && reviewer && modelFamily(reviewer) === modelFamily(submitter)) {
      throw new ForbiddenError(
        `${action}: the reviewer must be a different model family — reviewer ${reviewer}, submitter ${submitter}`,
      );
    }
    // GL-0361: review_models — a declared model, gated by the item's tier
    const rm = ctx.reviewModels;
    if (rm) {
      if (!actor.model) {
        throw new ForbiddenError(
          `${action}: review_models is set — the reviewer session must declare a model at hello`,
        );
      }
      if (tierRank(meta.tier) >= tierRank(rm.deep_from_tier)) {
        if (actor.model !== rm.deep) {
          throw new ForbiddenError(
            `${action}: an item at or above deep_from_tier (${rm.deep_from_tier}) needs the deep model` +
              (rm.deep ? ` (${rm.deep})` : " — review_models.deep is not set"),
          );
        }
      } else {
        const allowed = [rm.quick, rm.deep].filter((m): m is string => !!m);
        if (allowed.length && !allowed.includes(actor.model)) {
          throw new ForbiddenError(
            `${action}: an item below deep_from_tier (${rm.deep_from_tier}) needs the quick or deep model`,
          );
        }
      }
    }
  }
}

function requireHolder(actor: Actor, ctx: TransitionCtx, action: string): Claim {
  const claim = ctx.claim;
  if (!claim) throw new InvalidTransitionError(`cannot ${action}: item is not claimed`, undefined, action);
  if (actor.kind === "human") return claim;
  if (claim.holder !== actor.session) {
    throw new ForbiddenError(`${action}: held by ${claim.holder}@${claim.machine}`);
  }
  return claim;
}

/** What a gate may need beyond the actor: the governing pack row (`unit`
 *  lives there) and the person the human picked (`as`, TE-0541 / SV5). */
interface GateOpts {
  entry?: PackTransition;
  as?: string;
}

/**
 * The actor gates a pack entry may name — the SE-0073 gate on the entry to
 * a phase — keyed by gate name like the table is. `msg` overrides the
 * kind-refusal text where a case phrases it differently. A holder gate
 * returns the item's claim.
 */
const GATE_FNS: Record<
  Gate,
  (
    action: string,
    actor: Actor,
    ctx: TransitionCtx,
    meta: ItemMeta,
    msg?: string,
    opts?: GateOpts,
  ) => Claim | undefined
> = {
  any: () => undefined,
  human: (action, actor) => {
    requireHuman(actor, action);
    return undefined;
  },
  human_or_daemon: (action, actor, _ctx, _meta, msg) => {
    if (actor.kind === "agent") {
      throw new ForbiddenError(msg ?? `${action} is a human-only action`);
    }
    return undefined;
  },
  agent_or_human: (action, actor, _ctx, _meta, msg) => {
    if (actor.kind === "daemon") {
      throw new ForbiddenError(msg ?? `daemon cannot ${action}`);
    }
    return undefined;
  },
  agent: (action, actor, _ctx, _meta, msg) => {
    if (actor.kind !== "agent") {
      throw new ForbiddenError(msg ?? `${action} is an agent-only action`);
    }
    return undefined;
  },
  daemon: (action, actor, _ctx, _meta, msg) => {
    if (actor.kind !== "daemon") {
      throw new ForbiddenError(msg ?? `${action} is a daemon-only action`);
    }
    return undefined;
  },
  holder: (action, actor, ctx) => requireHolder(actor, ctx, action),
  holder_agent: (action, actor, ctx, _meta, msg) => {
    const claim = requireHolder(actor, ctx, action);
    if (actor.kind !== "agent") {
      throw new ForbiddenError(msg ?? `${action} is for agent sessions`);
    }
    return claim;
  },
  holder_or_daemon: (action, actor, ctx) => {
    if (actor.kind === "daemon") {
      if (!ctx.claim) {
        throw new InvalidTransitionError(`cannot ${action}: item is not claimed`, undefined, action);
      }
      return ctx.claim;
    }
    return requireHolder(actor, ctx, action);
  },
  agent_holder_or_human_daemon: (action, actor, ctx) => {
    if (actor.kind === "agent") return requireHolder(actor, ctx, action);
    requireHumanOrDaemon(actor, action);
    return undefined;
  },
  peer_reviewer: (action, actor, ctx, meta) => {
    requireReviewer(actor, ctx, action, meta);
    return undefined;
  },
  reviewer_or_human: (action, actor, ctx, meta) => {
    if (actor.kind !== "human") requireReviewer(actor, ctx, action, meta);
    return undefined;
  },
  // TE-0541 / SV5: the accountable unit approves — the human picks which
  // listed person did (`as`); a node with no effective unit falls back
  // to the plain human gate
  unit_approver: (action, actor, ctx, meta, _msg, opts) => {
    requireHuman(actor, action);
    const ua = unitApproval(ctx, meta, opts?.entry);
    if (!ua) return undefined;
    const as = opts?.as?.trim();
    const allowed = ua.approvers.join(", ") || "none";
    if (!as) {
      throw new ForbiddenError(`${action}: unit approval needs --as <person> — approvers: ${allowed}`);
    }
    if (!ua.approvers.some((p) => p.toLowerCase() === as.toLowerCase())) {
      throw new ForbiddenError(`${action}: ${as} is not an approver of this unit — allowed: ${allowed}`);
    }
    return undefined;
  },
};

/**
 * Run the actor gate a pack entry names — the SE-0073 gate on the entry to
 * a phase. `msg` overrides the kind-refusal text where a case phrases it
 * differently. Returns the item's claim for the holder gates.
 */
function gate(
  g: Gate,
  action: string,
  actor: Actor,
  ctx: TransitionCtx,
  meta: ItemMeta,
  msg?: string,
  opts?: GateOpts,
): Claim | undefined {
  return GATE_FNS[g](action, actor, ctx, meta, msg, opts);
}

/**
 * TE-0541 / SV5: the accountable unit a `unit_approver` transition resolves.
 * `entry.unit` names a relation of the node's pack; the node's effective
 * value on it — its own refs, or the inherited set an `inherits_down`
 * relation computes — names org units; each unit node's `approvers` field
 * lists the persons allowed to approve (a string or a list of person ids).
 * Undefined = no effective unit: the gate falls back to plain human
 * approval. `ctx.phaseScope` carries the index — absent, only the node's
 * own stored refs count.
 */
function unitApproval(
  ctx: TransitionCtx,
  meta: ItemMeta,
  entry: PackTransition | undefined,
): { approvers: string[] } | undefined {
  const relId = entry?.unit;
  if (relId === undefined) return undefined;
  const pack = ctx.phaseScope?.pack;
  const q = parseToType(relId);
  if (!pack || (q.pack !== undefined && q.pack !== pack.name)) {
    throw new PackError(`pack: unit_approver unit '${relId}' does not name a relation of the node's pack`);
  }
  const rel = pack.relations?.find((r) => r.id === q.type);
  if (!rel) throw new PackError(`pack: unit_approver unit '${relId}' — no such relation`);
  const it = ctx.phaseScope?.nodes.get(meta.id);
  const refs = it?.effective_values?.[rel.id]?.refs ?? relationRefs(meta, rel);
  if (!refs.length) return undefined;
  const approvers: string[] = [];
  const seen = new Set<string>();
  const push = (p: string) => {
    const k = p.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      approvers.push(p);
    }
  };
  for (const ref of refs) {
    let node = ctx.phaseScope?.nodes.get(ref);
    if (!node) {
      // a `resolve: keys` relation stores key strings — map the stored
      // string to its node the way the index's resolved pass does
      const hit = it?.resolved?.[rel.id]?.find((r) => r.key.toLowerCase() === ref.toLowerCase());
      const nid = hit?.nodes.length === 1 ? hit.nodes[0] : undefined;
      node = nid !== undefined ? ctx.phaseScope?.nodes.get(nid) : undefined;
    }
    if (!node) continue;
    const raw = (node.meta as Record<string, unknown>).approvers;
    for (const p of Array.isArray(raw) ? raw : [raw]) {
      if (typeof p === "string" && p.trim()) push(p.trim());
      else if (p !== null && typeof p === "object" && typeof (p as { to?: unknown }).to === "string") {
        push(((p as { to: string }).to as string).trim());
      }
    }
  }
  return { approvers };
}

/**
 * TE-0297 (C10): the access gate a declared relation may carry — a field
 * write that adds a ref through it must pass `access.write`; a write that
 * drops a ref must pass `access.remove` (default: the write gate). The
 * gates evaluate against the same actor context as transition gates —
 * `holder*` gates read the node's claim off `ctx`. A kernel-driven edge
 * removal — a lease release on a terminal status, a claim end freeing an
 * allocation — passes `actor: null`: no actor, no gate. `before`/`after`
 * are the node meta around the field write; the diff is relation-scoped —
 * a `match` relation sees only its own edge objects.
 */
export function checkRelationAccess(
  relation: PackRelation,
  before: ItemMeta,
  after: ItemMeta,
  actor: Actor | null,
  ctx: TransitionCtx,
): void {
  if (!relation.access || actor === null) return;
  const beforeRefs = relationRefs(before, relation);
  const afterRefs = relationRefs(after, relation);
  const addedRefs = afterRefs.filter((r) => !beforeRefs.includes(r));
  const droppedRefs = beforeRefs.filter((r) => !afterRefs.includes(r));
  if (addedRefs.length) {
    gate(relation.access.write, `add a '${relation.id}' edge`, actor, ctx, before);
  }
  if (droppedRefs.length) {
    gate(
      relation.access.remove ?? relation.access.write,
      `drop a '${relation.id}' edge`,
      actor,
      ctx,
      before,
    );
  }
}

function ev(
  actor: Actor,
  ts: string,
  item: string,
  action: string,
  from: Status,
  to: Status,
  note?: string,
) {
  const e: Omit<Event, "seq"> = {
    ts,
    machine: actor.machine,
    actor: actor.session,
    session: actor.kind === "agent" ? actor.session : undefined,
    item,
    action,
    from,
    to,
    note,
  };
  return e;
}

/**
 * TE-0343: >0 while an availableActions probe runs — a refused probe call
 * never fills `next` (the probe is the fill's own instrument).
 */
let probeDepth = 0;

/**
 * The `next` line of a refused call — built from the calls the machine
 * admits for the item now, in pack-table order, not from hand-written text.
 * Nothing admitted → the pool query, the call that finds free work.
 */
function admittedNext(pack: Pack, meta: ItemMeta, actor: Actor, ctx: TransitionCtx): string {
  probeDepth++;
  try {
    const ok = availableActions(meta, actor, ctx, pack).filter((a) => a.ok);
    if (!ok.length) {
      // the pool query names the status the plain claim row draws from —
      // pack-supplied, so no status literal sits in the kernel
      const row = entriesFor(pack, "claim").find((e) => needs(e, "unclaimed"));
      const pool = row ? [...expandFrom(row.from, pack.statusIds, pack.terminal)] : [];
      const call = pool.length === 1 ? `query {status:"${pool[0]}"}` : "query";
      return `${call} — ${meta.id} admits no action for you now`;
    }
    const calls = ok
      .slice(0, 3)
      .map((a) => `${a.action} ${meta.id}${a.params ? ` ${JSON.stringify(a.params)}` : ""}`);
    return calls.join(" — or ") + (ok.length > 3 ? ` — more: actions ${meta.id}` : "");
  } finally {
    probeDepth--;
  }
}

/**
 * Apply `action` to `meta`. Returns the new meta (status, question, updated)
 * plus log lines, event records and daemon effects — or throws a typed error.
 */
export function transition(
  meta: ItemMeta,
  action: Action,
  actor: Actor,
  ctx: TransitionCtx,
  /** TE-0398 / G1: the rules pack — a pack other than the module's own
   *  may drive a transition (a fabricated pack in a kernel test) */
  pack: Pack = PACK,
): TransitionResult {
  let out: TransitionResult;
  try {
    out = apply(pack, meta, action, actor, ctx);
  } catch (e) {
    // a refusal names the calls the item admits for this actor now
    if (e instanceof TeError && !e.next && probeDepth === 0) {
      try {
        e.next = admittedNext(pack, meta, actor, ctx);
      } catch {
        /* the hint is best-effort — the refusal itself stands */
      }
    }
    throw e;
  }
  // TE-0358: the session's protocol meter snapshot rides on the action's
  // own event — submit, handoff and review carry it in data.protocol,
  // like the submit's cost and model fields
  const protocol = (action as { protocol?: SessionProtocolUsage }).protocol;
  if (protocol && out.events.length) {
    const last = out.events[out.events.length - 1];
    last.data = { ...(last.data ?? {}), protocol };
  }
  // TE-0397 / K-f: a relation's `writes` fires at the phase entry — the
  // transition landed the node on the `at` phase by emitting write_claim,
  // and the scope the store filled carries the `inherits` projections in
  // force on the item. One edge object per in-scope source, each `pin`
  // instance field copying its named pack field off the target node at
  // write — the derived set, never hand-written: a re-claim rewrites the
  // whole list from the live projection, a transition that merely
  // revisits the phase keeps the pin (the version in force at claim is
  // what a review checks).
  if (ctx.phaseScope !== undefined) {
    const { pack: scopePack, inherited, nodes } = ctx.phaseScope;
    const landing = packPhaseOf(scopePack, out.meta.status);
    for (const r of scopePack.relations ?? []) {
      const w = r.writes;
      if (w === undefined || w.at !== landing) continue;
      if (!out.effects.some((e) => e.type === "write_claim")) continue;
      const q = parseToType(w.from_inherits);
      const relPack = q.pack ?? scopePack.name;
      const edges = inherited
        .filter((p) => p.pack === relPack && p.relation === q.type)
        .map((p) => {
          const obj: Record<string, unknown> = { to: p.source };
          const node = nodes.get(p.source);
          for (const [iname, ispec] of Object.entries(r.instance_fields ?? {})) {
            if (ispec.pin !== undefined) {
              obj[iname] = (node?.meta as Record<string, unknown> | undefined)?.[ispec.pin];
            }
          }
          return obj;
        });
      if (edges.length) {
        (out.meta as Record<string, unknown>)[r.field] = edges;
      } else {
        delete (out.meta as Record<string, unknown>)[r.field];
      }
    }
  }
  // TE-0192: a finished item never keeps its claim file. A path that misses
  // the delete (an auto-done sweep, a file synced from another machine)
  // leaves a lock that keeps paths busy and makes the bank lie — drop it
  // here, keep the branches.
  if (
    isTerminal(pack, out.meta.status) &&
    ctx.claim &&
    !out.effects.some((e) => e.type === "delete_claim")
  ) {
    out.effects.push({ type: "delete_claim" });
    out.effects.push({ type: "cleanup_work", keepBranches: true });
    out.log.push(`- ${ctx.now} removed the claim — the item is ${out.meta.status}`);
  }
  // TE-0817: a status_line document's file holds exactly one writable
  // field — the frontmatter status line (status itself, the bookkeeping
  // `updated`/`finished_at` ride the index, never the file). A call whose
  // meta diff reaches past those is refused here: probes hide it from
  // the action bar and perform rejects it before a byte is written.
  if (typeSpec(pack, meta.type)?.document?.status_line === true) {
    const writable = new Set(["status", "updated", "finished_at", "question"]);
    const before = meta as unknown as Record<string, unknown>;
    const after = out.meta as unknown as Record<string, unknown>;
    const touched = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
      (k) => !writable.has(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k]),
    );
    if (touched.length) {
      throw new InvalidTransitionError(
        `cannot ${action.type}: ${meta.type} persists only its status line`,
        meta.status,
        action.type,
      );
    }
  }
  return out;
}

function apply(
  pack: Pack,
  meta: ItemMeta,
  action: Action,
  actor: Actor,
  ctx: TransitionCtx,
): TransitionResult {
  const from = meta.status;
  const out: TransitionResult = {
    meta: { ...meta, updated: ctx.now },
    log: [],
    events: [],
    effects: [],
    sectionWrites: [],
  };
  const who = actor.session;
  const stamp = ctx.now;

  const set = (to: Status, note?: string) => {
    out.meta.status = to;
    if (isTerminal(pack, to)) out.meta.finished_at = ctx.now;
    else delete out.meta.finished_at;
    out.events.push(ev(actor, stamp, meta.id, action.type, from, to, note));
  };

  switch (action.type) {
    case "propose": {
      // Agents and humans may create items, but only as draft (DESIGN §5).
      if (!ruleFor(pack, action, meta, actor, ctx)) fail(from, action.type);
      out.events.push(ev(actor, stamp, meta.id, "propose", from, from));
      return out;
    }

    case "approve_plan": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e, as: action.as });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      // TE-0764: the pack row's app_linked when — the ops layer's verdict
      // names the reason and the nearest App for the refusal
      if (needs(e, "app_linked") && !holds(pack, "app_linked", meta, action, actor, ctx)) {
        const v = ctx.appLink;
        // TE-0888: a foreign-only Touches set is its own verdict — the
        // reason already names the App and its owner workspace
        const detail = v?.foreignOnly
          ? v.reason ?? "Touches resolve only to foreign Apps"
          : `has no App — ${v?.reason ?? "no App link"}` +
            `${v?.nearest ? `; nearest App: ${v.nearest}` : ""}` +
            `; approve with --app <id> or mark it cross-cutting`;
        throw new InvalidTransitionError(
          `cannot approve_plan: ${meta.id} ${detail}`,
          from,
          action.type,
        );
      }
      set(soleTarget(e));
      // TE-0541 / SV5: a unit_approver row records which listed person the
      // human picked — the event's data carries approved_by, the log names it
      const ua = e.by === "unit_approver" ? unitApproval(ctx, meta, e) : undefined;
      const as = action.as?.trim().toLowerCase();
      const person = ua && as ? ua.approvers.find((p) => p.toLowerCase() === as) : undefined;
      out.log.push(
        person ? `- ${stamp} ${who} approved plan as ${person}` : `- ${stamp} ${who} approved plan`,
      );
      if (person) {
        const last = out.events[out.events.length - 1];
        last.data = { ...(last.data ?? {}), approved_by: person };
      }
      return out;
    }

    case "claim": {
      // takeover: an AI-flagged submission (in_review + issues) can be
      // picked up for the fix by any agent on the claim's machine — the
      // holder re-claims or a fresh session takes the claim over. The
      // worktree is machine-local, so cross-machine takeover stays refused.
      // The same applies to an in_progress item whose holder can't act from
      // this daemon (dead session): it would strand otherwise — a session
      // on the claim's machine takes claim, worktree and branch over. A
      // live holder keeps its claim — a second window must not steal work.
      // the pack splits claim into a normal row (ready → in_progress) and
      // takeover rows whose `when` names the takeover paths — a flagged
      // submission or a dead holder on the claim's machine
      const all = entriesFor(pack, action.type);
      const takeoverRow = (e: PackTransition) =>
        needs(e, "takeover_flagged") || needs(e, "takeover_dead_holder");
      const takeoverEntry = all.find(
        (e) => takeoverRow(e) && fromAllowed(pack, e, from) && pathOk(pack, e, meta, action, actor, ctx),
      );
      const normalEntry = all.find(
        (e) => !takeoverRow(e) && fromAllowed(pack, e, from) && pathOk(pack, e, meta, action, actor, ctx),
      );
      const takeover = !!takeoverEntry;
      if (!normalEntry && !takeoverEntry) fail(from, action.type);
      // the pack's `claimable` flag marks the types an actor may not take;
      // their `note` is the refusal line
      const ts = typeSpec(pack, meta.type);
      if (ts?.claimable === false) {
        throw new ClaimRefusedError(ts.note ?? `${meta.type} cannot be claimed`);
      }
      // TE-0537 / SV1: the type class is the claim gate too — entity and
      // container types take no work claims whatever their flags say
      const tclass = packTypeClass(pack, meta.type);
      if (tclass === "entity" || tclass === "container") {
        throw new ClaimRefusedError(`${meta.type} is class '${tclass}' — it takes no claims`);
      }
      if (meta.archived) throw new InvalidTransitionError("cannot claim: item is archived — unarchive first", from, "claim");
      if (actor.kind === "daemon") throw new ForbiddenError("daemon cannot claim");
      if (ctx.planHold) {
        throw new InvalidTransitionError(
          `cannot claim: ${planPauseReason(pack, ctx.planHold, ctx.planHoldStatus)}`,
          from,
          "claim",
        );
      }
      const e = takeoverEntry ?? normalEntry!;
      if (needs(e, "deps_done") && !holds(pack, "deps_done", meta, action, actor, ctx)) {
        throw new InvalidTransitionError("cannot claim: dependencies not done", from, "claim");
      }
      // a takeover fixes a flagged submission: one more failed attempt
      // (may raise the tier — checked below — or run out: the human decides)
      if (takeover && needs(e, "attempts_left")) {
        const f = recordFailure(meta, out, ctx);
        if (f.held) {
          throw new ForbiddenError(
            `takeover: ${out.meta.attempts} failed attempts — out of attempts, the human decides`,
          );
        }
      }
      const need = out.meta.tier;
      if (need && actor.tier && tierRank(actor.tier) < tierRank(need)) {
        throw new ClaimRefusedError(
          `needs a ${need}-tier agent (you are ${actor.tier})${out.meta.attempts ? ` — ${out.meta.attempts} failed attempt(s) so far` : ""}`,
        );
      }
      // the normal row's `unclaimed` condition — takeover rows expect a claim
      if (needs(e, "unclaimed") && !holds(pack, "unclaimed", meta, action, actor, ctx)) {
        throw new ClaimRefusedError(
          `already claimed by ${ctx.claim!.holder} on ${ctx.claim!.machine} — release on ${ctx.claim!.machine} or by the human here`,
          ctx.claim!.holder,
          ctx.claim!.machine,
        );
      }
      set(soleTarget(e));
      // TE-0236: the push flag is one-shot — a successful claim consumes it
      delete out.meta.dispatch_push;
      out.log.push(
        takeover
          ? needs(e, "takeover_dead_holder")
            ? `- ${stamp} ${who} took over from ${ctx.claim!.holder} — its session can't act here`
            : `- ${stamp} ${who} took over the fix${ctx.claim!.holder !== who ? ` (was ${ctx.claim!.holder})` : ""}`
          : `- ${stamp} ${who} claimed`,
      );
      out.effects.push({ type: "write_claim", claim: action.claim });
      out.effects.push({ type: "setup_work" });
      return out;
    }

    case "release": {
      // the daemon sweeps a stale claim under auto_release_after (dead or
      // idle holder) — ops decides when; here it only needs an existing claim
      const e = pathRule(pack, action, meta, actor, ctx)!;
      const claim = gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e })!;
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e), action.note);
      out.log.push(
        `- ${stamp} ${who} released${claim.holder !== who ? ` (was ${claim.holder})` : ""}${action.note ? `: ${action.note}` : ""}`,
      );
      out.effects.push({ type: "delete_claim" });
      out.effects.push({ type: "cleanup_work", keepBranches: true });
      return out;
    }

    case "log": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      out.log.push(`- ${stamp} ${who} ${action.note}`);
      out.events.push(ev(actor, stamp, meta.id, "log", from, from, action.note));
      return out;
    }

    case "ask": {
      const rows = entriesFor(pack, action.type);
      const entries = forType(pack, rows, meta.type);
      if (!entries.length) refuseNoRow(pack, action, meta, rows, from);
      gate(rows[0].by, action.type, actor, ctx, meta, undefined, { entry: rows[0] });
      // the pack rows split a human question (→ waiting) from a peer one
      // (→ stays in_progress) on the peer_question condition
      const e = entries.find(
        (x) => fromAllowed(pack, x, from) && needs(x, "peer_question") === (action.to === "peer"),
      );
      if (!e) fail(from, action.type);
      if (meta.question) {
        throw new InvalidTransitionError("a question is already open", from, action.type);
      }
      delete out.meta.peer_answer;
      if (needs(e, "peer_question")) {
        // GL-0324: peers answer first — the item stays with its holder
        out.meta.question = {
          ...action.question,
          to: "peer",
          ...(ctx.claim?.tier ? { peer_tier: ctx.claim.tier } : {}),
        };
        out.log.push(`- ${stamp} ${who} asked a peer: ${action.question.text}`);
        out.events.push(ev(actor, stamp, meta.id, "ask_peer", from, from, action.question.text));
        return out;
      }
      out.meta.question = action.question;
      set(soleTarget(e));
      out.log.push(`- ${stamp} ${who} asked: ${action.question.text}`);
      return out;
    }

    case "answer_peer": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      const q = meta.question;
      if (!q || (needs(e, "open_peer_question") && !holds(pack, "open_peer_question", meta, action, actor, ctx))) {
        throw new InvalidTransitionError("no open peer question", from, action.type);
      }
      if (actor.session === q.asked_by) {
        throw new ForbiddenError(`${action.type}: you asked it — a peer answers`);
      }
      if (actor.kind === "agent" && tierRank(actor.tier ?? "standard") < tierRank(q.peer_tier ?? "standard")) {
        throw new ForbiddenError(
          `${action.type}: needs a ${q.peer_tier}-tier-or-higher session (you are ${actor.tier ?? "standard"})`,
        );
      }
      delete out.meta.question;
      out.meta.peer_answer = { by: actor.session, text: action.answer, at: ctx.now };
      out.log.push(`- ${stamp} ${who} answered the peer question: ${action.answer}`);
      out.sectionWrites.push({
        heading: "Notes",
        text: `- ${stamp} peer ${actor.session} answered: ${action.answer}\n`,
      });
      out.events.push(ev(actor, stamp, meta.id, "answer_peer", from, from, action.answer));
      return out;
    }

    case "peer_timeout": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      const q = meta.question;
      if (!q || (needs(e, "open_peer_question") && !holds(pack, "open_peer_question", meta, action, actor, ctx))) {
        throw new InvalidTransitionError("no open peer question", from, action.type);
      }
      // strip the peer marker — it is a normal human question now
      const { to: _to, peer_tier: _pt, ...human } = q;
      out.meta.question = human;
      set(soleTarget(e), `peer question unanswered — escalated to the human`);
      out.log.push(`- ${stamp} peer question timed out → waiting for the human`);
      return out;
    }

    case "answer": {
      const rows = entriesFor(pack, action.type);
      if (!forType(pack, rows, meta.type).length) refuseNoRow(pack, action, meta, rows, from);
      gate(rows[0].by, action.type, actor, ctx, meta, undefined, { entry: rows[0] });
      // TE-0259: the question belongs to the item, not to the holder — a
      // released claim (waiting → ready) must not strand it. Any non-terminal
      // status carrying an open question may be answered; from waiting the
      // holder continues in_progress as before, every other status is
      // untouched (a ready item stays ready for dispatch). The pack rows
      // split the two paths on the open_question condition.
      const e = ruleFor(pack, action, meta, actor, ctx);
      if (!e) fail(from, action.type);
      delete out.meta.question;
      if (expandTo(e)) set(soleTarget(e));
      out.log.push(`- ${stamp} ${who} answered → ${action.decisionId}`);
      out.effects.push({
        type: "create_decision",
        decisionId: action.decisionId,
        title: action.decisionTitle,
        // keep what was asked: the item's question is cleared on answer
        ...(meta.question ? { question: meta.question } : {}),
        ...(action.apps?.length ? { apps: action.apps } : {}),
      });
      return out;
    }

    case "record_decision": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      // the human's pick on a review's option buttons — a note for the
      // record, never a status move (answer still owns waiting)
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      out.log.push(`- ${stamp} ${who} picked "${action.decisionTitle}" → ${action.decisionId}`);
      out.effects.push({
        type: "create_decision",
        decisionId: action.decisionId,
        title: action.decisionTitle,
        ...(action.question ? { question: action.question } : {}),
        ...(action.apps?.length ? { apps: action.apps } : {}),
      });
      return out;
    }

    case "change_answer": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      // the human may revise an answer until the item is closed; a closed
      // item's answer is part of the record
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      out.log.push(
        `- ${stamp} ${who} changed answer ${action.decisionId}: "${action.previous}" → "${action.decisionTitle}"`,
      );
      out.events.push(ev(actor, stamp, meta.id, action.type, from, from, action.decisionTitle));
      out.effects.push({
        type: "update_decision",
        decisionId: action.decisionId,
        title: action.decisionTitle,
      });
      return out;
    }

    case "process_decision": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      // TE-0164: a D-record outlives its item — no status gate. The decision
      // file gets `processed:` so the inbox stops listing it; the item's
      // status and question are untouched.
      out.log.push(`- ${stamp} ${who} marked decision ${action.decisionId} processed`);
      out.events.push(ev(actor, stamp, meta.id, action.type, from, from, action.decisionId));
      out.effects.push({ type: "decision_processed", decisionId: action.decisionId });
      return out;
    }

    case "submit": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      // GL-0321: the holder answers the last review's findings. Every `must`
      // needs done or skipped — an unanswered must refuses the submit.
      const findingStates = action.evidence?.finding_states;
      const findings = meta.findings ?? [];
      const stateByFinding = new Map<number, { state: FindingState; reason?: string }>();
      for (const s of findingStates ?? []) {
        if (!Number.isInteger(s.finding) || s.finding < 1 || s.finding > findings.length) {
          throw new InvalidTransitionError(
            `submit: finding ${s.finding} does not exist — the last review left ${findings.length} findings`,
          );
        }
        stateByFinding.set(s.finding, s);
      }
      for (let i = 0; i < findings.length; i++) {
        if (findings[i].severity === "must" && !stateByFinding.has(i + 1)) {
          throw new InvalidTransitionError(
            `submit: must-finding ${i + 1} ("${findings[i].text.slice(0, 60)}") has no state — set it done or skipped (with a reason)`,
          );
        }
      }
      if (stateByFinding.size) {
        out.meta.findings = findings.map((f, i) => {
          const s = stateByFinding.get(i + 1);
          return s ? { ...f, state: s.state, ...(s.reason ? { reason: s.reason } : {}) } : f;
        });
        out.sectionWrites.push({
          heading: "Review",
          text:
            `- ${stamp} ${who} answered findings:\n` +
            [...stateByFinding.entries()]
              .map(([n, s]) => `  ${n}. ${s.state}${s.reason ? ` — ${s.reason}` : ""}`)
              .join("\n") +
            "\n",
        });
      }
      set(soleTarget(e), action.note);
      delete out.meta.ai_review; // a fresh submission starts unreviewed
      delete out.meta.reviewer_selection; // TE-0873: the permission belongs to one submission only
      delete out.meta.auto_accept_off; // …and is eligible for auto-accept again
      delete out.meta.unverified_reason; // a verified resubmit clears the gate mark
      // GL-0360: remember which model produced this submission — on the
      // item and on the submit event's data (metrics reads it later)
      if (actor.model) {
        out.meta.submitted_model = actor.model;
        const last = out.events[out.events.length - 1];
        last.data = { ...(last.data ?? {}), model: actor.model };
      } else delete out.meta.submitted_model;
      out.log.push(`- ${stamp} ${who} submitted for review${action.note ? `: ${action.note}` : ""}`);
      // GF3: the graphify blast-radius hint rides the submit into ## Log —
      // the reviewer and the human see it beside the submission itself
      if (action.evidence?.impact_warning?.trim()) {
        out.log.push(
          `- ${stamp} ${who} graphify impact: ${action.evidence.impact_warning.trim()}`,
        );
      }
      if (action.evidence) {
        const lines: string[] = [];
        for (const c of action.evidence.commits ?? []) lines.push(`- commit ${c}`);
        for (const p of action.evidence.provides ?? []) lines.push(`- provides: ${p}`);
        for (const p of action.evidence.extra_touches ?? [])
          lines.push(
            `- outside scope: ${p}${action.evidence.extra_touches_reason ? ` — ${action.evidence.extra_touches_reason}` : ""}`,
          );
        if (action.evidence.tests) lines.push(`- tests: ${action.evidence.tests}`);
        if (action.evidence.notes) lines.push(`- ${action.evidence.notes}`);
        if (action.evidence.cost) {
          const parts: string[] = [];
          if (action.evidence.cost.model) parts.push(action.evidence.cost.model);
          if (action.evidence.cost.tokens_in !== undefined)
            parts.push(`in=${action.evidence.cost.tokens_in}`);
          if (action.evidence.cost.tokens_out !== undefined)
            parts.push(`out=${action.evidence.cost.tokens_out}`);
          if (action.evidence.cost.usd !== undefined)
            parts.push(`usd=${action.evidence.cost.usd}`);
          if (parts.length) {
            lines.push(`- cost: ${parts.join(" ")}`);
            // the submit event carries the cost too — metrics sums it
            // without parsing the Evidence line (GL-0318)
            const last = out.events[out.events.length - 1];
            last.data = { ...(last.data ?? {}), cost: action.evidence.cost };
          }
        }
        // GL-0349: an unverified submit says so in Evidence and marks the
        // item — the review transition turns it into needs_human
        if (action.evidence.unverified_reason?.trim()) {
          out.meta.unverified_reason = action.evidence.unverified_reason.trim();
          out.sectionWrites.push({
            heading: "Evidence",
            text: `- unverified: ${out.meta.unverified_reason}\n`,
          });
        }
        if (lines.length) out.sectionWrites.push({ heading: "Evidence", text: lines.join("\n") + "\n" });
        // TE-0178: one short summary for the human under its own managed
        // section — ops folds old-style what/how/notes into it. Callers
        // that skip ops still render their what/how lines for one release.
        const humanLines: string[] = [];
        if (action.evidence.summary?.trim()) humanLines.push(`- summary: ${action.evidence.summary.trim()}`);
        else {
          if (action.evidence.what?.trim()) humanLines.push(`- what: ${action.evidence.what.trim()}`);
          if (action.evidence.how?.trim()) humanLines.push(`- how: ${action.evidence.how.trim()}`);
        }
        if (humanLines.length)
          out.sectionWrites.push({ heading: "For the human", text: humanLines.join("\n") + "\n" });
        // the submitter's own walkthrough, kept per submission like Handoff
        if (action.evidence.walkthrough?.trim()) {
          out.sectionWrites.push({
            heading: "Walkthrough",
            text: `### ${stamp} ${who}\n\n${action.evidence.walkthrough.trim()}\n\n`,
          });
        }
      }
      return out;
    }

    case REVIEW_ACTION: {
      // TE-0176: the human's review is the send-back button — issues verdict
      // only, and never capped (the human is the cap). Agents get the full
      // peer-review flow through requireReviewer.
      const humanBack = actor.kind === "human";
      if (humanBack) {
        if (!holds(pack, "verdict_issues", meta, action, actor, ctx))
          throw new ForbiddenError(
            "ok reviews are agent-only — the human's review is the send-back (verdict issues; accept/reject cover the rest)",
          );
      }
      // the verdict picks the pack row — ok by a peer_reviewer, issues by
      // reviewer_or_human — and its `by` names the gate to run
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      const verdict = `${action.verdict}${action.note ? `: ${action.note}` : ""}`;
      // TE-0175: issues is the one send-back path — a live holder on this
      // machine keeps the claim and fixes; a dead or outgrown holder loses
      // it to `ready` (branch kept); attempts exhausted → `hold`. A claim
      // on another machine is a synced copy that may be stale, so the item
      // stays in_review and the claim is never touched from here. Past
      // MAX_AI_BOUNCES in a row the same applies: in_review for the human.
      const issues = holds(pack, "verdict_issues", meta, action, actor, ctx);
      const capped = issues && !humanBack && (ctx.priorBounces ?? 0) >= MAX_AI_BOUNCES;
      const otherMachine = issues && !!ctx.claim && ctx.claim.machine !== actor.machine;
      if (issues && !capped && ctx.claim) {
        const f = recordFailure(meta, out, ctx);
        const outgrown =
          !!f.escalated && !!ctx.claim.tier && tierRank(ctx.claim.tier) < tierRank(f.escalated);
        if (otherMachine) {
          // DE-0250: the send-back counts as an attempt (attempts and the
          // tier move, as the old bounce did) — but the synced remote claim
          // is never touched: the item stays in_review for that machine
          out.events.push(ev(actor, stamp, meta.id, REVIEW_ACTION, from, from, verdict));
          out.log.push(`- ${stamp} ${who} sent the submission back with issues (attempt ${out.meta.attempts})`);
          out.log.push(`- ${stamp} holder ${ctx.claim.holder}@${ctx.claim.machine} is on another machine — claim left for it`);
          if (f.escalated) out.log.push(`- ${stamp} escalated → tier ${f.escalated}`);
          if (f.held) out.log.push(`- ${stamp} ${out.meta.attempts} failed attempts — the item stays in review for the human`);
        } else {
          if (f.held) set(flagTarget(pack, e, "pauses"), `stuck after ${out.meta.attempts} attempts: ${action.note ?? "issues"}`);
          else if (outgrown || ctx.holderAway === true) set(baseOfFlagTarget(pack, e, "pauses"), verdict);
          else set(baseOfFlagTarget(pack, e, "awaiting"), verdict);
          if (f.held || outgrown || ctx.holderAway === true) {
            out.effects.push({ type: "delete_claim" });
            out.effects.push({ type: "cleanup_work", keepBranches: true });
          }
          out.log.push(`- ${stamp} ${who} sent the submission back with issues (attempt ${out.meta.attempts})`);
          if (ctx.holderAway === true && !f.held && !outgrown)
            out.log.push(`- ${stamp} claim released — holder ${ctx.claim.holder}@${ctx.claim.machine} can't act from here`);
          if (f.escalated)
            out.log.push(`- ${stamp} escalated → tier ${f.escalated}${outgrown ? " (claim released for a stronger agent)" : ""}`);
          if (f.held) out.log.push(`- ${stamp} on hold: ${out.meta.attempts} failed attempts — the human decides`);
        }
      } else {
        out.events.push(ev(actor, stamp, meta.id, REVIEW_ACTION, from, from, verdict));
        if (capped) out.log.push(`- ${stamp} ${ctx.priorBounces} issues verdicts in a row — the item stays in review for the human`);
        if (otherMachine && ctx.claim)
          out.log.push(`- ${stamp} holder ${ctx.claim.holder}@${ctx.claim.machine} is on another machine — claim left for it`);
      }
      // the human's send-back never flags needs_human — the human decided
      const flagHuman = !humanBack && !!(action.needs_human || capped || meta.unverified_reason);
      const reviewerPermission = reviewerSessionPermission(meta.reviewer_selection, actor);
      out.meta.ai_review = {
        verdict: action.verdict,
        reviewed_by: actor.session,
        ...(actor.tier ? { reviewer_tier: actor.tier } : {}),
        ...(actor.model ? { reviewer_model: actor.model } : {}),
        ...(reviewerPermission
          ? { human_permission: { by: reviewerPermission.by, at: reviewerPermission.at } }
          : {}),
        reviewed_at: ctx.now,
        ...(action.note ? { note: action.note } : {}),
        ...(action.summary ? { summary: action.summary } : {}),
        // GL-0349: an unverified submission is never auto-accepted — every
        // review on it is needs_human, whatever the verdict; at the issues
        // cap the item waits for the human the same way
        ...(flagHuman ? { needs_human: true } : {}),
        ...(action.report ? { report: action.report } : {}),
        ...(action.ask_human ? { ask_human: action.ask_human } : {}),
        // TE-0397 / K-f: the reviewer's answers to the inherited
        // review_questions — ops.review refuses a missing one naming the
        // question; the answers ride on the review so the human reads
        // which rule the reviewer checked
        ...(action.answers?.length ? { answers: action.answers } : {}),
      };
      // GL-0365: the reviewer table keys verdicts by model
      if (actor.model && out.events.length) {
        const last = out.events[out.events.length - 1];
        last.data = { ...(last.data ?? {}), model: actor.model };
      }
      out.log.push(
        `- ${stamp} ${who} ${humanBack ? "sent the submission back" : `ai-reviewed ${verdict}`}${flagHuman ? " (needs the human's call)" : ""}`,
      );
      // the Review section reads for the human first: summary, detail after
      out.sectionWrites.push({
        heading: "Review",
        text: action.summary
          ? `- ${stamp} ${who} ${action.verdict}${flagHuman ? " — needs your call" : ""} — ${action.summary}\n`
          : `- ${stamp} ${who} ${verdict}${flagHuman ? " (needs the human's call)" : ""}\n`,
      });
      // TE-0397 / K-f: the answers to the inherited review_questions sit
      // next to the verdict so the human reads which rule was checked
      if (action.answers?.length) {
        out.sectionWrites.push({
          heading: "Review",
          text:
            `  answered:\n` +
            action.answers.map((a) => `  - ${a.source}: ${a.answer}`).join("\n") +
            "\n",
        });
      }
      // GL-0321: a new review replaces the findings checklist; a review
      // without findings clears the old list (it was already answered).
      // TE-0178 compat: an old-style report, note and ask_human options
      // render inside the same numbered list for one release — only real
      // findings land on meta.findings (the holder answers those). The
      // report's non-empty lines become numbered items, the note shows
      // once, here (DE-0252).
      const compatFindings: string[] = [];
      for (const line of action.report?.split("\n") ?? []) {
        const t = line.trim();
        if (t) compatFindings.push(`[report] ${t}`);
      }
      if (action.note?.trim()) compatFindings.push(`[note] ${action.note.trim()}`);
      for (const o of action.ask_human?.options ?? []) compatFindings.push(`[option] ${o}`);
      if (action.findings?.length || compatFindings.length) {
        if (action.findings?.length) out.meta.findings = action.findings;
        else delete out.meta.findings;
        const numbered = [
          ...(action.findings ?? []).map(
            (f) => `[${f.severity}] ${f.text}${f.where ? ` (${f.where})` : ""}`,
          ),
          ...compatFindings,
        ];
        out.sectionWrites.push({
          heading: "Review",
          text: `  findings:\n` + numbered.map((t, i) => `  ${i + 1}. ${t}`).join("\n") + "\n",
        });
      } else {
        delete out.meta.findings;
      }
      return out;
    }

    case "withdraw": {
      // holder only: pulls the submission back to keep working before the
      // human looks at it — the claim and the worktree stay
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e));
      out.log.push(`- ${stamp} ${who} withdrew the submission to keep working`);
      return out;
    }

    case "handoff": {
      // by: holder_agent — the claim must exist (and an agent must hold it);
      // the agent half lands after the status check, like the human's release
      const e = pathRule(pack, action, meta, actor, ctx)!;
      requireHolder(actor, ctx, action.type);
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      if (actor.kind !== "agent") throw new ForbiddenError("handoff is for agent sessions (the human has release)");
      const f = recordFailure(meta, out, ctx);
      if (f.held) set(flagTarget(pack, e, "pauses"), `stuck after ${out.meta.attempts} attempts: ${action.problem}`);
      else set(baseOfFlagTarget(pack, e, "pauses"), action.problem);
      out.effects.push({ type: "delete_claim" });
      out.effects.push({ type: "cleanup_work", keepBranches: true });
      const lines = [
        `### ${stamp} ${who}${actor.tier ? ` (${actor.tier})` : ""} — attempt ${out.meta.attempts}`,
        `- **Problem:** ${action.problem}`,
        `- **Tried:** ${action.tried}`,
        ...(action.state ? [`- **State:** ${action.state}`] : []),
        ...(action.next ? [`- **Next:** ${action.next}`] : []),
      ];
      out.sectionWrites.push({ heading: "Handoff", text: lines.join("\n") + "\n" });
      out.log.push(`- ${stamp} ${who} handed off (attempt ${out.meta.attempts}): ${action.problem}`);
      if (f.escalated) out.log.push(`- ${stamp} escalated → tier ${f.escalated}`);
      if (f.held) out.log.push(`- ${stamp} on hold: ${out.meta.attempts} failed attempts — the human decides`);
      return out;
    }

    case "vet": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, "vet is an agent-only action (the human approves)", { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      if (needs(e, "tiered_draft") && !holds(pack, "tiered_draft", meta, action, actor, ctx)) {
        throw new InvalidTransitionError("vet: only drafts proposed by a tiered (light) session need vetting", from, action.type);
      }
      if (tierRank(actor.tier) <= tierRank(meta.authored_tier)) {
        throw new ForbiddenError(`vet needs a session above ${meta.authored_tier} tier (declare tier at hello)`);
      }
      if (action.verdict === "ok") out.meta.vetted_by = actor.session;
      const text = `${action.verdict}${action.note ? `: ${action.note}` : ""}`;
      out.events.push(ev(actor, stamp, meta.id, "vet", from, from, text));
      out.log.push(`- ${stamp} ${who} vetted ${text}`);
      out.sectionWrites.push({ heading: "Review", text: `- ${stamp} ${who} vet ${text}\n` });
      return out;
    }

    case "set_tier": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      if (action.tier) out.meta.tier = action.tier;
      else delete out.meta.tier;
      if (action.reset) delete out.meta.attempts;
      const what = `${action.tier ?? "any"}${action.reset ? ", attempts reset" : ""}`;
      out.events.push(ev(actor, stamp, meta.id, action.type, from, from, what));
      out.log.push(`- ${stamp} ${who} set tier ${what}`);
      return out;
    }

    case "accept": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e));
      out.log.push(`- ${stamp} ${who} accepted`);
      out.effects.push({ type: "merge_required" });
      out.effects.push({ type: "delete_claim" });
      out.effects.push({ type: "cleanup_work" });
      return out;
    }

    case "reject": {
      const rows = entriesFor(pack, action.type);
      const [sendBack, unapprove] = forType(pack, rows, meta.type);
      if (!sendBack && !unapprove) refuseNoRow(pack, action, meta, rows, from);
      gate(rows[0].by, action.type, actor, ctx, meta, undefined, { entry: rows[0] });
      const e = [sendBack, unapprove].find((x) => x && fromAllowed(pack, x, from));
      if (!e) fail(from, action.type);
      if (e === sendBack) {
        if (action.release) {
          set(baseOfFlagTarget(pack, e, "pauses"), action.reason);
          out.log.push(
            `- ${stamp} ${who} rejected submission and released the claim${action.reason ? `: ${action.reason}` : ""}`,
          );
          if (ctx.claim) {
            out.effects.push({ type: "delete_claim" });
            out.effects.push({ type: "cleanup_work", keepBranches: true });
          }
          return out;
        }
        set(baseOfFlagTarget(pack, e, "awaiting"), action.reason);
        out.log.push(`- ${stamp} ${who} rejected submission${action.reason ? `: ${action.reason}` : ""}`);
        return out;
      }
      set(soleTarget(e), action.reason);
      out.log.push(`- ${stamp} ${who} un-approved${action.reason ? `: ${action.reason}` : ""}`);
      return out;
    }

    case "merge_conflict": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e), action.conflicts.join(", "));
      out.log.push(
        `- ${stamp} merge conflict on accept → back to agent: ${action.conflicts.join(", ")}`,
      );
      return out;
    }

    case "flag_drop": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, "flag_drop is an agent-only action (the human has drop)", { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      out.meta.drop_request = {
        by: actor.session,
        ...(action.reason ? { reason: action.reason } : {}),
        at: stamp,
      };
      out.events.push(ev(actor, stamp, meta.id, action.type, from, from, action.reason));
      out.log.push(`- ${stamp} ${who} flagged for drop${action.reason ? `: ${action.reason}` : ""}`);
      return out;
    }

    case "unflag_drop": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (needs(e, "drop_flagged") && !holds(pack, "drop_flagged", meta, action, actor, ctx)) {
        throw new InvalidTransitionError("cannot unflag_drop: not flagged for drop", from, action.type);
      }
      delete out.meta.drop_request;
      out.events.push(ev(actor, stamp, meta.id, action.type, from, from));
      out.log.push(`- ${stamp} ${who} dismissed the drop flag — kept`);
      return out;
    }

    case "drop": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      delete out.meta.drop_request;
      set(soleTarget(e), action.reason);
      out.log.push(`- ${stamp} ${who} dropped${action.reason ? `: ${action.reason}` : ""}`);
      if (ctx.claim) {
        out.effects.push({ type: "delete_claim" });
        out.effects.push({ type: "cleanup_work" });
      }
      return out;
    }

    case "complete": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      delete out.meta.question;
      set(soleTarget(e), action.note);
      out.log.push(`- ${stamp} ${who} marked done (from ${from})${action.note ? `: ${action.note}` : ""}`);
      if (ctx.claim) {
        out.effects.push({ type: "delete_claim" });
        out.effects.push({ type: "cleanup_work", keepBranches: true });
      }
      return out;
    }

    case HOLD_ACTION: {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e), action.reason);
      out.log.push(`- ${stamp} ${who} put on hold (from ${from})${action.reason ? `: ${action.reason}` : ""}`);
      if (from === targetOf(pack, "submit") && ctx.claim) {
        // a parked review frees the claim; the submission's branches stay
        out.effects.push({ type: "delete_claim" });
        out.effects.push({ type: "cleanup_work", keepBranches: true });
      }
      return out;
    }

    case "unhold": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e));
      out.log.push(`- ${stamp} ${who} resumed from hold → ready`);
      return out;
    }

    case "to_draft": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e), action.reason);
      out.log.push(`- ${stamp} ${who} moved back to draft (from ${from})${action.reason ? `: ${action.reason}` : ""}`);
      // a done item shouldn't hold a claim, but don't let a stale one
      // block the reopened item's next claim
      if (ctx.claim) {
        out.effects.push({ type: "delete_claim" });
        out.effects.push({ type: "cleanup_work", keepBranches: true });
      }
      return out;
    }

    case "archive": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (needs(e, "not_archived") && !holds(pack, "not_archived", meta, action, actor, ctx)) {
        throw new InvalidTransitionError("already archived", from, action.type);
      }
      if (needs(e, "unclaimed") && ctx.claim) {
        throw new InvalidTransitionError(`cannot archive: claimed by ${ctx.claim.holder} — release first`, from, action.type);
      }
      out.meta.archived = true;
      out.meta.archived_at = ctx.now;
      out.events.push(ev(actor, stamp, meta.id, "archive", from, from, action.reason));
      out.log.push(`- ${stamp} ${who} archived (status ${from})${action.reason ? `: ${action.reason}` : ""}`);
      return out;
    }

    case "unarchive": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (needs(e, "archived") && !holds(pack, "archived", meta, action, actor, ctx)) {
        throw new InvalidTransitionError("not archived", from, action.type);
      }
      delete out.meta.archived;
      delete out.meta.archived_at;
      out.events.push(ev(actor, stamp, meta.id, "unarchive", from, from));
      out.log.push(`- ${stamp} ${who} unarchived (status ${from})`);
      return out;
    }

    case "star": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      const color = action.color ?? "yellow";
      if (needs(e, "not_same_star_color") && meta.star_color === color) {
        throw new InvalidTransitionError(`already starred ${color}`, from, action.type);
      }
      delete (out.meta as Record<string, unknown>).starred; // legacy boolean → star_color
      out.meta.star_color = color;
      out.meta.starred_at = ctx.now;
      out.meta.updated = meta.updated; // a bookmark isn't an edit — keeps the card's place in date-sorted views
      out.events.push(ev(actor, stamp, meta.id, "star", from, from, color));
      out.log.push(`- ${stamp} ${who} starred ${color} (status ${from})`);
      return out;
    }

    case "unstar": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (needs(e, "starred") && !holds(pack, "starred", meta, action, actor, ctx)) {
        throw new InvalidTransitionError("not starred", from, action.type);
      }
      delete out.meta.star_color;
      delete out.meta.starred_at;
      delete (out.meta as Record<string, unknown>).starred; // legacy boolean → star_color
      out.meta.updated = meta.updated; // a bookmark isn't an edit — keeps the card's place in date-sorted views
      out.events.push(ev(actor, stamp, meta.id, "unstar", from, from));
      out.log.push(`- ${stamp} ${who} unstarred (status ${from})`);
      return out;
    }

    case "dispatch_block": {
      // TE-0208: the daemon's per-item breaker (two failed runs) or the
      // human blocks an item from dispatch — status untouched.
      // TE-0237: an agent may self-eject — holder only, so a session can
      // never block another agent's work; the human's unblock lifts it.
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      out.meta.dispatch_blocked = {
        reason: action.reason,
        at: stamp,
        by: actor.session,
        actor: actor.kind,
      };
      out.events.push(ev(actor, stamp, meta.id, "dispatch_block", from, from, action.reason));
      out.log.push(`- ${stamp} ${who} blocked dispatch: ${action.reason}`);
      return out;
    }

    case "dispatch_unblock": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, `${action.type} is a daemon/human action`, { entry: e });
      if (needs(e, "dispatch_blocked") && !holds(pack, "dispatch_blocked", meta, action, actor, ctx))
        throw new InvalidTransitionError("not dispatch_blocked", from, action.type);
      delete out.meta.dispatch_blocked;
      out.events.push(ev(actor, stamp, meta.id, "dispatch_unblock", from, from));
      out.log.push(`- ${stamp} ${who} unblocked dispatch`);
      return out;
    }

    case "dispatch_push": {
      // TE-0236: the human's per-item queue lever — the positive mirror of
      // dispatch_blocked. A work pick admits the item past the filter;
      // the flag is one-shot and clears on claim.
      // TE-0277: a narrower row also guards items in the review status —
      // it carries `unreviewed` as a refusal `when`, so the entry is picked
      // by the from-status too (ruleFor), not by path conditions alone.
      const e = ruleFor(pack, action, meta, actor, ctx) ?? pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, `${action.type} is a daemon/human action`, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      if (needs(e, "unreviewed") && !holds(pack, "unreviewed", meta, action, actor, ctx)) {
        throw new InvalidTransitionError("cannot dispatch_push: already reviewed", from, action.type);
      }
      // TE-0537 / SV1: dispatch is for work — entity and container types
      // never enter the launcher queue
      const pclass = packTypeClass(pack, meta.type);
      if (pclass === "entity" || pclass === "container") {
        throw new InvalidTransitionError(
          `cannot dispatch_push: ${meta.type} is class '${pclass}'`,
          from,
          action.type,
        );
      }
      out.meta.dispatch_push = { at: stamp, by: actor.session };
      out.events.push(ev(actor, stamp, meta.id, "dispatch_push", from, from));
      out.log.push(`- ${stamp} ${who} pushed to dispatch`);
      return out;
    }

    case "dispatch_unpush": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, `${action.type} is a daemon/human action`, { entry: e });
      if (needs(e, "dispatch_pushed") && !holds(pack, "dispatch_pushed", meta, action, actor, ctx))
        throw new InvalidTransitionError("not dispatch_push", from, action.type);
      delete out.meta.dispatch_push;
      out.events.push(ev(actor, stamp, meta.id, "dispatch_unpush", from, from));
      out.log.push(`- ${stamp} ${who} unpushed from dispatch`);
      return out;
    }

    case "dispatch_reset": {
      // TE-0209: the human cleared the dispatcher's in-memory state for the
      // item (tried versions, fix count, failure count) — Log line only
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, `${action.type} is a daemon/human action`, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      out.events.push(ev(actor, stamp, meta.id, "dispatch_reset", from, from));
      out.log.push(`- ${stamp} ${who} reset dispatch state`);
      return out;
    }

    case "plan_auto_done": {
      const rows = entriesFor(pack, action.type);
      gate(rows[0].by, action.type, actor, ctx, meta, undefined, { entry: rows[0] });
      const e =
        forType(pack, rows, meta.type).find((r) => pathOk(pack, r, meta, action, actor, ctx)) ??
        refuseNoRow(pack, action, meta, rows, from);
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e));
      out.log.push(`- ${stamp} auto-completed: every part and problem finished`);
      return out;
    }

    case "source_auto_done": {
      const rows = entriesFor(pack, action.type);
      gate(rows[0].by, action.type, actor, ctx, meta, undefined, { entry: rows[0] });
      const e =
        forType(pack, rows, meta.type).find((r) => pathOk(pack, r, meta, action, actor, ctx)) ??
        refuseNoRow(pack, action, meta, rows, from);
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e));
      out.log.push(`- ${stamp} auto-completed: every referrer finished`);
      return out;
    }

    case "source_ready": {
      // TE-0180: a captured source lands ready under its capturer's name —
      // saving the record is the gate, so any actor kind may do it
      const rows = entriesFor(pack, action.type);
      gate(rows[0].by, action.type, actor, ctx, meta, undefined, { entry: rows[0] });
      const e =
        forType(pack, rows, meta.type).find((r) => pathOk(pack, r, meta, action, actor, ctx)) ??
        refuseNoRow(pack, action, meta, rows, from);
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e));
      out.log.push(`- ${stamp} ${who} saved the ${meta.type}`);
      return out;
    }

    case "undrop": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      // back to the type's start: drop already deleted the claim and tore
      // the work down, so a work type needs a fresh approve_plan before it
      // can be claimed; a source's declared lifecycle lands it on ready
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      set(soleTarget(e));
      out.log.push(`- ${stamp} ${who} restored from ${from}`);
      return out;
    }

    case "drop_orphan_claim": {
      const e = pathRule(pack, action, meta, actor, ctx)!;
      gate(e.by, action.type, actor, ctx, meta, undefined, { entry: e });
      if (!fromAllowed(pack, e, from)) fail(from, action.type);
      if (needs(e, "claimed") && !ctx.claim) {
        throw new InvalidTransitionError(`cannot drop_orphan_claim: ${meta.id} has no claim`, from, action.type);
      }
      out.events.push(ev(actor, stamp, meta.id, action.type, from, from));
      out.log.push(`- ${stamp} daemon removed the claim on the finished item`);
      out.effects.push({ type: "delete_claim" });
      out.effects.push({ type: "cleanup_work", keepBranches: true });
      return out;
    }
  }
}

/* ---------------------------------------------------------------------------
 * TE-0278 (B7): what an actor may do on an item — the kernel's answer to the
 * web action bar and to agents. availableActions walks the pack transitions
 * for the item's type and runs each row's representative call through the
 * SAME transition() a real call runs: an `ok` entry's call succeeds, a
 * refused entry's call throws `reason`. The answer and the call can never
 * drift apart.
 * ------------------------------------------------------------------------ */

/** One UI hint on a pack transition row — the web action bar reads it, the kernel ignores it. */
export type UiHint = {
  label?: LocalizedText;
  icon?: string;
  group?: string;
  variant?: string;
  types?: string[] | { not: string[] };
  statuses?: string[] | { not: string[] };
  claimed?: boolean;
  archived?: boolean;
  refused?: boolean;
  confirm?: string | { title?: string; message: string; ok?: string; danger?: boolean };
  prompt?: string | { title: string; label?: string; field?: string };
  body?: Record<string, unknown>;
  name?: string;
};

export interface ActionAvailability {
  /** the pack action the caller fires (POST /api/items/:id/<name>, or the agent tool) */
  action: string;
  /** the representative call the kernel probed — a caller may fire it verbatim */
  call: Action;
  /** payload fields the representative call carried — a variant merges them into its body; a per-click human pick (a unit_approver row's `as`) is never prefilled — the ui prompt supplies it */
  params?: Record<string, unknown>;
  /** the call would be admitted */
  ok: boolean;
  /** the refusal the same call raises — the typed error's message */
  reason?: string;
  /** the governing pack row's UI hints, filtered to this item's type */
  ui?: UiHint[];
}

/**
 * One representative call per action — the payload a caller needs for the
 * probe to stand for a real call. Payload-dependent `when`s are added per
 * row in probeFor.
 */
const PROBE_PAYLOAD: Record<string, (meta: ItemMeta, actor: Actor, ctx: TransitionCtx) => Action> = {
  propose: () => ({ type: "propose" }),
  approve_plan: () => ({ type: "approve_plan" }),
  claim: (meta, actor, ctx) => ({
    type: "claim",
    claim: {
      item: meta.id,
      holder: actor.session,
      actor: actor.kind === "human" ? "human" : "agent",
      machine: actor.machine,
      targets: meta.targets ?? [],
      claimed_at: ctx.now,
      last_seen: ctx.now,
      ...(actor.tier ? { tier: actor.tier } : {}),
    },
  }),
  release: () => ({ type: "release" }),
  log: (_m, actor) => ({ type: "log", note: `note from ${actor.session}` }),
  ask: (_m, actor, ctx) => ({
    type: "ask",
    question: { text: "?", asked_by: actor.session, asked_at: ctx.now },
  }),
  answer_peer: () => ({ type: "answer_peer", answer: "yes" }),
  peer_timeout: () => ({ type: "peer_timeout" }),
  answer: () => ({ type: "answer", decisionId: "D-0", decisionTitle: "?" }),
  record_decision: () => ({ type: "record_decision", decisionId: "D-0", decisionTitle: "?" }),
  change_answer: () => ({ type: "change_answer", decisionId: "D-0", decisionTitle: "?", previous: "?" }),
  process_decision: () => ({ type: "process_decision", decisionId: "D-0" }),
  submit: () => ({ type: "submit" }),
  review: () => ({ type: REVIEW_ACTION, verdict: "ok" }),
  withdraw: () => ({ type: "withdraw" }),
  handoff: () => ({ type: "handoff", problem: "?", tried: "?" }),
  vet: () => ({ type: "vet", verdict: "ok" }),
  set_tier: () => ({ type: "set_tier" }),
  accept: () => ({ type: "accept" }),
  reject: () => ({ type: "reject" }),
  flag_drop: () => ({ type: "flag_drop" }),
  unflag_drop: () => ({ type: "unflag_drop" }),
  drop: () => ({ type: "drop" }),
  undrop: () => ({ type: "undrop" }),
  complete: () => ({ type: "complete" }),
  hold: () => ({ type: HOLD_ACTION }),
  unhold: () => ({ type: "unhold" }),
  to_draft: () => ({ type: "to_draft" }),
  archive: () => ({ type: "archive" }),
  unarchive: () => ({ type: "unarchive" }),
  star: () => ({ type: "star" }),
  unstar: () => ({ type: "unstar" }),
  dispatch_block: () => ({ type: "dispatch_block", reason: "manual block" }),
  dispatch_unblock: () => ({ type: "dispatch_unblock" }),
  dispatch_push: () => ({ type: "dispatch_push" }),
  dispatch_unpush: () => ({ type: "dispatch_unpush" }),
  dispatch_reset: () => ({ type: "dispatch_reset" }),
  plan_auto_done: () => ({ type: "plan_auto_done" }),
  source_auto_done: () => ({ type: "source_auto_done" }),
  source_ready: () => ({ type: "source_ready" }),
  merge_conflict: () => ({ type: "merge_conflict", conflicts: [] }),
  drop_orphan_claim: () => ({ type: "drop_orphan_claim" }),
};

/**
 * The row's representative call: the canonical payload plus the fields the
 * row's path `when`s pick on (verdict_ok / verdict_issues select the review
 * verdict, peer_question the ask's target) — the probe lands on the row it
 * was built from.
 */
const probeFor = (
  e: PackTransition,
  meta: ItemMeta,
  actor: Actor,
  ctx: TransitionCtx,
): { action: Action; params?: Record<string, unknown> } => {
  const params: Record<string, unknown> = {};
  if (needs(e, "verdict_ok")) params.verdict = "ok";
  if (needs(e, "verdict_issues")) params.verdict = "issues";
  if (needs(e, "peer_question")) params.to = "peer";
  // TE-0541 / SV5: a unit_approver approve row needs `as` — the probe picks
  // the first listed approver so the call stands for a real one. TE-0555:
  // `as` stays out of the returned params — it is the human's pick per
  // click, not a prefill; the row's ui prompt on field `as` supplies it
  // (load.ts refuses a firable hint that does not ask for it)
  let asProbe: string | undefined;
  if (e.action === "approve_plan" && e.by === "unit_approver") {
    asProbe = unitApproval(ctx, meta, e)?.approvers[0];
  }
  const action = {
    ...PROBE_PAYLOAD[e.action](meta, actor, ctx),
    ...params,
    ...(asProbe !== undefined ? { as: asProbe } : {}),
  } as Action;
  return { action, params: Object.keys(params).length ? params : undefined };
};

/** a hint's display scopes — lists admit, `{not}` excludes; absent = every item */
const uiCovers = (u: UiHint, meta: ItemMeta, ctx: TransitionCtx): boolean => {
  if (
    u.types !== undefined &&
    (Array.isArray(u.types) ? !u.types.includes(meta.type) : u.types.not.includes(meta.type))
  ) {
    return false;
  }
  if (
    u.statuses !== undefined &&
    (Array.isArray(u.statuses)
      ? !u.statuses.includes(meta.status)
      : u.statuses.not.includes(meta.status))
  ) {
    return false;
  }
  if (u.claimed !== undefined && u.claimed !== Boolean(ctx.claim)) return false;
  if (u.archived !== undefined && u.archived !== Boolean(meta.archived)) return false;
  return true;
};

/**
 * The actions `actor` may fire on `meta` now, in pack-table order: every
 * distinct representative call the pack rows imply, probed through
 * transition(). The probe never writes — transition() copies the meta —
 * so this is a pure read of what calls would do.
 */
export function availableActions(
  meta: ItemMeta,
  actor: Actor,
  ctx: TransitionCtx,
  pack: Pack = PACK,
): ActionAvailability[] {
  const out: ActionAvailability[] = [];
  const seen = new Set<string>();
  for (const row of forType(pack, pack.transitions, meta.type)) {
    if (!PROBE_PAYLOAD[row.action]) continue;
    const probe = probeFor(row, meta, actor, ctx);
    const key = `${row.action} ${JSON.stringify(probe.params ?? null)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: ActionAvailability = {
      action: row.action,
      call: probe.action,
      params: probe.params,
      ok: true,
    };
    try {
      probeDepth++;
      transition(meta, probe.action, actor, ctx, pack);
    } catch (e) {
      entry.ok = false;
      entry.reason = e instanceof Error ? e.message : String(e);
    } finally {
      probeDepth--;
    }
    // the row the same call governs through (ruleFor: from-status + path
    // `when`s, first in pack order — the way dispatch_push picks the narrow
    // in_review row); a refused entry reports its originating row's hints —
    // but only the ones marked `refused`, drawn disabled by the UI
    const governing = entry.ok ? ruleFor(pack, probe.action, meta, actor, ctx) : undefined;
    const ui = (governing ?? row).ui;
    const hints = (Array.isArray(ui) ? ui : ui ? [ui] : []).filter(
      (u) => uiCovers(u, meta, ctx) && (entry.ok || u.refused === true),
    );
    if (hints.length) entry.ui = hints;
    out.push(entry);
  }
  return out;
}

/** The automatic row that is due on a node, with the call and its pure result. */
export interface DueAutoTransition {
  /** the pack row whose `auto` mark fired */
  row: PackTransition;
  /** the representative call the daemon performs */
  action: Action;
  /** the same call's pure transition result — status, log, events, effects */
  result: TransitionResult;
}

/**
 * TE-0456: the first automatic transition due on `meta` now. The scan is
 * the transition table's own order, narrowed to rows marked `auto` that
 * the node's type and current status admit; each candidate's representative
 * call is probed through the SAME transition() a performed call runs, so
 * every `when` clause — declared field conditions, kernel conditions and
 * date-driven flags off `ctx.now` — decides exactly as it does for a
 * human or agent call. One answer only: a second due row waits for the
 * next sweep tick, so a chain cannot run away inside one scan.
 */
export function dueAutoTransition(
  meta: ItemMeta,
  actor: Actor,
  ctx: TransitionCtx,
  pack: Pack = PACK,
): DueAutoTransition | undefined {
  const rows = forType(
    pack,
    pack.transitions.filter((t) => t.auto === true),
    meta.type,
  );
  for (const row of rows) {
    if (!fromAllowed(pack, row, meta.status)) continue;
    if (!PROBE_PAYLOAD[row.action]) continue;
    const probe = probeFor(row, meta, actor, ctx);
    // the sweep contract is stronger than row selection: EVERY declared
    // `when` on an automatic row must hold now, not only the clauses the
    // action's own case checks. Date flags read ctx.now through holds().
    if (!(row.when ?? []).every((c) => holds(pack, c, meta, probe.action, actor, ctx))) continue;
    try {
      probeDepth++;
      const result = transition(meta, probe.action, actor, ctx, pack);
      return { row, action: probe.action, result };
    } catch {
      // a row whose conditions do not hold is not due — the next row decides
    } finally {
      probeDepth--;
    }
  }
  return undefined;
}

/**
 * TE-0460 — spawn recurrence. A type may declare
 * `spawns: {on, template, memory}`: when the date-driven flag `on` arms
 * on a node of the type, the daemon sweep creates one fresh item from the
 * object stored in the `template` field, then writes the Clock time into
 * the `memory` field. The memory write is the exactly-once witness: a
 * later sweep compares the armed occurrence's trigger time against it and
 * stands down. Under `recur` the trigger of the latest occurrence alone
 * is live, so a clock jump over several cadences yields one spawn — never
 * one per missed period. Pure, like dueAutoTransition: the daemon owns
 * the writes.
 */
export interface DueSpawn {
  /** the flag that armed */
  on: string;
  /** the node field holding the item template object */
  templateField: string;
  /** the node field the witness write lands in */
  memoryField: string;
  /** the template object the item is created from — not validated here */
  template: Record<string, unknown>;
  /** epoch ms of the armed occurrence — the witness compares against it */
  triggerMs: number;
}

export function dueSpawn(
  meta: ItemMeta,
  ctx: TransitionCtx,
  pack: Pack = PACK,
): DueSpawn | undefined {
  const spec = typeSpec(pack, meta.type)?.spawns;
  if (!spec) return undefined;
  const nowMs = Date.parse(ctx.now);
  if (!Number.isFinite(nowMs)) return undefined;
  const rec = meta as unknown as Record<string, unknown>;
  const triggers = dateFlagTriggers(pack, rec, nowMs, spec.on);
  if (!triggers.length) return undefined;
  const triggerMs = triggers[triggers.length - 1];
  const memMs = Date.parse(String(rec[spec.memory] ?? ""));
  if (Number.isFinite(memMs) && memMs >= triggerMs) return undefined; // the witness: this occurrence already spawned
  const template = rec[spec.template];
  if (typeof template !== "object" || template === null || Array.isArray(template)) return undefined;
  return {
    on: spec.on,
    templateField: spec.template,
    memoryField: spec.memory,
    template: template as Record<string, unknown>,
    triggerMs,
  };
}

/**
 * The stored date fields a paused spawn node must move forward to stand
 * down for the occurrences it sat out — whole recur periods, so the
 * cadence phase is preserved. The daemon writes the result; the node
 * then re-arms only at the next fresh occurrence (no back-fill).
 */
export function spawnSkipDates(
  meta: ItemMeta,
  ctx: TransitionCtx,
  pack: Pack = PACK,
): Record<string, string> | undefined {
  const spec = typeSpec(pack, meta.type)?.spawns;
  if (!spec) return undefined;
  const nowMs = Date.parse(ctx.now);
  if (!Number.isFinite(nowMs)) return undefined;
  const rec = meta as unknown as Record<string, unknown>;
  const triggers = dateFlagTriggers(pack, rec, nowMs, spec.on);
  if (!triggers.length) return undefined; // nothing armed — nothing to skip
  const out: Record<string, string> = {};
  for (const fname of drivingDateFields(pack, spec.on)) {
    const t = Date.parse(String(rec[fname] ?? ""));
    if (!Number.isFinite(t)) continue;
    const specF = pack.fields[fname];
    const recur = specF?.drives?.recur;
    let periodMs: number | undefined;
    if (typeof recur === "string") {
      periodMs = parseDuration(recur);
    } else if (typeof recur === "object" && recur !== undefined) {
      const v = rec[recur.field];
      if (typeof v === "string") {
        try {
          periodMs = parseDuration(v.trim());
        } catch { /* a bad cadence means no recurrence — leave the date */ }
      }
    }
    if (!periodMs || periodMs <= 0) continue;
    // the first occurrence strictly ahead of now — the flag stands down
    // for everything missed while paused
    const k = Math.floor((nowMs - t) / periodMs) + 1;
    const next = t + Math.max(1, k) * periodMs;
    if (next > t) out[fname] = new Date(next).toISOString();
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * TE-0648 / D-0042: the repeat a terminal node owes. A type may declare
 * `repeats {field, move, memory}` — when the node sits on a terminal
 * status and `field` carries a cadence (`1d`, `2w`, `1m`, `1y`), the
 * daemon creates one fresh node of the same type: the node's pack fields
 * copy verbatim minus the relation fields and `move`/`memory`, every
 * `move` date shifts forward one cadence and `memory` gets stamped on
 * the source as the exactly-once witness. Pure — the daemon owns the
 * writes; a cadence that does not parse, or a witness already stamped,
 * means no spawn. The fresh node's own memory is empty, so the chain
 * repeats again when it in turn goes terminal.
 */
export interface DueRepeat {
  /** the node field holding the cadence */
  cadenceField: string;
  /** the cadence as stored — "1d", "2w", "1m", "1y" */
  cadence: string;
  /** the node field the witness write lands in */
  memoryField: string;
  /** the field map the fresh node is created with */
  fields: Record<string, unknown>;
}

interface Cadence {
  n: number;
  unit: "d" | "w" | "m" | "y";
}

/** The repeat cadence — a count plus a unit: d day, w week, m month, y year. */
export function parseCadence(v: unknown): Cadence | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*([dwmy])$/i.exec(String(v ?? "").trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return { n, unit: m[2].toLowerCase() as Cadence["unit"] };
}

/** One cadence step forward — calendar months and years keep the
 *  day-of-month (a 31st clamps to the shorter month's last day). */
function advanceByCadence(ms: number, cadence: Cadence): number {
  if (cadence.unit === "d") return ms + cadence.n * 86_400_000;
  if (cadence.unit === "w") return ms + cadence.n * 7 * 86_400_000;
  const d = new Date(ms);
  const day = d.getUTCDate();
  if (cadence.unit === "m") d.setUTCMonth(d.getUTCMonth() + cadence.n);
  else d.setUTCFullYear(d.getUTCFullYear() + cadence.n);
  if (d.getUTCDate() !== day) d.setUTCDate(0); // a 31st clamps to the month's last day
  return d.getTime();
}

export function dueRepeat(
  meta: ItemMeta,
  ctx: TransitionCtx,
  pack: Pack = PACK,
): DueRepeat | undefined {
  const ty = typeSpec(pack, meta.type);
  if (!ty?.repeats) return undefined;
  const spec = ty.repeats;
  // a finished node repeats; a dropped/abandoned one does not
  if (!pack.terminal.has(meta.status) || packPhaseOf(pack, meta.status) !== KERNEL_PHASES[4]) {
    return undefined;
  }
  const nowMs = Date.parse(ctx.now);
  if (!Number.isFinite(nowMs)) return undefined;
  const rec = meta as unknown as Record<string, unknown>;
  // the witness — this node already spawned its successor
  if (rec[spec.memory] !== undefined && rec[spec.memory] !== null && rec[spec.memory] !== "") {
    return undefined;
  }
  const cadence = parseCadence(rec[spec.field]);
  if (!cadence) return undefined;
  const relationFields = new Set((pack.relations ?? []).map((r) => r.field));
  const skip = new Set([...spec.move, spec.memory]);
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!(k in (pack.node_fields ?? {}))) continue;
    if (relationFields.has(k) || skip.has(k) || !typeFieldAdmits(ty, k)) continue;
    if (v === undefined) continue;
    fields[k] = v;
  }
  for (const mn of spec.move) {
    const t = Date.parse(String(rec[mn] ?? ""));
    if (!Number.isFinite(t)) continue;
    fields[mn] = new Date(advanceByCadence(t, cadence)).toISOString();
  }
  return {
    cadenceField: spec.field,
    cadence: String(rec[spec.field]).trim(),
    memoryField: spec.memory,
    fields,
  };
}
