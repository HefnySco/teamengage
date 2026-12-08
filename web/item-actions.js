// Pure decisions for the item action bar (web/app.js ItemActions) — kept
// DOM-free like ops-floor.js so vitest can exercise them without a browser.

/**
 * TE-0278 / TE-0394 — the bar's group order. A pack row's ui hint names the
 * `group` its control joins; the kernel's actions list comes in pack-table
 * order and the sort below is stable, so hints inside one group keep that
 * order. An unknown group falls to the end. `groups` is the pack's ordered
 * action_groups from /api/pack — empty before the fetch lands (everything
 * keeps pack-table order then).
 */
const groupIndex = (h, groups) => {
  const i = groups.indexOf(h.group ?? "");
  return i < 0 ? groups.length : i;
};

/**
 * The controls ItemActions draws for one item: every ui hint on every entry
 * of the kernel's actions list ({a, h} pairs), sorted into group order. A
 * hint the entry refused still arrives only when it was marked `refused` —
 * the bar disables it and shows the kernel's reason.
 * `reviewRunning` comes from /api/dispatch — its running list carries a
 * {id, mode: review} entry per live review pick; a named dispatch_review
 * control hides while one runs for the item (TE-0277's lever rule, now a
 * hint name). The unpush toggle wins over the push lever on a queued item —
 * one control, same toggle as before.
 */
export const actionControls = (actions, reviewRunning = false, groups = []) => {
  const all = (actions ?? []).flatMap((a) => (a.ui ?? []).map((h) => ({ a, h })));
  const unpushed = all.some(({ a }) => a.action === "dispatch_unpush" && a.ok);
  return all
    .filter(
      ({ a, h }) =>
        !(h.name === "dispatch_review" && reviewRunning) && !(unpushed && a.action === "dispatch_push"),
    )
    .sort((x, y) => groupIndex(x.h, groups) - groupIndex(y.h, groups));
};

/**
 * TE-0659 — the controls a list row draws: the same {a, h} pairs the item
 * bar gets, minus every refused entry — a row never shows a disabled
 * control, it simply omits it. Group order is the pack's action_groups.
 */
export const rowUiControls = (actions, groups = []) =>
  actionControls(actions, false, groups).filter(({ a }) => a.ok);
