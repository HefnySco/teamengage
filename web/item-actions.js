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
 * TE-0765 — the app_linked refusal approve_plan answers on a draft with no
 * App: 'cannot approve_plan: <id> has no App — …; nearest App: <id>; approve
 * with --app <id> or mark it cross-cutting'. The reason names the nearest
 * App; the bar re-enables the control and marks it `appFix` so the shared
 * fire flow (web/kit/item-fire.js) opens the fix dialog — App picker +
 * cross-cutting choice — instead of posting a call that refuses again.
 */
const APP_LINK_REASON = /has no App[\s\S]*?nearest App: ([^\s;,]+)/;

export const appLinkFix = (a) => {
  if (a?.action !== "approve_plan" || a.ok) return undefined;
  const m = APP_LINK_REASON.exec(a.reason ?? "");
  return m ? { nearest: m[1] } : undefined;
};

/**
 * The controls ItemActions draws for one item: every ui hint on every entry
 * of the kernel's actions list ({a, h} pairs), sorted into group order. A
 * hint the entry refused still arrives only when it was marked `refused` —
 * the bar disables it and shows the kernel's reason. The one exception is
 * the app-link approve refusal (TE-0765): it draws enabled with `appFix`
 * set — the click opens the Touches fix dialog, never a bare approve.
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
    .map(({ a, h }) => {
      const fix = appLinkFix(a);
      return fix ? { a: { ...a, ok: true, appFix: fix }, h } : { a, h };
    })
    .filter(
      ({ a, h }) =>
        !(h.name === "dispatch_review" && reviewRunning) && !(unpushed && a.action === "dispatch_push"),
    )
    .sort((x, y) => groupIndex(x.h, groups) - groupIndex(y.h, groups));
};

const FILTER_WORDS = /[\s,]+/;

export const filterIdMatch = (token, id) =>
  Boolean(id) &&
  !token.startsWith("-") &&
  !token.startsWith("#") &&
  !/^(plan|in):/i.test(token) &&
  token.split(":")[0].toUpperCase() === id.toUpperCase();

const planOpener = (token) => {
  const body = token.startsWith("-") ? token.slice(1).toLowerCase() : token.toLowerCase();
  return body === "plan" || body === "plan:" || body === "in:";
};

const filterWords = (raw) => {
  const words = (raw ?? "").split(FILTER_WORDS).filter(Boolean);
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (planOpener(word)) {
      out.push({ text: word, scoped: true });
      if (i + 1 < words.length) out.push({ text: words[++i], scoped: true });
    } else {
      out.push({ text: word, scoped: /^(?:-)?(?:plan|in):/i.test(word) });
    }
  }
  return out;
};

export const filterHasId = (raw, id) =>
  filterWords(raw).some(({ text, scoped }) => !scoped && filterIdMatch(text, id));

export const filterWithoutId = (raw, id) =>
  filterWords(raw)
    .filter(({ text, scoped }) => scoped || !filterIdMatch(text, id))
    .map(({ text }) => text)
    .join(", ");

export const filterWithId = (raw, id) => {
  if (filterHasId(raw, id)) return raw ?? "";
  return [(raw ?? "").replace(/[\s,]+$/, ""), id].filter(Boolean).join(", ");
};

export const batchMemberOf = (batch, id) =>
  (batch?.members ?? []).find((member) => member?.id?.toUpperCase() === id?.toUpperCase());

export const sendTeamModel = ({ id, dispatchPush, filter, batch, terminal = false, canSend = true, onceBlocked = false }) => {
  const pushed = Boolean(dispatchPush);
  const scoped = filterHasId(filter, id);
  const member = batchMemberOf(batch, id);
  const batchId = member ? batch?.id : undefined;
  const base = { pushed, scoped, member, batchId };
  const state = pushed
    ? { ...base, kind: "once", text: "queued once", undo: { kind: "once", action: "unpush" } }
    : member
      ? {
          ...base,
          kind: "batch",
          text: `in batch ${batchId}`,
          undo: { kind: "batch", action: "remove_batch", batch: batchId },
        }
      : scoped
        ? {
            ...base,
            kind: "scope",
            text: "in scope",
            cleanup: terminal,
            undo: { kind: "scope", action: "remove_scope" },
          }
        : { ...base, kind: "none", text: "", undo: null };
  const choice = (kind, active, missing, blocked = false) => ({
    kind,
    active,
    disabled: !canSend || terminal || active || missing === true || blocked,
    reason: active ? "current" : terminal ? "terminal" : !canSend || blocked ? "unavailable" : missing === true ? "missing" : "",
  });
  return {
    state,
    choices: [
      choice("once", pushed, false, onceBlocked),
      choice("scope", scoped),
      choice("batch", Boolean(member), !batch),
    ],
    canSend,
    terminal,
  };
};

export const sendTeamUndo = (state) => state?.undo ?? null;

export const sendTeamVisible = (model, canSend = model?.canSend) =>
  Boolean(canSend || (model?.state?.kind ?? "none") !== "none");

/**
 * TE-0659 — the controls a list row draws: the same {a, h} pairs the item
 * bar gets, minus every refused entry — a row never shows a disabled
 * control, it simply omits it. Group order is the pack's action_groups.
 */
export const rowUiControls = (actions, groups = []) =>
  actionControls(actions, false, groups).filter(({ a }) => a.ok);
