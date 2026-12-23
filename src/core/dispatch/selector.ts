import { BATCH_STATE_OPEN, BatchMemberKind, type Batch } from "../batch/batch.js";
import { normalizeDomain } from "../domains/domains.js";
import { ValidationError } from "../model/errors.js";
import { PACK, tierRank, type ReviewerSelection, type Tier } from "../model/item.js";
import { selectionMatchesCommandActor } from "../model/reviewer-selection.js";
import { KERNEL_PHASES } from "../pack/schema.js";
import { phaseStatus, deliveryType } from "../pack/load.js";
import { planPauseReason } from "../index/pause.js";
import { normalizeAgentName, sessionIdMatches } from "../model/session.js";
import { modelFamily } from "../model/model-family.js";
import type { Actor, Capability } from "../model/actor.js";
import type { RunConfig } from "../model/workspace.js";
import type { AutonomyLevel, ReviewDepth } from "../policy/policy.js";
import type { Clock } from "../clock/clock.js";

/**
 * The review pick's mode name — the pack action that records a review
 * verdict (the peer_reviewer gate's action). It is pack data now, so the
 * union member is a runtime string, not a literal.
 */
export const REVIEW_MODE = PACK.transitions.find((t) => t.by === "peer_reviewer")?.action ?? "";

export type Mode = "work" | "fix" | "resume" | "takeover" | "mail" | typeof REVIEW_MODE;

/** The stored status on each dispatch-relevant phase — the pack's own ids. */
const READY_STATUS = phaseStatus(PACK, KERNEL_PHASES[1]);
const PROGRESS_STATUS = phaseStatus(PACK, KERNEL_PHASES[2]);
export const REVIEW_STATUS = phaseStatus(PACK, KERNEL_PHASES[3]);

/** The done/merged state of one item a waits_on entry names (TE-0483). */
export interface WaitState {
  done: boolean;
  merged: boolean;
  /** concise detail for the refusal — a status, a missing repo, the unmerged branch */
  detail?: string;
}

export interface RunItem {
  id: string;
  status: string;
  title: string;
  type?: string;
  parent?: string;
  domains?: string[];
  /** TE-0800: every lowercased key (node id, repo, alias) the item's
   *  resolved Apps answer to — the app: target matches against it;
   *  unset without the apps pack */
  apps?: string[];
  /** TE-0800: the lowercased names of the workspace app_groups that list
   *  one of the item's resolved Apps — the group: target matches it */
  app_groups?: string[];
  /** TEO-0017: batch membership, injected by the daemon (the kernel never
   *  reads the batch store) — `open_kind` is set only while the batch that
   *  holds the item is open, `batches` lists every batch id that ever
   *  listed the item. The batch: targets match against it. */
  batch_membership?: RunItemBatchMembership;
  tier?: Tier;
  /** TE-0799: the effective policy's min_tier floor — set only when a
   *  delegation policy raises it; the folded `tier` check skips actors
   *  with no declared tier, so the floor gets its own refusal for them */
  min_tier?: Tier;
  /** TE-0799: the item's effective review depth — a policy's `deep` makes
   *  the review pick require the deep review model whatever the tier;
   *  `quick` (or unset) keeps today's deep_from_tier rule */
  review_depth?: ReviewDepth;
  /** TE-0798: the item's effective autonomy — `human_only` refuses every
   *  dispatch pick (the daemon never moves the item); unset reads as the
   *  workspace default, which dispatch treats as allowed */
  autonomy?: AutonomyLevel;
  /** failed attempts so far — drives the max_attempts admission check (TE-0208) */
  attempts?: number;
  /** persisted dispatch breaker — set after two failed runs (TE-0208) */
  dispatch_blocked?: { reason: string; at: string };
  /** persisted per-item queue flag (TE-0236) — a work pick beats the filter */
  dispatch_push?: { at: string; by?: string };
  /** agent flag_drop waiting on the human (TE-0246) — work/fix picks refuse */
  drop_request?: { by: string; reason?: string; at: string };
  /** TE-0483: items this one may not start before they are done and merged */
  waits_on?: string[];
  /** TE-0344 touch_overlap: hold — set by the daemon when the item's
   *  Touches overlap a claimed in-flight item's; names the holding item */
  touch_held_by?: { id: string; paths: string[] };
  /** TE-0754: a plan ancestor on draft or hold pauses the subtree — the
   *  plan's id and stored status; a work pick refuses with the same
   *  reason the claim gate reports */
  paused_by?: string;
  paused_status?: string;
  /** structured findings the latest issues review carries (TE-0208 fix check) */
  findings?: number;
  claim?: {
    holder: string;
    machine: string;
    dead?: boolean;
    last_seen?: string;
    /** when the dispatcher first saw the claim dead — takeover grace base */
    dead_since?: string;
  } | null;
  ai_review?: { verdict: "ok" | "issues"; summary?: string; note?: string; needs_human?: boolean };
  /** model id of the session that submitted the current submission (GL-0360) */
  submitted_model?: string;
  /** TE-0873: the human's item-scoped reviewer choice after a conflict */
  reviewer_selection?: ReviewerSelection;
  question?: { text: string };
}

export interface RunState {
  running: Map<string, Mode>;
  fixes: Map<string, number>;
  tried: Set<string>;
  pendingClaim?: string;
  started: number;
}

export interface Pick {
  id: string;
  mode: Mode;
  /** why this item qualified — carried into dispatch_start (TE-0208) */
  reasons?: string[];
  /** the actor that qualified — which configured command spawns (TE-0386) */
  actor?: Actor;
}

/** The three stored statuses the dispatch filter names — validated in parseStatusSuffix. */
export type DispatchStatusFilter = string;

/** TEO-0017: how a batch: target selects members — `all`/`seed`/`grown`
 *  read the open batch, `id` reads one named batch (open or closed). */
export type DispatchBatchTarget =
  | { kind: "batch"; membership: "all" | BatchMemberKind }
  | { kind: "batch"; membership: "id"; id: string };

export type DispatchTarget =
  | { kind: "id"; rawPattern: string; regex: RegExp }
  | { kind: "plan"; rawPattern: string; regex: RegExp }
  | { kind: "domain"; domain: string }
  | { kind: "app"; name: string }
  | { kind: "group"; name: string }
  | DispatchBatchTarget;

/** TEO-0017: batch facts the daemon injects onto a RunItem. */
export interface RunItemBatchMembership {
  /** the member kind while the holding batch is open; unset once it closes */
  open_kind?: BatchMemberKind;
  /** uppercase ids of every batch record (any state) that lists the item */
  batches?: string[];
}

/**
 * Item id (uppercased) → the batch facts batch: targets match. The kernel
 * still never reads the batch store: the caller reads the records and this
 * one fold serves the daemon, the board rows and the offline `te run` board.
 */
export function batchMembershipsFromBatches(
  batches: ReadonlyArray<Batch>,
): Map<string, RunItemBatchMembership> {
  const memberships = new Map<string, RunItemBatchMembership>();
  for (const batch of batches) {
    const open = batch.state === BATCH_STATE_OPEN;
    for (const member of batch.members) {
      const key = member.id.toUpperCase();
      const entry: RunItemBatchMembership = memberships.get(key) ?? {};
      entry.batches = [...new Set([...(entry.batches ?? []), batch.id])];
      if (open) entry.open_kind = member.kind;
      memberships.set(key, entry);
    }
  }
  return memberships;
}

export interface DispatchClause {
  target: DispatchTarget;
  status?: DispatchStatusFilter;
  allowedModes: ReadonlySet<Mode>;
  /** '-' prefix — a match disqualifies the item instead of admitting it */
  negate?: boolean;
}

export interface DispatchFilter {
  raw: string;
  clauses: DispatchClause[];
}

export interface MatchedCandidate {
  id: string;
  mode: Mode;
  status: string;
  title: string;
  /** TE-0208: why the item qualifies — or why admission refused it */
  admission?: Admission;
}

/**
 * Everything admit() needs that the item and the actor cannot say —
 * the caller's live view of the world: dispatcher state, liveness, the
 * workspace's bounds and the clock (TE-0208, TE-0386 / K4). The pure
 * function reads this view, never machine.yaml or a command string.
 */
export interface AdmissionContext {
  machine: string;
  /** every configured run command as an Actor — the coder and reviewer pools (TE-0386) */
  actors: Actor[];
  /** the store's clock — freshness reads (takeover grace) derive off it (TE-0310) */
  clock: Clock;
  maxAttempts: number;
  fixRounds: number;
  fixes: ReadonlyMap<string, number>;
  /** session ids this dispatcher opened itself — resume trusts only these.
   *  A Set or any membership view (the claim gate answers from its
   *  sessions registry). */
  mintedSessions: { has(id: string): boolean };
  isLive: (sessionId: string) => boolean;
  takeoverGraceMs: number;
  /** TE-0423: item → earliest pick time (clock ms) — the claim sweep sets
   *  it when it releases a dead holder's claim, so a
   *  spawn→die→release loop on a flaky link cannot churn. */
  retryUntil?: ReadonlyMap<string, number>;
  /** GL-0361 rule — the picked reviewer's model must satisfy it */
  reviewModels?: { deep?: string; quick?: string; deep_from_tier: Tier };
  /** TE-0273 / B6: shared-resource admission — the same rule the claim gate
   *  runs, injected by the daemon (the kernel selector stays pack-free). A
   *  refusal names the resource, its holder and the capacity rule. */
  resourceCheck?: (id: string) => { ok: boolean; reason?: string };
  /** TE-0483: live done+merged state for one waits_on id — git stays outside
   *  the pure selector, so the daemon answers through this callback. */
  waitState?: (id: string) => WaitState;
  /** TE-0872: actor-local unavailability — the dispatcher answers why
   *  this command is down, or undefined when it may run (a due probe
   *  counts as may-run). */
  actorDown?: (actor: Actor) => string | undefined;
  /** The dispatcher's own breakers — attempts, dispatch_blocked, fix
   *  rounds and takeover grace answer "the auto-dispatcher must not
   *  pick", never "no agent may take the item". The claim gate sets this
   *  false so a human-led session still claims an item the dispatcher
   *  gave up on or was told to skip (TE-0386 review fix). */
  dispatchGates?: boolean;
}

export interface Admission {
  ok: boolean;
  /** refused: why it failed · admitted: which checks qualified it */
  reasons: string[];
  /** the actor that qualified — which command the spawner runs (TE-0386) */
  actor?: Actor;
}

/** The model id a dispatch command declares (`--model x` or `--model=x`). */
export function commandModel(cmd: string): string | undefined {
  return /(?:^|\s)--?model(?:=|\s+)(\S+)/.exec(cmd)?.[1];
}

/**
 * TE-0386 / K4: a run command described as an Actor — the prospective
 * agent it mints. The command string is read exactly once, here: the
 * agent name seeds `session`, `--model` becomes `model`, and `role`
 * (a pack capability) plus the machine's domain access ride the record.
 * Admission reads this Actor, never the command.
 */
export function actorOfCommand(
  command: string,
  opts: {
    machine: string;
    role: Capability;
    tier?: Tier;
    exclude_domains?: string[];
  },
): Actor {
  const model = commandModel(command);
  return {
    kind: "agent",
    session: agentName(command),
    machine: opts.machine,
    ...(opts.tier ? { tier: opts.tier } : {}),
    ...(model ? { model } : {}),
    role: opts.role,
    capabilities: [opts.role],
    ...(opts.exclude_domains?.length ? { exclude_domains: opts.exclude_domains } : {}),
  };
}

/**
 * TE-0225/TE-0873: why a reviewer actor with this model may not review the
 * item, in the same order as the state machine: the DE-0161 different-family
 * rule refuses only a proven same-family clash (either side unknown → the
 * review stands), then GL-0361 review_models — a declared model, deep at or
 * above deep_from_tier, quick or deep below. The dispatcher's conflict
 * entries need the reason, not only the boolean.
 */
export function reviewerModelRefusal(
  model: string | undefined,
  item: RunItem,
  reviewModels?: { deep?: string; quick?: string; deep_from_tier: Tier },
): string | undefined {
  if (
    item.submitted_model !== undefined &&
    model !== undefined &&
    modelFamily(model) === modelFamily(item.submitted_model)
  ) {
    return `same model family as the coder model ${item.submitted_model}`;
  }
  if (!reviewModels) return undefined;
  if (!model) return "review_models is set — the reviewer declares no model";
  // TE-0799: an effective review:deep policy forces the deep model at any
  // tier; otherwise the item's (effective) tier keeps the deep_from_tier rule
  if (item.review_depth === "deep" || tierRank(item.tier) >= tierRank(reviewModels.deep_from_tier)) {
    return model === reviewModels.deep
      ? undefined
      : `needs the deep model${reviewModels.deep ? ` (${reviewModels.deep})` : " — review_models.deep is not set"}`;
  }
  const pool = [reviewModels.quick, reviewModels.deep].filter(Boolean);
  return pool.length === 0 || pool.includes(model)
    ? undefined
    : `needs the quick or deep model (${pool.join(" or ")})`;
}

/**
 * TE-0225: may a reviewer actor with this model review the item?
 * The boolean form of reviewerModelRefusal.
 */
export function reviewerModelAllowed(
  model: string | undefined,
  item: RunItem,
  reviewModels?: { deep?: string; quick?: string; deep_from_tier: Tier },
): boolean {
  return reviewerModelRefusal(model, item, reviewModels) === undefined;
}

/** The actor's permanent domain gate for one item, or undefined when it may run there. */
export function actorDomainRefusal(actor: Actor, item: RunItem): string | undefined {
  const excluded = new Set((actor.exclude_domains ?? []).map((d) => normalizeDomain(d)));
  if (!excluded.size) return undefined;
  const hit = (item.domains ?? []).map((d) => normalizeDomain(d)).find((d) => excluded.has(d));
  return hit ? `domain #${hit} excluded by machine.yaml exclude_domains` : undefined;
}

/**
 * TE-0208 / TE-0386 (K4): the ONE admission answer — a pure function over
 * (item, actor, view, clock): an item and an actor give ok or the refusal
 * reasons the board shows. Actor data only: domain access, tier and model
 * ride the Actor, the rest comes from the caller's view. The dispatcher
 * (via admitAny over the configured pool) and the claim gate both call it
 * — the same item and actor get the same answer. The dispatcher's own
 * breakers (attempts, dispatch_blocked, fix rounds, takeover grace) run
 * only when the context opts in (`dispatchGates`, default on) — the
 * claim gate skips them, they are not a bound on a human-led claim.
 */
export function admit(item: RunItem, actor: Actor, mode: Mode, ctx: AdmissionContext): Admission {
  const failed: string[] = [];
  const passed: string[] = [];
  const downReason = ctx.actorDown?.(actor);
  if (downReason) failed.push(downReason);
  // TE-0248 → TE-0386: the actor's domain access is a permanent gate — an
  // item in an excluded domain never runs for this actor, whatever the
  // filter or a dispatch_push flag says. The reason names the refused domain.
  const domainRefusal = actorDomainRefusal(actor, item);
  if (domainRefusal) failed.push(domainRefusal);
  // actor tier — a declared tier below the item's can never take it; the
  // claim gate's state machine refuses the same with the same words.
  // A reviewer actor's tier is not checked here — the review_models rule
  // classifies reviewers by the item's tier instead.
  if (
    mode !== REVIEW_MODE &&
    actor.tier !== undefined &&
    item.tier !== undefined &&
    tierRank(actor.tier) < tierRank(item.tier)
  ) {
    failed.push(`needs a ${item.tier}-tier agent (you are ${actor.tier})`);
  }
  // TE-0799: an effective min_tier binds an untiered actor too — the
  // folded tier check above skips actors with no declared tier, so the
  // policy floor refuses them here (the claim gate refuses earlier and
  // names the policy source)
  if (item.min_tier !== undefined && actor.tier === undefined) {
    failed.push(`policy min_tier ${item.min_tier} — this agent declares no tier`);
  }
  // the dispatcher's own breakers are dispatch-only — a manual claim
  // skips them (the human's retry path after the dispatcher gives up or
  // a session self-ejects the item from auto-dispatch)
  const dispatchGates = ctx.dispatchGates !== false;
  const attempts = item.attempts ?? 0;
  if (dispatchGates && attempts >= ctx.maxAttempts) {
    failed.push(`attempts ${attempts} ≥ max_attempts ${ctx.maxAttempts}`);
  } else if (dispatchGates) {
    passed.push(`attempts ${attempts} < max_attempts ${ctx.maxAttempts}`);
  }
  if (dispatchGates && item.dispatch_blocked) {
    failed.push(`dispatch_blocked: ${item.dispatch_blocked.reason}`);
  }
  // TE-0798: human_only bars every daemon move — no dispatch pick of any
  // mode; the claim gate (dispatchGates off) and the human's own actions
  // never read this
  if (dispatchGates && item.autonomy === "human_only") {
    failed.push("policy autonomy human_only — the daemon does not dispatch this item");
  }
  // TE-0423: a claim the sweep freed for a dead dispatch session holds the
  // item's next pick for dispatch_retry_after — churn protection
  if (dispatchGates) {
    const retryAt = ctx.retryUntil?.get(item.id);
    const waitMs = retryAt !== undefined ? retryAt - ctx.clock.now() : 0;
    if (waitMs > 0) {
      failed.push(
        `retry backoff after a dead-session release — free in ${Math.ceil(waitMs / 60_000)}m`,
      );
    }
  }
  // TE-0246: a drop flag or an open question waits on the human — every
  // work/fix pick is wasted until the human drops, unflags or answers.
  // Resume and takeover stay admitted so in-flight work can finish then.
  if (mode === "work" || mode === "fix") {
    if (item.drop_request) {
      failed.push(
        `drop_request by ${item.drop_request.by}${item.drop_request.reason ? `: ${item.drop_request.reason}` : ""}`,
      );
    }
    if (item.question) {
      failed.push(`open question: ${item.question.text}`);
    }
    // TE-0483: a structured wait is machine-checked — the item admits again
    // with no human step once every target is done and its branch is merged.
    for (const ref of item.waits_on ?? []) {
      const state = ctx.waitState?.(ref) ?? { done: false, merged: false, detail: "state unknown" };
      if (!state.done) {
        failed.push(`waits on ${ref}: ${state.detail ?? "not done"}`);
      } else if (!state.merged) {
        failed.push(`waits on ${ref}: ${state.detail ?? "branch not merged"}`);
      }
    }
  }
  switch (mode) {
    case "work": {
      if (item.status !== READY_STATUS) failed.push(`status ${item.status}, expected ready`);
      else if (item.claim) failed.push(`claimed by ${item.claim.holder}`);
      // TE-0754: a paused subtree never picks — the reason names the plan,
      // its status and the human step, same words as the claim refusal
      else if (item.paused_by) failed.push(planPauseReason(PACK, item.paused_by, item.paused_status));
      // TE-0344 touch_overlap: hold — the reason names the item holding the paths
      else if (item.touch_held_by)
        failed.push(
          `touch_overlap hold: ${item.touch_held_by.paths.join(", ")} held by ${item.touch_held_by.id}`,
        );
      else if (item.dispatch_push) passed.push("ready and unclaimed · dispatch_push");
      else passed.push("ready and unclaimed");
      break;
    }
    case "fix": {
      const fixes = ctx.fixes.get(item.id) ?? 0;
      if (dispatchGates && fixes >= ctx.fixRounds) {
        failed.push(`fix rounds used up (${fixes}/${ctx.fixRounds})`);
      } else if (!item.ai_review?.note && !(item.findings ?? 0)) {
        failed.push("the issues review carries no note or findings");
      } else {
        passed.push(`fix ${fixes + 1}/${ctx.fixRounds} with an issues note`);
      }
      break;
    }
    case "resume": {
      const holder = item.claim?.holder;
      if (!holder) {
        failed.push("not claimed");
      } else if (!ctx.mintedSessions.has(holder)) {
        // a same-named session the dispatcher never opened is the
        // phantom-resume hole — name match alone never qualifies
        failed.push(`holder ${holder} was not minted by this dispatcher`);
      } else if (item.claim?.dead === false || ctx.isLive(holder)) {
        failed.push(`holder ${holder} is still live`);
      } else {
        passed.push(`holder ${holder} minted by this dispatcher`);
      }
      break;
    }
    case "takeover": {
      // the grace is the dispatcher's courtesy delay before it spawns a
      // takeover agent — never a bound on a claim (TE-0386 review fix)
      if (dispatchGates) {
        const deadSince = Date.parse(item.claim?.dead_since ?? item.claim?.last_seen ?? "");
        const deadForMs = Number.isFinite(deadSince) ? ctx.clock.now() - deadSince : Infinity;
        if (deadForMs < ctx.takeoverGraceMs) {
          failed.push(
            `claim dead ${Math.max(0, Math.round(deadForMs / 60_000))}m < takeover_grace_after ${Math.round(ctx.takeoverGraceMs / 60_000)}m`,
          );
        } else {
          passed.push(`claim dead ${Math.round(deadForMs / 60_000)}m ≥ grace`);
        }
      }
      break;
    }
    case REVIEW_MODE: {
      // TE-0873: a human selection is the item-scoped permission. A
      // personal selection means no reviewer command may start; a selected
      // command actor passes the model rules for this item only.
      if (item.reviewer_selection?.kind === "human") {
        failed.push("the human selected to review this item personally");
      } else if (item.reviewer_selection && !selectionMatchesCommandActor(item.reviewer_selection, actor)) {
        failed.push(`the human selected reviewer ${item.reviewer_selection.agent ?? "another command"} for this item`);
      } else if (item.reviewer_selection) {
        passed.push(`reviewer ${actor.model ?? "undeclared"} selected by the human`);
      } else if (reviewerModelAllowed(actor.model, item, ctx.reviewModels)) {
        // TE-0225 → TE-0386: the reviewer actor's own model answers — a
        // proven same-family clash or a review_models miss refuses
        passed.push(`reviewer model ${actor.model ?? "undeclared"} allowed`);
      } else {
        failed.push(`reviewer model ${actor.model ?? "undeclared"} not allowed`);
      }
      break;
    }
  }
  // TE-0273 / B6: shared-resource admission — a full resource refuses the
  // pick with the same reason the claim gate reports. Modes re-claiming
  // the item itself (fix, resume, takeover, review of its own claim) are
  // never refused: the caller excludes the item's own slot.
  if (ctx.resourceCheck) {
    const res = ctx.resourceCheck(item.id);
    if (!res.ok) failed.push(res.reason ?? "resource at capacity");
  }
  return { ok: failed.length === 0, reasons: failed.length ? failed : passed };
}

/** The coder pool's session names — a dead claim by any of them is "ours". */
function coderNamesOf(actors: Actor[]): string[] {
  return actors.filter((a) => a.role !== "reviewer").map((a) => a.session);
}

/**
 * TEO-0005: the coder names that can resume a minted dead claim now. A down
 * default is not one of them, so its dead claim becomes a takeover pick for
 * a backup instead of a resume the backup's hello can never adopt.
 */
function resumableCoderNames(actors: Actor[], admission?: AdmissionContext): string[] {
  return coderNamesOf(actors.filter((actor) => !admission?.actorDown?.(actor)));
}

/** The preference order a coder actor spawns in (was pickCoder): the
 *  lowest declared tier that reaches the item's, an untiered actor
 *  counting as an exact-tier match; under-tier actors sort last —
 *  admit() refuses them itself. */
function coderPreferenceOrder(actors: Actor[], itemTier?: Tier): Actor[] {
  const need = tierRank(itemTier);
  const rank = (a: Actor) =>
    a.tier === undefined
      ? need
      : tierRank(a.tier) < need
        ? Number.POSITIVE_INFINITY
        : tierRank(a.tier);
  return [...actors].sort(
    (a, b) => rank(a) - rank(b) || Number(b.tier !== undefined) - Number(a.tier !== undefined),
  );
}

/**
 * TE-0386 / K4: the pick's admission over the configured actor pool — a
 * candidate is admitted when one actor passes admit(), and the qualifying
 * actor rides the result so the spawner knows which command to run. The
 * reviewer pool's refusals keep the texts the board has always shown.
 */
export function admitAny(item: RunItem, mode: Mode, ctx: AdmissionContext): Admission {
  if (mode === REVIEW_MODE) {
    const reviewers = ctx.actors.filter((a) => a.role === "reviewer");
    if (!reviewers.length) return { ok: false, reasons: ["no reviewer command is configured"] };
    if (item.reviewer_selection?.kind === "human") {
      return { ok: false, reasons: ["the human selected to review this item personally"] };
    }
    const evals = reviewers.map((actor) => ({
      modelOk:
        (item.reviewer_selection && selectionMatchesCommandActor(item.reviewer_selection, actor)) ||
        reviewerModelAllowed(actor.model, item, ctx.reviewModels),
      admission: admit(item, actor, mode, ctx),
      actor,
    }));
    for (const e of evals) if (e.admission.ok) return { ...e.admission, actor: e.actor };
    // the board keeps the refusals every reviewer shares (item-level
    // gates) plus the pool's model answer when no reviewer qualifies
    const shared = evals[0].admission.reasons.filter((r) =>
      evals.every((e) => e.admission.reasons.includes(r)),
    );
    const reasons = [...shared];
    if (evals.every((e) => !e.modelOk)) {
      reasons.push(
        ctx.reviewModels && reviewers.every((a) => a.model === undefined)
          ? "no reviewer command declares a model and review_models is set"
          : "no configured reviewer differs from submitted_model or satisfies review_models",
      );
    } else {
      // A mixed pool needs its actor-specific answers too — otherwise a
      // down default plus a family-blocked backup collapses to no reason.
      for (const evaluation of evals) {
        for (const reason of evaluation.admission.reasons) {
          if (!shared.includes(reason) && !reasons.includes(reason)) reasons.push(reason);
        }
      }
    }
    return { ok: false, reasons };
  }
  const coders = coderPreferenceOrder(
    ctx.actors.filter((a) => a.role !== "reviewer"),
    item.tier,
  );
  if (!coders.length) return { ok: false, reasons: ["no coder command is configured"] };
  // TEO-0005 review fix: a resume pick must be adoptable — only a coder
  // whose session name matches the dead claim's holder can take it, since
  // hello adoption binds the new session to that name. Tier order picks
  // among the holder-named actors; a name-mismatched coder never resumes,
  // however well it ranks — its claim falls to takeover instead.
  let pool = coders;
  if (mode === "resume" && item.claim?.holder) {
    pool = coders.filter((actor) => sessionIdMatches(item.claim!.holder, actor.session, ctx.machine));
    if (!pool.length) {
      return { ok: false, reasons: [`no coder command can adopt holder ${item.claim.holder}`] };
    }
  }
  // the best-ranked actor's refusal is the one the board shows
  let best: Admission | undefined;
  for (const actor of pool) {
    const a = admit(item, actor, mode, ctx);
    if (a.ok) return { ...a, actor };
    best ??= a;
  }
  return best ?? { ok: false, reasons: [] };
}

const ALL_MODES: ReadonlySet<Mode> = new Set<Mode>([
  REVIEW_MODE,
  "fix",
  "resume",
  "takeover",
  "work",
]);

const STATUS_MODES: Record<DispatchStatusFilter, ReadonlySet<Mode>> = {
  [READY_STATUS]: new Set<Mode>(["work"]),
  [REVIEW_STATUS]: new Set<Mode>([REVIEW_MODE, "fix"]),
  [PROGRESS_STATUS]: new Set<Mode>(["resume", "takeover"]),
};

const DELIVERY_TYPE = deliveryType(PACK);

/** Types a dispatch pick never takes — plans, source documents, the delivery record. */
const NON_TASK_TYPES = new Set(
  PACK.types.filter((t) => t.container || t.source || t.id === DELIVERY_TYPE).map((t) => t.id),
);

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function compileIdRegex(rawPattern: string): RegExp {
  const trimmed = rawPattern.trim();
  if (!trimmed || !/^[A-Za-z0-9*?_-]+$/.test(trimmed)) {
    throw new ValidationError(`invalid item pattern '${rawPattern}'`);
  }
  const hyphenIndex = trimmed.indexOf("-");
  let source = "^";
  for (let idx = 0; idx < trimmed.length; idx++) {
    const ch = trimmed[idx];
    if (ch === "*") {
      source += ".*";
    } else if (ch === "?") {
      source += ".";
    } else if (hyphenIndex !== -1 && idx > hyphenIndex && (ch === "x" || ch === "X")) {
      source += "[0-9]";
    } else {
      source += escapeRegexChar(ch.toUpperCase());
    }
  }
  source += "$";
  return new RegExp(source);
}

function parseStatusSuffix(rawStatus: string | undefined): {
  status?: DispatchStatusFilter;
  allowedModes: ReadonlySet<Mode>;
} {
  if (rawStatus === undefined) {
    return { allowedModes: ALL_MODES };
  }
  if (!rawStatus.trim()) {
    throw new ValidationError("empty status in dispatch filter");
  }
  const normalized = rawStatus.trim().toLowerCase().replace(/-/g, "_");
  if (normalized === READY_STATUS) {
    return { status: READY_STATUS, allowedModes: STATUS_MODES[READY_STATUS] };
  }
  if (normalized === "inreview" || normalized === REVIEW_STATUS) {
    return { status: REVIEW_STATUS, allowedModes: STATUS_MODES[REVIEW_STATUS] };
  }
  if (normalized === "inprogress" || normalized === PROGRESS_STATUS) {
    return { status: PROGRESS_STATUS, allowedModes: STATUS_MODES[PROGRESS_STATUS] };
  }
  throw new ValidationError(
    `unknown dispatch status '${rawStatus}' (expected ready, inreview, or inprogress)`,
  );
}

function splitTargetAndStatus(body: string, originalToken: string): [string, string | undefined] {
  const parts = body.split(":");
  if (parts.length > 2) {
    throw new ValidationError(`invalid dispatch selector '${originalToken}'`);
  }
  const targetText = parts[0] ?? "";
  if (!targetText.trim()) {
    throw new ValidationError(`empty target in dispatch selector '${originalToken}'`);
  }
  return [targetText.trim(), parts[1]];
}

/**
 * TEO-0017: parse the body of a batch: target — the text after `batch:`.
 * An empty body selects the open batch's members, `seed`/`grown` select by
 * member kind, `B-NNNN` selects one named batch (open or closed). Case
 * converts, never refuses; anything else is a clear error. The optional
 * `:status` suffix of the dispatch filter grammar may follow the spec.
 */
export function parseBatchTarget(
  body: string,
  originalToken: string,
): { target: DispatchBatchTarget; statusSuffix?: string } {
  const parts = body.split(":");
  if (parts.length > 2) {
    throw new ValidationError(`invalid dispatch selector '${originalToken}'`);
  }
  const specText = (parts[0] ?? "").trim();
  const spec = specText.toLowerCase();
  let target: DispatchBatchTarget;
  const memberKind = BatchMemberKind.safeParse(spec);
  if (!spec) {
    target = { kind: "batch", membership: "all" };
  } else if (memberKind.success) {
    target = { kind: "batch", membership: memberKind.data };
  } else if (/^b-\d+$/.test(spec)) {
    target = { kind: "batch", membership: "id", id: spec.toUpperCase() };
  } else {
    throw new ValidationError(
      `unknown batch target '${specText}' in dispatch selector '${originalToken}' (expected batch:, batch:seed, batch:grown, or batch:B-NNNN)`,
    );
  }
  return { target, statusSuffix: parts[1] };
}

/** TEO-0017: does the item's injected batch membership hit the target? */
export function batchTargetMatches(
  target: DispatchBatchTarget,
  item: { batch_membership?: RunItemBatchMembership },
): boolean {
  const membership = item.batch_membership;
  if (target.membership === "id") {
    return (membership?.batches ?? []).includes(target.id);
  }
  if (!membership?.open_kind) return false;
  return target.membership === "all" || membership.open_kind === target.membership;
}

function tokenizeClauses(raw: string): string[] {
  const words = raw
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  const clauses: string[] = [];
  for (let idx = 0; idx < words.length; idx++) {
    const word = words[idx];
    const lower = word.toLowerCase();
    const dash = lower.startsWith("-") ? "-" : "";
    const bare = dash ? lower.slice(1) : lower;
    if (bare === "plan" || bare === "plan:" || bare === "in:") {
      const nextWord = words[idx + 1];
      if (!nextWord || nextWord.toLowerCase() === "plan") {
        throw new ValidationError(`missing plan id after '${word}'`);
      }
      const prefix = bare === "in:" ? "in:" : "plan:";
      clauses.push(`${dash}${prefix}${nextWord}`);
      idx++;
      continue;
    }
    clauses.push(word);
  }
  return clauses;
}

function parseClause(token: string): DispatchClause {
  let body = token;
  let negate = false;
  if (body.startsWith("-")) {
    negate = true;
    body = body.slice(1);
    if (!body || body.startsWith("-")) {
      throw new ValidationError(`empty target in dispatch selector '${token}'`);
    }
  }
  const lower = body.toLowerCase();
  const neg = negate ? { negate } : {};
  if (lower.startsWith("plan:") || lower.startsWith("in:")) {
    const prefixLength = lower.startsWith("plan:") ? 5 : 3;
    const [planId, statusSuffix] = splitTargetAndStatus(body.slice(prefixLength), token);
    const { status, allowedModes } = parseStatusSuffix(statusSuffix);
    return {
      target: {
        kind: "plan",
        rawPattern: planId.toUpperCase(),
        regex: compileIdRegex(planId),
      },
      status,
      allowedModes,
      ...neg,
    };
  }
  // TEO-0017: batch: / batch:seed / batch:grown / batch:B-NNNN — matching
  // reads the batch membership the daemon injects onto each item
  if (lower.startsWith("batch:")) {
    const { target, statusSuffix } = parseBatchTarget(body.slice(6), token);
    const { status, allowedModes } = parseStatusSuffix(statusSuffix);
    return { target, status, allowedModes, ...neg };
  }
  // TE-0800: app:<name> / group:<name> — the name is an App key or an
  // app_groups entry, case converted, never refused for case; matching
  // reads the names the caller resolved onto the item
  if (lower.startsWith("app:") || lower.startsWith("group:")) {
    const isApp = lower.startsWith("app:");
    const [name, statusSuffix] = splitTargetAndStatus(body.slice(isApp ? 4 : 6), token);
    const { status, allowedModes } = parseStatusSuffix(statusSuffix);
    const target: DispatchTarget = isApp
      ? { kind: "app", name: name.toLowerCase() }
      : { kind: "group", name: name.toLowerCase() };
    return { target, status, allowedModes, ...neg };
  }
  if (body.startsWith("#")) {
    const [rawDomain, statusSuffix] = splitTargetAndStatus(body.slice(1), token);
    const domain = normalizeDomain(rawDomain);
    if (!domain) {
      throw new ValidationError(`empty domain in dispatch selector '${token}'`);
    }
    const { status, allowedModes } = parseStatusSuffix(statusSuffix);
    return {
      target: { kind: "domain", domain },
      status,
      allowedModes,
      ...neg,
    };
  }
  const [idPattern, statusSuffix] = splitTargetAndStatus(body, token);
  const { status, allowedModes } = parseStatusSuffix(statusSuffix);
  return {
    target: {
      kind: "id",
      rawPattern: idPattern.toUpperCase(),
      regex: compileIdRegex(idPattern),
    },
    status,
    allowedModes,
    ...neg,
  };
}

export function parseDispatchFilter(raw = ""): DispatchFilter {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*") {
    return { raw: trimmed, clauses: [] };
  }
  const tokens = tokenizeClauses(trimmed);
  const clauses = tokens.map(parseClause);
  if (
    clauses.length === 1 &&
    !clauses[0].negate &&
    clauses[0].target.kind === "id" &&
    clauses[0].target.rawPattern === "*" &&
    !clauses[0].status
  ) {
    return { raw: trimmed, clauses: [] };
  }
  return { raw: trimmed, clauses };
}

function itemInPlanSubtree(
  item: RunItem,
  planRegex: RegExp,
  itemsById: ReadonlyMap<string, RunItem>,
): boolean {
  if (item.type && NON_TASK_TYPES.has(item.type)) return false;
  const visited = new Set<string>([item.id.toUpperCase()]);
  let currentParent = item.parent;
  while (currentParent) {
    const upperParent = currentParent.toUpperCase();
    if (visited.has(upperParent)) return false;
    visited.add(upperParent);
    if (planRegex.test(upperParent)) return true;
    currentParent = itemsById.get(upperParent)?.parent;
  }
  return false;
}

function clauseMatchesTarget(
  clause: DispatchClause,
  item: RunItem,
  itemsById: ReadonlyMap<string, RunItem>,
): boolean {
  const target = clause.target;
  if (target.kind === "id") {
    if (item.type && NON_TASK_TYPES.has(item.type)) return false;
    return target.regex.test(item.id.toUpperCase());
  }
  if (target.kind === "plan") {
    return itemInPlanSubtree(item, target.regex, itemsById);
  }
  // TE-0800: app:/group: match on the resolved-App names — a container
  // answers through its derived Apps, so no NON_TASK_TYPES exclusion
  if (target.kind === "app") {
    return (item.apps ?? []).includes(target.name);
  }
  if (target.kind === "group") {
    return (item.app_groups ?? []).includes(target.name);
  }
  if (target.kind === "batch") {
    if (item.type && NON_TASK_TYPES.has(item.type)) return false;
    return batchTargetMatches(target, item);
  }
  if (item.type && NON_TASK_TYPES.has(item.type)) return false;
  const itemDomains = (item.domains ?? []).map((domain) => normalizeDomain(domain));
  return itemDomains.includes(target.domain);
}

/** Does this filter's target syntax need the item's resolved-App scope? */
export function dispatchFilterNeedsAppScope(filter: DispatchFilter): boolean {
  return filter.clauses.some((clause) => clause.target.kind === "app" || clause.target.kind === "group");
}

export function matchesDispatchFilter(
  filter: DispatchFilter | undefined,
  item: RunItem,
  mode: Mode,
  itemsById: ReadonlyMap<string, RunItem>,
): boolean {
  // TE-0236: a pushed item beats the filter for a work pick — a deliberate
  // per-item action wins over a positive non-match and over -exclusions,
  // and over a blank filter too: the push itself is the criteria.
  // TE-0277: same for a review pick on an item waiting for review — the
  // machine only ever sets the flag there while it is unreviewed.
  if (
    item.dispatch_push &&
    (mode === "work" || (mode === REVIEW_MODE && item.status === REVIEW_STATUS))
  )
    return true;
  // no filter object at all is the legacy match-all (bare `te run`); a
  // present-but-blank filter admits NOTHING — clearing the dispatcher's
  // filter must stop new picks, never open the whole pool. A deliberate
  // "*" still parses to no clauses but keeps its raw text, so it matches
  // everything as before
  if (!filter) return true;
  if (!filter.raw) return false;
  if (filter.clauses.length === 0) return true;
  // positive clauses OR as before; a negated clause that hits disqualifies.
  // An exclusion-only filter has no positive side — it matches by default.
  let positiveHit = !filter.clauses.some((clause) => !clause.negate);
  for (const clause of filter.clauses) {
    if (!clause.allowedModes.has(mode)) continue;
    const hit = clauseMatchesTarget(clause, item, itemsById);
    if (clause.negate) {
      if (hit) return false;
    } else if (hit) {
      positiveHit = true;
    }
  }
  return positiveHit;
}

/** TEO-0017: one batch: word of an item search query. */
export interface BatchSearchClause {
  target: DispatchBatchTarget;
  negate?: boolean;
}

/**
 * TEO-0017: split the batch: words out of an item-query `q` string. The
 * remaining words stay the plain-text query; every batch word — like every
 * query word — must hit, and `-batch:` negates. The search language has no
 * status suffix, so a batch word carrying one is a clear error.
 */
export function splitBatchSearchQuery(query: string | undefined): {
  q?: string;
  clauses: BatchSearchClause[];
} {
  const clauses: BatchSearchClause[] = [];
  const rest: string[] = [];
  for (const word of (query ?? "").trim().split(/\s+/).filter(Boolean)) {
    const negate = word.startsWith("-") && word.length > 1;
    const body = negate ? word.slice(1) : word;
    if (!body.toLowerCase().startsWith("batch:")) {
      rest.push(word);
      continue;
    }
    const { target, statusSuffix } = parseBatchTarget(body.slice(6), word);
    if (statusSuffix !== undefined) {
      throw new ValidationError(`batch search '${word}' takes no status suffix`);
    }
    clauses.push({ target, ...(negate ? { negate } : {}) });
  }
  const text = rest.join(" ").trim();
  return { ...(text ? { q: text } : {}), clauses };
}

/** TEO-0017: every batch word must hit — `-batch:` hits when it does not. */
export function matchesBatchSearchClauses(
  item: { batch_membership?: RunItemBatchMembership },
  clauses: readonly BatchSearchClause[],
): boolean {
  for (const clause of clauses) {
    const hit = batchTargetMatches(clause.target, item);
    if (clause.negate ? hit : !hit) return false;
  }
  return true;
}

function buildItemsById(items: RunItem[]): Map<string, RunItem> {
  const map = new Map<string, RunItem>();
  for (const entry of items) {
    map.set(entry.id.toUpperCase(), entry);
  }
  return map;
}

export function agentName(cmd: string): string {
  const first = cmd.trim().split(/\s+/)[0] ?? "agent";
  const base = (first.split("/").pop() ?? "agent").replace(/\.[A-Za-z0-9]+$/, "");
  return normalizeAgentName(base).replace(/[^A-Za-z0-9_-]/g, "") || "agent";
}

export function promptFor(mode: Mode, id: string, name: string, base: string, token?: string): string {
  // TE-0350: start is the one setup call — hello, claim and brief in a
  // single reply. A minted session only sends the item; a fresh agent
  // also sends its name (and the reviewer role for a review pick).
  const session = token
    ? `You are already registered — do NOT call hello; send the header "X-TE-Session: ${token}" on every call.`
    : "";
  const start = token
    ? `Call start {"item":"${id}"} — the one setup call: it claims the item for your session and returns its brief.`
    : `Call start {"agent":"${name}${mode === REVIEW_MODE ? `-${REVIEW_MODE}` : ""}"${mode === REVIEW_MODE ? `,"role":"reviewer"` : ""},"item":"${id}"} — the one setup call: it registers you, claims the item and returns the session line, the claim paths and the brief.`;
  const common =
    `The TeamEngage daemon is at ${base}/agent (plain HTTP). ` +
    `Never edit .teamengage/ files or te: lines, never git push, never approve or accept — the human does.`;
  if (mode === REVIEW_MODE) {
    return (
      `Use the te-review skill to review ${id}. ${session} ${start} It does not claim — the brief carries the evidence and the latest review. You did not write this code. ` +
      `Check every acceptance item of ${id} against its branch diff and run its tests. ` +
      `Record review ok, or review issues with one sentence naming the failed acceptance item and a note a coder can act on. ` +
      `Also give report, the decision report for the human that the te-review skill describes. ` +
      `Ok but not yours to call (risky area, an unverifiable step, unclear acceptance)? Set needs_human so it never auto-accepts. ` +
      `${common}\nFinal reply: exactly one line — "${id} ok" or "${id} issues: <summary>".`
    );
  }
  const how =
    mode === "fix"
      ? `${id} is in review with an issues verdict: start claims it (takeover) and puts ## Review first — fix exactly that, and submit again. `
      : mode === "takeover"
        ? `${id} is in progress but its holder's session ended: start takes the claim, worktree and branch over and puts ## Handoff / ## Review first — continue the work already there, then submit. If start refuses the takeover because the holder's session is live again, stop right there — the item is already being worked; do not improvise another claim path, do not release anyone's claim, just end. `
        : mode === "resume"
          ? `You already hold ${id}: start skips the claim and puts ## Handoff / ## Review first — the human may have answered your question (decisions) — continue from the work already on its branch in the worktree, then submit. `
          : `If the reply shows a ## Review or ## Handoff from an earlier attempt, read it first — that is what to fix. `;
  return (
    `Use the te-work skill to implement ${id}. ${session} ${start} ${how}` +
    `Do only this task, within its Touches and acceptance. If the task is unclear, ask instead of guessing, then stop. ` +
    `When stuck (same error twice, no progress) call handoff with problem/tried/state/next and stop. ${common}\n` +
    `Final reply: exactly one line — "${id} in_review", "${id} waiting: <question>" or "${id} handed off: <problem>".`
  );
}

export function listDispatchCandidates(
  cfg: RunConfig,
  st: { fixes: Map<string, number>; tried: Set<string> },
  items: RunItem[],
  ready: string[],
  machine: string,
  coderName = cfg.coder ? agentName(cfg.coder) : "",
  filter?: DispatchFilter,
  admission?: AdmissionContext,
): MatchedCandidate[] {
  const itemsById = buildItemsById(items);
  const candidates: MatchedCandidate[] = [];
  const seenIds = new Set<string>();
  const here = (entry: RunItem) => entry.claim?.machine === machine;
  const pushCandidate = (entry: RunItem, mode: Mode) => {
    if (seenIds.has(entry.id)) return;
    if (!matchesDispatchFilter(filter, entry, mode, itemsById)) return;
    seenIds.add(entry.id);
    candidates.push({
      id: entry.id,
      mode,
      status: entry.status,
      title: entry.title,
      ...(admission ? { admission: admitAny(entry, mode, admission) } : {}),
    });
  };

  if (cfg.reviewer) {
    for (const entry of items) {
      if (entry.status === REVIEW_STATUS && !entry.ai_review && here(entry)) {
        pushCandidate(entry, REVIEW_MODE);
      }
    }
  }
  if (!cfg.coder) return candidates;

  for (const entry of items) {
    if (
      entry.status === REVIEW_STATUS &&
      entry.ai_review?.verdict === "issues" &&
      !entry.ai_review.needs_human &&
      here(entry) &&
      (st.fixes.get(entry.id) ?? 0) < cfg.fix_rounds
    ) {
      pushCandidate(entry, "fix");
    }
  }

  // TE-0225 → TEO-0005: a minted dead claim is a resume only when a coder
  // that can adopt its holder name is available now; a down default's claim
  // falls through to takeover for its backup
  const resumableNames = admission ? resumableCoderNames(admission.actors, admission) : [coderName];
  const canResume = (entry: RunItem): boolean => {
    if (entry.claim == null || entry.claim.dead !== true) return false;
    const holder = entry.claim.holder;
    if (!resumableNames.some((name) => sessionIdMatches(holder, name, machine))) return false;
    if (!admission) return true;
    if (!admission.mintedSessions.has(holder)) return false;
    // a still-live holder stays resume-classified so takeover never fires
    // on it — resume admission itself refuses while the session lives
    if (admission.isLive(holder)) return true;
    // TEO-0005 review fix: resume is valid only when a holder-named coder
    // is admitted for this item — tier and down state included; otherwise
    // the dead claim is a takeover for the coder pool in tier order
    return admitAny(entry, "resume", admission).ok;
  };
  for (const entry of items) {
    if (entry.status === PROGRESS_STATUS && canResume(entry) && !st.tried.has(entry.id)) {
      pushCandidate(entry, "resume");
    }
  }
  for (const entry of items) {
    if (
      entry.status === PROGRESS_STATUS &&
      entry.claim?.dead === true &&
      here(entry) &&
      !canResume(entry) &&
      !st.tried.has(entry.id)
    ) {
      pushCandidate(entry, "takeover");
    }
  }
  for (const id of ready) {
    if (st.tried.has(id)) continue;
    const entry = itemsById.get(id.toUpperCase()) ?? { id, status: READY_STATUS, title: id };
    pushCandidate(entry, "work");
  }
  // TE-0754: a ready-status item a draft/held plan pauses stays out of
  // `ready`, but the board still names it — admission refuses with the
  // plan reason so dry-run and dispatch status show why it never picks
  for (const entry of items) {
    if (entry.status !== READY_STATUS || !entry.paused_by || seenIds.has(entry.id)) continue;
    pushCandidate(entry, "work");
  }
  return candidates;
}

export function pickNext(
  cfg: RunConfig,
  st: RunState,
  items: RunItem[],
  ready: string[],
  machine: string,
  maxTasks = Infinity,
  coderName = cfg.coder ? agentName(cfg.coder) : "",
  filter?: DispatchFilter,
  admission?: AdmissionContext,
): Pick | undefined {
  if (st.running.size >= cfg.concurrency) return undefined;
  const itemsById = buildItemsById(items);
  const free = (id: string) => !st.running.has(id);
  const here = (entry: RunItem) => entry.claim?.machine === machine;
  const allowed = (entry: RunItem, mode: Mode) => matchesDispatchFilter(filter, entry, mode, itemsById);
  // TE-0208 → TE-0386: when the caller gives admission context, a candidate
  // must pass admitAny — the returned pick carries the checks it qualified
  // on and the actor that qualified
  const admitted = (entry: RunItem, mode: Mode): Admission | undefined => {
    if (!admission) return { ok: true, reasons: [] };
    const result = admitAny(entry, mode, admission);
    return result.ok ? result : undefined;
  };

  if (cfg.reviewer) {
    for (const entry of items) {
      if (
        entry.status !== REVIEW_STATUS ||
        entry.ai_review ||
        !here(entry) ||
        !free(entry.id) ||
        !allowed(entry, REVIEW_MODE)
      ) {
        continue;
      }
      const a = admitted(entry, REVIEW_MODE);
      if (a) return { id: entry.id, mode: REVIEW_MODE, ...(admission ? { reasons: a.reasons, ...(a.actor ? { actor: a.actor } : {}) } : {}) };
    }
  }
  if (!cfg.coder) return undefined;

  for (const entry of items) {
    if (
      entry.status !== REVIEW_STATUS ||
      entry.ai_review?.verdict !== "issues" ||
      entry.ai_review.needs_human ||
      !here(entry) ||
      !free(entry.id) ||
      (st.fixes.get(entry.id) ?? 0) >= cfg.fix_rounds ||
      !allowed(entry, "fix")
    ) {
      continue;
    }
    const a = admitted(entry, "fix");
    if (a) return { id: entry.id, mode: "fix", ...(admission ? { reasons: a.reasons, ...(a.actor ? { actor: a.actor } : {}) } : {}) };
  }

  // TE-0225 → TEO-0005: a minted dead claim is a resume only when a coder
  // that can adopt its holder name is available now; a down default's claim
  // falls through to takeover for its backup
  const resumableNames = admission ? resumableCoderNames(admission.actors, admission) : [coderName];
  const canResume = (entry: RunItem): boolean => {
    if (entry.claim == null || entry.claim.dead !== true) return false;
    const holder = entry.claim.holder;
    if (!resumableNames.some((name) => sessionIdMatches(holder, name, machine))) return false;
    if (!admission) return true;
    if (!admission.mintedSessions.has(holder)) return false;
    // a still-live holder stays resume-classified so takeover never fires
    // on it — resume admission itself refuses while the session lives
    if (admission.isLive(holder)) return true;
    // TEO-0005 review fix: resume is valid only when a holder-named coder
    // is admitted for this item — tier and down state included; otherwise
    // the dead claim is a takeover for the coder pool in tier order
    return admitAny(entry, "resume", admission).ok;
  };
  for (const entry of items) {
    if (
      entry.status !== PROGRESS_STATUS ||
      !canResume(entry) ||
      !free(entry.id) ||
      st.tried.has(entry.id) ||
      !allowed(entry, "resume")
    ) {
      continue;
    }
    const a = admitted(entry, "resume");
    if (a) return { id: entry.id, mode: "resume", ...(admission ? { reasons: a.reasons, ...(a.actor ? { actor: a.actor } : {}) } : {}) };
  }

  for (const entry of items) {
    if (
      entry.status !== PROGRESS_STATUS ||
      entry.claim?.dead !== true ||
      !here(entry) ||
      canResume(entry) ||
      !free(entry.id) ||
      st.tried.has(entry.id) ||
      !allowed(entry, "takeover")
    ) {
      continue;
    }
    const a = admitted(entry, "takeover");
    if (a) return { id: entry.id, mode: "takeover", ...(admission ? { reasons: a.reasons, ...(a.actor ? { actor: a.actor } : {}) } : {}) };
  }

  if (st.pendingClaim || st.started >= maxTasks) return undefined;
  for (const id of ready) {
    if (!free(id) || st.tried.has(id)) continue;
    const entry = itemsById.get(id.toUpperCase()) ?? { id, status: READY_STATUS, title: id };
    if (!allowed(entry, "work")) continue;
    const a = admitted(entry, "work");
    if (a) return { id, mode: "work", ...(admission ? { reasons: a.reasons, ...(a.actor ? { actor: a.actor } : {}) } : {}) };
  }
  return undefined;
}
