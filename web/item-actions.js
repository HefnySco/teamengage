// Pure decisions for the item action bar (web/app.js ItemActions) — kept
// DOM-free like ops-floor.js so vitest can exercise them without a browser.

/**
 * TE-0277 — which dispatch lever ItemActions shows for one item:
 *   "push"   — ready and unclaimed: queue it; a work pick admits it past
 *              the filter and the claim clears the flag
 *   "review" — in_review, never reviewed, no review session running:
 *              queue a one-shot review pick; the spawned session clears it
 *   "unpush" — the flag is set: the same toggle lifts it again
 *   null     — no lever (claimed ready item, already reviewed, or a review
 *              already runs for the item)
 * `reviewRunning` comes from /api/dispatch — its running list carries a
 * {id, mode: "review"} entry for each live review pick.
 */
export const dispatchLever = (it, reviewRunning = false) => {
  const st = it?.meta?.status;
  const pushed = Boolean(it?.meta?.dispatch_push);
  if (st === "ready" && !it?.claim) return pushed ? "unpush" : "push";
  if (st === "in_review") {
    if (pushed) return "unpush";
    if (!it?.meta?.ai_review && !reviewRunning) return "review";
  }
  return null;
};
