import { z } from "zod";
import { Tier } from "./item.js";
import { Capability } from "./actor.js";

/**
 * TE-0793: the session's pinned focus — the workspace and Apps it works
 * in. `apps` holds App names as the caller gave them (id, repo or alias);
 * the filters resolve them at read time. `locked` is the human's hard
 * fence (TE-0795): an agent cannot change a locked focus.
 */
export const SessionFocus = z
  .object({
    workspace: z.string().min(1),
    apps: z.array(z.string()).default([]),
    locked: z.boolean().optional(),
    /** who pinned it — a session id, or 'human'/'claim' */
    set_by: z.string().optional(),
    set_at: z.string().optional(),
  })
  .passthrough();
export type SessionFocus = z.infer<typeof SessionFocus>;

/** A registered agent instance: `claude-code@laptop#a1f3` (DESIGN §3). */
export const Session = z
  .object({
    id: z.string().min(1),
    agent: z.string().min(1),
    machine: z.string().min(1),
    connected_at: z.string(),
    last_seen: z.string(),
    /** PID of the local client process (the `te mcp` shim) — liveness probe. */
    pid: z.number().int().positive().optional(),
    /** declared model tier (light|standard|heavy); unset = not tier-limited */
    tier: Tier.optional(),
    /** what this session is here to do — a pack capability name; unset = general worker (GL-0323) */
    role: Capability.optional(),
    /** declared model id, lowercased (e.g. claude-sonnet-5-5) — GL-0360 */
    model: z.string().optional(),
    /** free-text label — the task id this session works on (GL-0364) */
    label: z.string().optional(),
    /** the workspace this session hello'd into — /api/sessions scopes the team page by it (TE-0503) */
    workspace: z.string().optional(),
    /** TE-0793: the pinned workspace+Apps focus — search/query/next/propose default to it */
    focus: SessionFocus.optional(),
  })
  .passthrough();
export type Session = z.infer<typeof Session>;

/**
 * The name part of a session id. Ids mint as `<name>@<machine>#<hex>`; a
 * client that sends a previous session id, or a name already carrying
 * "@<machine>", gets it cut at the first "@" or "#" (TE-0193).
 */
export function normalizeAgentName(agent: string): string {
  const cut = agent.search(/[@#]/);
  return (cut === -1 ? agent : agent.slice(0, cut)) || "agent";
}

/**
 * Does session id `holder` belong to `agent` on `machine`? Ids minted before
 * TE-0193 can repeat the machine part (`devin@box@box#1a2b`); they still
 * count as that agent's on that machine.
 */
export function sessionIdMatches(holder: string, agent: string, machine: string): boolean {
  const parts = holder.split("#", 1)[0].split("@");
  return parts[0] === normalizeAgentName(agent) && parts.length > 1 && parts.slice(1).every((p) => p === machine);
}

/** A host running a daemon (`desktop`, `laptop`). */
export const Machine = z
  .object({
    name: z.string().min(1),
  })
  .passthrough();
export type Machine = z.infer<typeof Machine>;
