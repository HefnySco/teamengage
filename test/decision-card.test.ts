import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/decision-card.js is a plain ES module (no types) — vitest imports it as-is
import { decisionCard, NO_ADVICE } from "../web/decision-card.js";

const here = dirname(fileURLToPath(import.meta.url));

const base = { id: "GL-0001", kind: "review", title: "the title" };

describe("decision-card module", () => {
  it("imports nothing from preact or the DOM", () => {
    const source = readFileSync(join(here, "../web/decision-card.js"), "utf8");
    expect(source).not.toMatch(/from\s+["']preact/);
    expect(source).not.toMatch(/require\(["']preact/);
    for (const dom of ["document", "window", "HTMLElement"]) {
      expect(source).not.toMatch(new RegExp(`\\b${dom}\\b`));
    }
  });
});

describe("the plain line (TE-0363)", () => {
  it("uses the advice first, then Simple, then For-the-human, then the title", () => {
    const advice = { action: "accept", plain: "ship it — all green", reason: "r", risk: "low" };
    expect(decisionCard({ ...base, advice, simple: "s", summary: "h" }).plain).toBe(
      "ship it — all green",
    );
    expect(decisionCard({ ...base, simple: "plain words here", summary: "h" }).plain).toBe(
      "plain words here",
    );
    expect(decisionCard({ ...base, summary: "the human line" }).plain).toBe("the human line");
    expect(decisionCard({ ...base }).plain).toBe("the title");
  });

  it("skips empty sources — an advice with no plain text falls to Simple", () => {
    const advice = { action: "accept", plain: "  ", reason: "r", risk: "low" };
    expect(decisionCard({ ...base, advice, simple: "from simple" }).plain).toBe("from simple");
  });

  it("takes the first non-empty line of a multi-line simple text", () => {
    expect(decisionCard({ ...base, simple: "\n  first line\nsecond line" }).plain).toBe(
      "first line",
    );
  });
});

describe("the recommendation chain (TE-0363)", () => {
  const review = {
    verdict: "issues" as const,
    summary: "a test is missing",
    ask_human: { problem: "coverage gap", recommendation: "send it back" },
  };

  it("advice wins over every review source and names its action", () => {
    const advice = {
      action: "answer",
      plain: "p",
      reason: "a is the slower path",
      risk: "medium" as const,
      option: "a",
    };
    const c = decisionCard({ ...base, kind: "question", advice, review });
    expect(c.source).toBe("advice");
    expect(c.action).toBe("answer");
    expect(c.option).toBe("a");
    expect(c.recommendation).toBe('answer "a"');
    expect(c.reason).toBe("a is the slower path");
    expect(c.risk).toBe("medium");
  });

  it("falls to the review card's ask_human.recommendation next", () => {
    const c = decisionCard({ ...base, review });
    expect(c.source).toBe("review_card");
    expect(c.recommendation).toBe("send it back");
    expect(c.reason).toBe("coverage gap");
    // an issues verdict recommends the send-back route and carries high risk
    expect(c.action).toBe("send_back");
    expect(c.risk).toBe("high");
  });

  it("falls to the bare verdict last — ok recommends accept, low risk", () => {
    const c = decisionCard({ ...base, review: { verdict: "ok" as const } });
    expect(c.source).toBe("review_verdict");
    expect(c.recommendation).toBe("review: ok");
    expect(c.action).toBe("accept");
    expect(c.risk).toBe("low");
  });

  it("needs_human on an ok review lifts the risk to medium", () => {
    const c = decisionCard({ ...base, review: { verdict: "ok" as const, needs_human: true } });
    expect(c.risk).toBe("medium");
    expect(c.action).toBe("accept");
  });

  it("no advice and no review shows 'no advice yet' and no action button", () => {
    const c = decisionCard({ ...base });
    expect(c.source).toBe("none");
    expect(c.recommendation).toBe(NO_ADVICE);
    expect(c.action).toBeUndefined();
    expect(c.risk).toBeUndefined();
    expect(c.reason).toBeUndefined();
  });

  it("an empty ask_human.recommendation falls through to the verdict", () => {
    const c = decisionCard({
      ...base,
      review: { verdict: "issues" as const, ask_human: { problem: "p", recommendation: " " } },
    });
    expect(c.source).toBe("review_verdict");
    expect(c.action).toBe("send_back");
  });
});
