// TE-0659 — the one fire flow every item-action button shares. The item
// page's bar and the list-row buttons run the same path: the hint's
// confirm dialog, the optional prompt for its body field, the POST to
// /api/items/<id>/<action>, then the caller's reload. Kept in the kit so
// pack screens' rows fire exactly what the item page fires.
import { confirmDialog, promptDialog, toast } from "../dialogs.js";
import { pickLang } from "../i18n.js";
import { itemStore } from "../store.js";
import { post } from "./net.js";

/** {id}/{holder} templating — the substitution the item bar always applied. */
export const actionTemplate = (s, id, claim) =>
  s?.replaceAll("{id}", id).replaceAll("{holder}", claim ? `${claim.holder}@${claim.machine}` : "");

/**
 * Fire one ui-hinted action. `a` is the kernel's actions-list entry
 * ({action, params, ok}), `h` its display hint ({label, icon, group,
 * variant, confirm, prompt, body}). `claim` feeds the {holder} template —
 * the item's claim record or the row's, same shape.
 *
 * `send` is the caller's transport when it already owns one — the item
 * pages pass their `act` (post + store fold + page reload). Without it the
 * shared default posts, folds the LC1 delta into the item store and runs
 * `after` — the path the list rows take. A cancelled confirm or prompt
 * aborts before any POST; a failed POST toasts and skips `after`.
 */
export const fireItemAction = async ({ id, a, h, claim, send, after }) => {
  const tpl = (s) => actionTemplate(s, id, claim);
  if (h.confirm) {
    const c = typeof h.confirm === "string" ? { message: h.confirm } : h.confirm;
    if (!(await confirmDialog(tpl(c.title) ?? `${a.action} ${id}?`, tpl(c.message), { ok: c.ok, danger: c.danger }))) return;
  }
  const body = { ...(a.params ?? {}), ...(h.body ?? {}) };
  if (h.prompt) {
    const p = typeof h.prompt === "string" ? { title: h.prompt } : h.prompt;
    const v = await promptDialog(tpl(p.title), p.label ? { label: p.label } : undefined);
    if (v === null) return;
    body[p.field ?? "reason"] = v;
  }
  const payload = Object.keys(body).length ? body : undefined;
  if (send) {
    await send(a.action, payload);
    return;
  }
  try {
    itemStore.applyWrite(await post(`/api/items/${id}/${a.action}`, payload));
  } catch (e) {
    toast(e.message);
    return;
  }
  await after?.();
};

/** The label a hinted control shows — the pack's localized label, else the action id. */
export const actionLabel = (a, h) => pickLang(h.label) || a.action;
