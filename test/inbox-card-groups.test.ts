import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/decision-card.js is a plain ES module (no types) — vitest imports it as-is
import { cardApplyBody, cardGroupLabel, cardGroups } from "../web/decision-card.js";

const here = dirname(fileURLToPath(import.meta.url));

const card = (id: string, action?: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: "review",
  decision: "accept the submitted work?",
  plain: `plain ${id}`,
  recommendation: action ?? "no advice yet",
  source: action ? "advice" : "none",
  ...(action ? { action } : {}),
  ...extra,
});

describe("cardGroups (TE-0781)", () => {
  it("groups by advised action in the advise order, then a no-advice group", () => {
    const groups = cardGroups([
      card("A-1", "unflag_drop"),
      card("A-2"),
      card("A-3", "approve_plan"),
      card("A-4", "accept"),
      card("A-5", "answer", { option: "yes" }),
      card("A-6", "drop"),
      card("A-7", "hold"),
      card("A-8"),
    ]);
    expect(groups.map((g) => g.action)).toEqual([
      "accept",
      "approve_plan",
      "drop",
      "answer",
      "unflag_drop",
      "hold",
      null,
    ]);
    expect(groups.map((g) => g.label)).toEqual([
      "accept",
      "approve",
      "drop",
      "answer",
      "keep",
      "hold",
      "no advice",
    ]);
    // cards keep their input order inside a group
    expect(groups[0].cards.map((c) => c.id)).toEqual(["A-4"]);
    expect(groups[5].cards.map((c) => c.id)).toEqual(["A-7"]);
    expect(groups[6].cards.map((c) => c.id)).toEqual(["A-2", "A-8"]);
  });

  it("returns no groups for an empty inbox and no no-advice group when all cards advise", () => {
    expect(cardGroups([])).toEqual([]);
    expect(cardGroups(undefined)).toEqual([]);
    const groups = cardGroups([card("A-1", "accept"), card("A-2", "accept")]);
    expect(groups).toHaveLength(1);
    expect(groups[0].action).toBe("accept");
    expect(groups[0].cards).toHaveLength(2);
  });

  it("labels the review-verdict actions in plain words", () => {
    expect(cardGroupLabel("send_back")).toBe("send back");
    expect(cardGroupLabel("change_answer")).toBe("answer");
    expect(cardGroupLabel("to_draft")).toBe("to draft");
  });
});

describe("cardApplyBody (TE-0781)", () => {
  it("answer posts the advised option as the answer text", () => {
    expect(cardApplyBody(card("A-1", "answer", { option: "b" }))).toEqual({ text: "b" });
    expect(cardApplyBody(card("A-1", "answer"))).toEqual({ text: "" });
  });

  it("every other action posts the card's reason when it has one", () => {
    expect(cardApplyBody(card("A-1", "drop", { reason: "stale" }))).toEqual({ reason: "stale" });
    expect(cardApplyBody(card("A-1", "accept"))).toBeUndefined();
    expect(cardApplyBody(card("A-1"))).toBeUndefined();
  });
});

describe("the inbox wiring (TE-0781)", () => {
  const app = readFileSync(join(here, "../web/app.js"), "utf8");

  it("groups the decide cards through cardGroups and keeps single-card actions", () => {
    expect(app).toContain("cardGroups(decideEntries.map((e) => e.card).filter(Boolean))");
    expect(app).toContain("cardApplyBody(card)");
    // the no-advice group carries no bulk descriptor
    expect(app).toContain('bulk: g.action === null ? null : { action: g.action, entries: g.entries }');
  });

  it("the group apply posts one human action per ticked item and lists refusals", () => {
    expect(app).toContain("post(`/api/items/${e.id}/${g.bulk.action}`");
    expect(app).toContain("refused.push({ id: e.id, reason:");
    expect(app).toContain("bulkResult.refused.map((r) => `${r.id} (${r.reason})`)");
  });
});
