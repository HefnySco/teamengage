/**
 * Shared fixtures for the characterization tables (TE-0263).
 * These tests record what the core modules do NOW — allowed or refused,
 * bug or not — so Phase B can replace them and see every behavior change.
 */
import { ItemMeta, type ItemType, type Status } from "../../src/core/model/item.js";
import type { Claim } from "../../src/core/model/claim.js";
import {
  transition,
  type Action,
  type Actor,
  type ActorKind,
  type TransitionCtx,
} from "../../src/core/state/machine.js";

export const NOW = "2026-10-08T12:00:00Z";
export const ITEM_ID = "CH-0001";

export const ITEM_TYPES: ItemType[] = [
  "epic",
  "task",
  "bug",
  "wish",
  "spike",
  "review",
  "idea",
  "feature",
  "discussion",
];

export const STATUSES: Status[] = [
  "draft",
  "ready",
  "hold",
  "in_progress",
  "in_review",
  "waiting",
  "done",
  "dropped",
];

export const ACTOR_KINDS: ActorKind[] = ["agent", "human", "daemon"];

export const agent1: Actor = { kind: "agent", session: "agent-one@desktop#a1a1", machine: "desktop" };
/** a second agent session — the reviewer, the takeover, the peer answer */
export const agent2: Actor = { kind: "agent", session: "agent-two@desktop#b2b2", machine: "desktop" };
/** an agent session on another machine */
export const agentRemote: Actor = { kind: "agent", session: "agent-one@laptop#c3c3", machine: "laptop" };
export const human: Actor = { kind: "human", session: "human", machine: "desktop" };
export const daemon: Actor = { kind: "daemon", session: "daemon", machine: "desktop" };

export const ACTORS: Record<ActorKind, Actor> = { agent: agent1, human, daemon };

export function metaFor(
  type: ItemType,
  status: Status,
  over: Record<string, unknown> = {},
): ItemMeta {
  return ItemMeta.parse({ id: ITEM_ID, type, title: `${type} item`, status, ...over });
}

export function claimFor(holder: string, machine = "desktop", item = ITEM_ID): Claim {
  return {
    item,
    holder,
    actor: holder === "human" ? "human" : "agent",
    machine,
    targets: [],
    claimed_at: NOW,
    last_seen: NOW,
  };
}

export function ctxFor(over: Partial<TransitionCtx> = {}): TransitionCtx {
  return { now: NOW, ...over };
}

const peerQuestion = {
  text: "peer question?",
  asked_by: agent1.session,
  asked_at: NOW,
};

/** One canonical Action per action type, built for the acting session. */
export const ACTION_BUILDERS: Record<string, (a: Actor) => Action> = {
  approve_plan: () => ({ type: "approve_plan" }),
  propose: () => ({ type: "propose" }),
  claim: (a) => ({ type: "claim", claim: claimFor(a.session, a.machine) }),
  release: () => ({ type: "release", note: "letting go" }),
  log: () => ({ type: "log", note: "progress note" }),
  ask: (a) => ({
    type: "ask",
    question: { ...peerQuestion, asked_by: a.session },
  }),
  answer: () => ({ type: "answer", decisionId: "D-0001", decisionTitle: "use X" }),
  record_decision: () => ({
    type: "record_decision",
    decisionId: "D-0002",
    decisionTitle: "picked Y",
  }),
  answer_peer: () => ({ type: "answer_peer", answer: "peer says yes" }),
  peer_timeout: () => ({ type: "peer_timeout" }),
  change_answer: () => ({
    type: "change_answer",
    decisionId: "D-0001",
    decisionTitle: "use Z",
    previous: "use X",
  }),
  process_decision: () => ({ type: "process_decision", decisionId: "D-0001" }),
  submit: () => ({ type: "submit", note: "done" }),
  review: () => ({ type: "review", verdict: "ok", summary: "looks fine" }),
  withdraw: () => ({ type: "withdraw" }),
  handoff: () => ({ type: "handoff", problem: "stuck on X", tried: "tried Y" }),
  vet: () => ({ type: "vet", verdict: "ok" }),
  set_tier: () => ({ type: "set_tier", tier: "heavy" }),
  accept: () => ({ type: "accept" }),
  reject: () => ({ type: "reject", reason: "not good" }),
  flag_drop: () => ({ type: "flag_drop", reason: "stale" }),
  unflag_drop: () => ({ type: "unflag_drop" }),
  drop: () => ({ type: "drop", reason: "obsolete" }),
  undrop: () => ({ type: "undrop" }),
  complete: () => ({ type: "complete", note: "done by hand" }),
  hold: () => ({ type: "hold", reason: "park it" }),
  unhold: () => ({ type: "unhold" }),
  to_draft: () => ({ type: "to_draft", reason: "reopen" }),
  archive: () => ({ type: "archive", reason: "hide it" }),
  unarchive: () => ({ type: "unarchive" }),
  star: () => ({ type: "star", color: "red" }),
  unstar: () => ({ type: "unstar" }),
  dispatch_block: () => ({ type: "dispatch_block", reason: "two failed runs" }),
  dispatch_unblock: () => ({ type: "dispatch_unblock" }),
  dispatch_push: () => ({ type: "dispatch_push" }),
  dispatch_unpush: () => ({ type: "dispatch_unpush" }),
  dispatch_reset: () => ({ type: "dispatch_reset" }),
  plan_auto_done: () => ({ type: "plan_auto_done" }),
  source_auto_done: () => ({ type: "source_auto_done" }),
  source_ready: () => ({ type: "source_ready" }),
  merge_conflict: () => ({ type: "merge_conflict", conflicts: ["a.ts", "b.ts"] }),
  drop_orphan_claim: () => ({ type: "drop_orphan_claim" }),
};

/** Meta fields worth recording when a transition changes them. */
const DELTA_KEYS = [
  "question",
  "peer_answer",
  "ai_review",
  "findings",
  "attempts",
  "tier",
  "submitted_model",
  "unverified_reason",
  "auto_accept_off",
  "vetted_by",
  "drop_request",
  "dispatch_blocked",
  "dispatch_push",
  "archived",
  "archived_at",
  "star_color",
  "starred_at",
  "finished_at",
] as const;

function short(v: unknown): string {
  if (v === undefined) return "-";
  const s = JSON.stringify(v);
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
}

/**
 * Run one transition and render the outcome as one compact line:
 * `→ <status> | fx:<effects> | sw:<sections> | Δ<changed meta>` on success,
 * `✗ <ErrorClass>: <message>` on a refused transition.
 */
export function runRow(meta: ItemMeta, action: Action, actor: Actor, ctx: TransitionCtx): string {
  try {
    const r = transition(meta, action, actor, ctx);
    const parts = [`→ ${r.meta.status}`];
    if (r.effects.length) parts.push(`fx:${r.effects.map((e) => e.type).join(",")}`);
    if (r.sectionWrites.length)
      parts.push(`sw:${[...new Set(r.sectionWrites.map((w) => w.heading))].join(",")}`);
    const delta: string[] = [];
    for (const k of DELTA_KEYS) {
      const before = (meta as Record<string, unknown>)[k];
      const after = (r.meta as Record<string, unknown>)[k];
      if (JSON.stringify(before) !== JSON.stringify(after))
        delta.push(`${k}=${short(after)}`);
    }
    if (delta.length) parts.push(`Δ${delta.join(" ")}`);
    return parts.join(" | ");
  } catch (e) {
    const err = e as Error;
    return `✗ ${err.name}: ${err.message}`;
  }
}
