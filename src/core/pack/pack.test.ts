import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import YAML from "yaml";
import {
  expandFrom,
  expandTo,
  loadPack,
  resolvePackPath,
  validatePack,
  PackError,
  type Pack,
  type PackTransition,
} from "./load.js";
import { KERNEL_PHASES, GATES, type Condition, type Gate } from "./schema.js";
import {
  transition,
  terminalStatuses,
  MAX_AI_BOUNCES,
  PATH_WHEN,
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
  Tier,
  turnOf,
  type ItemType as ItemTypeT,
  type Status as StatusT,
} from "../model/item.js";
import type { Claim } from "../model/claim.js";

const NOW = "2026-10-08T12:00:00Z";
const OTHER = "claude-code@desktop#a1f3";
const KINDS: ActorKind[] = ["agent", "human", "daemon"];
const ACTORS: Record<ActorKind, Actor> = {
  agent: { kind: "agent", session: "devin@desktop#aaaa", machine: "desktop" },
  human: { kind: "human", session: "human", machine: "desktop" },
  daemon: { kind: "daemon", session: "daemon", machine: "desktop" },
};

const pack: Pack = loadPack();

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
  conditions?: Condition[];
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
  approve_plan: { args: () => ({ type: "approve_plan" }), variants: BASE },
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
    ],
  },
  set_tier: { args: () => ({ type: "set_tier", tier: "heavy" }), variants: BASE },
  accept: { args: () => ({ type: "accept" }), variants: BASE },
  reject: {
    args: () => ({ type: "reject", reason: "no" }),
    variants: [
      V({ name: "keep the claim" }),
      V({ name: "release the claim", args: () => ({ type: "reject", reason: "no", release: true }) }),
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
  hold: { args: () => ({ type: "hold" }), variants: BASE },
  unhold: { args: () => ({ type: "unhold" }), variants: BASE },
  to_draft: { args: () => ({ type: "to_draft" }), variants: BASE },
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
  undrop: { args: () => ({ type: "undrop" }), variants: BASE },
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
  const pathCount = (e: PackTransition) =>
    (e.when ?? []).filter((w) => PATH_WHEN.includes(w)).length;
  const applicable = entries.filter(
    (e) =>
      expandFrom(e.from, pack.statusIds, pack.terminal).has(status) &&
      (!e.types || e.types.includes(type)) &&
      (e.when ?? []).every((w) => !PATH_WHEN.includes(w) || (v.conditions ?? []).includes(w)),
  );
  const e = applicable
    .slice()
    .sort((a, b) => pathCount(b) - pathCount(a))[0];
  if (!e) return { allowed: false, allowedTo };
  if (!gateOk(e.by as Gate, actor, c)) return { allowed: false, allowedTo };
  if (!(e.when ?? []).every((w) => PATH_WHEN.includes(w) || (v.conditions ?? []).includes(w))) {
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

  it("actions are exactly the machine's switch cases", () => {
    const src = readFileSync(new URL("../state/machine.ts", import.meta.url), "utf8");
    const cases = [...new Set([...src.matchAll(/case "(\w+)":/g)].map((m) => m[1]))];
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
    expect(pack.fields.tier.values?.sort()).toEqual([...Tier.options].sort());
    expect(pack.fields.authored_tier.values?.sort()).toEqual([...Tier.options].sort());
    expect(pack.fields.star_color.values?.sort()).toEqual([...StarColor.options].sort());
    expect(pack.fields.unblocks_on.values?.sort()).toEqual(["done", "review"]);
    // passthrough: unknown frontmatter survives
    expect(pack.fields_passthrough).toBe(true);
    const m = ItemMeta.parse({ id: "GL-1", type: "task", title: "t", something_new: 1 });
    expect((m as Record<string, unknown>).something_new).toBe(1);
  });

  it("every gate and condition the pack uses is in the kernel vocabulary", () => {
    for (const t of pack.transitions) {
      expect(GATES).toContain(t.by);
      for (const ty of t.types ?? []) expect(pack.types.map((x) => x.id)).toContain(ty);
    }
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
    expect(() => validatePack(r, "test.yaml")).toThrow(PackError);
    expect(() => validatePack(r, "test.yaml")).toThrow(/unknown phase 'limbo'/);
  });

  it("rejects a transition to an undeclared status", () => {
    const r = raw();
    (r.transitions as Array<{ to?: string }>)[0].to = "nowhere";
    expect(() => validatePack(r, "test.yaml")).toThrow(/undeclared status 'nowhere'/);
  });

  it("rejects a transition from an undeclared status", () => {
    const r = raw();
    (r.transitions as Array<{ from: unknown }>)[0].from = ["nowhere"];
    expect(() => validatePack(r, "test.yaml")).toThrow(/undeclared status 'nowhere'/);
  });

  it("rejects a phase outside the kernel lifecycle", () => {
    const r = raw();
    (r.phases as string[]).push("limbo");
    expect(() => validatePack(r, "test.yaml")).toThrow(/unknown phase 'limbo'/);
  });

  it("rejects a closed status without closed_as", () => {
    const r = raw();
    const dropped = (r.statuses as Array<{ id: string; closed_as?: string }>).find(
      (s) => s.id === "dropped",
    )!;
    delete dropped.closed_as;
    expect(() => validatePack(r, "test.yaml")).toThrow(/closed_as/);
  });

  it("rejects a ui hint key the schema does not know (TE-0278)", () => {
    const r = raw();
    const t = (r.transitions as Array<{ action: string; ui?: unknown }>).find(
      (x) => x.action === "approve_plan",
    )!;
    t.ui = { label: "approve", sparkle: "yes" };
    expect(() => validatePack(r, "test.yaml")).toThrow(PackError);
    expect(() => validatePack(r, "test.yaml")).toThrow(/unrecognized key|sparkle/);
  });

  it("rejects a ui hint naming an undeclared type or status (TE-0278)", () => {
    const r = raw();
    const t = (r.transitions as Array<{ action: string; ui?: unknown }>).find(
      (x) => x.action === "approve_plan",
    )!;
    t.ui = { label: "approve", types: ["goblin"] };
    expect(() => validatePack(r, "test.yaml")).toThrow(/ui hint names undeclared type 'goblin'/);
    t.ui = { label: "approve", statuses: ["limbo"] };
    expect(() => validatePack(r, "test.yaml")).toThrow(/ui hint names undeclared status 'limbo'/);
  });

  it("rejects a turn table that drops a status", () => {
    const r = raw();
    (r.turn as { agent: string[] }).agent = (r.turn as { agent: string[] }).agent.filter(
      (s) => s !== "done",
    );
    expect(() => validatePack(r, "test.yaml")).toThrow(/no turn list/);
  });

  it("rejects an allocating relation carrying another edge property (TE-0273)", () => {
    const r = raw();
    const uses = (r.relations as Array<Record<string, unknown>>).find((x) => x.id === "uses")!;
    uses.blocks = { satisfied_by: ["done"] };
    expect(() => validatePack(r, "test.yaml")).toThrow(/allocates/);
  });

  it("rejects an allocating relation naming a non-reusable type (TE-0273)", () => {
    const r = raw();
    const uses = (r.relations as Array<Record<string, unknown>>).find((x) => x.id === "uses")!;
    uses.to = ["task"];
    expect(() => validatePack(r, "test.yaml")).toThrow(/non-reusable/);
  });

  it("rejects an allocating relation reading an undeclared capacity field (TE-0273)", () => {
    const r = raw();
    const uses = (r.relations as Array<Record<string, unknown>>).find((x) => x.id === "uses")!;
    uses.allocates = { capacity: "nowhere" };
    expect(() => validatePack(r, "test.yaml")).toThrow(/undeclared field 'nowhere'/);
  });

  it("rejects an allocating relation whose capacity field is not numeric (TE-0273)", () => {
    const r = raw();
    const uses = (r.relations as Array<Record<string, unknown>>).find((x) => x.id === "uses")!;
    uses.allocates = { capacity: "title" };
    expect(() => validatePack(r, "test.yaml")).toThrow(/not int or number/);
  });
});
