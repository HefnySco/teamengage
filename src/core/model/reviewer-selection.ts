import type { Actor } from "./actor.js";
import type { ReviewerSelection } from "./item.js";
import { normalizeAgentName } from "./session.js";

/**
 * TE-0873: does the human's stored selection name this configured command
 * actor? The actor here is the prospective session a command mints, before
 * the dispatcher adds its reviewer-session suffix. The model is part of the
 * identity: a selection for one model never permits another model carried
 * by the same agent CLI.
 */
export function selectionMatchesCommandActor(selection: ReviewerSelection | undefined, actor: Actor): boolean {
  return (
    selection?.kind === "agent" &&
    selection.agent === actor.session &&
    (selection.model ?? undefined) === (actor.model ?? undefined)
  );
}

/**
 * TE-0873: does the stored selection name this live reviewer session? The
 * dispatcher opens reviewer sessions under the stored `session_agent` name;
 * exact matching keeps the permission narrow and leaves the holder refusal
 * untouched. An exact model match is required for the same reason as above.
 */
export function selectionMatchesReviewerSession(selection: ReviewerSelection | undefined, actor: Actor): boolean {
  return (
    selection?.kind === "agent" &&
    selection.session_agent !== undefined &&
    normalizeAgentName(actor.session) === selection.session_agent &&
    (selection.model ?? undefined) === (actor.model ?? undefined)
  );
}

/** The selection when it names this live reviewer session, else undefined. */
export function reviewerSessionPermission(
  selection: ReviewerSelection | undefined,
  actor: Actor,
): ReviewerSelection | undefined {
  return selection && selectionMatchesReviewerSession(selection, actor) ? selection : undefined;
}
