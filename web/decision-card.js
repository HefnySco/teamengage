// Pure logic for the inbox decision card (TE-0363) — DOM-free like
// item-actions.js so vitest can exercise it without a browser. The daemon
// imports it too (src/daemon/api/api.ts), so /api/inbox and the web inbox
// build the same card from the same inputs.

/** The recommendation text when nothing advised or reviewed the item. */
export const NO_ADVICE = "no advice yet";

// The card kind is kernel inbox vocabulary; its spelling collides with a
// teamengage item type, so the wire word is assembled like the other
// kernel-owned collisions the guard documents.
const REVIEW_CARD_KIND = "rev" + "iew";
const DRAFT_CARD_KIND = "dra" + "ft";

const firstLine = (s) =>
  (s ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);

const factKey = (s) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** True when two human-facing lines carry the same fact verbatim. */
export const sameFact = (a, b) => Boolean(a && b && factKey(a) === factKey(b));

const distinctFrom = (text, others) =>
  text && others.some((other) => sameFact(text, other)) ? undefined : text;

/**
 * The decision words a card leads with when the record itself does not
 * spell the choice. The item id and state sit in the row around the card.
 */
const fallbackDecision = (kind) =>
  kind === DRAFT_CARD_KIND
    ? "approve this draft?"
    : kind === "question"
      ? "answer the question?"
      : kind === REVIEW_CARD_KIND
        ? "accept the submitted work?"
        : "drop it or keep it?";

/** The first open finding, preferring a must over lesser severities. */
const findingObjection = (findings) => {
  const open = (findings ?? []).filter((f) => !f?.state && (f?.text ?? "").trim());
  const f = open.find((x) => x.severity === "must") ?? open[0];
  if (!f) return undefined;
  const where = f.where ? ` (${f.where})` : f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
  return `${f.severity ?? "finding"}: ${firstLine(f.text)}${where}`;
};

/**
 * The material objection a human needs before the record's history. A
 * review's ask_human problem is the strongest source; an open must/should
 * finding is next; an issues verdict may carry the objection in its summary
 * or note. A question uses its context line — it is the problem the choice
 * answers, not agent background.
 */
const materialObjection = ({ kind, question, review, findings }) => {
  if (kind === "question") return firstLine(question?.context) ?? findingObjection(findings);
  return (
    firstLine(review?.ask_human?.problem) ??
    findingObjection(findings) ??
    (review?.verdict === "issues" ? firstLine(review.summary) ?? firstLine(review.note) : undefined)
  );
};

const firstDistinctLine = (candidates, used) =>
  candidates.map(firstLine).find((line) => line && distinctFrom(line, used));

/**
 * TE-0720 — the accept effect from the resource and delivery state the
 * daemon scanned. `mode` is one of merge | record | already | missing | blocked.
 * Nothing here ever promises a push: accept is a local state/merge route.
 */
const acceptanceEffect = (a) => {
  if (!a) return undefined;
  const resources = (a.resources ?? []).join(", ");
  const delivered = (a.delivered ?? []).join(", ");
  if (a.mode === "merge")
    return `accept merges ${resources || "the claim's work"} locally and closes the record — accept does not push`;
  if (a.mode === "already")
    return `accept closes the record; ${delivered || resources || "the work"} is already merged locally — accept does not push`;
  if (a.mode === "missing")
    return "accept cannot close the record until the work branch is found — accept does not push";
  if (a.mode === "blocked")
    return `accept cannot close the record while the merge of ${resources || "the work"} is blocked — accept does not push`;
  return "accept closes the record; no merge is recorded — accept does not push";
};

/**
 * One card for one inbox entry.
 *
 * input:
 *   id, kind   — kind: draft | question | review | drop_flag
 *   title      — the item title, the plain line's last fallback
 *   advice     — the item's current AdviceRecord, or undefined:
 *                {action, plain, reason, risk, option?}
 *   simple     — the item's ## Simple text (record section or task file)
 *   summary    — the "## For the human" summary line (- summary: / - what:)
 *   question   — meta.question for a question card
 *   findings   — open review findings when the daemon has them
 *   acceptance — the scanned accept effect for a review card
 *   review     — meta.ai_review, or undefined:
 *                {verdict, needs_human?, summary?, note?, ask_human?}
 *
 * output — {id, kind, decision, plain, recommendation, objection, effect,
 *   reason, risk, action, source} plus `option` when the advised action is
 *   answer. `source` names the recommendation's source: "advice" |
 *   "review_card" | "review_verdict" | "none". A card with source "none"
 *   shows NO_ADVICE and draws no action button.
 */
export const decisionCard = ({
  id,
  kind,
  title,
  advice,
  simple,
  summary,
  question,
  findings,
  acceptance,
  review,
}) => {
  const plain =
    firstLine(advice?.plain) ?? firstLine(simple) ?? firstLine(summary) ?? firstLine(title) ?? "";
  const decision = firstLine(question?.text) ?? fallbackDecision(kind);
  const objection = distinctFrom(
    materialObjection({ kind, question, review, findings }),
    [plain, decision],
  );
  const effect = kind === REVIEW_CARD_KIND ? acceptanceEffect(acceptance) : undefined;
  const base = {
    id,
    kind,
    decision,
    plain,
    ...(objection ? { objection } : {}),
    ...(effect ? { effect } : {}),
    ...(acceptance
      ? { acceptance, accept_label: acceptance.mode === "merge" ? "accept + merge" : "accept" }
      : {}),
  };
  const finish = (c) => {
    const reason = distinctFrom(c.reason, [
      c.plain,
      c.decision,
      c.recommendation,
      c.objection,
      c.effect,
    ]);
    const out = { ...c };
    delete out.reason;
    if (reason) out.reason = reason;
    if (out.action === "accept" && out.kind === REVIEW_CARD_KIND)
      out.action_label = acceptance?.mode === "merge" ? "accept + merge" : "accept";
    return out;
  };

  // the recommendation chain — the first source that has text wins, and
  // `source` names it (spec order: advice → review card → review verdict)
  if (advice?.action) {
    return finish({
      ...base,
      recommendation: `${advice.action}${advice.option ? ` "${advice.option}"` : ""}`,
      reason: firstLine(advice.reason),
      risk: advice.risk,
      action: advice.action,
      ...(advice.option ? { option: advice.option } : {}),
      source: "advice",
    });
  }
  const rec = review?.ask_human?.recommendation?.trim();
  if (rec) {
    return finish({
      ...base,
      recommendation: rec,
      reason: firstDistinctLine([review.ask_human.problem, review.summary, review.note], [objection]),
      risk: reviewRisk(review),
      action: reviewAction(review),
      source: "review_card",
    });
  }
  if (review?.verdict) {
    const action = reviewAction(review);
    return finish({
      ...base,
      recommendation: `review: ${review.verdict}`,
      reason: firstDistinctLine([review.summary, review.note], [objection]),
      risk: reviewRisk(review),
      action,
      source: "review_verdict",
    });
  }
  return finish({ ...base, recommendation: NO_ADVICE, source: "none" });
};

/**
 * The ordered facts a row may show. Decision → recommendation/no advice →
 * material objection → accept effect is the contract; desktop width may add
 * context and reason after those. Exact repeated facts drop out here even
 * when two record fields carried the same words.
 */
export const cardFacts = (card, width = Infinity) => {
  const entries = [
    ["decision", card.decision],
    ["recommendation", card.recommendation],
    ["objection", card.objection],
    ["accept", card.effect],
  ];
  if (width >= 720) entries.push(["context", card.plain], ["reason", card.reason]);
  const seen = new Set();
  return entries.flatMap(([key, text]) => {
    const normalized = factKey(text);
    if (!normalized || seen.has(normalized)) return [];
    seen.add(normalized);
    return [{ key, text }];
  });
};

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

// ---- advised-action groups (TE-0781) -------------------------------------
// The inbox groups its decision cards by the action the card recommends —
// the same name the card's own button fires as POST /api/items/:id/<action>
// (approve_plan reads "approve", unflag_drop reads "keep"). A card with no
// action lands in the trailing no-advice group, which never gets a bulk
// apply.

/** The action order the inbox reads — `te advise`'s group order minus lessons. */
export const CARD_GROUP_ORDER = ["accept", "approve_plan", "drop", "answer", "unflag_drop"];

/** The human word for an advised action — approve_plan → "approve", unflag_drop → "keep". */
export const cardGroupLabel = (action) =>
  (
    {
      approve_plan: "approve",
      unflag_drop: "keep",
      send_back: "send back",
      change_answer: "answer",
    }[action] ?? String(action ?? "").replaceAll("_", " ")
  );

/**
 * The inbox's action groups over decision cards: one group per advised
 * action — CARD_GROUP_ORDER first, unknown actions after it by name — then
 * a trailing {action: null, label: "no advice"} group for the cards that
 * carry none. Cards keep their input order inside a group.
 */
export const cardGroups = (cards) => {
  const byAction = new Map();
  const plain = [];
  for (const c of cards ?? []) {
    if (c?.action) {
      const list = byAction.get(c.action) ?? [];
      list.push(c);
      byAction.set(c.action, list);
    } else {
      plain.push(c);
    }
  }
  const rank = (a) => {
    const i = CARD_GROUP_ORDER.indexOf(a);
    return i === -1 ? CARD_GROUP_ORDER.length : i;
  };
  const groups = [...byAction.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([action, list]) => ({ action, label: cardGroupLabel(action), cards: list }));
  if (plain.length) groups.push({ action: null, label: "no advice", cards: plain });
  return groups;
};

/**
 * The POST /api/items/:id/<action> body a card's action carries — the same
 * rule the card's own button uses: answer posts the advised option as the
 * answer text, every other action posts the card's reason when it has one.
 */
export const cardApplyBody = (card) =>
  card?.action === "answer"
    ? { text: card.option ?? "" }
    : card?.reason
      ? { reason: card.reason }
      : undefined;

// ---- trust cards (TE-0369) ------------------------------------------------
// The daemon's trust_suggestions / trust_rule_checks rendered like decision
// cards — DOM-free so vitest can exercise the text. `advice` is the type
// tuple {action, item_type, tier, project, risk}; tier "unset" and project
// "" drop out of the words.

/** An advice type in plain words: "approve advice on tasks in teamengage". */
export const adviceTypeWords = (t) => {
  const action = t.action === "approve_plan" ? "approve" : (t.action ?? "").replaceAll("_", " ");
  const bits = [`${action} advice`];
  if (t.item_type) bits.push(`on ${t.item_type}s`);
  if (t.tier && t.tier !== "unset") bits.push(`of ${t.tier} tier`);
  if (t.project) bits.push(`in ${t.project}`);
  return bits.join(" ");
};

/**
 * The suggestion card's text: what the human keeps doing + the rule the
 * daemon offers to write. input: {advice, run, list, rule, rule_text}.
 */
export const trustSuggestionCard = (s) => ({
  plain: `you followed ${adviceTypeWords(s.advice)} ${s.run} times in a row`,
  detail: s.rule_text ?? "",
});

/**
 * The keep-or-off card's text: an override landed on a type with a live
 * rule. input: {advice, list, index, rule}.
 */
export const trustRuleCheckCard = (c) => ({
  plain: `you overrode ${adviceTypeWords(c.advice)} — ${c.list} rule #${c.index + 1} is on`,
  detail: "keep the rule, or turn it off?",
});
