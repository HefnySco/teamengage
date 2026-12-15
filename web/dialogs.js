import { h } from "preact";
import { useState, useEffect, useRef } from "preact/hooks";
import htm from "htm";
import { localizedHtml } from "./i18n.js";

const html = localizedHtml(htm.bind(h));

/**
 * In-app replacements for window.confirm / window.prompt / window.alert —
 * Bootstrap-modal dialogs that resolve promises, plus non-blocking toasts
 * for errors. Mount <DialogHost/> once at the app root.
 *
 *   if (await confirmDialog("archive 3 items?", "they move to archive")) …   // → boolean
 *   const reason = await promptDialog("drop reason");                        // → string | null (cancel)
 *   toast(e.message);                                                        // error, top-right
 *   toast("saved", "success");
 */

let emitChange = () => {};
let dialog = null; // { kind: "confirm" | "prompt" | "approve_fix", title, body, label, value, placeholder, ok, danger, resolve }
let toasts = [];   // { seq, text, kind }
let toastSeq = 0;

/** The cross-cutting choice's value inside an approve_fix dialog — never a real App name. */
const APPROVE_FIX_CROSS = "__cross_cutting__";

/** confirm dialog — resolves true on the ok button, false on cancel/dismiss. */
export const confirmDialog = (title, body, opts = {}) =>
  new Promise((resolve) => {
    dialog = { kind: "confirm", title, body, ok: opts.ok ?? "ok", danger: !!opts.danger, resolve };
    emitChange();
  });

/** prompt dialog — resolves the entered text, or null on cancel (window.prompt's contract). */
export const promptDialog = (title, opts = {}) =>
  new Promise((resolve) => {
    dialog = {
      kind: "prompt",
      title,
      label: opts.label,
      value: opts.value ?? "",
      placeholder: opts.placeholder ?? "",
      ok: opts.ok ?? "ok",
      danger: !!opts.danger,
      resolve,
    };
    emitChange();
  });

/**
 * TE-0765 — the approve-step App fix: a refused approve (the item names no
 * App) opens this instead of a dead button. `apps` is [{id, name, title,
 * keys}] — `name` is the Touches-resolvable spelling (repo, else id) the
 * POST sends as `app`; `nearest` (the refusal's suggestion, an App node id)
 * preselects its row. Resolves {app: name} or {cross_cutting: reason}, or
 * null on cancel — an empty cross-cutting reason keeps the dialog open.
 */
export const approveAppDialog = (title, opts = {}) =>
  new Promise((resolve) => {
    const apps = opts.apps ?? [];
    const nearest = String(opts.nearest ?? "").toLowerCase();
    const pre = apps.find((x) =>
      (x.keys ?? [x.name, x.id]).some((k) => String(k).toLowerCase() === nearest),
    );
    dialog = {
      kind: "approve_fix",
      title,
      apps,
      sel: pre?.name ?? apps[0]?.name ?? APPROVE_FIX_CROSS,
      reason: "",
      ok: "approve",
      resolve,
    };
    emitChange();
  });

/** What an approve_fix dialog's ok button resolves to — undefined while invalid. */
const approveFixResult = (d) => {
  if (d.sel === APPROVE_FIX_CROSS) {
    const reason = (d.reason ?? "").trim();
    return reason ? { cross_cutting: reason } : undefined;
  }
  return d.sel ? { app: d.sel } : undefined;
};

/** non-blocking notice — "danger" (default) for errors, "success" for confirmations. */
export const toast = (text, kind = "danger", opts = {}) => {
  const t = { seq: ++toastSeq, text, kind, action: opts.action };
  toasts = [...toasts, t];
  emitChange();
  setTimeout(() => {
    toasts = toasts.filter((x) => x.seq !== t.seq);
    emitChange();
  }, 9000);
};

export const DialogHost = () => {
  const [, tick] = useState(0);
  const inputRef = useRef(null);
  const okRef = useRef(null);
  useEffect(() => {
    emitChange = () => tick((n) => n + 1);
    return () => {
      emitChange = () => {};
    };
  }, []);
  // autofocus once when a dialog opens — a ref callback with fresh identity
  // re-runs on every render (e.g. a toast expiring) and would steal focus
  useEffect(() => {
    (dialog?.kind === "prompt" ? inputRef : okRef).current?.focus();
  }, [dialog]);
  const close = (v) => {
    const d = dialog;
    dialog = null;
    emitChange();
    d?.resolve(v);
  };
  const cancelWith = dialog?.kind === "confirm" ? false : null;
  const okValue = () => {
    if (dialog?.kind === "approve_fix") return approveFixResult(dialog);
    if (dialog?.kind === "confirm") return true;
    return inputRef.current?.value.trim() ?? "";
  };
  return html`
    ${dialog && html`
      <div class="modal-backdrop show"></div>
      <div class="modal d-block" tabindex="-1"
        onKeyDown=${(e) => e.key === "Escape" && close(cancelWith)}
        onClick=${(e) => e.target === e.currentTarget && close(cancelWith)}>
        <div class="modal-dialog modal-dialog-centered modal-sm">
          <div class="modal-content">
            <div class="modal-header py-2">
              <b class="modal-title fs-6 dlg-title">${dialog.title}</b>
              <button type="button" class="btn-close" title="cancel" onClick=${() => close(cancelWith)}></button>
            </div>
            <div class="modal-body py-2 small dlg-body">
              ${dialog.body && html`<div style=${{ whiteSpace: "pre-line" }}>${dialog.body}</div>`}
              ${dialog.kind === "prompt" && html`
                ${dialog.label && html`<div class="mb-1 text-secondary">${dialog.label}</div>`}
                <input class="form-control form-control-sm" defaultValue=${dialog.value} placeholder=${dialog.placeholder}
                  ref=${inputRef}
                  onKeyDown=${(e) => { if (e.key === "Enter") close(inputRef.current?.value.trim() ?? ""); }} />`}
              ${dialog.kind === "approve_fix" && html`
                <div class="mb-2 text-secondary">the item names no App — pick one, or mark it cross-cutting</div>
                <div class="d-flex flex-column gap-1">
                  ${dialog.apps.map((x) => html`
                    <label key=${x.name} class="d-flex align-items-center gap-2 mb-0">
                      <input type="radio" name="approve-fix-app" checked=${dialog.sel === x.name}
                        onChange=${() => { dialog.sel = x.name; emitChange(); }} />
                      <span>${x.title || x.name} <span class="text-secondary">(${x.name})</span></span>
                    </label>`)}
                  <label class="d-flex align-items-center gap-2 mb-0">
                    <input type="radio" name="approve-fix-app" checked=${dialog.sel === APPROVE_FIX_CROSS}
                      onChange=${() => { dialog.sel = APPROVE_FIX_CROSS; emitChange(); }} />
                    <span>cross-cutting — spans every App</span>
                  </label>
                </div>
                ${dialog.sel === APPROVE_FIX_CROSS && html`
                  <input class="form-control form-control-sm mt-2" placeholder="reason — for example: release notes for all modules"
                    value=${dialog.reason} ref=${inputRef}
                    onInput=${(e) => { dialog.reason = e.target.value; }}
                    onKeyDown=${(e) => { if (e.key === "Enter") { const v = approveFixResult(dialog); if (v !== undefined) close(v); } }} />`}`}
            </div>
            <div class="modal-footer py-1">
              <button class="btn btn-sm btn-outline-secondary" onClick=${() => close(cancelWith)}>cancel</button>
              <button class="btn btn-sm ${dialog.danger ? "btn-danger" : "btn-primary"}"
                ref=${okRef}
                onClick=${() => { const v = okValue(); if (v !== undefined) close(v); }}>${dialog.ok}</button>
            </div>
          </div>
        </div>
      </div>`}
    ${toasts.length > 0 && html`
      <div class="toast-container position-fixed top-0 end-0 p-3" style=${{ zIndex: 1100 }}>
        ${toasts.map((t) => html`
          <div key=${t.seq} class="toast show text-bg-${t.kind} border-0 small" role="alert">
            <div class="d-flex align-items-center">
              <div class="toast-body py-2" style=${{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>${t.text}</div>
              ${t.action && html`<button type="button" class="btn btn-sm btn-light btn-sm ms-2 text-nowrap toast-action"
                onClick=${() => {
                  const run = t.action.onClick;
                  toasts = toasts.filter((x) => x.seq !== t.seq);
                  emitChange();
                  run?.();
                }}>${t.action.label}</button>`}
              <button type="button" class="btn-close btn-close-white me-2 m-auto" title="dismiss"
                onClick=${() => { toasts = toasts.filter((x) => x.seq !== t.seq); emitChange(); }}></button>
            </div>
          </div>`)}
      </div>`}
  `;
};
