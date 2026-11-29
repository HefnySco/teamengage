import type { Actor, Liveness } from "../model/actor.js";
import type { Claim } from "../model/claim.js";

/**
 * The one takeover rule (TE-0385 / K4): may `taker` take `claim` from a
 * holder whose liveness state is `holder`? Claim resume and adopt (hello),
 * the flagged-submission takeover and the dead-holder takeover in `claim`
 * all read this answer — they used to each read their own slice of the
 * session data and could disagree about the same holder.
 *
 * - Only an agent takes over a claim — the human acts through the UI on
 *   any machine, the daemon never works an item.
 * - Same machine only: a synced claim on another machine may be stale —
 *   it is released there or by the human.
 * - A not-live agent holder's claim is takeable (`away` or `dead` — the
 *   holder cannot act from here either way).
 * - A live holder's claim is takeable only when `flagged` — an AI
 *   `issues` verdict marks a submission a peer may take to fix.
 * - A human-held claim is never taken over — the human's own release
 *   ends it.
 */
export function mayTakeClaim(
  taker: { kind: Actor["kind"]; machine: string },
  claim: { actor: Claim["actor"]; machine: string },
  holder: Liveness,
  opts: { flagged?: boolean } = {},
): boolean {
  if (taker.kind !== "agent" || claim.machine !== taker.machine) return false;
  if (opts.flagged === true) return true;
  return holder !== "live" && claim.actor === "agent";
}
