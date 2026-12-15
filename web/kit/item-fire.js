// TE-0659 — the one fire flow every item-action button shares. The item
// page's bar and the list-row buttons run the same path: the hint's
// confirm dialog, the optional prompt for its body field, the POST to
// /api/items/<id>/<action>, then the caller's reload. Kept in the kit so
// pack screens' rows fire exactly what the item page fires.
import { approveAppDialog, confirmDialog, promptDialog, toast } from "../dialogs.js";
import { pickLang } from "../i18n.js";
import { itemStore } from "../store.js";
import { api, post } from "./net.js";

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
  // TE-0765: an app-link-refused approve opens the fix dialog first — the
  // pick posts as `app`, the cross-cutting choice as `cross_cutting`
  if (a.appFix) {
    const fix = await approveAppDialog(`${a.action} ${id}?`, {
      nearest: a.appFix.nearest,
      apps: await appChoices(),
    });
    if (fix === null) return;
    Object.assign(body, fix);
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

/**
 * TE-0765 — the App choices the approve-fix dialog offers: every `app` node
 * the index lists, valued by the spelling a Touches prefix resolves (repo,
 * else id). `keys` carries every name the App answers to so the refusal's
 * nearest suggestion preselects its row. A failed fetch offers none — the
 * dialog still works through the cross-cutting choice.
 */
const appChoices = async () => {
  try {
    const rows = await api("/api/items?type=app");
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: r.id,
      name: r.repo || r.id,
      title: r.title || r.id,
      keys: [r.id, r.repo, ...(r.aliases ?? [])].filter(Boolean),
    }));
  } catch {
    return [];
  }
};
