import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import YAML from "yaml";
import {
  accessRelations,
  actionLabel,
  cardinalityRelations,
  conditionHolds,
  dateFlagNames,
  edgeObservedSpec,
  expandFrom,
  expandTo,
  initialStatusOf,
  isLocalEdgeObserved,
  isLocalField,
  isLocalRecord,
  loadPack,
  parseToType,
  resolvePackPath,
  typeSpec,
  validatePack,
  validateRegistry,
  PackError,
  type Pack,
  type PackTransition,
} from "./load.js";
import {
  CONDITIONS,
  KERNEL_PHASES,
  KERNEL_SYNCED_RECORDS,
  GATES,
  type Gate,
} from "./schema.js";
import {
  transition,
  terminalStatuses,
  MAX_AI_BOUNCES,
  PATH_WHEN,
  REVIEW_ACTION,
  HOLD_ACTION,
  type Action,
  type Actor,
  type ActorKind,
  type TransitionCtx,
} from "../state/machine.js";
import {
  ItemMeta,
  ItemType,
  Status,
  StarColor,
  TIERS,
  turnOf,
  type ItemType as ItemTypeT,
  type Status as StatusT,
} from "../model/item.js";
import type { Claim } from "../model/claim.js";
import { relationRefs, targetAllowed } from "../model/refs.js";
import { Index, cardinalityAdmission, type IndexedItem } from "../index/index.js";

const NOW = "2026-10-08T12:00:00Z";
const OTHER = "claude-code@desktop#a1f3";
const KINDS: ActorKind[] = ["agent", "human", "daemon"];
const ACTORS: Record<ActorKind, Actor> = {
  agent: { kind: "agent", session: "devin@desktop#aaaa", machine: "desktop" },
  human: { kind: "human", session: "human", machine: "desktop" },
  daemon: { kind: "daemon", session: "daemon", machine: "desktop" },
};

const pack: Pack = loadPack();
const appsPack: Pack = loadPack(resolvePackPath("apps"));
const opsPack: Pack = loadPack(resolvePackPath("ops"));

function claimOf(holder: string, machine = "desktop"): Claim {
  return {
    item: "GL-0013",
    holder,
    actor: "agent",
    machine,
    targets: [],
    claimed_at: NOW,
    last_seen: NOW,
  };
}

function meta(status: StatusT, type: ItemTypeT = "task"): ItemMeta {
  return ItemMeta.parse({ id: "GL-0013", type, title: "t", status });
}

/**
 * One behaviour fixture for an action: the context the transition runs
 * under. `conditions` lists the pack `when` names this context satisfies —
 * the prediction uses it to pick the pack entries that apply.
 */
interface Variant {
  name: string;
  /** `when` names this context satisfies — code or pack-declared */
  conditions?: string[];
  /** node type the item carries (default task) */
  type?: ItemTypeT;
  meta?: (m: ItemMeta) => void;
  ctx?: (c: TransitionCtx, actor: Actor) => void;
  actor?: (a: Actor) => Actor;
  args?: (act: Action, actor: Actor) => Action;
}
interface Spec {
  args: (actor: Actor) => Action;
  variants: Variant[];
}
const V = (v: Variant): Variant => v;
const BASE: Variant[] = [V({ name: "plain" })];
/**
 * A claim held by the acting session — for an agent. For a human or
 * daemon combo the holder is a normal agent session anyway: requireHolder
 * compares session ids and "daemon" is never a real claim holder.
 */
const selfClaim = (a: Actor): Claim => claimOf(a.kind === "agent" ? a.session : OTHER);
const claimSelf: Variant = V({
  name: "claimed by actor",
  conditions: ["claimed"],
  ctx: (c, a) => {
    c.claim = selfClaim(a);
  },
});
const claimOther: Variant = V({
  name: "claimed by other",
  conditions: ["claimed"],
  ctx: (c) => {
    c.claim = claimOf(OTHER);
  },
});
const unclaimed: Variant = V({ name: "unclaimed", conditions: ["unclaimed"] });
const HOLDER_VARIANTS = [claimSelf, claimOther, unclaimed];

function peerQuestion(m: ItemMeta): void {
  m.question = { text: "?", asked_by: OTHER, asked_at: NOW, to: "peer" };
}
function humanQuestion(m: ItemMeta): void {
  m.question = { text: "?", asked_by: OTHER, asked_at: NOW };
}

const SPECS: Record<string, Spec> = {
  propose: { args: () => ({ type: "propose" }), variants: BASE },
  approve_plan: {
    args: () => ({ type: "approve_plan" }),
    variants: [
      // TE-0764: the gated row carries `when: [app_linked]` — the ctx
      // callback is the ops layer's verdict; absent it the kernel reads
      // the gate as held, so the plain variant names the condition
      V({
        name: "plain",
        conditions: ["app_linked"],
        ctx: (c) => {
          c.appLink = { holds: true };
        },
      }),
      V({
        name: "no app",
        ctx: (c) => {
          c.appLink = { holds: false };
        },
      }),
      V({
        name: "idea",
        type: "idea",
        conditions: ["app_linked"],
        ctx: (c) => {
          c.appLink = { holds: true };
        },
      }),
      V({
        name: "discussion",
        type: "discussion",
        conditions: ["app_linked"],
        ctx: (c) => {
          c.appLink = { holds: true };
        },
      }),
    ],
  },
  claim: {
    args: (a) => ({ type: "claim", claim: claimOf(a.session) }),
    variants: [
      V({
        name: "deps done, unclaimed",
        conditions: ["deps_done", "unclaimed"],
        ctx: (c) => {
          c.depsDone = true;
        },
      }),
      V({
        name: "takeover: issues verdict, claim on this machine",
        conditions: ["deps_done", "takeover_flagged", "attempts_left", "claimed"],
        meta: (m) => {
          m.ai_review = { verdict: "issues", reviewed_by: "peer@desktop#1", reviewed_at: NOW };
        },
        ctx: (c) => {
          c.depsDone = true;
          c.claim = claimOf(OTHER);
        },
      }),
      V({
        name: "takeover: dead holder",
        conditions: ["deps_done", "takeover_dead_holder", "attempts_left", "claimed"],
        ctx: (c) => {
          c.depsDone = true;
          c.claim = claimOf(OTHER);
          c.holderAway = true;
        },
      }),
      V({
        name: "takeover: attempts exhausted",
        conditions: ["deps_done", "takeover_flagged", "claimed"],
        meta: (m) => {
          m.attempts = 4; // one more reaches max_attempts (5)
          m.ai_review = { verdict: "issues", reviewed_by: "peer@desktop#1", reviewed_at: NOW };
        },
        ctx: (c) => {
          c.depsDone = true;
          c.claim = claimOf(OTHER);
        },
      }),
      V({
        name: "epic is never claimable",
        conditions: ["deps_done", "unclaimed"],
        type: "epic",
        ctx: (c) => {
          c.depsDone = true;
        },
      }),
    ],
  },
  release: { args: () => ({ type: "release" }), variants: HOLDER_VARIANTS },
  log: { args: () => ({ type: "log", note: "n" }), variants: HOLDER_VARIANTS },
  ask: {
    args: (a) => ({ type: "ask", question: { text: "?", asked_by: a.session, asked_at: NOW } }),
    variants: [
      claimSelf,
      claimOther,
      unclaimed,
      V({
        name: "peer question",
        conditions: ["claimed", "peer_question"],
        ctx: (c, a) => {
          c.claim = selfClaim(a);
        },
        args: (act) => ({ ...(act as { type: "ask" }), to: "peer" }),
      }),
    ],
  },
  answer_peer: {
    args: () => ({ type: "answer_peer", answer: "because" }),
    variants: [
      V({ name: "peer question open", conditions: ["open_peer_question"], meta: peerQuestion }),
      V({ name: "no question", conditions: [] }),
    ],
  },
  peer_timeout: {
    args: () => ({ type: "peer_timeout" }),
    variants: [
      V({ name: "peer question open", conditions: ["open_peer_question"], meta: peerQuestion }),
      V({ name: "no question", conditions: [] }),
      V({ name: "idea", type: "idea" }),
      V({ name: "discussion", type: "discussion" }),
    ],
  },
  answer: {
    args: () => ({ type: "answer", decisionId: "D-0001", decisionTitle: "t" }),
    variants: [
      V({ name: "no question", conditions: [] }),
      V({ name: "question open", conditions: ["open_question"], meta: humanQuestion }),
    ],
  },
  record_decision: {
    args: () => ({ type: "record_decision", decisionId: "D-0001", decisionTitle: "t" }),
    variants: BASE,
  },
  change_answer: {
    args: () => ({ type: "change_answer", decisionId: "D-0001", decisionTitle: "t", previous: "p" }),
    variants: BASE,
  },
  process_decision: {
    args: () => ({ type: "process_decision", decisionId: "D-0001" }),
    variants: BASE,
  },
  submit: { args: () => ({ type: "submit" }), variants: HOLDER_VARIANTS },
  review: {
    args: () => ({ type: "review", verdict: "issues" }),
    variants: [
      V({
        name: "ok by a peer, live holder",
        conditions: ["verdict_ok", "claimed"],
        args: () => ({ type: "review", verdict: "ok" }),
        ctx: (c) => {
          c.claim = claimOf(OTHER);
        },
      }),
      V({
        name: "issues, live same-machine holder",
        conditions: ["verdict_issues", "claimed"],
        ctx: (c) => {
          c.claim = claimOf(OTHER);
        },
      }),
      V({
        name: "issues, holder away",
        conditions: ["verdict_issues", "claimed"],
        ctx: (c) => {
          c.claim = claimOf(OTHER);
          c.holderAway = true;
        },
      }),
      V({
        name: "issues, claim on another machine",
        conditions: ["verdict_issues", "claimed"],
        ctx: (c) => {
          c.claim = claimOf(OTHER, "elsewhere");
        },
      }),
      V({
        name: "issues, attempts exhausted",
        conditions: ["verdict_issues", "claimed"],
        meta: (m) => {
          m.attempts = 4;
        },
        ctx: (c) => {
          c.claim = claimOf(OTHER);
        },
      }),
      V({
        name: "issues, ai bounce cap reached",
        conditions: ["verdict_issues", "claimed"],
        ctx: (c) => {
          c.claim = claimOf(OTHER);
          c.priorBounces = MAX_AI_BOUNCES;
        },
      }),
      V({
        name: "issues, no claim",
        conditions: ["verdict_issues", "unclaimed"],
      }),
      V({
        name: "issues, actor holds the claim",
        conditions: ["verdict_issues", "claimed"],
        ctx: (c, a) => {
          c.claim = selfClaim(a);
        },
      }),
    ],
  },
  withdraw: { args: () => ({ type: "withdraw" }), variants: HOLDER_VARIANTS },
  handoff: {
    args: () => ({ type: "handoff", problem: "p", tried: "t" }),
    variants: [
      claimSelf,
      claimOther,
      unclaimed,
      V({
        name: "claimed, attempts exhausted",
        conditions: ["claimed"],
        meta: (m) => {
          m.attempts = 4;
        },
        ctx: (c, a) => {
          c.claim = selfClaim(a);
        },
      }),
    ],
  },
  vet: {
    args: () => ({ type: "vet", verdict: "ok" }),
    variants: [
      V({
        name: "tiered draft, stronger session",
        conditions: ["tiered_draft"],
        meta: (m) => {
          m.authored_tier = "light";
        },
        actor: (a) => ({ ...a, tier: "standard" }),
      }),
      V({ name: "untiered draft", conditions: [] }),
      V({ name: "idea", type: "idea" }),
      V({ name: "discussion", type: "discussion" }),
    ],
  },
  set_tier: { args: () => ({ type: "set_tier", tier: "heavy" }), variants: BASE },
  accept: { args: () => ({ type: "accept" }), variants: BASE },
  reject: {
    args: () => ({ type: "reject", reason: "no" }),
    variants: [
      V({ name: "keep the claim" }),
      V({ name: "release the claim", args: () => ({ type: "reject", reason: "no", release: true }) }),
      V({ name: "idea", type: "idea" }),
      V({ name: "discussion", type: "discussion" }),
    ],
  },
  merge_conflict: { args: () => ({ type: "merge_conflict", conflicts: ["x"] }), variants: BASE },
  flag_drop: { args: () => ({ type: "flag_drop", reason: "stale" }), variants: BASE },
  unflag_drop: {
    args: () => ({ type: "unflag_drop" }),
    variants: [
      V({
        name: "flagged",
        conditions: ["drop_flagged"],
        meta: (m) => {
          m.drop_request = { by: OTHER, at: NOW };
        },
      }),
      V({ name: "not flagged", conditions: [] }),
    ],
  },
  drop: { args: () => ({ type: "drop" }), variants: BASE },
  complete: { args: () => ({ type: "complete" }), variants: BASE },
  hold: {
    args: () => ({ type: "hold" }),
    variants: [...BASE, V({ name: "idea", type: "idea" }), V({ name: "discussion", type: "discussion" })],
  },
  unhold: { args: () => ({ type: "unhold" }), variants: BASE },
  to_draft: {
    args: () => ({ type: "to_draft" }),
    variants: [...BASE, V({ name: "idea", type: "idea" }), V({ name: "discussion", type: "discussion" })],
  },
  archive: {
    args: () => ({ type: "archive" }),
    variants: [
      V({ name: "unclaimed, not archived", conditions: ["unclaimed", "not_archived"] }),
      V({
        name: "claimed",
        conditions: ["claimed", "not_archived"],
        ctx: (c) => {
          c.claim = claimOf(OTHER);
        },
      }),
      V({
        name: "already archived",
        conditions: ["unclaimed", "archived"],
        meta: (m) => {
          m.archived = true;
        },
      }),
    ],
  },
  unarchive: {
    args: () => ({ type: "unarchive" }),
    variants: [
      V({
        name: "archived",
        conditions: ["archived"],
        meta: (m) => {
          m.archived = true;
        },
      }),
      V({ name: "not archived", conditions: [] }),
    ],
  },
  star: {
    args: () => ({ type: "star" }),
    variants: [
      V({ name: "unstarred", conditions: ["not_same_star_color"] }),
      V({
        name: "starred another colour",
        conditions: ["not_same_star_color", "starred"],
        meta: (m) => {
          m.star_color = "red";
        },
      }),
      V({
        name: "already this colour",
        conditions: ["starred"],
        meta: (m) => {
          m.star_color = "yellow"; // the action defaults to yellow
        },
      }),
    ],
  },
  unstar: {
    args: () => ({ type: "unstar" }),
    variants: [
      V({
        name: "starred",
        conditions: ["starred"],
        meta: (m) => {
          m.star_color = "red";
        },
      }),
      V({ name: "not starred", conditions: [] }),
    ],
  },
  dispatch_block: { args: () => ({ type: "dispatch_block", reason: "r" }), variants: HOLDER_VARIANTS },
  dispatch_unblock: {
    args: () => ({ type: "dispatch_unblock" }),
    variants: [
      V({
        name: "blocked",
        conditions: ["dispatch_blocked"],
        meta: (m) => {
          m.dispatch_blocked = { reason: "r", at: NOW };
        },
      }),
      V({ name: "not blocked", conditions: [] }),
    ],
  },
  dispatch_push: {
    args: () => ({ type: "dispatch_push" }),
    variants: [
      V({ name: "unreviewed", conditions: ["unreviewed"] }),
      V({
        name: "already reviewed",
        conditions: [],
        meta: (m) => {
          m.ai_review = { verdict: "ok", reviewed_by: OTHER, reviewed_at: NOW };
        },
      }),
    ],
  },
  dispatch_unpush: {
    args: () => ({ type: "dispatch_unpush" }),
    variants: [
      V({
        name: "pushed",
        conditions: ["dispatch_pushed"],
        meta: (m) => {
          m.dispatch_push = { at: NOW };
        },
      }),
      V({ name: "not pushed", conditions: [] }),
    ],
  },
  dispatch_reset: { args: () => ({ type: "dispatch_reset" }), variants: BASE },
  plan_auto_done: {
    args: () => ({ type: "plan_auto_done" }),
    variants: [V({ name: "epic", type: "epic" }), V({ name: "task", type: "task" })],
  },
  source_auto_done: {
    args: () => ({ type: "source_auto_done" }),
    variants: [
      V({ name: "idea", type: "idea" }),
      V({ name: "discussion", type: "discussion" }),
      V({ name: "task", type: "task" }),
    ],
  },
  source_ready: {
    args: () => ({ type: "source_ready" }),
    variants: [
      V({ name: "idea", type: "idea" }),
      V({ name: "discussion", type: "discussion" }),
      V({ name: "task", type: "task" }),
    ],
  },
  undrop: {
    args: () => ({ type: "undrop" }),
    variants: [
      ...BASE,
      V({ name: "idea", type: "idea" }),
      V({ name: "discussion", type: "discussion" }),
    ],
  },
  drop_orphan_claim: {
    args: () => ({ type: "drop_orphan_claim" }),
    variants: [claimOther, unclaimed],
  },
};

/** The actor kinds a gate admits, then the claim rule for each kind. */
const GATE_KINDS: Record<Gate, ActorKind[]> = {
  any: ["agent", "human", "daemon"],
  human: ["human"],
  agent: ["agent"],
  daemon: ["daemon"],
  human_or_daemon: ["human", "daemon"],
  agent_or_human: ["agent", "human"],
  holder: ["agent", "human"],
  holder_or_daemon: ["agent", "human", "daemon"],
  holder_agent: ["agent"],
  agent_holder_or_human_daemon: ["agent", "human", "daemon"],
  peer_reviewer: ["agent"],
  reviewer_or_human: ["agent", "human"],
};

function gateOk(gate: Gate, actor: Actor, c: TransitionCtx): boolean {
  if (!GATE_KINDS[gate].includes(actor.kind)) return false;
  const claim = c.claim;
  switch (gate) {
    case "holder":
      // requireHolder: a claim must exist; an agent must be the holder
      return !!claim && (actor.kind === "agent" ? claim.holder === actor.session : true);
    case "holder_agent":
      return !!claim && claim.holder === actor.session;
    case "holder_or_daemon":
      return !!claim && (actor.kind === "agent" ? claim.holder === actor.session : true);
    case "agent_holder_or_human_daemon":
      return actor.kind !== "agent" || (!!claim && claim.holder === actor.session);
    case "peer_reviewer":
      // requireReviewer: never the claim's holder
      return !claim || claim.holder !== actor.session;
    case "reviewer_or_human":
      return actor.kind === "human" || !claim || claim.holder !== actor.session;
    default:
      return true;
  }
}

interface Prediction {
  allowed: boolean;
  allowedTo: Set<string>;
}

/**
 * What the pack predicts for one (status, actor, variant) cell. The machine
 * picks ONE governing entry — from-status, types and path `when`s select the
 * row, and an entry whose path `when`s hold beats the unconditional fallback
 * (ask's peer row; TE-0277: a narrower row like in_review + unreviewed sits
 * first so it governs in_review instead of OR-ing through to the wider
 * non_terminal row). The selected entry's other `when`s are refusal checks.
 */
function predict(
  entries: PackTransition[],
  status: StatusT,
  actor: Actor,
  c: TransitionCtx,
  v: Variant,
  type: ItemTypeT,
): Prediction {
  const allowedTo = new Set<string>();
  const isPath = (w: string) => PATH_WHEN.includes(w) || dateFlagNames(pack).has(w);
  const pathCount = (e: PackTransition) => (e.when ?? []).filter(isPath).length;
  // TE-0299: the machine's forType also drops rows whose targets land a
  // lifecycle-bound type outside its declared statuses
  const lifecycle = typeSpec(pack, type)?.statuses;
  const applicable = entries.filter(
    (e) =>
      expandFrom(e.from, pack.statusIds, pack.terminal).has(status) &&
      (!e.types || e.types.includes(type)) &&
      (!lifecycle || [...(expandTo(e) ?? [])].every((s) => lifecycle.includes(s))) &&
      (e.when ?? []).every((w) => !isPath(w) || (v.conditions ?? []).includes(w)),
  );
  const e = applicable
    .slice()
    .sort((a, b) => pathCount(b) - pathCount(a))[0];
  if (!e) return { allowed: false, allowedTo };
  if (!gateOk(e.by as Gate, actor, c)) return { allowed: false, allowedTo };
  if (!(e.when ?? []).every((w) => isPath(w) || (v.conditions ?? []).includes(w))) {
    return { allowed: false, allowedTo };
  }
  for (const s of expandTo(e) ?? [status]) allowedTo.add(s);
  return { allowed: true, allowedTo };
}

describe("the teamengage pack matches the hard-coded tables", () => {
  it("loads and resolves to src/packs/teamengage/pack.yaml", () => {
    expect(pack.name).toBe("teamengage");
    expect(resolvePackPath()).toContain("src/packs/teamengage/pack.yaml");
  });

  it("phases are the SE-0073 lifecycle", () => {
    expect([...pack.phases].sort()).toEqual([...KERNEL_PHASES].sort());
  });

  it("statuses are exactly the stored Status enum", () => {
    expect([...pack.statusIds].sort()).toEqual([...Status.options].sort());
  });

  it("terminal statuses are the machine's terminal set", () => {
    // the machine reads its terminals from the pack — the accessor is the source
    expect([...pack.terminal].sort()).toEqual([...terminalStatuses()].sort());
  });

  it("every status sits on a declared phase and flags stay flags", () => {
    const flags = Object.fromEntries(pack.statuses.map((s) => [s.id, s.flag]));
    expect(flags["hold"]).toBe("pauses");
    expect(flags["waiting"]).toBe("awaiting");
    for (const s of pack.statuses) expect(pack.phases).toContain(s.phase);
  });

  it("the turn table is turnOf", () => {
    for (const s of Status.options) {
      const side = turnOf(s);
      expect(pack.turn[side], `turnOf(${s})`).toContain(s);
    }
  });

  it("types are exactly the ItemType enum", () => {
    expect(pack.types.map((t) => t.id).sort()).toEqual([...ItemType.options].sort());
  });

  it("claimable is exactly the set the machine refuses to claim", () => {
    for (const t of pack.types) {
      const m = meta("ready", t.id as ItemTypeT);
      const c: TransitionCtx = { now: NOW, depsDone: true };
      let ok = true;
      try {
        transition(m, { type: "claim", claim: claimOf(ACTORS.agent.session) }, ACTORS.agent, c);
      } catch {
        ok = false;
      }
      expect(ok, `claim on ${t.id}`).toBe(t.claimable === true);
    }
  });

  it("idea and discussion declare the source lifecycle; rule declares its flat document lifecycle (TE-0299/TE-0431)", () => {
    for (const id of ["idea", "discussion"]) {
      const t = typeSpec(pack, id);
      expect(t?.statuses, `${id} statuses`).toEqual(["ready", "done", "dropped"]);
      expect(t?.initial, `${id} initial`).toBe("ready");
    }
    const rule = typeSpec(pack, "rule");
    expect(rule?.statuses, "rule statuses").toEqual(["draft"]);
    expect(rule?.initial, "rule initial").toBe("draft");
    // TE-0460: a schedule is a configuration node, not work — it starts
    // ready (no approval step) and holds only the statuses its lifecycle
    // uses: ready, hold for a paused schedule, done/dropped when retired
    const schedule = typeSpec(pack, "schedule");
    expect(schedule?.statuses, "schedule statuses").toEqual(["ready", "hold", "done", "dropped"]);
    expect(schedule?.initial, "schedule initial").toBe("ready");
    // TE-0817: a skill's lifecycle is draft/hold/done — done is the
    // standing active state, persisted as the SKILL.md status line
    const skill = typeSpec(pack, "skill");
    expect(skill?.statuses, "skill statuses").toEqual(["draft", "hold", "done"]);
    expect(skill?.initial, "skill initial").toBe("draft");
    expect(skill?.standing, "skill standing").toBe(true);
    expect(skill?.document?.status_line, "skill status_line").toBe(true);
    // a type without a declaration holds the full lifecycle and keeps the field default
    for (const t of pack.types) {
      if (
        t.id === "idea" ||
        t.id === "discussion" ||
        t.id === "rule" ||
        t.id === "schedule" ||
        t.id === "skill"
      )
        continue;
      expect(t.statuses, `${t.id} declares no lifecycle`).toBeUndefined();
      expect(t.initial).toBeUndefined();
    }
  });

  it("initialStatusOf is the type's start (TE-0299)", () => {
    expect(initialStatusOf(pack, "idea")).toBe("ready");
    expect(initialStatusOf(pack, "discussion")).toBe("ready");
    expect(initialStatusOf(pack, "rule")).toBe("draft");
    expect(initialStatusOf(pack, "task")).toBe(pack.fields.status.default);
  });

  it("the source lifecycle bounds what its rows may do (TE-0299)", () => {
    // no row a source can fire lands it outside [ready, done, dropped]:
    // draft-bound actions are types-excluded, undrop and the reopen path
    // land on ready
    const set = new Set(["ready", "done", "dropped"]);
    for (const e of pack.transitions) {
      if (e.types !== undefined && !e.types.includes("idea")) continue;
      const reach = expandFrom(e.from, pack.statusIds, pack.terminal);
      if (!["ready", "done", "dropped"].some((s) => reach.has(s as StatusT))) continue;
      for (const s of expandTo(e) ?? []) {
        expect(set.has(s), `${e.action} lands an idea on ${s}`).toBe(true);
      }
    }
    // and the draft-bound actions carry no row for sources at all
    for (const action of ["approve_plan", "to_draft", "vet", "hold"]) {
      const rows = pack.transitions.filter(
        (e) => e.action === action && (!e.types || e.types.includes("idea")),
      );
      expect(rows, `${action} rows for idea`).toHaveLength(0);
    }
  });

  it("actions are exactly the machine's switch cases", () => {
    const src = readFileSync(new URL("../state/machine.ts", import.meta.url), "utf8");
    // TE-0395: two labels spell as pack-derived consts, not literals —
    // resolve identifier labels through the machine's exports.
    const named: Record<string, string> = { REVIEW_ACTION, HOLD_ACTION };
    const cases = [
      ...new Set(
        [...src.matchAll(/case (?:"(\w+)"|(\w+)):/g)].map((m) => m[1] ?? named[m[2]!]),
      ),
    ];
    const actions = [...new Set(pack.transitions.map((t) => t.action))];
    expect(actions.sort()).toEqual(cases.sort());
  });

  it("fields are exactly the ItemMeta keys", () => {
    // unwrap the transform — ItemMeta is z.object().passthrough().transform()
    let schema: unknown = ItemMeta;
    while ((schema as { _def?: { schema?: unknown } })._def?.schema) {
      schema = (schema as { _def: { schema: unknown } })._def.schema;
    }
    const keys = Object.keys((schema as { shape: Record<string, unknown> }).shape);
    expect(Object.keys(pack.fields).sort()).toEqual(keys.sort());
  });

  it("field enums match the zod enums", () => {
    expect(pack.fields.status.values_ref).toBe("statuses");
    expect(pack.fields.status.default).toBe("draft");
    expect(ItemMeta.parse({ id: "GL-1", type: "task", title: "t" }).status).toBe(
      pack.fields.status.default,
    );
    expect(pack.fields.tier.values?.sort()).toEqual([...TIERS].sort());
    expect(pack.fields.authored_tier.values?.sort()).toEqual([...TIERS].sort());
    expect(pack.fields.star_color.values?.sort()).toEqual([...StarColor.options].sort());
    expect(pack.fields.unblocks_on.values?.sort()).toEqual(["done", "review"]);
    // passthrough: unknown frontmatter survives
    expect(pack.fields_passthrough).toBe(true);
    const m = ItemMeta.parse({ id: "GL-1", type: "task", title: "t", something_new: 1 });
    expect((m as Record<string, unknown>).something_new).toBe(1);
  });

  it("every gate and condition the pack uses resolves to code or a declaration", () => {
    const declared = Object.keys(pack.conditions ?? {});
    const vocabulary = [...(CONDITIONS as readonly string[]), ...declared, ...dateFlagNames(pack)];
    for (const t of pack.transitions) {
      expect(GATES).toContain(t.by);
      for (const w of t.when ?? []) {
        expect(vocabulary, `${t.action} when '${w}'`).toContain(w);
      }
      for (const ty of t.types ?? []) expect(pack.types.map((x) => x.id)).toContain(ty);
    }
  });

  it("the field-only gate conditions are pack declarations, not code (TE-0309)", () => {
    for (const name of [
      "open_question",
      "open_peer_question",
      "tiered_draft",
      "drop_flagged",
      "not_archived",
      "archived",
      "starred",
      "dispatch_blocked",
      "dispatch_pushed",
      "unreviewed",
    ]) {
      expect(pack.conditions?.[name], name).toBeDefined();
      expect(CONDITIONS as readonly string[], name).not.toContain(name);
    }
  });

  it("a declared condition reads the node's own fields — there is no actor, ctx or clock to give it (TE-0309)", () => {
    // conditionHolds(spec, node): the two-argument signature is the
    // Markov guarantee — no parameter an actor, a claim, the action or
    // the clock could reach it through
    expect(conditionHolds.length).toBe(2);
    const c = (n: string) => pack.conditions![n];
    expect(conditionHolds(c("open_question"), { question: { text: "?" } })).toBe(true);
    expect(conditionHolds(c("open_question"), {})).toBe(false);
    expect(conditionHolds(c("open_peer_question"), { question: { to: "peer" } })).toBe(true);
    expect(conditionHolds(c("open_peer_question"), { question: {} })).toBe(false);
    expect(conditionHolds(c("tiered_draft"), { authored_tier: "light" })).toBe(true);
    expect(conditionHolds(c("tiered_draft"), {})).toBe(false);
    expect(conditionHolds(c("drop_flagged"), { drop_request: { by: "a" } })).toBe(true);
    expect(conditionHolds(c("not_archived"), {})).toBe(true);
    expect(conditionHolds(c("not_archived"), { archived: true })).toBe(false);
    expect(conditionHolds(c("archived"), { archived: true })).toBe(true);
    expect(conditionHolds(c("archived"), {})).toBe(false);
    // `any` ORs: a colour, or the legacy boolean the colour replaced
    expect(conditionHolds(c("starred"), { star_color: "red" })).toBe(true);
    expect(conditionHolds(c("starred"), { starred: true })).toBe(true);
    expect(conditionHolds(c("starred"), {})).toBe(false);
    expect(conditionHolds(c("dispatch_blocked"), { dispatch_blocked: { reason: "r" } })).toBe(true);
    expect(conditionHolds(c("dispatch_pushed"), { dispatch_push: {} })).toBe(true);
    expect(conditionHolds(c("unreviewed"), {})).toBe(true);
    expect(conditionHolds(c("unreviewed"), { ai_review: { verdict: "ok" } })).toBe(false);
  });

  it("declared relations carry each kernel role exactly once", () => {
    const rels = pack.relations ?? [];
    // the kernel resolves one relation per role — none or two is a load-time error
    const roles: Record<string, (r: (typeof rels)[number]) => boolean> = {
      blocking: (r) => r.blocks !== undefined,
      pausing: (r) => r.pauses === true,
      "source-state": (r) => r.derives === "idea_state",
      "problem-origin": (r) => r.derives === "found_here",
      delivery: (r) => r.derives === "feature_plans",
    };
    for (const [role, pred] of Object.entries(roles)) {
      expect(rels.filter(pred).length, `exactly one ${role} relation`).toBe(1);
    }
    // at least one child edge exists; every relation stores refs in a declared field
    expect(rels.filter((r) => r.child !== undefined).length).toBeGreaterThan(0);
    for (const r of rels) expect(pack.fields[r.field], `field for ${r.id}`).toBeDefined();
  });

  it("the blocking relation names the stored early-release field and values", () => {
    const rels = pack.relations ?? [];
    const blocking = rels.find((r) => r.blocks);
    expect(blocking).toBeDefined();
    const early = blocking!.blocks!.early;
    expect(early).toBeDefined();
    // the field it reads is the ItemMeta early-release field
    expect(Object.keys(pack.fields)).toContain(early!.field);
  });

  it("the delivery relation's `to` names a declared type", () => {
    const rels = pack.relations ?? [];
    const delivery = rels.find((r) => r.derives === "feature_plans")!;
    const typeIds = pack.types.map((t) => t.id);
    for (const ty of delivery.to ?? []) expect(typeIds).toContain(ty);
  });

  it("declares the three virtual folder sets — discussions, ideas and plans (TE-0528)", () => {
    const sets = Object.fromEntries((pack.folder_sets ?? []).map((s) => [s.id, s]));
    expect(Object.keys(sets).sort()).toEqual(["discussion_folders", "idea_folders", "plan_folders"]);
    const discussion = sets["discussion_folders"]!;
    expect(discussion.accepts).toEqual(["discussion"]);
    expect(discussion.show).toEqual(["ui"]);
    expect(Object.keys(discussion.fields ?? {}).sort()).toEqual(["color", "topic"]);
    const idea = sets["idea_folders"]!;
    expect(idea.accepts).toEqual(["idea"]);
    expect(idea.show).toEqual(["ui"]);
    expect(Object.keys(idea.fields ?? {})).toEqual(["theme"]);
    const plan = sets["plan_folders"]!;
    expect(plan.accepts).toEqual(["epic"]);
    expect(plan.show).toEqual(["ui", "docs"]);
    expect(Object.keys(plan.fields ?? {}).sort()).toEqual(["area", "quarter"]);
    // every folder field stays descriptive — organization only, never behavior
    for (const set of pack.folder_sets ?? []) {
      for (const f of Object.values(set.fields ?? {})) {
        expect(["text", "tag", "color", "icon", "order"]).toContain(f.kind);
      }
    }
  });

  describe("the transition table behaves exactly as the machine does", () => {
    for (const [action, spec] of Object.entries(SPECS)) {
      const entries = pack.transitions.filter((t) => t.action === action);
      it(`${action}`, () => {
        expect(entries.length, `${action}: declared in the pack`).toBeGreaterThan(0);
        for (const v of spec.variants) {
          for (const status of Status.options) {
            for (const kind of KINDS) {
              const actor = v.actor ? v.actor(ACTORS[kind]) : ACTORS[kind];
              const m = meta(status, v.type ?? "task");
              v.meta?.(m);
              const c: TransitionCtx = { now: NOW };
              v.ctx?.(c, actor);
              let act = spec.args(actor);
              if (v.args) act = v.args(act, actor);
              const p = predict(entries, status, actor, c, v, m.type);
              const where = `${action}/${v.name}/${status}/${kind}`;
              let outcome: StatusT | "refused";
              try {
                outcome = transition(m, act, actor, c).meta.status;
              } catch {
                outcome = "refused";
              }
              if (outcome === "refused") {
                expect(p.allowed, `${where}: the machine refused but the pack allows it`).toBe(false);
              } else {
                expect(p.allowed, `${where}: the machine allows it but the pack refuses`).toBe(true);
                expect(
                  p.allowedTo.has(outcome),
                  `${where}: landed on ${outcome} — not in the pack's targets`,
                ).toBe(true);
              }
            }
          }
        }
      });
    }
  });
});

describe("validatePack", () => {
  const raw = (): Record<string, unknown> =>
    YAML.parse(readFileSync(resolvePackPath(), "utf8")) as Record<string, unknown>;

  it("rejects a status on an unknown phase", () => {
    const r = raw();
    (r.statuses as Array<{ phase: string }>)[0].phase = "limbo";
    expect(() => validatePack(r, resolvePackPath())).toThrow(PackError);
    expect(() => validatePack(r, resolvePackPath())).toThrow(/unknown phase 'limbo'/);
  });

  it("rejects a transition to an undeclared status", () => {
    const r = raw();
    (r.transitions as Array<{ to?: string }>)[0].to = "nowhere";
    expect(() => validatePack(r, resolvePackPath())).toThrow(/undeclared status 'nowhere'/);
  });

  it("rejects a transition from an undeclared status", () => {
    const r = raw();
    (r.transitions as Array<{ from: unknown }>)[0].from = ["nowhere"];
    expect(() => validatePack(r, resolvePackPath())).toThrow(/undeclared status 'nowhere'/);
  });

  it("rejects a phase outside the kernel lifecycle", () => {
    const r = raw();
    (r.phases as string[]).push("limbo");
    expect(() => validatePack(r, resolvePackPath())).toThrow(/unknown phase 'limbo'/);
  });

  it("rejects a closed status without closed_as", () => {
    const r = raw();
    const dropped = (r.statuses as Array<{ id: string; closed_as?: string }>).find(
      (s) => s.id === "dropped",
    )!;
    delete dropped.closed_as;
    expect(() => validatePack(r, resolvePackPath())).toThrow(/closed_as/);
  });

  it("accepts action labels and falls back to the kernel verb without one (TE-0421)", () => {
    const r = raw();
    r.ui = { ...(r.ui as Record<string, unknown>), actions: { claim: "weigh", submit: "table" } };
    const p = validatePack(r, resolvePackPath());
    expect(actionLabel(p, "claim")).toBe("weigh");
    expect(actionLabel(p, "submit")).toBe("table");
    expect(actionLabel(p, "review")).toBe("review");
    expect(p.ui?.actions).toEqual({ claim: "weigh", submit: "table" });
  });

  it("rejects an action label for an undeclared transition action (TE-0421)", () => {
    const r = raw();
    r.ui = { ...(r.ui as Record<string, unknown>), actions: { weigh: "weigh" } };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/ui\.actions names undeclared transition action 'weigh'/);
  });

  it("accepts localized display strings and still accepts plain strings (TE-0506)", () => {
    const r = raw();
    r.meta = { title: { en: "TeamEngage", ar: "تيم إنغيج" } };
    const statusRows = r.statuses as Array<{ display?: Record<string, unknown> }>;
    statusRows[0].display = { ...(statusRows[0].display ?? {}), label: { en: "draft", ar: "مسودة" } };
    statusRows[1].display = { ...(statusRows[1].display ?? {}), label: "ready" };
    const transitionRows = r.transitions as Array<{ action: string; ui?: unknown }>;
    const approve = transitionRows.find((x) => x.action === "approve_plan")!;
    approve.ui = { label: { en: "approve", ar: "اعتمد" }, icon: "check", group: "triage" };
    const fields = r.fields as Record<string, Record<string, unknown>>;
    fields.title = { ...(fields.title ?? { kind: "string" }), label: { en: "title", ar: "العنوان" } };

    const p = validatePack(r, resolvePackPath());
    expect(p.meta?.title).toEqual({ en: "TeamEngage", ar: "تيم إنغيج" });
    expect(p.statuses[0].display?.label).toEqual({ en: "draft", ar: "مسودة" });
    expect(p.statuses[1].display?.label).toBe("ready");
    const ui = p.transitions.find((x) => x.action === "approve_plan")?.ui as { label?: unknown };
    expect(ui.label).toEqual({ en: "approve", ar: "اعتمد" });
    expect(p.fields.title.label).toEqual({ en: "title", ar: "العنوان" });
  });

  it("accepts meta.tagline as LocalizedText, with or without it (TE-0625)", () => {
    const r = raw();
    r.meta = { title: "TeamEngage", tagline: { en: "Forge", ar: "سندان" } };
    expect(validatePack(r, resolvePackPath()).meta?.tagline).toEqual({ en: "Forge", ar: "سندان" });
    const plain = raw();
    plain.meta = { title: "TeamEngage", tagline: "Forge" };
    expect(validatePack(plain, resolvePackPath()).meta?.tagline).toBe("Forge");
    const none = raw();
    none.meta = { title: "TeamEngage" };
    expect(validatePack(none, resolvePackPath()).meta?.tagline).toBeUndefined();
  });

  it("accepts a now: rank-rule list and refuses an unknown rule (TE-0628)", () => {
    const r = raw();
    r.now = [
      "overdue",
      "due_today",
      "waiting_on_me_oldest",
      "fits_minutes",
      "parked_started",
      "age",
    ];
    expect(validatePack(r, resolvePackPath()).now).toEqual(r.now);
    const bad = raw();
    bad.now = ["overdue", "whenever"];
    expect(() => validatePack(bad, resolvePackPath())).toThrow(PackError);
    expect(() => validatePack(bad, resolvePackPath())).toThrow(/now/);
  });

  it("rejects malformed localized display strings (TE-0506)", () => {
    for (const label of [
      { en: "draft" },
      { en: "draft", ar: "مسودة", fr: "brouillon" },
      { en: "draft", ar: 3 },
    ]) {
      const r = raw();
      const statusRows = r.statuses as Array<{ display?: Record<string, unknown> }>;
      statusRows[0].display = { ...(statusRows[0].display ?? {}), label };
      expect(() => validatePack(r, resolvePackPath())).toThrow(PackError);
    }
  });

  it("rejects a ui hint key the schema does not know (TE-0278)", () => {
    const r = raw();
    const t = (r.transitions as Array<{ action: string; ui?: unknown }>).find(
      (x) => x.action === "approve_plan",
    )!;
    t.ui = { label: "approve", sparkle: "yes" };
    expect(() => validatePack(r, resolvePackPath())).toThrow(PackError);
    expect(() => validatePack(r, resolvePackPath())).toThrow(/unrecognized key|sparkle/);
  });

  it("rejects a ui hint naming an undeclared type or status (TE-0278)", () => {
    const r = raw();
    const t = (r.transitions as Array<{ action: string; ui?: unknown }>).find(
      (x) => x.action === "approve_plan",
    )!;
    t.ui = { label: "approve", types: ["goblin"] };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/ui hint names undeclared type 'goblin'/);
    t.ui = { label: "approve", statuses: ["limbo"] };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/ui hint names undeclared status 'limbo'/);
  });

  it("rejects a turn table that drops a status", () => {
    const r = raw();
    (r.turn as { agent: string[] }).agent = (r.turn as { agent: string[] }).agent.filter(
      (s) => s !== "done",
    );
    expect(() => validatePack(r, resolvePackPath())).toThrow(/no turn list/);
  });

  it("rejects an allocating relation carrying another edge property (TE-0273)", () => {
    const r = raw();
    const uses = (r.relations as Array<Record<string, unknown>>).find((x) => x.id === "uses")!;
    uses.blocks = { satisfied_by: ["done"] };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/allocates/);
  });

  it("rejects an allocating relation naming a non-reusable type (TE-0273)", () => {
    const r = raw();
    const uses = (r.relations as Array<Record<string, unknown>>).find((x) => x.id === "uses")!;
    uses.to = ["task"];
    expect(() => validatePack(r, resolvePackPath())).toThrow(/non-reusable/);
  });

  it("rejects an allocating relation reading an undeclared capacity field (TE-0273)", () => {
    const r = raw();
    const uses = (r.relations as Array<Record<string, unknown>>).find((x) => x.id === "uses")!;
    uses.allocates = { capacity: "nowhere" };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/undeclared field 'nowhere'/);
  });

  it("rejects an allocating relation whose capacity field is not numeric (TE-0273)", () => {
    const r = raw();
    const uses = (r.relations as Array<Record<string, unknown>>).find((x) => x.id === "uses")!;
    uses.allocates = { capacity: "title" };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/not int or number/);
  });

  it("rejects a transition landing a lifecycle-bound type outside its statuses (TE-0299)", () => {
    const r = raw();
    // drop the types allowlist so to_draft applies to the source types again
    const t = (r.transitions as Array<{ action: string; types?: string[] }>).find(
      (x) => x.action === "to_draft",
    )!;
    delete t.types;
    expect(() => validatePack(r, resolvePackPath())).toThrow(
      /lands type '(idea|discussion)' on 'draft' — outside its declared statuses/,
    );
  });

  it("rejects a lifecycle status the pack does not declare (TE-0299)", () => {
    const r = raw();
    const idea = (r.types as Array<Record<string, unknown>>).find((t) => t.id === "idea")!;
    idea.statuses = ["ready", "limbo"];
    expect(() => validatePack(r, resolvePackPath())).toThrow(/declares undeclared status 'limbo'/);
  });

  it("rejects statuses and initial declared apart (TE-0299)", () => {
    const r = raw();
    const idea = (r.types as Array<Record<string, unknown>>).find((t) => t.id === "idea")!;
    delete idea.initial;
    expect(() => validatePack(r, resolvePackPath())).toThrow(/declares statuses but no initial/);
    idea.initial = "draft";
    expect(() => validatePack(r, resolvePackPath())).toThrow(/initial 'draft' is outside its declared statuses/);
    const task = (r.types as Array<Record<string, unknown>>).find((t) => t.id === "task")!;
    task.initial = "ready";
    expect(() => validatePack(r, resolvePackPath())).toThrow(/initial without statuses/);
  });

  it("every shipped type declares a field set and required names sit inside it (TE-0308 / K2)", () => {
    const r = raw();
    // TE-0646 / F1: the core field names resolve through the merged map,
    // not the file's own `fields:` block — validate against the loaded pack
    const fieldsMap = validatePack(r, resolvePackPath()).fields;
    for (const t of r.types as Array<Record<string, unknown>>) {
      const set = t.fields as string[] | undefined;
      expect(set, `type ${t.id} declares no field set`).toBeDefined();
      for (const fn of set!) {
        expect(fieldsMap[fn], `type ${t.id} field ${fn}`).toBeDefined();
      }
      const required = t.required as string[] | undefined;
      expect(required, `type ${t.id} declares no required list`).toBeDefined();
      for (const fn of required!) {
        expect(set!, `type ${t.id} requires ${fn} outside its set`).toContain(fn);
      }
    }
    // the acceptance path itself — the shipped pack parses unchanged
    expect(() => validatePack(r, resolvePackPath())).not.toThrow();
  });

  it("rejects a type field name outside the pack fields map (TE-0308 / K2)", () => {
    const r = raw();
    const task = (r.types as Array<Record<string, unknown>>).find((t) => t.id === "task")!;
    task.fields = ["id", "nowhere"];
    task.required = ["id"];
    expect(() => validatePack(r, resolvePackPath())).toThrow(
      /type 'task' field 'nowhere' is not in the pack fields map/,
    );
  });

  it("rejects a required name outside the type's field set (TE-0308 / K2)", () => {
    const r = raw();
    const task = (r.types as Array<Record<string, unknown>>).find((t) => t.id === "task")!;
    task.required = [...(task.required as string[]), "capacity"]; // resource's field — not task's
    expect(() => validatePack(r, resolvePackPath())).toThrow(
      /type 'task' requires 'capacity' — outside its declared field set/,
    );
    const noSet = raw();
    const idea = (noSet.types as Array<Record<string, unknown>>).find((t) => t.id === "idea")!;
    delete idea.fields;
    idea.required = ["id"];
    expect(() => validatePack(noSet, resolvePackPath())).toThrow(
      /type 'idea' declares required without a field set/,
    );
  });

  it("accepts a type's declared node sections; rejects a kernel-owned or record-owned name (TE-0422)", () => {
    const r = raw();
    const task = (r.types as Array<Record<string, unknown>>).find((t) => t.id === "task")!;
    task.sections = ["Options", "Weighing"];
    expect(() => validatePack(r, resolvePackPath())).not.toThrow();
    task.sections = ["Options", "options"];
    expect(() => validatePack(r, resolvePackPath())).toThrow(/declares node section 'options' twice/);
    task.sections = ["walkthrough"]; // the machine writes it at submit
    expect(() => validatePack(r, resolvePackPath())).toThrow(
      /node section 'walkthrough' collides with a kernel-owned heading/,
    );
    task.sections = ["Evidence"]; // the evidence record stream's section
    expect(() => validatePack(r, resolvePackPath())).toThrow(
      /node section 'Evidence' collides with a kernel-owned heading/,
    );
  });

  it("accepts a local mark on a record and a field (SC-13 / TE-0305)", () => {
    const r = raw();
    (r.records as Array<Record<string, unknown>>).push({ id: "run_log", local: true });
    (r.fields as Record<string, Record<string, unknown>>).scratch = {
      kind: "string",
      optional: true,
      local: true,
    };
    const p = validatePack(r, resolvePackPath());
    expect(isLocalRecord(p, "run_log")).toBe(true);
    expect(isLocalRecord(p, "event")).toBe(false);
    expect(isLocalRecord(p, "undeclared")).toBe(false);
    expect(isLocalField(p, "scratch")).toBe(true);
    expect(isLocalField(p, "title")).toBe(false);
    expect(isLocalField(p, "undeclared")).toBe(false);
  });

  it("rejects a local mark on every synced record id — the error names the record (SC-13 / TE-0305)", () => {
    for (const id of KERNEL_SYNCED_RECORDS) {
      const r = raw();
      const records = r.records as Array<Record<string, unknown>>;
      // synced ids the fixture pack does not declare still refuse — the
      // kernel list is pack-agnostic
      const rec = records.find((x) => x.id === id) ?? { id };
      if (!records.includes(rec)) records.push(rec);
      rec.local = true;
      expect(() => validatePack(r, resolvePackPath())).toThrow(PackError);
      expect(() => validatePack(r, resolvePackPath())).toThrow(
        new RegExp(`record '${id}' is stored on the synced side`),
      );
    }
  });

  it("accepts declared field conditions — present, absent, equals, in (TE-0309)", () => {
    const r = raw();
    r.conditions = {
      ...(r.conditions as Record<string, unknown>),
      has_q: { field: "question", present: true },
      no_review: { field: "ai_review", absent: true },
      is_peer: { field: "question.to", equals: "peer" },
      low_tier: { field: "tier", in: ["light", "standard"] },
      // `{any: [...]}` ORs its clauses
      starred_any: {
        any: [
          { field: "star_color", present: true },
          { field: "starred", equals: true },
        ],
      },
    };
    // a `when` row may name a declared condition
    (r.transitions as Array<Record<string, unknown>>)[0].when = ["has_q"];
    const p = validatePack(r, resolvePackPath());
    expect(conditionHolds(p.conditions!.has_q, { question: { text: "?" } })).toBe(true);
    expect(conditionHolds(p.conditions!.has_q, {})).toBe(false);
    expect(conditionHolds(p.conditions!.no_review, {})).toBe(true);
    expect(conditionHolds(p.conditions!.no_review, { ai_review: {} })).toBe(false);
    expect(conditionHolds(p.conditions!.is_peer, { question: { to: "peer" } })).toBe(true);
    expect(conditionHolds(p.conditions!.is_peer, { question: { to: "human" } })).toBe(false);
    expect(conditionHolds(p.conditions!.low_tier, { tier: "light" })).toBe(true);
    expect(conditionHolds(p.conditions!.low_tier, { tier: "heavy" })).toBe(false);
    expect(conditionHolds(p.conditions!.starred_any, { starred: true })).toBe(true);
    expect(conditionHolds(p.conditions!.starred_any, {})).toBe(false);
  });

  it("rejects a declared condition on an undeclared field (TE-0309)", () => {
    const r = raw();
    r.conditions = { bogus: { field: "nowhere", present: true } };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/undeclared field 'nowhere'/);
  });

  it("rejects a condition name declared in the pack and implemented in code (TE-0309)", () => {
    const r = raw();
    r.conditions = { deps_done: { field: "title", present: true } };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/implemented in code/);
  });

  it("rejects a condition clause without exactly one operator, or a path off a non-object field (TE-0309)", () => {
    const r = raw();
    r.conditions = { bad: { field: "title", present: true, equals: "x" } };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/exactly one of present\/absent\/equals\/in/);
    r.conditions = { bad: { field: "title.x", equals: "y" } };
    expect(() => validatePack(r, resolvePackPath())).toThrow(/not an object field/);
  });

  it("rejects a `when` naming a condition nobody declares (TE-0309)", () => {
    const r = raw();
    (r.transitions as Array<Record<string, unknown>>)[0].when = ["no_such_condition"];
    expect(() => validatePack(r, resolvePackPath())).toThrow(/unknown condition 'no_such_condition'/);
  });

  it("accepts an observed instance field and refuses observed together with pin on one field (TE-0326 / K-a)", () => {
    const r = raw();
    const relates = (r.relations as Array<Record<string, unknown>>).find(
      (x) => x.id === "relates",
    )!;
    relates.instance_fields = {
      // a synced observed field and a local one — both validate
      version: { kind: "string", observed: { max_age: "24h" } },
      state: { kind: "enum", values: ["up", "down"], observed: { max_age: "30d", local: true } },
      pinned_at: { kind: "int" },
    };
    const p = validatePack(r, resolvePackPath());
    expect(edgeObservedSpec(p, "relates", "version")?.max_age).toBe("24h");
    expect(isLocalEdgeObserved(p, "relates", "version")).toBe(false);
    expect(isLocalEdgeObserved(p, "relates", "state")).toBe(true);
    expect(edgeObservedSpec(p, "relates", "pinned_at")).toBeUndefined();
    expect(edgeObservedSpec(p, "relates", "undeclared")).toBeUndefined();
    expect(edgeObservedSpec(p, "depends_on", "version")).toBeUndefined();

    // pin and observed never combine — a pin is fixed at edge write, an
    // observation is rewritten by sightings
    const r2 = raw();
    const rel2 = (r2.relations as Array<Record<string, unknown>>).find(
      (x) => x.id === "relates",
    )!;
    rel2.instance_fields = {
      version: { kind: "string", pin: "version", observed: { max_age: "24h" } },
    };
    expect(() => validatePack(r2, resolvePackPath())).toThrow(PackError);
    expect(() => validatePack(r2, resolvePackPath())).toThrow(/both pin and observed/);
  });

  it("accepts one history bound on an observed declaration and refuses two bounds or a count under two (TE-0399 / G3)", () => {
    const r = raw();
    r.observed = {
      series: { max_age: "24h", history: { keep: 5 } },
      window: { max_age: "24h", history: { keep_for: "7d" } },
      plain: { max_age: "24h" },
    };
    const p = validatePack(r, resolvePackPath());
    expect(p.observed?.series?.history).toEqual({ keep: 5 });
    expect(p.observed?.window?.history).toEqual({ keep_for: "7d" });
    expect(p.observed?.plain?.history).toBeUndefined();

    const both = raw();
    both.observed = { series: { max_age: "24h", history: { keep: 5, keep_for: "7d" } } };
    expect(() => validatePack(both, resolvePackPath())).toThrow(/one bound/);

    const neither = raw();
    neither.observed = { series: { max_age: "24h", history: {} } };
    expect(() => validatePack(neither, resolvePackPath())).toThrow(/one bound/);

    const tiny = raw();
    tiny.observed = { series: { max_age: "24h", history: { keep: 1 } } };
    expect(() => validatePack(tiny, resolvePackPath())).toThrow();
  });

  it("rejects a match key naming an observed instance field — the value is not on the edge object (TE-0326 / K-a)", () => {
    const r = raw();
    (r.fields as Record<string, Record<string, unknown>>).edge_list = {
      kind: "array",
      items: "object",
      optional: true,
    };
    (r.relations as Array<Record<string, unknown>>).push({
      id: "linked",
      field: "edge_list",
      effect: "none",
      match: { phase: "prebuild" },
      instance_fields: {
        phase: { kind: "enum", values: ["prebuild", "postbuild"], observed: { max_age: "1h" } },
      },
    });
    expect(() => validatePack(r, resolvePackPath())).toThrow(PackError);
    expect(() => validatePack(r, resolvePackPath())).toThrow(
      /matches on observed instance field 'phase'/,
    );
  });
});

/**
 * TE-0847: profile section rules — a type names the field its selected
 * profile ids live in (`profile_field`) and the `## ` headings the
 * selection unions (`profile_sections`). validatePack refuses a
 * declaration that does not resolve to pack data or that claims a heading
 * the kernel's template or a record stream already owns.
 */
describe("profile section rules (TE-0847)", () => {
  const raw = (): Record<string, unknown> =>
    YAML.parse(readFileSync(resolvePackPath(), "utf8")) as Record<string, unknown>;
  const taskOf = (r: Record<string, unknown>) =>
    (r.types as Array<Record<string, unknown>>).find((t) => t.id === "task")!;
  /** the shipped pack plus a profiles list, a roles field and a rule set on task */
  const withProfiles = (r: Record<string, unknown> = raw()) => {
    r.profiles = [{ id: "web" }, { id: "api" }];
    (r.fields as Record<string, Record<string, unknown>>).roles = {
      kind: "array",
      items: "string",
      optional: true,
    };
    const task = taskOf(r);
    (task.fields as string[]).push("roles");
    task.profile_field = "roles";
    task.profile_sections = {
      common: { required: ["Purpose"], optional: ["Verification"] },
      profiles: {
        web: { required: ["UI surfaces"] },
        api: { required: ["Endpoints"] },
      },
    };
    return r;
  };

  it("accepts a declaration that resolves to pack data and keeps it on the loaded pack", () => {
    const p = validatePack(withProfiles(), resolvePackPath());
    const task = p.types.find((t) => t.id === "task")!;
    expect(task.profile_field).toBe("roles");
    expect(task.profile_sections?.common?.required).toEqual(["Purpose"]);
    expect(task.profile_sections?.profiles?.web?.required).toEqual(["UI surfaces"]);
    expect(p.profiles?.map((x) => x.id)).toEqual(["web", "api"]);
  });

  it("rejects profile_sections without profile_field, and profile_field with no declared profiles", () => {
    const noField = withProfiles();
    delete taskOf(noField).profile_field;
    expect(() => validatePack(noField, resolvePackPath())).toThrow(
      /type 'task' profile_sections needs profile_field/,
    );
    const noProfiles = withProfiles();
    delete noProfiles.profiles;
    expect(() => validatePack(noProfiles, resolvePackPath())).toThrow(
      /type 'task' profile_field 'roles' needs declared profiles/,
    );
  });

  it("rejects a profile_field that is no admitted array-of-strings field", () => {
    const notInMap = withProfiles();
    taskOf(notInMap).profile_field = "nowhere";
    expect(() => validatePack(notInMap, resolvePackPath())).toThrow(
      /profile_field 'nowhere' is not in the pack fields map/,
    );
    const outsideSet = withProfiles();
    taskOf(outsideSet).fields = (taskOf(outsideSet).fields as string[]).filter((f) => f !== "roles");
    expect(() => validatePack(outsideSet, resolvePackPath())).toThrow(
      /profile_field 'roles' is outside its declared field set/,
    );
    const wrongKind = withProfiles();
    (wrongKind.fields as Record<string, Record<string, unknown>>).roles = { kind: "string" };
    expect(() => validatePack(wrongKind, resolvePackPath())).toThrow(
      /profile_field 'roles' is string — must be an array of strings/,
    );
  });

  it("rejects an empty rule set, an undeclared or duplicated profile key, and a duplicated profile id", () => {
    const empty = withProfiles();
    taskOf(empty).profile_sections = {};
    expect(() => validatePack(empty, resolvePackPath())).toThrow(/declares no section rules/);
    const undeclared = withProfiles();
    taskOf(undeclared).profile_sections = {
      profiles: { db: { required: ["Schema"] } },
    };
    expect(() => validatePack(undeclared, resolvePackPath())).toThrow(
      /profile_sections names undeclared profile 'db'/,
    );
    const dupKey = withProfiles();
    taskOf(dupKey).profile_sections = {
      profiles: { web: { required: ["A"] }, Web: { required: ["B"] } },
    };
    expect(() => validatePack(dupKey, resolvePackPath())).toThrow(/names profile 'Web' twice/);
    const dupId = withProfiles();
    dupId.profiles = [{ id: "web" }, { id: "Web" }];
    expect(() => validatePack(dupId, resolvePackPath())).toThrow(/duplicate profile id 'Web'/);
  });

  it("rejects duplicate, colliding and kernel-owned headings inside a rule set", () => {
    const twice = withProfiles();
    taskOf(twice).profile_sections = { common: { required: ["Purpose", "purpose"] } };
    expect(() => validatePack(twice, resolvePackPath())).toThrow(/names 'purpose' twice/);
    const both = withProfiles();
    taskOf(both).profile_sections = {
      common: { required: ["Purpose"], optional: ["purpose"] },
    };
    expect(() => validatePack(both, resolvePackPath())).toThrow(/both required and optional/);
    const owned = withProfiles();
    taskOf(owned).profile_sections = {
      profiles: { web: { required: ["Summary"] } },
    };
    expect(() => validatePack(owned, resolvePackPath())).toThrow(
      /collides with a kernel-owned heading/,
    );
  });
});

/**
 * TE-0851: artifact viewer declarations — a pack lists the viewers an
 * artifact link may prefer (`viewers` link metadata) with the kind
 * (native/external/mcp), the formats (`extensions`) and node types
 * (`types`) each covers. validatePack refuses a declaration that does
 * not resolve to pack data or that names the wrong integration fields.
 */
describe("artifact viewer declarations (TE-0851)", () => {
  const raw = (): Record<string, unknown> =>
    YAML.parse(readFileSync(resolvePackPath(), "utf8")) as Record<string, unknown>;

  it("accepts declarations, keeps them on the pack and normalizes extensions", () => {
    const r = raw();
    r.viewers = [
      { id: "drawdb", kind: "external", tool: "drawdb", extensions: [".DrawIO", "DIO"] },
      { id: "board-img", kind: "native", extensions: ["png", "jpg"] },
      { id: "spec-render", kind: "mcp", server: "swagger", tool: "render", types: ["task"] },
      { id: "anywhere", kind: "mcp", server: "filesystem", note: "browse attached files" },
    ];
    const p = validatePack(r, resolvePackPath());
    expect(p.viewers?.map((v) => v.id)).toEqual(["drawdb", "board-img", "spec-render", "anywhere"]);
    expect(p.viewers?.[0].extensions).toEqual(["drawio", "dio"]);
    expect(p.viewers?.[2].types).toEqual(["task"]);
  });

  it("leaves viewers absent on a pack that declares none — legacy behavior", () => {
    const r = raw();
    delete r.viewers;
    const p = validatePack(r, resolvePackPath());
    expect(p.viewers).toBeUndefined();
  });

  it("accepts an interactive viewer only when its extensions are exactly html", () => {
    const ok = raw();
    ok.viewers = [{ id: "proto", kind: "interactive", extensions: [".HTML"] }];
    const p = validatePack(ok, resolvePackPath());
    expect(p.viewers?.[0]).toMatchObject({ id: "proto", kind: "interactive", extensions: ["html"] });

    for (const extensions of [undefined, ["htm"], ["html", "png"]]) {
      const bad = raw();
      bad.viewers = [{ id: "proto", kind: "interactive", ...(extensions ? { extensions } : {}) }];
      expect(() => validatePack(bad, resolvePackPath())).toThrow(
        /viewer 'proto' is interactive — its extensions must be exactly html/,
      );
    }

    const tool = raw();
    tool.viewers = [{ id: "proto", kind: "interactive", extensions: ["html"], tool: "browser" }];
    expect(() => validatePack(tool, resolvePackPath())).toThrow(
      /viewer 'proto' is interactive — tool\/server belong to external\/mcp viewers/,
    );
  });

  it("names the viewer when the declaration fails the schema", () => {
    const bad = raw();
    bad.viewers = [{ id: "proto", kind: "interactif", extensions: ["html"] }];
    expect(() => validatePack(bad, resolvePackPath())).toThrow(/viewer 'proto' invalid/);
  });

  it("rejects a duplicate viewer id, case-insensitively", () => {
    const r = raw();
    r.viewers = [
      { id: "drawdb", kind: "external", tool: "drawdb" },
      { id: "DrawDB", kind: "native" },
    ];
    expect(() => validatePack(r, resolvePackPath())).toThrow(/duplicate viewer id 'DrawDB'/);
  });

  it("rejects kind-inconsistent fields: external needs tool only, mcp needs server, native neither", () => {
    const noTool = raw();
    noTool.viewers = [{ id: "drawdb", kind: "external", extensions: ["drawio"] }];
    expect(() => validatePack(noTool, resolvePackPath())).toThrow(
      /viewer 'drawdb' is external — it needs a tool name/,
    );
    const extServer = raw();
    extServer.viewers = [{ id: "drawdb", kind: "external", tool: "drawdb", server: "s" }];
    expect(() => validatePack(extServer, resolvePackPath())).toThrow(
      /viewer 'drawdb' is external — a server belongs to an mcp viewer/,
    );
    const noServer = raw();
    noServer.viewers = [{ id: "spec", kind: "mcp", tool: "render" }];
    expect(() => validatePack(noServer, resolvePackPath())).toThrow(
      /viewer 'spec' is mcp — it needs a server name/,
    );
    const natTool = raw();
    natTool.viewers = [{ id: "img", kind: "native", tool: "gimp" }];
    expect(() => validatePack(natTool, resolvePackPath())).toThrow(
      /viewer 'img' is native — tool\/server belong to external\/mcp viewers/,
    );
    const natServer = raw();
    natServer.viewers = [{ id: "img", kind: "native", server: "s" }];
    expect(() => validatePack(natServer, resolvePackPath())).toThrow(/is native/);
  });

  it("rejects a types entry that names no declared type, and an extension case cannot fix", () => {
    const badType = raw();
    badType.viewers = [{ id: "v", kind: "native", types: ["goblin"] }];
    expect(() => validatePack(badType, resolvePackPath())).toThrow(
      /viewer 'v' types names undeclared type 'goblin'/,
    );
    const badExt = raw();
    badExt.viewers = [{ id: "v", kind: "native", extensions: ["tar.gz"] }];
    expect(() => validatePack(badExt, resolvePackPath())).toThrow(
      /viewer 'v' extension 'tar\.gz' is not a plain file extension/,
    );
  });
});

/**
 * Cross-pack relations (TE-0298 / C11): a `to` entry may carry
 * `pack:type` — bare types still resolve in the pack's own list,
 * `pack:type` resolves against the workspace's pack registry. The stored
 * ref is a plain node id resolved in the shared index; a `pack:type`
 * target checks the resolved node's pack name and type, and rolls_up
 * aggregates the serving nodes' phases across packs the same as within
 * one.
 *
 * The proof fixture: a small second pack — a strategy-style container
 * type — declaring served_by with to: [teamengage:epic] and rolls_up.
 */
const STRATEGY_RAW = {
  name: "strategy",
  version: "0.1.0",
  phases: ["draft", "ready", "in_progress", "done", "closed"],
  statuses: [
    { id: "draft", phase: "draft" },
    { id: "open", phase: "ready" },
    { id: "active", phase: "in_progress" },
    { id: "achieved", phase: "done", terminal: true },
    { id: "dropped", phase: "closed", terminal: true, closed_as: "dropped" },
  ],
  turn: { human: ["draft"], agent: ["open", "active", "achieved", "dropped"] },
  actors: ["agent", "human", "daemon"],
  types: [
    { id: "objective", claimable: false, container: true },
    { id: "note", claimable: false },
  ],
  relations: [
    {
      id: "served_by",
      field: "served_by",
      to: ["teamengage:epic"],
      rolls_up: true,
      cardinality: { max: 4 },
      access: { write: "agent_or_human" },
    },
  ],
  transitions: [
    { action: "open", from: ["draft"], to: "open", by: "any" },
    { action: "achieve", from: ["open", "active"], to: "achieved", by: "agent_or_human" },
    { action: "close", from: ["open", "active"], to: "dropped", by: "human" },
  ],
  fields: {
    served_by: { kind: "array", items: "ref", optional: true },
  },
};

const strategyPack: Pack = validatePack(STRATEGY_RAW, "strategy/pack.yaml");
const REGISTRY = validateRegistry([pack, appsPack, opsPack, strategyPack]);

describe("cross-pack relations (TE-0298)", () => {
  const rel = strategyPack.relations![0];
  const node = (packName: string | undefined, meta: Record<string, unknown>): IndexedItem => ({
    meta: meta as ItemMeta,
    pack: packName,
    sections: [],
    artifacts: [],
    checks: [],
    path: `items/${meta.id}.md`,
    blocked: false,
    paused: false,
    blocks: [],
    children: [],
    allocations: [],
    found_here: [],
    ready: false,
    turn: "agent",
  });

  it("a to entry accepts pack:type; single-pack validation keeps bare types local", () => {
    expect(rel.to).toEqual(["teamengage:epic"]);
    expect(parseToType("teamengage:epic")).toEqual({ pack: "teamengage", type: "epic" });
    expect(parseToType("epic")).toEqual({ type: "epic" });
    // a bare undeclared type still fails locally
    const bare = { ...STRATEGY_RAW, relations: [{ ...STRATEGY_RAW.relations[0], to: ["goblin"] }] };
    expect(() => validatePack(bare, "strategy/pack.yaml")).toThrow(/targets undeclared type 'goblin'/);
    // a malformed qualified entry fails locally too
    for (const bad of ["teamengage:", ":epic", "a:b:c"]) {
      const m = { ...STRATEGY_RAW, relations: [{ ...STRATEGY_RAW.relations[0], to: [bad] }] };
      expect(() => validatePack(m, "strategy/pack.yaml"), bad).toThrow(/malformed type/);
    }
  });

  it("registry validation resolves pack:type and refuses an unknown pack or type", () => {
    expect(REGISTRY.get("strategy")).toBe(strategyPack);
    expect(REGISTRY.get("teamengage")).toBe(pack);
    const unknownPack = { ...STRATEGY_RAW, relations: [{ ...STRATEGY_RAW.relations[0], to: ["nowhere:epic"] }] };
    const up = validatePack(unknownPack, "strategy/pack.yaml"); // local pass stays clean
    expect(() => validateRegistry([pack, appsPack, opsPack, up])).toThrow(/targets unknown pack 'nowhere'/);
    const unknownType = { ...STRATEGY_RAW, relations: [{ ...STRATEGY_RAW.relations[0], to: ["teamengage:goblin"] }] };
    const ut = validatePack(unknownType, "strategy/pack.yaml");
    expect(() => validateRegistry([pack, appsPack, opsPack, ut])).toThrow(/targets undeclared type 'teamengage:goblin'/);
    expect(() => validateRegistry([pack, appsPack, opsPack, up, pack])).toThrow(/loaded twice/);
  });

  it("a ref resolves to a node in the shared index and a pack:type target checks its pack and type", () => {
    const idx = new Index("<no-plans>", undefined, "strategy", REGISTRY);
    idx.items.set(
      "OBJ-0001",
      node("strategy", { id: "OBJ-0001", type: "objective", title: "o", status: "open", served_by: ["TE-0001", "MC-0001"] }),
    );
    idx.items.set("TE-0001", node("teamengage", { id: "TE-0001", type: "epic", title: "e", status: "ready" }));
    idx.items.set("MC-0001", node("ops", { id: "MC-0001", type: "machine", title: "m", status: "running" }));
    // the stored refs are plain node ids — resolution is id-keyed in the shared index
    const obj = idx.get("OBJ-0001")!;
    const resolved = relationRefs(obj.meta, rel).map((r) => idx.get(r));
    expect(resolved.map((n) => n?.meta.id)).toEqual(["TE-0001", "MC-0001"]);
    // the pack:type target admits the teamengage epic and no other pack or type
    expect(targetAllowed(rel, "strategy", { pack: resolved[0]!.pack, type: resolved[0]!.meta.type })).toBe(true);
    expect(targetAllowed(rel, "strategy", { pack: resolved[1]!.pack, type: resolved[1]!.meta.type })).toBe(false);
    expect(targetAllowed(rel, "strategy", { pack: "teamengage", type: "task" })).toBe(false);
    expect(targetAllowed(rel, "strategy", { pack: "strategy", type: "epic" })).toBe(false);
    expect(targetAllowed(rel, "strategy", undefined)).toBe(false);
  });

  it("rolls_up on a cross-pack edge aggregates the serving nodes' phases into the container's derived state", () => {
    const idx = new Index("<no-plans>", undefined, "strategy", REGISTRY);
    idx.items.set(
      "OBJ-0001",
      node("strategy", { id: "OBJ-0001", type: "objective", title: "o", status: "open", served_by: ["TE-0001", "TE-0002"] }),
    );
    idx.items.set("TE-0001", node("teamengage", { id: "TE-0001", type: "epic", title: "e", status: "in_progress" }));
    idx.items.set("TE-0002", node("teamengage", { id: "TE-0002", type: "epic", title: "e2", status: "ready" }));
    idx.items.set(
      "OBJ-0002",
      node("strategy", { id: "OBJ-0002", type: "objective", title: "o2", status: "open", served_by: ["MC-0001"] }),
    );
    idx.items.set("MC-0001", node("ops", { id: "MC-0001", type: "machine", title: "m", status: "running" }));
    idx.setClaim(null); // run derive
    // an in-flight serving node marks the objective active — the strategy
    // pack's own in_progress status, derived from teamengage phases
    expect(idx.get("OBJ-0001")!.rollup_state).toBe("active");
    // the ops machine is no serving node — it fails the pack:type check
    expect(idx.get("OBJ-0002")!.rollup_state).toBe("draft");
    // serving nodes all waiting on ready → the objective stays open
    idx.items.set("TE-0001", node("teamengage", { id: "TE-0001", type: "epic", title: "e", status: "ready" }));
    idx.setClaim(null);
    expect(idx.get("OBJ-0001")!.rollup_state).toBe("open");
    // every serving node finished → the objective shows achieved
    idx.items.set("TE-0001", node("teamengage", { id: "TE-0001", type: "epic", title: "e", status: "done" }));
    idx.items.set("TE-0002", node("teamengage", { id: "TE-0002", type: "epic", title: "e2", status: "done" }));
    idx.setClaim(null);
    expect(idx.get("OBJ-0001")!.rollup_state).toBe("achieved");
    // a closed objective keeps its stored verdict over the serving nodes
    idx.items.set(
      "OBJ-0003",
      node("strategy", { id: "OBJ-0003", type: "objective", title: "o3", status: "dropped", served_by: ["TE-0002"] }),
    );
    idx.setClaim(null);
    expect(idx.get("OBJ-0003")!.rollup_state).toBe("dropped");
  });

  it("cardinality and access declarations apply on cross-pack edges unchanged", () => {
    expect(rel.cardinality).toEqual({ max: 4 });
    expect(rel.access).toEqual({ write: "agent_or_human" });
    expect(cardinalityRelations(strategyPack).map((r) => r.id)).toEqual(["served_by"]);
    expect(accessRelations(strategyPack).map((x) => x.relation.id)).toEqual(["served_by"]);
    // the write-time checks take the edge's ref count the same way
    expect(cardinalityAdmission(rel.cardinality!, 5, true).ok).toBe(false);
    expect(cardinalityAdmission(rel.cardinality!, 4, true).ok).toBe(true);
    // a min over the max is still refused at load on the cross-pack edge
    const bad = { ...STRATEGY_RAW, relations: [{ ...STRATEGY_RAW.relations[0], cardinality: { min: 5, max: 4 } }] };
    expect(() => validatePack(bad, "strategy/pack.yaml")).toThrow(/cardinality min 5 exceeds max 4/);
  });
});
