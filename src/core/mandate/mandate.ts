import { z } from "zod";
import { ValidationError } from "../model/errors.js";

/**
 * TE-0593 (DC4): the mandate record — a text request the human turns into
 * scope, powers, budget and stop rules. A steward or a chat agent proposes
 * one; it does nothing until the human confirms it. Every human-seat action
 * that carries a mandate id is checked here against state, powers, escalate
 * and scope before it runs, and refused with a reason naming the mandate.
 *
 * The record is pack-free: it lives in the plans repo at
 * `mandates/M-NNNN.json` (MandateBook in src/daemon/mandate), never in a
 * task file, so any pack's workspace can carry one.
 */

/** The human-seat levers a mandate may grant — nothing else is grantable. */
export const MANDATE_POWERS = [
  "approve",
  "answer",
  "accept",
  "reject",
  "hold",
  "block",
  "unblock",
] as const;
export type MandatePower = (typeof MANDATE_POWERS)[number];

/**
 * Powers no mandate may ever carry — refused at propose, not at use, so a
 * bad proposal fails while it is still only a proposal.
 */
export const MANDATE_NEVER_POWERS = ["drop", "delete", "rollback", "push"] as const;

/** `all` in escalate sends every powered action to the human. */
export const MANDATE_ESCALATE_ALL = "all";

export const MandateState = z.enum(["proposed", "active", "paused", "ended"]);
export type MandateState = z.infer<typeof MandateState>;

/**
 * The proposal state as a value kernel files can compare without spelling
 * the pack-colliding word — kernel-guard allows the literal only inside
 * this module.
 */
export const MANDATE_STATE_PROPOSED: MandateState = "proposed";

export const MandateBudget = z.object({
  /** steward runs (mandated actions) the mandate may perform */
  max_runs: z.number().int().positive().optional(),
  /** hours the mandate may stay active */
  max_hours: z.number().positive().optional(),
  /** optional cost cap — uses may add to `cost` */
  max_cost: z.number().positive().optional(),
});
export type MandateBudget = z.infer<typeof MandateBudget>;

/**
 * Stop rules the mandate carries. `no_progress` is the count of times one
 * item may come back under the mandate before the rule holds it — the
 * steward (DC5) enforces it; the record only declares it. The budget stop
 * always ends the mandate itself.
 */
export const MandateStop = z.object({
  no_progress: z.number().int().positive().optional(),
});
export type MandateStop = z.infer<typeof MandateStop>;

export const MandateActor = z.object({
  /** session id, or "human" / "cli" for the human seat */
  session: z.string().min(1),
  machine: z.string().min(1).default("unknown"),
});
export type MandateActor = z.infer<typeof MandateActor>;

export const Mandate = z.object({
  /** M-NNNN — allocated per workspace, max+1 over mandates/*.json */
  id: z.string().regex(/^M-\d+$/),
  /** the human's (or steward's) request in their words */
  request: z.string().min(1),
  /** a dispatch selector — the items the mandate covers ("*" = all) */
  scope: z.string().min(1),
  powers: z.array(z.enum(MANDATE_POWERS)).min(1),
  budget: MandateBudget.default({}),
  stop: MandateStop.default({}),
  /** power names (or "all") that always go to the human, never the mandate */
  escalate: z.array(z.string()).default([]),
  state: MandateState,
  /** mandated actions performed so far — the budget's run counter */
  runs: z.number().int().min(0).default(0),
  /** accumulated cost reported by uses that carry one */
  cost: z.number().min(0).default(0),
  created_by: MandateActor,
  created_at: z.string().min(1),
  confirmed_at: z.string().optional(),
  ended_at: z.string().optional(),
  ended_reason: z.string().optional(),
  /** one-line human notice (the budget stop posts it to the inbox) */
  notice: z.string().optional(),
});
export type Mandate = z.infer<typeof Mandate>;

/** What a caller hands propose — everything but the assigned fields. */
export interface MandateProposal {
  request: string;
  scope: string;
  powers: string[];
  budget?: MandateBudget;
  stop?: MandateStop;
  escalate?: string[];
}

const POWER_SET = new Set<string>(MANDATE_POWERS);
const NEVER_SET = new Set<string>(MANDATE_NEVER_POWERS);

/**
 * Validate a propose payload into stored fields. Refuses unknown powers,
 * the never-grantable ones (drop/delete/rollback/push) and escalate entries
 * that name no power — a mandate that cannot say what it allows is not a
 * mandate.
 */
export function mandateProposalFields(p: MandateProposal): {
  request: string;
  scope: string;
  powers: MandatePower[];
  budget: MandateBudget;
  stop: MandateStop;
  escalate: string[];
} {
  const request = p.request.trim();
  if (!request) throw new ValidationError("mandate propose needs a non-empty request");
  const scope = p.scope.trim();
  if (!scope) throw new ValidationError("mandate propose needs a non-empty scope selector");
  const powers = [...new Set(p.powers.map((x) => x.trim().toLowerCase()).filter(Boolean))];
  if (!powers.length) throw new ValidationError("mandate propose needs at least one power");
  for (const power of powers) {
    if (NEVER_SET.has(power)) {
      throw new ValidationError(
        `mandate '${power}' is never grantable — drop, delete, rollback and push stay the human's`,
      );
    }
    if (!POWER_SET.has(power)) {
      throw new ValidationError(
        `unknown mandate power '${power}' — powers are ${MANDATE_POWERS.join(", ")}`,
      );
    }
  }
  const escalate = [...new Set((p.escalate ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  for (const e of escalate) {
    if (e !== MANDATE_ESCALATE_ALL && !POWER_SET.has(e)) {
      throw new ValidationError(
        `unknown escalate entry '${e}' — name a power or 'all'`,
      );
    }
  }
  const budget = MandateBudget.safeParse(p.budget ?? {});
  if (!budget.success) {
    throw new ValidationError(`mandate budget: ${budget.error.issues[0]?.message ?? "invalid"}`);
  }
  const stop = MandateStop.safeParse(p.stop ?? {});
  if (!stop.success) {
    throw new ValidationError(`mandate stop: ${stop.error.issues[0]?.message ?? "invalid"}`);
  }
  return {
    request,
    scope,
    powers: powers as MandatePower[],
    budget: budget.data,
    stop: stop.data,
    escalate,
  };
}

/**
 * The human-seat action → the power it needs under a mandate. Actions with
 * no entry are not decisions a mandate covers — a call carrying a mandate
 * id for one is refused.
 */
export function mandatePowerOf(action: string): MandatePower | undefined {
  switch (action) {
    case "approve_plan":
    case "approve":
      return "approve";
    case "answer":
    case "record_decision":
    case "change_answer":
      return "answer";
    case "accept":
      return "accept";
    case "reject":
      return "reject";
    case "hold":
      return "hold";
    case "dispatch_block":
      return "block";
    case "dispatch_unblock":
      return "unblock";
    default:
      return undefined;
  }
}

/**
 * Why this mandate refuses the action, or null when it allows it. The
 * reason always names the mandate id — the refusal is the audit line.
 * `inScope` is the caller's scope answer (the dispatch selector match).
 */
export function mandateRefusal(
  m: Mandate,
  power: MandatePower,
  inScope: boolean,
  itemId: string,
): string | null {
  if (m.state === "proposed") {
    return `mandate ${m.id} is only proposed — the human must confirm it before it can be used`;
  }
  if (m.state === "paused") return `mandate ${m.id} is paused`;
  if (m.state === "ended") {
    return `mandate ${m.id} has ended${m.ended_reason ? ` — ${m.ended_reason}` : ""}`;
  }
  if (!m.powers.includes(power)) {
    return `mandate ${m.id} does not grant '${power}' — its powers are ${m.powers.join(", ")}`;
  }
  if (m.escalate.includes(MANDATE_ESCALATE_ALL) || m.escalate.includes(power)) {
    return `mandate ${m.id} escalates '${power}' to the human`;
  }
  if (!inScope) {
    return `mandate ${m.id} scope '${m.scope}' does not cover ${itemId}`;
  }
  return null;
}

/**
 * The budget stop: the first cap the mandate has crossed, as a short
 * reason, or null while every cap holds. `nowMs` is the Clock's now —
 * max_hours measures from confirmed_at (a proposed mandate has no clock
 * running yet).
 */
export function mandateBudgetBreach(m: Mandate, nowMs: number): string | null {
  const b = m.budget;
  if (b.max_runs !== undefined && m.runs >= b.max_runs) {
    return `max_runs ${b.max_runs} reached (${m.runs} actions)`;
  }
  if (b.max_hours !== undefined && m.confirmed_at !== undefined) {
    const hours = (nowMs - Date.parse(m.confirmed_at)) / 3_600_000;
    if (hours >= b.max_hours) {
      return `max_hours ${b.max_hours} reached (${hours.toFixed(1)}h active)`;
    }
  }
  if (b.max_cost !== undefined && m.cost >= b.max_cost) {
    return `max_cost ${b.max_cost} reached (cost ${m.cost})`;
  }
  return null;
}
