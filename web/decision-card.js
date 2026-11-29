// Pure logic for the inbox decision card (TE-0363) — DOM-free like
// item-actions.js so vitest can exercise it without a browser. The daemon
// imports it too (src/daemon/api/api.ts), so /api/inbox and the web inbox
// build the same card from the same inputs.

/** The recommendation text when nothing advised or reviewed the item. */
export const NO_ADVICE = "no advice yet";

const firstLine = (s) =>
  (s ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);

/**
 * The risk a review carries when it becomes the recommendation source: a
 * flagged review is a high-risk accept, a needs_human flag means the
 * reviewer wants the human's own judgement, a clean ok is low.
 */
const reviewRisk = (r) => (r.verdict === "issues" ? "high" : r.needs_human ? "medium" : "low");

/**
 * The human route a review verdict recommends: ok → accept the work;
 * issues → send it back to the coder (the human's own review route).
 */
const reviewAction = (r) => (r.verdict === "ok" ? "accept" : "send_back");

/**
 * One card for one inbox entry.
 *
 * input:
 *   id, kind   — kind: "draft" | "question" | "review" | "drop_flag"
 *   title      — the item title, the plain line's last fallback
 *   advice     — the item's current AdviceRecord, or undefined:
 *                {action, plain, reason, risk, option?}
 *   simple     — the item's ## Simple text (record section or task file)
 *   summary    — the "## For the human" summary line (- summary: / - what:)
 *   review     — meta.ai_review, or undefined:
 *                {verdict, needs_human?, summary?, note?, ask_human?}
 *
 * output — {id, kind, plain, recommendation, reason, risk, action, source}
 *   plus `option` when the advised action is answer (the button posts it
 *   as the answer text). `source` names the recommendation's source:
 *   "advice" | "review_card" | "review_verdict" | "none". A card with
 *   source "none" shows NO_ADVICE and draws no action button.
 */
export const decisionCard = ({ id, kind, title, advice, simple, summary, review }) => {
  const plain =
    firstLine(advice?.plain) ?? firstLine(simple) ?? firstLine(summary) ?? firstLine(title) ?? "";

  // the recommendation chain — the first source that has text wins, and
  // `source` names it (spec order: advice → review card → review verdict)
  if (advice?.action) {
    return {
      id,
      kind,
      plain,
      recommendation: `${advice.action}${advice.option ? ` "${advice.option}"` : ""}`,
      reason: firstLine(advice.reason),
      risk: advice.risk,
      action: advice.action,
      ...(advice.option ? { option: advice.option } : {}),
      source: "advice",
    };
  }
  const rec = review?.ask_human?.recommendation?.trim();
  if (rec) {
    return {
      id,
      kind,
      plain,
      recommendation: rec,
      reason: firstLine(review.ask_human.problem) ?? firstLine(review.summary) ?? firstLine(review.note),
      risk: reviewRisk(review),
      action: reviewAction(review),
      source: "review_card",
    };
  }
  if (review?.verdict) {
    return {
      id,
      kind,
      plain,
      recommendation: `review: ${review.verdict}`,
      reason: firstLine(review.summary) ?? firstLine(review.note),
      risk: reviewRisk(review),
      action: reviewAction(review),
      source: "review_verdict",
    };
  }
  return { id, kind, plain, recommendation: NO_ADVICE, source: "none" };
};
