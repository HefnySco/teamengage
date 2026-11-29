import { z } from "zod";
import { PACK, Tier } from "./item.js";
import type { Session } from "./session.js";
import { ACTOR_KINDS } from "../pack/schema.js";
import { SYSTEM_CLOCK, type Clock } from "../clock/clock.js";

/**
 * The kernel Actor (TE-0385 / K4): one description of who acts on the
 * task bank — an agent session, the human, or the daemon. The claim
 * resume and adopt rules, the dead-holder rule and the takeover rule all
 * read this one record instead of their own slice of the session data.
 *
 * A `Session` IS one Actor record: `actorOfSession` is the projection;
 * the stored session file never changes.
 */

/** Who acts — kernel vocabulary (schema.ts ACTOR_KINDS); the pack's `actors:` names a subset. */
export const ActorKind = z.enum(ACTOR_KINDS);
export type ActorKind = z.infer<typeof ActorKind>;

/**
 * A capability name — what an actor may do (a session's role, a dispatch
 * run command). The values are the pack's `capabilities:` list, the same
 * convention as `Tier`: the kernel names no capability literal itself.
 * A pack declaring none accepts any non-empty name.
 */
export const Capability = PACK.capabilities?.length
  ? z.enum(PACK.capabilities as [string, ...string[]])
  : z.string().min(1);
export type Capability = z.infer<typeof Capability>;

export const Actor = z
  .object({
    /** the pack-declared actor kind */
    kind: ActorKind,
    /** session id (`agent@machine#hex`); `human`/`daemon` for the fixed actors */
    session: z.string().min(1),
    machine: z.string().min(1),
    /** declared model tier of an agent session (unset = not tier-limited) */
    tier: Tier.optional(),
    /** declared model id of an agent session (GL-0360) */
    model: z.string().optional(),
    /** the actor's declared job — one pack capability name */
    role: Capability.optional(),
    /** every capability name the actor carries */
    capabilities: z.array(Capability).optional(),
    /** domain access: domains the actor may never take (run.exclude_domains) */
    exclude_domains: z.array(z.string()).optional(),
  })
  .passthrough();
export type Actor = z.infer<typeof Actor>;

/**
 * The Actor view of a registered session — kind `agent`, the session id
 * as `session`, and the declared tier/model/role carried over.
 */
export function actorOfSession(s: Session): Actor {
  return {
    kind: "agent",
    session: s.id,
    machine: s.machine,
    ...(s.tier ? { tier: s.tier } : {}),
    ...(s.model ? { model: s.model } : {}),
    ...(s.role ? { role: s.role } : {}),
  };
}

/**
 * Actor liveness — the one derived answer every holder rule reads
 * (TE-0385 / K4):
 *
 * - `live` — the holder-liveness observation (TE-0311) says live and is
 *   fresh under the effective max_age;
 * - `away` — the last sighting said live but has gone stale: the actor
 *   may return, yet cannot act right now;
 * - `dead` — the observation reports dead, or none exists (an actor
 *   never seen — e.g. a holder whose session died with the daemon).
 *
 * Freshness derives off the Clock — never a stored value, never a second
 * timer.
 */
export type Liveness = "live" | "away" | "dead";

export function actorLiveness(
  obs: { value: unknown; observed_at?: string } | undefined | null,
  maxAgeMs: number,
  clock: Clock = SYSTEM_CLOCK,
  now = clock.now(),
): Liveness {
  if (obs?.value !== true) return "dead";
  const t = Date.parse(obs.observed_at ?? "");
  if (Number.isNaN(t)) return "dead";
  return now - t <= maxAgeMs ? "live" : "away";
}
