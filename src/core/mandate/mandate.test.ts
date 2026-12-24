import { describe, it, expect } from "vitest";
import {
  Mandate as MandateSchema,
  type Mandate,
  mandateBudgetBreach,
  mandatePowerOf,
  mandateProposalFields,
  mandateRefusal,
  MANDATE_POWERS,
  refuseOneOffMandateProposal,
} from "./mandate.js";
import { ValidationError } from "../model/errors.js";

const base: Mandate = {
  id: "M-0001",
  request: "approve the TE-05 drafts",
  scope: "plan:TE-0500",
  powers: ["approve", "accept"],
  budget: {},
  stop: {},
  escalate: [],
  state: "active",
  runs: 0,
  cost: 0,
  created_by: { session: "steward@box", machine: "box" },
  created_at: "2026-12-06T00:00:00.000Z",
  confirmed_at: "2026-12-06T00:00:00.000Z",
};

describe("refuseOneOffMandateProposal", () => {
  it("refuses a new one-off mandate in plain words", () => {
    expect(() => refuseOneOffMandateProposal()).toThrow(ValidationError);
    expect(() => refuseOneOffMandateProposal()).toThrow(
      "one-off mandates are legacy — use the fixed stewards light, full or custom",
    );
  });
});

describe("legacy mandate proposal fields", () => {
  it("accepts well-formed legacy fields", () => {
    const f = mandateProposalFields({
      request: " drive the plan ",
      scope: "plan:TE-0574 -TE-0581",
      powers: ["Approve", "accept"],
      budget: { max_runs: 10 },
      escalate: ["accept"],
    });
    expect(f.request).toBe("drive the plan");
    expect(f.powers).toEqual(["approve", "accept"]);
    expect(f.budget.max_runs).toBe(10);
    expect(f.escalate).toEqual(["accept"]);
  });

  it("refuses drop, delete, rollback and push on legacy fields", () => {
    for (const power of ["drop", "delete", "rollback", "push"]) {
      expect(() =>
        mandateProposalFields({ request: "r", scope: "*", powers: ["approve", power] }),
      ).toThrow(ValidationError);
    }
  });

  it("refuses unknown powers and empty request/scope/powers", () => {
    expect(() =>
      mandateProposalFields({ request: "r", scope: "*", powers: ["teleport"] }),
    ).toThrow(/unknown mandate power/);
    expect(() => mandateProposalFields({ request: " ", scope: "*", powers: ["accept"] })).toThrow(
      ValidationError,
    );
    expect(() => mandateProposalFields({ request: "r", scope: " ", powers: ["accept"] })).toThrow(
      ValidationError,
    );
    expect(() => mandateProposalFields({ request: "r", scope: "*", powers: [] })).toThrow(
      ValidationError,
    );
  });

  it("covers exactly the seven grantable powers", () => {
    expect(MANDATE_POWERS).toEqual([
      "approve",
      "answer",
      "accept",
      "reject",
      "hold",
      "block",
      "unblock",
    ]);
  });
});

describe("mandatePowerOf", () => {
  it("maps human-seat actions to powers", () => {
    expect(mandatePowerOf("approve_plan")).toBe("approve");
    expect(mandatePowerOf("answer")).toBe("answer");
    expect(mandatePowerOf("accept")).toBe("accept");
    expect(mandatePowerOf("reject")).toBe("reject");
    expect(mandatePowerOf("hold")).toBe("hold");
    expect(mandatePowerOf("dispatch_block")).toBe("block");
    expect(mandatePowerOf("dispatch_unblock")).toBe("unblock");
    expect(mandatePowerOf("drop")).toBeUndefined();
    expect(mandatePowerOf("delete")).toBeUndefined();
  });
});

describe("mandateRefusal", () => {
  it("allows a powered in-scope action on an active mandate", () => {
    expect(mandateRefusal(base, "accept", true, "TE-0001")).toBeNull();
  });

  it("refuses every use of a proposed mandate, naming it", () => {
    const m = { ...base, state: "proposed" as const };
    const r = mandateRefusal(m, "accept", true, "TE-0001");
    expect(r).toContain("M-0001");
    expect(r).toContain("proposed");
  });

  it("refuses paused and ended mandates", () => {
    expect(mandateRefusal({ ...base, state: "paused" }, "accept", true, "TE-0001")).toContain(
      "paused",
    );
    const ended = mandateRefusal(
      { ...base, state: "ended", ended_reason: "budget: max_runs 3 reached" },
      "accept",
      true,
      "TE-0001",
    );
    expect(ended).toContain("M-0001");
    expect(ended).toContain("max_runs");
  });

  it("refuses a power the mandate does not grant, naming the mandate", () => {
    const r = mandateRefusal(base, "reject", true, "TE-0001");
    expect(r).toContain("M-0001");
    expect(r).toContain("reject");
  });

  it("refuses an escalated power even when granted", () => {
    const m = { ...base, escalate: ["accept"] };
    expect(mandateRefusal(m, "accept", true, "TE-0001")).toContain("escalates");
    const all = { ...base, escalate: ["all"] };
    expect(mandateRefusal(all, "approve", true, "TE-0001")).toContain("escalates");
  });

  it("refuses an item outside the scope, naming the mandate", () => {
    const r = mandateRefusal(base, "accept", false, "TE-9999");
    expect(r).toContain("M-0001");
    expect(r).toContain("TE-9999");
    expect(r).toContain("plan:TE-0500");
  });
});

describe("mandateBudgetBreach", () => {
  const now = Date.parse("2026-12-06T12:00:00.000Z");

  it("is null under every cap", () => {
    expect(mandateBudgetBreach({ ...base, runs: 3, cost: 1 }, now)).toBeNull();
  });

  it("trips max_runs", () => {
    const m = { ...base, budget: { max_runs: 3 }, runs: 3 };
    expect(mandateBudgetBreach(m, now)).toContain("max_runs");
  });

  it("trips max_hours from confirmed_at", () => {
    const m = { ...base, budget: { max_hours: 2 } };
    expect(mandateBudgetBreach(m, now)).toContain("max_hours");
    const fresh = { ...m, confirmed_at: "2026-12-06T11:00:00.000Z" };
    expect(mandateBudgetBreach(fresh, now)).toBeNull();
  });

  it("trips max_cost", () => {
    const m = { ...base, budget: { max_cost: 5 }, cost: 5 };
    expect(mandateBudgetBreach(m, now)).toContain("max_cost");
  });

  it("a fixed steward accepts an empty scope, never ends on max_runs or max_hours, and keeps no_progress", () => {
    const parsed = MandateSchema.parse({
      ...base,
      fixed: "light",
      scope: "",
      budget: { max_runs: 1, max_hours: 1 },
      stop: { no_progress: 2 },
      runs: 4,
    });
    expect(parsed.scope).toBe("");
    expect(mandateBudgetBreach(parsed, now)).toBeNull();
    expect(parsed.stop.no_progress).toBe(2);
    expect(() => MandateSchema.parse({ ...base, scope: "" })).toThrow(/non-empty scope/);
  });
});
