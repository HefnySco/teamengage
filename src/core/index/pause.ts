import { flagOf, phaseOf, type Pack } from "../pack/index.js";
import { KERNEL_PHASES, STATUS_FLAGS } from "../pack/schema.js";

/**
 * TE-0754: the one plan-pause rule. An ancestor pauses its whole subtree
 * when it carries the pack's `pauses` flag (a hold) or still sits on the
 * draft phase — an unapproved plan's children are never claimable and
 * never pickable, so approving the plan is the only step that releases
 * them. The index derive() reads this predicate; the claim gate, the
 * dispatch admission and the run pick read the same answer through
 * `paused`/`paused_by`, so no surface keeps its own copy of the rule.
 */
export function pausesSubtree(pack: Pack, status: string): boolean {
  return (
    flagOf(pack, status) === STATUS_FLAGS[0] ||
    phaseOf(pack, status) === KERNEL_PHASES[0]
  );
}

/**
 * The refusal/pick reason for a paused subtree — the plan id, its stored
 * status and the human step that releases it. The claim gate prefixes it
 * with "cannot claim:"; admission shows it bare, like every other reason.
 */
export function planPauseReason(
  pack: Pack,
  planId: string,
  status: string | undefined,
): string {
  if (status === undefined) {
    return `plan ${planId} is on hold — everything under it is paused`;
  }
  if (phaseOf(pack, status) === KERNEL_PHASES[0]) {
    return `plan ${planId} is ${status} — the human must approve the plan first`;
  }
  if (flagOf(pack, status) === STATUS_FLAGS[0]) {
    return `plan ${planId} is ${status} — the human must unhold the plan first`;
  }
  return `plan ${planId} is ${status} — the plan pauses its subtree`;
}
