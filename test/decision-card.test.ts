import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/decision-card.js is a plain ES module (no types) — vitest imports it as-is
import {
  cardFacts,
  decisionCard,
  NO_ADVICE,
  trustSuggestionCard,
  trustRuleCheckCard,
} from "../web/decision-card.js";
import { setLang, tfk, tk } from "../web/i18n.js";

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
    expect(c.objection).toBe("coverage gap");
    expect(c.reason).toBe("a test is missing");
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


describe("the next human decision (TE-0720)", () => {
  it("a question fixture leads with the real choice, then advice and the material problem", () => {
    const c = decisionCard({
      id: "BY-0042",
      kind: "question",
      title: "Pour the keel",
      simple: "The keel pour waits for your choice.",
      question: {
        text: "Pour the keel in one pour or two?",
        context: "Two pours cost one extra day but halve the scrap risk.",
      },
      advice: {
        action: "answer",
        option: "two pours",
        reason: "The small crane cannot lift a one-piece keel.",
        risk: "medium",
      },
    });

    expect(c.decision).toBe("Pour the keel in one pour or two?");
    expect(c.recommendation).toBe('answer "two pours"');
    expect(c.objection).toBe("Two pours cost one extra day but halve the scrap risk.");
    expect(cardFacts(c, 390).map((f) => f.key)).toEqual(["decision", "recommendation", "objection"]);
    expect(cardFacts(c, 1440).map((f) => f.key)).toEqual([
      "decision",
      "recommendation",
      "objection",
      "context",
      "reason",
    ]);
  });

  it("a question with no advisor still shows the no-advice fact in the same slot", () => {
    const c = decisionCard({
      id: "BY-0043",
      kind: "question",
      title: "Order the resin",
      question: {
        text: "Order fast resin or slow resin?",
        context: "Fast resin costs more but keeps the mould free.",
      },
    });
    expect(c.recommendation).toBe(NO_ADVICE);
    expect(cardFacts(c, 390).map((f) => f.key)).toEqual(["decision", "recommendation", "objection"]);
  });

  it("a mergeable review fixture shows the objection before history and labels accept as a local merge", () => {
    const c = decisionCard({
      id: "BY-0044",
      kind: "review",
      title: "Fit the latch guide",
      summary: "The latch guide is fitted.",
      review: {
        verdict: "issues",
        summary: "The latch test is missing.",
        ask_human: {
          problem: "No test proves that the latch stays shut in a seaway.",
          recommendation: "send it back",
        },
      },
      acceptance: { mode: "merge", resources: ["boatyard"], delivered: [] },
    });

    expect(c.objection).toBe("No test proves that the latch stays shut in a seaway.");
    expect(c.reason).toBe("The latch test is missing.");
    expect(c.effect).toContain("accept merges boatyard locally");
    expect(c.effect).toContain("accept does not push");
    expect(c.accept_label).toBe("accept + merge");
    expect(cardFacts(c, 390).map((f) => f.key)).toEqual([
      "decision",
      "recommendation",
      "objection",
      "accept",
    ]);
  });

  it("a record with no merge has a different accept effect and never promises a push", () => {
    const mergeable = decisionCard({
      ...base,
      review: { verdict: "ok" as const },
      acceptance: { mode: "merge", resources: ["boatyard"], delivered: [] },
    });
    const recordOnly = decisionCard({
      ...base,
      review: { verdict: "ok" as const },
      acceptance: { mode: "record", resources: [], delivered: [] },
    });

    expect(mergeable.action_label).toBe("accept + merge");
    expect(recordOnly.action_label).toBe("accept");
    expect(recordOnly.effect).toContain("no merge is recorded");
    for (const effect of [mergeable.effect, recordOnly.effect]) {
      expect(effect).toContain("accept does not push");
      expect(effect).not.toMatch(/will push|push(es)? it|push to/i);
    }
  });

  it("delivery state distinguishes an already-merged submission from missing work", () => {
    const already = decisionCard({
      ...base,
      review: { verdict: "ok" as const },
      acceptance: { mode: "already", resources: [], delivered: ["boatyard"] },
    });
    const missing = decisionCard({
      ...base,
      review: { verdict: "ok" as const },
      acceptance: { mode: "missing", resources: [], delivered: [], scanned: ["boatyard"] },
    });
    expect(already.effect).toContain("is already merged locally");
    expect(missing.effect).toContain("until the work branch is found");
    expect(already.action_label).toBe("accept");
    expect(missing.action_label).toBe("accept");
    const blocked = decisionCard({
      ...base,
      review: { verdict: "ok" as const },
      acceptance: { mode: "blocked", resources: ["boatyard"], delivered: [] },
    });
    expect(blocked.effect).toContain("while the merge of boatyard is blocked");
    expect(blocked.action_label).toBe("accept");
  });

  it("exact repeated record text appears once in the ordered facts", () => {
    const c = decisionCard({
      ...base,
      simple: "A latch test is missing.",
      review: {
        verdict: "issues" as const,
        summary: "A latch test is missing.",
      },
    });
    const texts = cardFacts(c, 1440).map((f) => f.text.replace(/\s+/g, " ").toLowerCase());
    expect(new Set(texts).size).toBe(texts.length);
    expect(c.reason).toBeUndefined();
  });

  it("phone and desktop examples keep the same facts in English and Arabic", () => {
    const c = decisionCard({
      id: "BY-0045",
      kind: "question",
      title: "Choose the sail cloth",
      question: { text: "Use the light cloth or the storm cloth?", context: "The storm cloth costs one more week." },
    });
    expect(cardFacts(c, 390).map((f) => f.key)).toEqual(["decision", "recommendation", "objection"]);
    expect(cardFacts(c, 1440).at(-1)?.key).toBe("context");

    try {
      setLang("en");
      expect(tk("decision")).toBe("decision");
      expect(tk("advice")).toBe("advice");
      expect(tfk("acceptEffectRecord")).toContain("accept does not push");
      setLang("ar");
      expect(tk("decision")).toBe("قرار");
      expect(tk("advice")).toBe("النصيحة");
      expect(tfk("acceptEffectRecord")).toContain("القبول لا يدفع");
    } finally {
      setLang("en");
    }
  });

  it("the web row uses cardFacts and the question detail does not repeat the question markdown", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toContain("cardFacts(shownCard, width)");
    expect(app).toContain("acceptEffectText(card.acceptance)");
    const questionBlock = app.slice(app.indexOf('key: "questions"'), app.indexOf('key: "peer_questions"'));
    expect(questionBlock).not.toContain("markdownToHtml(x.question?.text");
  });
});

describe("trust cards (TE-0369)", () => {
  const accept = { action: "accept", item_type: "task", tier: "unset", project: "", risk: "low" };

  it("the suggestion names the advice type and the run in plain words", () => {
    const c = trustSuggestionCard({
      advice: accept,
      run: 10,
      list: "auto_accept_rules",
      rule_text: "auto_accept_rules — any tier, any project, after 30m, only when verified",
    });
    expect(c.plain).toBe("you followed accept advice on tasks 10 times in a row");
    expect(c.detail).toContain("auto_accept_rules");
  });

  it("approve_plan reads 'approve'; tier and project join the words when set", () => {
    const c = trustSuggestionCard({
      advice: { ...accept, action: "approve_plan", tier: "light", project: "webclient" },
      run: 3,
    });
    expect(c.plain).toBe(
      "you followed approve advice on tasks of light tier in webclient 3 times in a row",
    );
  });

  it("the keep-or-off card names the live rule by its index", () => {
    const c = trustRuleCheckCard({ advice: accept, list: "auto_accept_rules", index: 0 });
    expect(c.plain).toBe("you overrode accept advice on tasks — auto_accept_rules rule #1 is on");
    expect(c.detail).toContain("turn it off");
  });
});
