import { describe, it, expect } from "vitest";
import { ValidationError } from "../model/errors.js";
import { RunConfig } from "../model/workspace.js";
import { FakeClock, SYSTEM_CLOCK } from "../clock/clock.js";
import type { Actor } from "../model/actor.js";
import {
  actorOfCommand,
  admit,
  admitAny,
  listDispatchCandidates,
  matchesBatchSearchClauses,
  matchesDispatchFilter,
  parseDispatchFilter,
  pickNext,
  promptFor,
  reviewerModelAllowed,
  splitBatchSearchQuery,
  type AdmissionContext,
  type Mode,
  type RunItem,
  type RunState,
} from "./selector.js";

const ALL_MODES: Mode[] = ["review", "fix", "resume", "takeover", "work"];

const makeItem = (id: string, status: string, overrides: Partial<RunItem> = {}): RunItem => ({
  id,
  status,
  title: id,
  type: "task",
  ...overrides,
});

const makeMap = (items: RunItem[]): Map<string, RunItem> =>
  new Map(items.map((entry) => [entry.id.toUpperCase(), entry]));

const makeConfig = (overrides: Partial<RunConfig> = {}) =>
  RunConfig.parse({ coder: "devin -p --", reviewer: "claude -p", ...overrides });

const makeState = (overrides: Partial<RunState> = {}): RunState => ({
  running: new Map(),
  fixes: new Map(),
  tried: new Set(),
  started: 0,
  ...overrides,
});

const makeActor = (overrides: Partial<Actor> = {}): Actor => ({
  kind: "agent",
  session: "devin",
  machine: "box",
  role: "coder",
  ...overrides,
});

const reviewer = (model?: string, overrides: Partial<Actor> = {}): Actor =>
  makeActor({
    session: "claude",
    role: "reviewer",
    ...(model !== undefined ? { model } : {}),
    ...overrides,
  });

describe("parseDispatchFilter and matchesDispatchFilter", () => {
  it("a blank filter admits nothing in any mode — clearing it must stop new picks", () => {
    const sample = makeItem("SE-0105", "ready");
    const itemsById = makeMap([sample]);
    for (const expr of ["", "   "]) {
      const parsed = parseDispatchFilter(expr);
      for (const mode of ALL_MODES) {
        expect(matchesDispatchFilter(parsed, sample, mode, itemsById)).toBe(false);
      }
    }
  });

  it("a deliberate '*' still matches every actionable item and mode", () => {
    const sample = makeItem("SE-0105", "ready");
    const itemsById = makeMap([sample]);
    const parsed = parseDispatchFilter("*");
    for (const mode of ALL_MODES) {
      expect(matchesDispatchFilter(parsed, sample, mode, itemsById)).toBe(true);
    }
  });

  it("no filter object at all matches everything — the bare `te run` default", () => {
    const sample = makeItem("SE-0105", "ready");
    const itemsById = makeMap([sample]);
    for (const mode of ALL_MODES) {
      expect(matchesDispatchFilter(undefined, sample, mode, itemsById)).toBe(true);
    }
  });

  it("a pushed item beats even a blank filter for a work pick — the push is the criteria", () => {
    const pushed = makeItem("SE-0105", "ready", {
      dispatch_push: { at: new Date().toISOString() },
    });
    const itemsById = makeMap([pushed]);
    const blank = parseDispatchFilter("");
    expect(matchesDispatchFilter(blank, pushed, "work", itemsById)).toBe(true);
    expect(matchesDispatchFilter(blank, pushed, "fix", itemsById)).toBe(false);
  });

  it("matches *, ?, and digit placeholder x after '-'", () => {
    const filter = parseDispatchFilter("SE-01xx");
    const items = [
      makeItem("SE-0100", "ready"),
      makeItem("SE-0199", "ready"),
      makeItem("SE-0200", "ready"),
      makeItem("SE-01ab", "ready"),
      makeItem("XX-0142", "ready"),
    ];
    const itemsById = makeMap(items);
    expect(matchesDispatchFilter(filter, items[0], "work", itemsById)).toBe(true);
    expect(matchesDispatchFilter(filter, items[1], "work", itemsById)).toBe(true);
    expect(matchesDispatchFilter(filter, items[2], "work", itemsById)).toBe(false);
    expect(matchesDispatchFilter(filter, items[3], "work", itemsById)).toBe(false);

    const prefixWithX = parseDispatchFilter("XX-01x?");
    expect(matchesDispatchFilter(prefixWithX, items[4], "work", itemsById)).toBe(true);

    const starFilter = parseDispatchFilter("SE-01*");
    expect(matchesDispatchFilter(starFilter, items[0], "work", itemsById)).toBe(true);
    expect(matchesDispatchFilter(starFilter, items[2], "work", itemsById)).toBe(false);
  });

  it("matches descendant tasks under a plan across nested sub-epics and guards against cycles", () => {
    const rootPlan = makeItem("PL-1032", "ready", { type: "epic" });
    const subPlan = makeItem("PL-1033", "ready", { type: "epic", parent: "PL-1032" });
    const directChild = makeItem("SE-0010", "ready", { parent: "PL-1032" });
    const nestedChild = makeItem("SE-0011", "ready", { parent: "PL-1033" });
    const unrelated = makeItem("SE-0099", "ready");
    const cycleA = makeItem("CY-0001", "ready", { type: "epic", parent: "CY-0002" });
    const cycleB = makeItem("CY-0002", "ready", { type: "epic", parent: "CY-0001" });
    const cycleTask = makeItem("CY-0003", "ready", { parent: "CY-0001" });
    const itemsById = makeMap([
      rootPlan,
      subPlan,
      directChild,
      nestedChild,
      unrelated,
      cycleA,
      cycleB,
      cycleTask,
    ]);

    for (const expr of ["Plan PL-1032:ready", "plan:PL-1032:ready", "in:PL-1032:ready"]) {
      const filter = parseDispatchFilter(expr);
      expect(matchesDispatchFilter(filter, rootPlan, "work", itemsById)).toBe(false);
      expect(matchesDispatchFilter(filter, subPlan, "work", itemsById)).toBe(false);
      expect(matchesDispatchFilter(filter, directChild, "work", itemsById)).toBe(true);
      expect(matchesDispatchFilter(filter, nestedChild, "work", itemsById)).toBe(true);
      expect(matchesDispatchFilter(filter, unrelated, "work", itemsById)).toBe(false);
      expect(matchesDispatchFilter(filter, cycleTask, "work", itemsById)).toBe(false);
    }
  });

  it("converts lowercase and mixed-case input cleanly with no error", () => {
    const rootPlan = makeItem("PL-1032", "ready", { type: "epic" });
    const planTask = makeItem("MP-0007", "ready", { parent: "PL-1032" });
    const reviewTask = makeItem("SE-0108", "in_review");
    const domainTask = makeItem("WC-0012", "ready", { domains: ["web-client"] });
    const itemsById = makeMap([rootPlan, planTask, reviewTask, domainTask]);

    expect(
      matchesDispatchFilter(parseDispatchFilter("se-01xx:inreview"), reviewTask, "review", itemsById),
    ).toBe(true);
    expect(
      matchesDispatchFilter(parseDispatchFilter("plan pl-1032:READY"), planTask, "work", itemsById),
    ).toBe(true);
    expect(
      matchesDispatchFilter(parseDispatchFilter("#Web-Client:ready"), domainTask, "work", itemsById),
    ).toBe(true);
  });

  it("enforces mode mapping for :inreview, :ready, and :inprogress", () => {
    const item = makeItem("SE-0120", "in_review");
    const itemsById = makeMap([item]);

    for (const expr of ["SE-01xx:inreview", "SE-01xx:in_review"]) {
      const filter = parseDispatchFilter(expr);
      expect(matchesDispatchFilter(filter, item, "review", itemsById)).toBe(true);
      expect(matchesDispatchFilter(filter, item, "fix", itemsById)).toBe(true);
      expect(matchesDispatchFilter(filter, item, "work", itemsById)).toBe(false);
      expect(matchesDispatchFilter(filter, item, "resume", itemsById)).toBe(false);
      expect(matchesDispatchFilter(filter, item, "takeover", itemsById)).toBe(false);
    }

    const readyFilter = parseDispatchFilter("SE-01xx:ready");
    expect(matchesDispatchFilter(readyFilter, item, "work", itemsById)).toBe(true);
    expect(matchesDispatchFilter(readyFilter, item, "review", itemsById)).toBe(false);
    expect(matchesDispatchFilter(readyFilter, item, "fix", itemsById)).toBe(false);

    for (const expr of ["SE-01xx:inprogress", "SE-01xx:in_progress"]) {
      const progFilter = parseDispatchFilter(expr);
      expect(matchesDispatchFilter(progFilter, item, "resume", itemsById)).toBe(true);
      expect(matchesDispatchFilter(progFilter, item, "takeover", itemsById)).toBe(true);
      expect(matchesDispatchFilter(progFilter, item, "work", itemsById)).toBe(false);
      expect(matchesDispatchFilter(progFilter, item, "review", itemsById)).toBe(false);
    }
  });

  it("combines multiple clauses with OR", () => {
    const filter = parseDispatchFilter("SE-01xx:inreview, Plan PL-1032:ready");
    const plan = makeItem("PL-1032", "ready", { type: "epic" });
    const planChild = makeItem("GL-0050", "ready", { parent: "PL-1032" });
    const seReview = makeItem("SE-0144", "in_review", { claim: { holder: "devin", machine: "box" } });
    const otherReady = makeItem("AN-0001", "ready");
    const items = [plan, planChild, seReview, otherReady];

    const candidates = listDispatchCandidates(
      makeConfig(),
      makeState(),
      items,
      ["GL-0050", "AN-0001"],
      "box",
      "devin",
      filter,
    );
    expect(candidates.map((entry) => `${entry.id}:${entry.mode}`)).toEqual([
      "SE-0144:review",
      "GL-0050:work",
    ]);
    expect(
      pickNext(makeConfig(), makeState(), items, ["GL-0050", "AN-0001"], "box", Infinity, "devin", filter),
    ).toEqual({ id: "SE-0144", mode: "review" });
  });

  it("negated '-target' clauses exclude ids, plans and domains from the positive match", () => {
    const rootPlan = makeItem("PL-1032", "ready", { type: "epic" });
    const planTask = makeItem("SE-0010", "ready", { parent: "PL-1032" });
    const webTask = makeItem("WC-0001", "ready", { domains: ["webclient"] });
    const plainTask = makeItem("GL-0050", "ready");
    const itemsById = makeMap([rootPlan, planTask, webTask, plainTask]);

    // a positive clause plus an exclusion — negation wins over the OR
    const filter = parseDispatchFilter("SE-xxxx, WC-xxxx, GL-xxxx, -SE-0010");
    expect(matchesDispatchFilter(filter, planTask, "work", itemsById)).toBe(false);
    expect(matchesDispatchFilter(filter, webTask, "work", itemsById)).toBe(true);
    expect(matchesDispatchFilter(filter, plainTask, "work", itemsById)).toBe(true);

    // exclusions compose with domain and plan targets on both sides
    const mixed = parseDispatchFilter("#webclient, -plan:PL-1032");
    expect(matchesDispatchFilter(mixed, webTask, "work", itemsById)).toBe(true);
    expect(matchesDispatchFilter(mixed, planTask, "work", itemsById)).toBe(false);
    expect(matchesDispatchFilter(mixed, plainTask, "work", itemsById)).toBe(false);

    const domainOut = parseDispatchFilter("SE-xxxx, WC-xxxx, -#webclient");
    expect(matchesDispatchFilter(domainOut, webTask, "work", itemsById)).toBe(false);
    expect(matchesDispatchFilter(domainOut, plainTask, "work", itemsById)).toBe(false);
  });

  it("an exclusion-only filter matches everything but the excluded", () => {
    const webTask = makeItem("WC-0001", "ready", { domains: ["webclient"] });
    const other = makeItem("GL-0050", "ready");
    const itemsById = makeMap([webTask, other]);

    for (const mode of ALL_MODES) {
      expect(matchesDispatchFilter(parseDispatchFilter("-WC-0001"), webTask, mode, itemsById)).toBe(
        false,
      );
      expect(matchesDispatchFilter(parseDispatchFilter("-WC-0001"), other, mode, itemsById)).toBe(
        true,
      );
    }

    // a status-scoped exclusion only bars that mode's candidates
    const scoped = parseDispatchFilter("-#webclient:ready");
    expect(matchesDispatchFilter(scoped, webTask, "work", itemsById)).toBe(false);
    expect(matchesDispatchFilter(scoped, webTask, "review", itemsById)).toBe(true);

    expect(matchesDispatchFilter(parseDispatchFilter("-*"), webTask, "work", itemsById)).toBe(false);
    expect(matchesDispatchFilter(parseDispatchFilter("-*"), other, "work", itemsById)).toBe(false);
  });

  it("two-word 'plan' / 'in' forms negate with a leading dash", () => {
    const rootPlan = makeItem("PL-1032", "ready", { type: "epic" });
    const planTask = makeItem("SE-0010", "ready", { parent: "PL-1032" });
    const other = makeItem("SE-0099", "ready");
    const itemsById = makeMap([rootPlan, planTask, other]);

    for (const expr of ["SE-xxxx, -plan PL-1032", "SE-xxxx, -in:PL-1032"]) {
      const filter = parseDispatchFilter(expr);
      expect(matchesDispatchFilter(filter, planTask, "work", itemsById)).toBe(false);
      expect(matchesDispatchFilter(filter, other, "work", itemsById)).toBe(true);
    }
  });

  it("throws ValidationError on unknown status suffixes or empty targets", () => {
    for (const bad of [
      "SE-01*:done",
      "SE-01*:bad",
      "SE-01*:",
      ":ready",
      "plan:",
      "Plan",
      "#",
      "#:ready",
      "SE-01*:ready:extra",
      "-",
      "--SE-0100",
      "-#",
      "-:ready",
    ]) {
      expect(() => parseDispatchFilter(bad)).toThrow(ValidationError);
    }
  });
});

describe("batch: target (TEO-0017)", () => {
  const seedMember = makeItem("SE-0001", "ready", {
    batch_membership: { open_kind: "seed", batches: ["B-0001"] },
  });
  const grownMember = makeItem("SE-0002", "ready", {
    batch_membership: { open_kind: "grown", batches: ["B-0001"] },
  });
  const closedMember = makeItem("SE-0003", "ready", {
    batch_membership: { batches: ["B-0002"] },
  });
  const outsider = makeItem("SE-0004", "ready");
  const batchItems = makeMap([seedMember, grownMember, closedMember, outsider]);

  it("parses batch:, batch:seed, batch:grown and batch:B-NNNN in any case", () => {
    for (const expr of ["batch:", "BATCH:", "Batch:"]) {
      const filter = parseDispatchFilter(expr);
      expect(filter.clauses[0].target).toEqual({ kind: "batch", membership: "all" });
    }
    for (const expr of ["batch:seed", "BATCH:SEED", "Batch:Seed"]) {
      const filter = parseDispatchFilter(expr);
      expect(filter.clauses[0].target).toEqual({ kind: "batch", membership: "seed" });
    }
    expect(parseDispatchFilter("batch:grown").clauses[0].target).toEqual({
      kind: "batch",
      membership: "grown",
    });
    for (const expr of ["batch:B-0042", "batch:b-0042"]) {
      const filter = parseDispatchFilter(expr);
      expect(filter.clauses[0].target).toEqual({ kind: "batch", membership: "id", id: "B-0042" });
    }
    // the status suffix still parses after the spec
    const scoped = parseDispatchFilter("batch:seed:ready");
    expect(scoped.clauses[0].target).toEqual({ kind: "batch", membership: "seed" });
    expect(scoped.clauses[0].status).toBe("ready");
  });

  it("rejects batch:<other> with a clear error naming the forms", () => {
    for (const bad of ["batch:foo", "batch:B", "batch:B-x", "batch:seeds", "batch:seed:ready:extra"]) {
      expect(() => parseDispatchFilter(bad)).toThrow(ValidationError);
      expect(() => parseDispatchFilter(bad)).toThrow(/batch:/);
    }
    expect(() => parseDispatchFilter("batch:foo")).toThrow(/batch:seed, batch:grown, or batch:B-NNNN/);
  });

  it("matches the open batch's members for batch:, batch:seed and batch:grown", () => {
    for (const [expr, seed, grown] of [
      ["batch:", true, true],
      ["batch:seed", true, false],
      ["batch:grown", false, true],
    ] as const) {
      const filter = parseDispatchFilter(expr);
      expect(matchesDispatchFilter(filter, seedMember, "work", batchItems)).toBe(seed);
      expect(matchesDispatchFilter(filter, grownMember, "work", batchItems)).toBe(grown);
      // a closed batch's member and the outsider never hit the open-batch forms
      expect(matchesDispatchFilter(filter, closedMember, "work", batchItems)).toBe(false);
      expect(matchesDispatchFilter(filter, outsider, "work", batchItems)).toBe(false);
    }
  });

  it("with no open batch batch: matches nothing, but batch:B-NNNN still reads the named batch", () => {
    const noOpen = makeMap([closedMember, outsider]);
    expect(matchesDispatchFilter(parseDispatchFilter("batch:"), closedMember, "work", noOpen)).toBe(false);
    expect(matchesDispatchFilter(parseDispatchFilter("batch:seed"), closedMember, "work", noOpen)).toBe(false);
    // the named-batch form answers from membership in any state — open or closed
    const named = parseDispatchFilter("batch:B-0002");
    expect(matchesDispatchFilter(named, closedMember, "work", noOpen)).toBe(true);
    expect(matchesDispatchFilter(named, outsider, "work", noOpen)).toBe(false);
    expect(matchesDispatchFilter(parseDispatchFilter("batch:b-0001"), seedMember, "work", batchItems)).toBe(true);
    expect(matchesDispatchFilter(parseDispatchFilter("batch:B-0002"), seedMember, "work", batchItems)).toBe(false);
  });

  it("'-batch:' removes the members from a wider filter", () => {
    const filter = parseDispatchFilter("SE-xxxx, -batch:");
    expect(matchesDispatchFilter(filter, seedMember, "work", batchItems)).toBe(false);
    expect(matchesDispatchFilter(filter, grownMember, "work", batchItems)).toBe(false);
    expect(matchesDispatchFilter(filter, outsider, "work", batchItems)).toBe(true);
    // an exclusion-only filter admits everything but the batch's members
    const exclusionOnly = parseDispatchFilter("-batch:seed");
    expect(matchesDispatchFilter(exclusionOnly, seedMember, "work", batchItems)).toBe(false);
    expect(matchesDispatchFilter(exclusionOnly, grownMember, "work", batchItems)).toBe(true);
    expect(matchesDispatchFilter(exclusionOnly, outsider, "work", batchItems)).toBe(true);
  });
});

describe("batch search words (TEO-0017)", () => {
  it("splits batch: words out of the query and keeps the plain text", () => {
    expect(splitBatchSearchQuery(undefined)).toEqual({ clauses: [] });
    expect(splitBatchSearchQuery("fix the bug")).toEqual({ q: "fix the bug", clauses: [] });
    const split = splitBatchSearchQuery("batch:seed fix");
    expect(split.q).toBe("fix");
    expect(split.clauses).toEqual([{ target: { kind: "batch", membership: "seed" } }]);
    const only = splitBatchSearchQuery("batch:");
    expect(only.q).toBeUndefined();
    expect(only.clauses).toEqual([{ target: { kind: "batch", membership: "all" } }]);
  });

  it("case-converts, negates with a leading dash and rejects bad specs and status suffixes", () => {
    const split = splitBatchSearchQuery("-BATCH:B-0007");
    expect(split.clauses).toEqual([
      { target: { kind: "batch", membership: "id", id: "B-0007" }, negate: true },
    ]);
    for (const bad of ["batch:foo", "batch:seed:ready", "-batch:grown:x"]) {
      expect(() => splitBatchSearchQuery(bad)).toThrow(ValidationError);
    }
  });

  it("every batch word must hit and -batch: hits when the item is not a member", () => {
    const seed = { batch_membership: { open_kind: "seed" as const, batches: ["B-0001"] } };
    const outsider = {};
    const all = splitBatchSearchQuery("batch:").clauses;
    expect(matchesBatchSearchClauses(seed, all)).toBe(true);
    expect(matchesBatchSearchClauses(outsider, all)).toBe(false);
    const negated = splitBatchSearchQuery("-batch:").clauses;
    expect(matchesBatchSearchClauses(seed, negated)).toBe(false);
    expect(matchesBatchSearchClauses(outsider, negated)).toBe(true);
    // two positive words intersect — seed of the open batch AND member of B-0001
    const both = splitBatchSearchQuery("batch:seed batch:B-0001").clauses;
    expect(matchesBatchSearchClauses(seed, both)).toBe(true);
    expect(
      matchesBatchSearchClauses({ batch_membership: { open_kind: "seed" as const, batches: ["B-0009"] } }, both),
    ).toBe(false);
    // a closed batch's member has no open kind but keeps the named-batch hit
    const closed = { batch_membership: { batches: ["B-0001"] } };
    expect(matchesBatchSearchClauses(closed, splitBatchSearchQuery("batch:").clauses)).toBe(false);
    expect(matchesBatchSearchClauses(closed, splitBatchSearchQuery("batch:B-0001").clauses)).toBe(true);
  });
});

describe("admit — admission checks before a pick (TE-0208)", () => {
  const makeAdmission = (overrides: Partial<AdmissionContext> = {}): AdmissionContext => ({
    machine: "box",
    actors: [makeActor()],
    clock: SYSTEM_CLOCK,
    maxAttempts: 5,
    fixRounds: 3,
    fixes: new Map(),
    mintedSessions: new Set(),
    isLive: () => true,
    takeoverGraceMs: 15 * 60_000,
    ...overrides,
  });

  it("pickNext skips an item whose attempts reached max_attempts", () => {
    const ctx = makeAdmission();
    const spent = makeItem("WS-0001", "ready", { attempts: 5 });
    const fresh = makeItem("WS-0002", "ready", { attempts: 4 });
    const pick = pickNext(
      makeConfig(),
      makeState(),
      [spent, fresh],
      ["WS-0001", "WS-0002"],
      "box",
      Infinity,
      "devin",
      undefined,
      ctx,
    );
    expect(pick?.id).toBe("WS-0002");
    expect(pick?.mode).toBe("work");
    expect(pick?.reasons?.length).toBeGreaterThan(0);
    expect(admitAny(spent, "work", ctx).ok).toBe(false);
    expect(admitAny(spent, "work", ctx).reasons.join(" ")).toContain("max_attempts");
  });

  it("dispatch_blocked is refused with its reason until the flag clears", () => {
    const ctx = makeAdmission();
    const blocked = makeItem("WS-0001", "ready", {
      dispatch_blocked: { reason: "two failed dispatch runs", at: "2026-11-24T00:00:00Z" },
    });
    const a = admitAny(blocked, "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("two failed dispatch runs");
    const cleared = makeItem("WS-0001", "ready");
    expect(admitAny(cleared, "work", ctx).ok).toBe(true);
  });

  it("a paused plan's ready item is refused with the plan reason and still listed as a candidate (TE-0754)", () => {
    const ctx = makeAdmission();
    const paused = makeItem("WS-0001", "ready", {
      paused_by: "WS-0009",
      paused_status: "draft",
    });
    const a = admitAny(paused, "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain(
      "plan WS-0009 is draft — the human must approve the plan first",
    );
    const held = makeItem("WS-0002", "ready", {
      paused_by: "WS-0008",
      paused_status: "hold",
    });
    expect(admitAny(held, "work", ctx).reasons.join(" ")).toContain(
      "plan WS-0008 is hold — the human must unhold the plan first",
    );
    // pickNext never picks it; the candidates list still names it so
    // dry-run and dispatch status show why it waits
    const pick = pickNext(
      makeConfig(),
      makeState(),
      [paused],
      ["WS-0001"],
      "box",
      Infinity,
      "devin",
      undefined,
      ctx,
    );
    expect(pick).toBeUndefined();
    const candidates = listDispatchCandidates(
      makeConfig(),
      makeState(),
      [paused],
      [],
      "box",
      undefined,
      undefined,
      ctx,
    );
    expect(candidates.map((c) => c.id)).toContain("WS-0001");
    expect(candidates[0].admission?.ok).toBe(false);
  });

  it("a claim swept for a dead session holds the pick for dispatch_retry_after (TE-0423)", () => {
    const ready = makeItem("WS-0001", "ready");
    const actor = makeActor();
    // inside the backoff the pick is refused and the reason names why
    const held = makeAdmission({
      retryUntil: new Map([["WS-0001", Date.now() + 60_000]]),
    });
    const a = admit(ready, actor, "work", held);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("retry backoff after a dead-session release");
    // past the deadline the pick is free again
    const free = makeAdmission({ retryUntil: new Map([["WS-0001", Date.now() - 1]]) });
    expect(admit(ready, actor, "work", free).ok).toBe(true);
    // a human-led claim is never held — the backoff is a dispatch breaker
    const claimGate = makeAdmission({
      dispatchGates: false,
      retryUntil: new Map([["WS-0001", Date.now() + 60_000]]),
    });
    expect(admit(ready, actor, "work", claimGate).ok).toBe(true);
  });

  it("fix needs fix_rounds left and an issues note or findings", () => {
    const ctx = makeAdmission();
    const bare = makeItem("WS-0001", "in_review", {
      claim: { holder: "a@box#1", machine: "box" },
      ai_review: { verdict: "issues", summary: "broken" },
    });
    expect(admitAny(bare, "fix", ctx).ok).toBe(false);
    const noted = makeItem("WS-0001", "in_review", {
      claim: { holder: "a@box#1", machine: "box" },
      ai_review: { verdict: "issues", summary: "broken", note: "x.ts:1" },
    });
    expect(admitAny(noted, "fix", ctx).ok).toBe(true);
    const spent = makeItem("WS-0001", "in_review", {
      claim: { holder: "a@box#1", machine: "box" },
      ai_review: { verdict: "issues", note: "x" },
    });
    expect(admitAny(spent, "fix", makeAdmission({ fixes: new Map([["WS-0001", 3]]) })).ok).toBe(false);
  });

  it("resume needs an ended holder session that this dispatcher minted", () => {
    const claimedBy = (holder: string, dead = true) =>
      makeItem("WS-0001", "in_progress", { claim: { holder, machine: "box", dead } });
    const endedCtx = makeAdmission({
      mintedSessions: new Set(["devin@box#aaaa"]),
      isLive: () => false,
    });
    // same name, never minted — the phantom-resume hole
    expect(admitAny(claimedBy("devin@box#zzzz"), "resume", endedCtx).ok).toBe(false);
    // minted and ended — ready for hello adoption
    expect(admitAny(claimedBy("devin@box#aaaa"), "resume", endedCtx).ok).toBe(true);
    // minted and still live — cannot resume while its session is active
    const liveCtx = makeAdmission({
      mintedSessions: new Set(["devin@box#aaaa"]),
      isLive: () => true,
    });
    expect(admitAny(claimedBy("devin@box#aaaa", false), "resume", liveCtx).ok).toBe(false);
  });

  it("resume refuses a coder whose command name cannot adopt the holder", () => {
    const claudeHeavy = makeActor({ session: "claude", tier: "heavy" });
    const devinHeavy = makeActor({ session: "devin", tier: "heavy" });
    const claudeStandard = makeActor({ session: "claude", tier: "standard" });
    const ctx = makeAdmission({
      actors: [claudeHeavy, devinHeavy, claudeStandard],
      mintedSessions: new Set(["claude@box#aaaa"]),
      isLive: () => false,
      actorDown: (actor) => (actor === claudeHeavy ? "coder command claude down: exit 1" : undefined),
    });
    const claimed = makeItem("WS-0001", "in_progress", {
      tier: "heavy",
      claim: { holder: "claude@box#aaaa", machine: "box", dead: true },
    });
    // the down default cannot resume, the standard same-name coder is too
    // weak, and devin cannot adopt a claude claim — this is a takeover case
    expect(admitAny(claimed, "resume", ctx).ok).toBe(false);
  });

  it("resume picks the admitted backup whose command name holds the claim", () => {
    const claude = makeActor({ session: "claude", tier: "heavy" });
    const devin = makeActor({ session: "devin", tier: "heavy" });
    const ctx = makeAdmission({
      actors: [claude, devin],
      mintedSessions: new Set(["devin@box#aaaa"]),
      isLive: () => false,
    });
    const claimed = makeItem("WS-0001", "in_progress", {
      tier: "heavy",
      claim: { holder: "devin@box#aaaa", machine: "box", dead: true },
    });
    const admission = admitAny(claimed, "resume", ctx);
    expect(admission.ok).toBe(true);
    expect(admission.actor).toBe(devin);
  });

  it("a dead un-minted same-name claim is a takeover, not a stuck resume", () => {
    // the GL-0217 hole: a manual 'claude' session claimed, then died; the
    // holder name matches the coder so only resume applied — and resume can
    // never admit a session this dispatcher did not mint
    const now = Date.now();
    const ctx = makeAdmission({ clock: new FakeClock(now), isLive: () => false });
    const item = makeItem("GL-0217", "in_progress", {
      claim: {
        holder: "devin@box#zzzz",
        machine: "box",
        dead: true,
        last_seen: new Date(now - 20 * 60_000).toISOString(),
      },
    });
    const items = [item];
    const candidates = listDispatchCandidates(
      makeConfig(),
      makeState(),
      items,
      [],
      "box",
      "devin",
      undefined,
      ctx,
    );
    expect(candidates.map((c) => `${c.id}:${c.mode}`)).toEqual(["GL-0217:takeover"]);
    const pick = pickNext(
      makeConfig(),
      makeState(),
      items,
      [],
      "box",
      Infinity,
      "devin",
      undefined,
      ctx,
    );
    expect(pick).toEqual(expect.objectContaining({ id: "GL-0217", mode: "takeover", reasons: expect.any(Array) }));
  });

  it("minted dead claims resume immediately, un-minted dead claims wait out grace, and live claims are untouched", () => {
    const now = Date.now();
    const liveItem = makeItem("GL-0218", "in_progress", {
      claim: { holder: "devin@box#live", machine: "box", dead: false },
    });
    const mintedDead = makeItem("GL-0219", "in_progress", {
      claim: {
        holder: "devin@box#aaaa",
        machine: "box",
        dead: true,
        last_seen: new Date(now - 60_000).toISOString(),
      },
    });
    const unmintedFreshDead = makeItem("GL-0220", "in_progress", {
      claim: {
        holder: "devin@box#bbbb",
        machine: "box",
        dead: true,
        last_seen: new Date(now - 60_000).toISOString(),
      },
    });
    const ctx = makeAdmission({
      now,
      mintedSessions: new Set(["devin@box#aaaa"]),
      isLive: (id) => id === "devin@box#live",
    });
    const candidates = listDispatchCandidates(
      makeConfig(),
      makeState(),
      [liveItem, mintedDead, unmintedFreshDead],
      [],
      "box",
      "devin",
      undefined,
      ctx,
    );
    expect(candidates.map((c) => `${c.id}:${c.mode}`)).toEqual([
      "GL-0219:resume",
      "GL-0220:takeover",
    ]);
    expect(candidates[0].admission?.ok).toBe(true);
    expect(candidates[1].admission?.ok).toBe(false);
  });

  it("takeover waits out takeover_grace_after on a fresh dead claim", () => {
    const now = Date.now();
    const ctx = makeAdmission({ clock: new FakeClock(now) });
    const freshDead = makeItem("WS-0001", "in_progress", {
      claim: { holder: "other@box#1", machine: "box", dead: true, last_seen: new Date(now - 60_000).toISOString() },
    });
    expect(admitAny(freshDead, "takeover", ctx).ok).toBe(false);
    const oldDead = makeItem("WS-0001", "in_progress", {
      claim: { holder: "other@box#1", machine: "box", dead: true, last_seen: new Date(now - 20 * 60_000).toISOString() },
    });
    expect(admitAny(oldDead, "takeover", ctx).ok).toBe(true);
  });

  it("review admits only a configured reviewer model that satisfies review_models (TE-0225)", () => {
    const ctx = makeAdmission({
      reviewModels: { deep: "deep-model", quick: "quick-model", deep_from_tier: "heavy" },
    });
    const lightItem = makeItem("WS-0001", "in_review", { claim: { holder: "a@box#1", machine: "box" }, tier: "standard" });
    const heavyItem = makeItem("WS-0002", "in_review", { claim: { holder: "a@box#1", machine: "box" }, tier: "heavy" });
    expect(admitAny(lightItem, "review", ctx).ok).toBe(false); // no reviewer configured
    expect(admitAny(lightItem, "review", { ...ctx, actors: [makeActor(), reviewer("quick-model")] }).ok).toBe(true);
    expect(admitAny(heavyItem, "review", { ...ctx, actors: [makeActor(), reviewer("quick-model")] }).ok).toBe(false);
    expect(admitAny(heavyItem, "review", { ...ctx, actors: [makeActor(), reviewer("quick-model"), reviewer("deep-model")] }).ok).toBe(true);
    // a reviewer command without --model cannot serve while review_models is set
    expect(admitAny(lightItem, "review", { ...ctx, actors: [makeActor(), reviewer()] }).ok).toBe(false);
  });

  it("review refuses when no configured reviewer differs from submitted_model (TE-0225)", () => {
    const ctx = makeAdmission({ actors: [makeActor(), reviewer("swe-2-high")] });
    const item = makeItem("WS-0001", "in_review", {
      claim: { holder: "a@box#1", machine: "box" },
      submitted_model: "swe-2-high",
    });
    expect(admitAny(item, "review", ctx).ok).toBe(false);
    expect(admitAny(item, "review", { ...ctx, actors: [makeActor(), reviewer("swe-2-high"), reviewer("sonnet")] }).ok).toBe(true);
    // an undeclared reviewer model counts as different — the review layer decides
    expect(admitAny(item, "review", { ...ctx, actors: [makeActor(), reviewer("swe-2-high"), reviewer()] }).ok).toBe(true);
    // a submission with no declared model is reviewable by any configured reviewer
    const unmarked = makeItem("WS-0002", "in_review", {
      claim: { holder: "a@box#1", machine: "box" },
    });
    expect(admitAny(unmarked, "review", { ...ctx, actors: [makeActor(), reviewer()] }).ok).toBe(true);
  });

  it("reviewerModelAllowed compares model families, not full model ids", () => {
    const sweItem = makeItem("WS-0001", "in_review", { submitted_model: "swe-2-flash-medium" });
    expect(reviewerModelAllowed("swe-2-high", sweItem)).toBe(false);
    expect(reviewerModelAllowed("swe-2-max", { ...sweItem, submitted_model: "swe-2-high" })).toBe(false);
    expect(reviewerModelAllowed("claude-sonnet-5-6", sweItem)).toBe(true);
    expect(
      reviewerModelAllowed("swe-2-1-high", { ...sweItem, submitted_model: "claude-sonnet-5-6" }),
    ).toBe(true);
    expect(
      reviewerModelAllowed("claude-sonnet-5-6", { ...sweItem, submitted_model: "claude-opus-5-6" }),
    ).toBe(true);
  });

  it("reviewerModelAllowed keeps unknown and undeclared models on the old rule", () => {
    const unknown = makeItem("WS-0001", "in_review", { submitted_model: "model-x" });
    expect(reviewerModelAllowed("model-x", unknown)).toBe(false);
    expect(reviewerModelAllowed("model.x", unknown)).toBe(false);
    expect(reviewerModelAllowed("model-y", unknown)).toBe(true);
    expect(reviewerModelAllowed(undefined, unknown)).toBe(true);
    const undeclared = makeItem("WS-0002", "in_review");
    expect(reviewerModelAllowed("swe-2-high", undeclared)).toBe(true);
  });

  it("review skips a down reviewer command and uses the first permitted backup (TE-0872)", () => {
    const downDefault = reviewer("claude-sonnet-5-6", { session: "sonnet-review" });
    const backup = reviewer("swe-2-1-high", { session: "swe-review" });
    const ctx = makeAdmission({
      actors: [makeActor(), downDefault, backup],
      actorDown: (actor) =>
        actor === downDefault ? "reviewer claude-sonnet-5-6 down: auth expired" : undefined,
    });
    const item = makeItem("WS-0001", "in_review", {
      claim: { holder: "a@box#1", machine: "box" },
      submitted_model: "gemini-3-pro",
    });
    const admitted = admitAny(item, "review", ctx);
    expect(admitted.ok).toBe(true);
    expect(admitted.actor).toBe(backup);

    const sameFamily = makeItem("WS-0002", "in_review", {
      claim: { holder: "a@box#1", machine: "box" },
      submitted_model: "swe-2-flash-medium",
    });
    const refused = admitAny(sameFamily, "review", ctx);
    expect(refused.ok).toBe(false);
    expect(refused.reasons.join(" ")).toContain("claude-sonnet-5-6");
    expect(refused.reasons.join(" ")).toContain("down");
    expect(refused.reasons.join(" ")).toContain("swe-2-1-high");
    expect(refused.reasons.join(" ")).toContain("not allowed");
  });

  it("resume matches a dead claim held by any configured coder name (TE-0225)", () => {
    // a second coder command minted 'claude' sessions — the default coderName
    // ('devin') alone would route its dead claim to takeover
    const ctx = makeAdmission({
      actors: [makeActor(), makeActor({ session: "claude" })],
      mintedSessions: new Set(["claude@box#dead"]),
      isLive: () => false,
    });
    const item = makeItem("WS-0001", "in_progress", {
      claim: { holder: "claude@box#dead", machine: "box", dead: true },
    });
    const pick = pickNext(
      makeConfig(),
      makeState(),
      [item],
      [],
      "box",
      Infinity,
      "devin",
      undefined,
      ctx,
    );
    expect(pick?.mode).toBe("resume");
    // without the second coder actor the same claim is a takeover candidate
    expect(
      pickNext(makeConfig(), makeState(), [item], [], "box", Infinity, "devin", undefined, {
        ...ctx,
        actors: [makeActor()],
      })?.mode,
    ).toBe("takeover");
  });
});

describe("dispatch_push — the per-item queue lever (TE-0236)", () => {
  const pushed = (id: string, overrides: Partial<RunItem> = {}): RunItem =>
    makeItem(id, "ready", {
      dispatch_push: { at: "2026-11-25T00:00:00Z" },
      ...overrides,
    });
  const ctx: AdmissionContext = {
    machine: "box",
    actors: [makeActor()],
    clock: SYSTEM_CLOCK,
    maxAttempts: 5,
    fixRounds: 3,
    fixes: new Map(),
    mintedSessions: new Set(),
    isLive: () => true,
    takeoverGraceMs: 15 * 60_000,
  };

  it("a pushed ready item is a work candidate and the pick even when no clause matches it", () => {
    const filter = parseDispatchFilter("SE-01xx");
    const items = [pushed("ZZ-0001"), makeItem("SE-0100", "ready")];
    const candidates = listDispatchCandidates(
      makeConfig(),
      makeState(),
      items,
      ["ZZ-0001", "SE-0100"],
      "box",
      "devin",
      filter,
      ctx,
    );
    expect(candidates.map((entry) => `${entry.id}:${entry.mode}`)).toEqual([
      "ZZ-0001:work",
      "SE-0100:work",
    ]);
    const pick = pickNext(
      makeConfig(),
      makeState(),
      items,
      ["ZZ-0001", "SE-0100"],
      "box",
      Infinity,
      "devin",
      filter,
      ctx,
    );
    expect(pick).toEqual(expect.objectContaining({ id: "ZZ-0001", mode: "work", reasons: expect.any(Array) }));
    expect(pick?.reasons?.join(" ")).toContain("dispatch_push");
  });

  it("push wins over a negated clause that names the item — for work only", () => {
    const filter = parseDispatchFilter("SE-xxxx, -ZZ-0001");
    const item = pushed("ZZ-0001");
    const itemsById = makeMap([item]);
    expect(matchesDispatchFilter(filter, item, "work", itemsById)).toBe(true);
    // the flag lifts the work gate only — every other mode still honors it
    expect(matchesDispatchFilter(filter, item, "review", itemsById)).toBe(false);
    expect(matchesDispatchFilter(filter, item, "fix", itemsById)).toBe(false);
    expect(matchesDispatchFilter(filter, item, "resume", itemsById)).toBe(false);
  });

  it("push never bypasses the other gates: claimed, non-ready, maxed and blocked stay refused", () => {
    for (const [id, item] of [
      ["claimed", pushed("WS-0001", { claim: { holder: "a@box#1", machine: "box" } })],
      ["non-ready", pushed("WS-0002", { status: "in_progress" })],
      ["maxed", pushed("WS-0003", { attempts: 5 })],
      ["blocked", pushed("WS-0004", { dispatch_blocked: { reason: "two failed runs", at: "x" } })],
    ] as const) {
      const a = admitAny(item, "work", ctx);
      expect(a.ok, id).toBe(false);
      expect(a.reasons.length, id).toBeGreaterThan(0);
    }
    expect(admitAny(pushed("WS-0005"), "work", ctx).ok).toBe(true);
  });
});

describe("dispatch_push on an item in review — the one-shot review pick (TE-0277)", () => {
  const pushedReview = (id: string, overrides: Partial<RunItem> = {}): RunItem =>
    makeItem(id, "in_review", {
      dispatch_push: { at: "2026-11-25T00:00:00Z" },
      claim: { holder: "devin@box#aaaa", machine: "box" },
      ...overrides,
    });
  const ctx: AdmissionContext = {
    machine: "box",
    actors: [makeActor()],
    clock: SYSTEM_CLOCK,
    maxAttempts: 5,
    fixRounds: 3,
    fixes: new Map(),
    mintedSessions: new Set(),
    isLive: () => true,
    takeoverGraceMs: 15 * 60_000,
  };

  it("a pushed in_review item the filter excludes is admitted for a review pick", () => {
    const item = pushedReview("WS-0001");
    const filter = parseDispatchFilter("SE-01xx:inreview, -WS-0001");
    const itemsById = makeMap([item]);
    expect(matchesDispatchFilter(filter, item, "review", itemsById)).toBe(true);
    // the bypass stays scoped to review — the other modes still honor the filter
    expect(matchesDispatchFilter(filter, item, "work", itemsById)).toBe(true); // pushed
    expect(matchesDispatchFilter(filter, item, "fix", itemsById)).toBe(false);
    const pick = pickNext(makeConfig(), makeState(), [item], [], "box", Infinity, "devin", filter, {
      ...ctx,
      actors: [makeActor(), reviewer()],
    });
    expect(pick).toEqual(expect.objectContaining({ id: "WS-0001", mode: "review", reasons: expect.any(Array) }));
  });

  it("without the push an excluded in_review item gets no review pick", () => {
    const item = makeItem("WS-0001", "in_review", {
      claim: { holder: "devin@box#aaaa", machine: "box" },
    });
    const filter = parseDispatchFilter("SE-01xx:inreview");
    expect(
      pickNext(makeConfig(), makeState(), [item], [], "box", Infinity, "devin", filter, ctx),
    ).toBeUndefined();
  });

  it("a pushed in_review item is still refused when the only reviewer model equals submitted_model", () => {
    const item = pushedReview("WS-0001", { submitted_model: "model-x" });
    const a = admitAny(item, "review", { ...ctx, actors: [makeActor(), reviewer("model-x")] });
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("submitted_model");
    // a second, different reviewer model qualifies it again
    expect(
      admitAny(item, "review", { ...ctx, actors: [makeActor(), reviewer("model-x"), reviewer("model-y")] }).ok,
    ).toBe(true);
  });

  it("a pushed in_review item is still refused when dispatch_blocked", () => {
    const item = pushedReview("WS-0001", {
      dispatch_blocked: { reason: "two failed runs", at: "x" },
    });
    const a = admitAny(item, "review", { ...ctx, actors: [makeActor(), reviewer()] });
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("dispatch_blocked");
  });
});

describe("human-wait gate — drop_request and open questions (TE-0246)", () => {
  const makeAdmission = (overrides: Partial<AdmissionContext> = {}): AdmissionContext => ({
    machine: "box",
    actors: [makeActor()],
    clock: SYSTEM_CLOCK,
    maxAttempts: 5,
    fixRounds: 3,
    fixes: new Map(),
    mintedSessions: new Set(["devin@box#aaaa"]),
    isLive: () => false,
    takeoverGraceMs: 15 * 60_000,
    ...overrides,
  });
  const flagged = (id: string, overrides: Partial<RunItem> = {}): RunItem =>
    makeItem(id, "ready", {
      drop_request: { by: "devin@box#aaaa", reason: "stale — superseded", at: "2026-11-26T00:00:00Z" },
      ...overrides,
    });
  const asked = (id: string, overrides: Partial<RunItem> = {}): RunItem =>
    makeItem(id, "ready", {
      question: { text: "reset dedup on restart too?" },
      ...overrides,
    });

  it("refuses a work pick on a ready item flagged for drop — the reason names the drop request", () => {
    const ctx = makeAdmission();
    const a = admitAny(flagged("WS-0001"), "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("drop_request");
    expect(a.reasons.join(" ")).toContain("stale — superseded");
    // the human unflags → the same item admits again
    expect(admitAny(makeItem("WS-0001", "ready"), "work", ctx).ok).toBe(true);
  });

  it("refuses a work pick on a ready item with an open question — the reason names the question", () => {
    const ctx = makeAdmission();
    const a = admitAny(asked("WS-0002"), "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("open question");
    expect(a.reasons.join(" ")).toContain("reset dedup on restart too?");
    // the human answers → the question clears and the item admits again
    expect(admitAny(makeItem("WS-0002", "ready"), "work", ctx).ok).toBe(true);
  });

  it("refuses fix picks the same way — the human must act before another round", () => {
    const ctx = makeAdmission();
    const issuesNote = {
      claim: { holder: "devin@box#aaaa", machine: "box" },
      ai_review: { verdict: "issues" as const, note: "x.ts:1" },
    };
    expect(admitAny(flagged("WS-0001", { status: "in_review", ...issuesNote }), "fix", ctx).ok).toBe(
      false,
    );
    expect(admitAny(asked("WS-0002", { status: "in_review", ...issuesNote }), "fix", ctx).ok).toBe(
      false,
    );
    expect(admitAny(makeItem("WS-0003", "in_review", issuesNote), "fix", ctx).ok).toBe(true);
  });

  it("resume and takeover still admit flagged or asked items — in-flight work finishes", () => {
    const ctx = makeAdmission();
    const dead = {
      claim: { holder: "devin@box#aaaa", machine: "box", dead: true, last_seen: new Date(Date.now() - 20 * 60_000).toISOString() },
    };
    expect(admitAny(flagged("WS-0001", { status: "in_progress", ...dead }), "resume", ctx).ok).toBe(
      true,
    );
    expect(admitAny(asked("WS-0002", { status: "in_progress", ...dead }), "resume", ctx).ok).toBe(
      true,
    );
    const unminted = {
      claim: { holder: "other@box#zzzz", machine: "box", dead: true, last_seen: new Date(Date.now() - 20 * 60_000).toISOString() },
    };
    expect(admitAny(flagged("WS-0003", { status: "in_progress", ...unminted }), "takeover", ctx).ok).toBe(
      true,
    );
    expect(admitAny(asked("WS-0004", { status: "in_progress", ...unminted }), "takeover", ctx).ok).toBe(
      true,
    );
  });

  it("pickNext skips a flagged or asked ready item and takes the next clean one", () => {
    const ctx = makeAdmission();
    const items = [flagged("WS-0001"), asked("WS-0002"), makeItem("WS-0003", "ready")];
    const pick = pickNext(
      makeConfig(),
      makeState(),
      items,
      ["WS-0001", "WS-0002", "WS-0003"],
      "box",
      Infinity,
      "devin",
      undefined,
      ctx,
    );
    expect(pick).toEqual(expect.objectContaining({ id: "WS-0003", mode: "work", reasons: expect.any(Array) }));
    // the refused items still surface as candidates with their refusal reason
    const candidates = listDispatchCandidates(
      makeConfig(),
      makeState(),
      items,
      ["WS-0001", "WS-0002", "WS-0003"],
      "box",
      "devin",
      undefined,
      ctx,
    );
    expect(candidates.find((c) => c.id === "WS-0001")?.admission?.ok).toBe(false);
    expect(candidates.find((c) => c.id === "WS-0002")?.admission?.ok).toBe(false);
  });
});

describe("waits_on gate — done and merged dependencies (TE-0483)", () => {
  const makeAdmission = (state: { done: boolean; merged: boolean; detail?: string }): AdmissionContext => ({
    machine: "box",
    actors: [makeActor()],
    clock: SYSTEM_CLOCK,
    maxAttempts: 5,
    fixRounds: 3,
    fixes: new Map(),
    mintedSessions: new Set(["devin@box#aaaa"]),
    isLive: () => false,
    takeoverGraceMs: 15 * 60_000,
    waitState: () => state,
  });

  it("keeps a work pick out until the named item is done and merged, then admits it", () => {
    const item = makeItem("WS-0001", "ready", { waits_on: ["WS-0002"] });
    for (const state of [
      { done: false, merged: false, detail: "status in_review" },
      { done: true, merged: false, detail: "branch not merged: self:te/WS-0002" },
    ]) {
      const a = admitAny(item, "work", makeAdmission(state));
      expect(a.ok).toBe(false);
      expect(a.reasons.join(" ")).toContain("waits on WS-0002");
      expect(a.reasons.join(" ")).toContain(state.detail);
    }
    expect(admitAny(item, "work", makeAdmission({ done: true, merged: true })).ok).toBe(true);
  });

  it("refuses a fix pick too, while resume and takeover still admit in-flight work", () => {
    const state = { done: true, merged: false, detail: "branch not merged: self:te/WS-0002" };
    const ctx = makeAdmission(state);
    const issue = {
      status: "in_review",
      waits_on: ["WS-0002"],
      claim: { holder: "devin@box#aaaa", machine: "box" },
      ai_review: { verdict: "issues" as const, note: "x.ts:1" },
    };
    expect(admitAny(makeItem("WS-0001", "in_review", issue), "fix", ctx).ok).toBe(false);

    const mintedDead = {
      waits_on: ["WS-0002"],
      claim: {
        holder: "devin@box#aaaa",
        machine: "box",
        dead: true,
        last_seen: new Date(Date.now() - 20 * 60_000).toISOString(),
      },
    };
    expect(admitAny(makeItem("WS-0002", "in_progress", mintedDead), "resume", ctx).ok).toBe(true);
    const foreignDead = {
      waits_on: ["WS-0002"],
      claim: {
        holder: "other@box#zzzz",
        machine: "box",
        dead: true,
        last_seen: new Date(Date.now() - 20 * 60_000).toISOString(),
      },
    };
    expect(admitAny(makeItem("WS-0003", "in_progress", foreignDead), "takeover", ctx).ok).toBe(true);
  });
});

describe("exclude_domains — the per-machine admission gate (TE-0248)", () => {
  const makeAdmission = (overrides: Partial<AdmissionContext> = {}): AdmissionContext => ({
    machine: "box",
    actors: [makeActor({ exclude_domains: ["android"] })],
    clock: SYSTEM_CLOCK,
    maxAttempts: 5,
    fixRounds: 3,
    fixes: new Map(),
    mintedSessions: new Set(["devin@box#aaaa"]),
    isLive: () => false,
    takeoverGraceMs: 15 * 60_000,
    ...overrides,
  });

  it("refuses a work pick on an #android item even when the filter matches it, and names the domain", () => {
    const ctx = makeAdmission();
    const item = makeItem("WS-0001", "ready", { domains: ["android"] });
    const a = admitAny(item, "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("android");
    // a filter clause that positively matches changes nothing — the gate wins
    const filter = parseDispatchFilter("WS-xxxx");
    const items = [item, makeItem("WS-0002", "ready")];
    const pick = pickNext(
      makeConfig(),
      makeState(),
      items,
      ["WS-0001", "WS-0002"],
      "box",
      Infinity,
      "devin",
      filter,
      ctx,
    );
    expect(pick).toEqual(expect.objectContaining({ id: "WS-0002", mode: "work", reasons: expect.any(Array) }));
    const refused = listDispatchCandidates(
      makeConfig(),
      makeState(),
      items,
      ["WS-0001", "WS-0002"],
      "box",
      "devin",
      filter,
      ctx,
    ).find((c) => c.id === "WS-0001");
    expect(refused?.admission?.ok).toBe(false);
    expect(refused?.admission?.reasons.join(" ")).toContain("android");
  });

  it("an item with no excluded domain admits as before", () => {
    const ctx = makeAdmission();
    expect(admitAny(makeItem("WS-0001", "ready", { domains: ["mavlink"] }), "work", ctx).ok).toBe(
      true,
    );
    expect(admitAny(makeItem("WS-0002", "ready"), "work", ctx).ok).toBe(true);
  });

  it("an unset or empty exclude_domains gates nothing — case-insensitive either way", () => {
    const item = makeItem("WS-0001", "ready", { domains: ["Android"] });
    expect(admitAny(item, "work", makeAdmission({ actors: [makeActor()] })).ok).toBe(true);
    expect(admitAny(item, "work", makeAdmission({ actors: [makeActor({ exclude_domains: [] })] })).ok).toBe(true);
    // configured 'ANDROID' still matches the item's 'Android' — both normalize
    const a = admitAny(item, "work", makeAdmission({ actors: [makeActor({ exclude_domains: ["ANDROID"] })] }));
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("#android");
  });

  it("gates every mode — an excluded domain never runs on this machine", () => {
    const ctx = makeAdmission();
    const dead = {
      claim: { holder: "devin@box#aaaa", machine: "box", dead: true, last_seen: new Date(Date.now() - 20 * 60_000).toISOString() },
    };
    const tagged = (status: string) => makeItem("WS-0001", status, { domains: ["android"] });
    expect(admitAny(tagged("ready"), "work", ctx).ok).toBe(false);
    expect(
      admitAny(tagged("in_review"), "review", { ...ctx, actors: [makeActor({ exclude_domains: ["android"] }), reviewer("sonnet", { exclude_domains: ["android"] })] }).ok,
    ).toBe(false);
    expect(
      admitAny(
        makeItem("WS-0001", "in_review", {
          domains: ["android"],
          claim: { holder: "a@box#1", machine: "box" },
          ai_review: { verdict: "issues", note: "x" },
        }),
        "fix",
        ctx,
      ).ok,
    ).toBe(false);
    expect(
      admitAny(makeItem("WS-0001", "in_progress", { domains: ["android"], ...dead }), "resume", ctx)
        .ok,
    ).toBe(false);
    const unminted = {
      claim: { holder: "other@box#zzzz", machine: "box", dead: true, last_seen: new Date(Date.now() - 20 * 60_000).toISOString() },
    };
    expect(
      admitAny(makeItem("WS-0001", "in_progress", { domains: ["android"], ...unminted }), "takeover", ctx)
        .ok,
    ).toBe(false);
  });

  it("a pushed item is still refused — push beats the filter, never the machine gate", () => {
    const ctx = makeAdmission();
    const item = makeItem("WS-0001", "ready", {
      domains: ["android"],
      dispatch_push: { at: "2026-11-26T00:00:00Z" },
    });
    expect(matchesDispatchFilter(parseDispatchFilter("SE-xxxx"), item, "work", makeMap([item]))).toBe(
      true,
    );
    const a = admitAny(item, "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("android");
  });
});

describe("promptFor names start as the one setup call (TE-0350)", () => {
  it("work, fix, takeover and resume name start with the item and no hello", () => {
    for (const mode of ["work", "fix", "takeover", "resume"] as Mode[]) {
      const p = promptFor(mode, "TE-0350", "devin", "http://x");
      expect(p).toContain(`Call start {"agent":"devin","item":"TE-0350"}`);
      expect(p).not.toContain("hello");
    }
  });

  it("review names start with the reviewer role — it does not claim", () => {
    const p = promptFor("review", "TE-0350", "claude", "http://x");
    expect(p).toContain(`Call start {"agent":"claude-review","role":"reviewer","item":"TE-0350"}`);
    expect(p).toContain("does not claim");
    expect(p).not.toContain("hello");
  });

  it("a minted session sends the item only, under its token", () => {
    const p = promptFor("work", "TE-0350", "devin", "http://x", "TOK123");
    expect(p).toContain('X-TE-Session: TOK123');
    expect(p).toContain(`Call start {"item":"TE-0350"}`);
    expect(p).not.toContain('"agent"');
    expect(p).not.toContain("claim <id>");
  });
});

describe("touch_overlap hold — paths held by an in-flight claim (TE-0344)", () => {
  const makeAdmission = (overrides: Partial<AdmissionContext> = {}): AdmissionContext => ({
    machine: "box",
    actors: [makeActor()],
    clock: SYSTEM_CLOCK,
    maxAttempts: 5,
    fixRounds: 3,
    fixes: new Map(),
    mintedSessions: new Set(["devin@box#aaaa"]),
    isLive: () => false,
    takeoverGraceMs: 15 * 60_000,
    ...overrides,
  });

  it("refuses a work pick on a ready item whose paths a claimed in-flight item holds — the reason names the holding item", () => {
    const ctx = makeAdmission();
    const held = makeItem("WS-0001", "ready", {
      touch_held_by: { id: "WS-0007", paths: ["self: src/a.ts"] },
    });
    const a = admitAny(held, "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("touch_overlap hold");
    expect(a.reasons.join(" ")).toContain("WS-0007");
    expect(a.reasons.join(" ")).toContain("src/a.ts");
    // the holder leaves in progress → the same item admits again
    expect(admitAny(makeItem("WS-0001", "ready"), "work", ctx).ok).toBe(true);
  });

  it("other modes are not refused — only a fresh work pick grabs new paths", () => {
    const ctx = makeAdmission();
    const held = (status: string, extra: Partial<RunItem> = {}) =>
      makeItem("WS-0001", status, {
        touch_held_by: { id: "WS-0007", paths: ["self: src/a.ts"] },
        ...extra,
      });
    // fix on an in_review item whose review carries a note stays admitted
    expect(
      admitAny(
        held("in_review", { ai_review: { verdict: "issues", note: "x.ts:1" } }),
        "fix",
        ctx,
      ).ok,
    ).toBe(true);
    // a review pick is not the work pool
    expect(
      admitAny(
        held("in_review", { ai_review: { verdict: "ok" } }),
        "review",
        { ...ctx, actors: [makeActor(), reviewer()] },
      ).ok,
    ).toBe(true);
  });

  it("pickNext skips the held item and takes the next clean one", () => {
    const ctx = makeAdmission();
    const items = [
      makeItem("WS-0001", "ready", {
        touch_held_by: { id: "WS-0007", paths: ["self: src/a.ts"] },
      }),
      makeItem("WS-0002", "ready"),
    ];
    const pick = pickNext(
      makeConfig(),
      makeState(),
      items,
      ["WS-0001", "WS-0002"],
      "box",
      Infinity,
      "devin",
      undefined,
      ctx,
    );
    expect(pick).toEqual(expect.objectContaining({ id: "WS-0002", mode: "work", reasons: expect.any(Array) }));
    const candidates = listDispatchCandidates(
      makeConfig(),
      makeState(),
      items,
      ["WS-0001", "WS-0002"],
      "box",
      "devin",
      undefined,
      ctx,
    );
    const refused = candidates.find((c) => c.id === "WS-0001");
    expect(refused?.admission?.ok).toBe(false);
    expect(refused?.admission?.reasons.join(" ")).toContain("WS-0007");
  });
});

describe("actor-based admission — the kernel's one description of who acts (TE-0386 / K4)", () => {
  const makeAdmission = (overrides: Partial<AdmissionContext> = {}): AdmissionContext => ({
    machine: "box",
    actors: [makeActor()],
    clock: SYSTEM_CLOCK,
    maxAttempts: 5,
    fixRounds: 3,
    fixes: new Map(),
    mintedSessions: new Set(),
    isLive: () => true,
    takeoverGraceMs: 15 * 60_000,
    ...overrides,
  });

  it("actorOfCommand reads the command exactly once — session, model, role, tier and domain access", () => {
    const actor = actorOfCommand("devin -p --model swe-2-high --", {
      machine: "box",
      role: "coder",
      tier: "heavy",
      exclude_domains: ["android"],
    });
    expect(actor).toEqual({
      kind: "agent",
      session: "devin",
      machine: "box",
      tier: "heavy",
      model: "swe-2-high",
      role: "coder",
      capabilities: ["coder"],
      exclude_domains: ["android"],
    });
    // --model=x form parses the same; a command without it stays undeclared
    expect(
      actorOfCommand("claude -p --model=sonnet", { machine: "box", role: "reviewer" }).model,
    ).toBe("sonnet");
    expect(
      actorOfCommand("devin -p --", { machine: "box", role: "coder" }).model,
    ).toBeUndefined();
  });

  it("the actor's tier gates the pick — under-tier refuses, at-or-above and untiered admit", () => {
    const ctx = makeAdmission();
    const heavyItem = makeItem("WS-0001", "ready", { tier: "heavy" });
    const standard = makeActor({ tier: "standard" });
    const a = admit(heavyItem, standard, "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("heavy");
    expect(admit(heavyItem, makeActor({ tier: "heavy" }), "work", ctx).ok).toBe(true);
    expect(admit(heavyItem, makeActor(), "work", ctx).ok).toBe(true); // untiered: every tier
  });

  it("the actor's domain access gates every pick — exclude_domains rides the actor, not the context", () => {
    const ctx = makeAdmission();
    const item = makeItem("WS-0001", "ready", { domains: ["android"] });
    const blocked = makeActor({ exclude_domains: ["android"] });
    const a = admit(item, blocked, "work", ctx);
    expect(a.ok).toBe(false);
    expect(a.reasons.join(" ")).toContain("android");
    expect(admit(item, makeActor(), "work", ctx).ok).toBe(true);
  });

  it("the reviewer's own model answers reviewer-differs-from-coder — the item asks no command", () => {
    const ctx = makeAdmission({
      reviewModels: { quick: "sonnet", deep: "opus", deep_from_tier: "heavy" },
    });
    const item = makeItem("WS-0001", "in_review", {
      claim: { holder: "a@box#1", machine: "box" },
      submitted_model: "swe-2-high",
    });
    // same model as the submission — the clash refuses
    expect(admit(item, reviewer("swe-2-high"), "review", ctx).ok).toBe(false);
    // a different declared model, in the review_models pool — admits
    expect(admit(item, reviewer("sonnet"), "review", ctx).ok).toBe(true);
    // undeclared counts as different only while review_models is unset
    const noRule = makeAdmission({ actors: [reviewer()] });
    expect(admit(item, reviewer(), "review", noRule).ok).toBe(true);
    expect(admit(item, reviewer(), "review", ctx).ok).toBe(false);
  });

  it("admitAny returns the qualifying actor — the spawner runs its command", () => {
    const first = makeActor({ session: "weak", tier: "standard" });
    const second = makeActor({ session: "strong", tier: "heavy" });
    const ctx = makeAdmission({ actors: [first, second] });
    const item = makeItem("WS-0001", "ready", { tier: "heavy" });
    const a = admitAny(item, "work", ctx);
    expect(a.ok).toBe(true);
    expect(a.actor?.session).toBe("strong");
  });
});
