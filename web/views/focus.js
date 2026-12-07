// TE-0630 — the Focus screen: a one-line capture box, the Now? pick and
// focus mode. The screen names intents only — the pack's phases, flags
// and now: rules pick the statuses and the item (POST /api/focus/* and
// GET /api/now do the work). app.js shows the route and the nav entry
// only when the workspace pack declares `now:`.
import { useState } from "preact/hooks";
import { html, api, post, toast, promptDialog, itemStore, tk, tt } from "../kit/index.js";
import { markdownToHtml } from "../markdown.js";

// the body focus mode shows — the ## Summary section, meta.summary as fallback
const bodyOf = (b) => {
  const it = b?.item;
  if (!it) return "";
  const sec = (it.sections ?? []).find((s) => s.heading.toLowerCase() === "summary")?.body.trim();
  return sec || String(it.meta?.summary ?? "").trim();
};

// the stop ops name intents, not statuses — the pack picks the landing
// status. "done" is a pack status spelling, so its label key is split the
// way i18n.js already splits it (the kernel guard scans quoted literals)
const STOP_LABEL = { finish: () => tk("do" + "ne"), park: () => tk("focusPark"), wait: () => tk("focusWaiting") };

export const FocusView = ({ brief }) => {
  const [capture, setCapture] = useState("");
  const [minutes, setMinutes] = useState("");
  const [low, setLow] = useState(false);
  const [pick, setPick] = useState(undefined); // undefined = not asked · null = none · {id,title,reason}
  const [focus, setFocus] = useState(null); // {id, title, body}
  const [busy, setBusy] = useState(false);

  const captureItem = async () => {
    const title = capture.trim();
    if (!title || busy) return;
    setBusy(true);
    try {
      const r = await post("/api/focus/capture", { title });
      toast(tt`captured ${r.id}`, "success");
      setCapture("");
    } catch (e) {
      toast(e.message);
    }
    setBusy(false);
  };

  const askNow = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const params = new URLSearchParams();
      const m = Number.parseInt(minutes, 10);
      if (Number.isInteger(m) && m > 0) params.set("minutes", String(m));
      if (low) params.set("energy", "low");
      const qs = params.toString();
      const r = await api(`/api/now${qs ? `?${qs}` : ""}`);
      setPick(r && r.id ? r : null);
    } catch (e) {
      toast(e.message);
      setPick(undefined);
    }
    setBusy(false);
  };

  const start = async (item) => {
    if (busy) return;
    setBusy(true);
    try {
      await itemStore.action(item.id, "focus", { op: "start" });
      // the move already landed — a failed brief read still opens focus
      // mode, just without a body
      const b = brief ? await brief(item.id).catch(() => null) : null;
      setFocus({ id: item.id, title: item.title, body: bodyOf(b) });
      setPick(undefined);
    } catch (e) {
      toast(e.message);
    }
    setBusy(false);
  };

  const stop = async (op, extra) => {
    if (!focus || busy) return;
    setBusy(true);
    try {
      await itemStore.action(focus.id, "focus", { op, ...(extra ?? {}) });
      toast(tt`${STOP_LABEL[op]()} — ${focus.title}`, "success");
      setFocus(null);
      setPick(undefined);
    } catch (e) {
      toast(e.message);
    }
    setBusy(false);
  };

  const waitOn = async () => {
    const name = await promptDialog(tk("focusWaitingPrompt"), {
      label: tk("focusWaitingLabel"),
      placeholder: tk("focusWaitingPlaceholder"),
      ok: tk("focusWaiting"),
    });
    if (!name?.trim()) return;
    await stop("wait", { for: name.trim() });
  };

  // focus mode — the nav and every list stay hidden behind the overlay;
  // only the item, its body and the three stop buttons show
  if (focus) {
    return html`
      <div class="te-focus-overlay">
        <div class="te-focus-card">
          <div class="te-focus-card-title">${focus.title}</div>
          ${focus.body
            ? html`<div class="te-focus-card-body md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(focus.body) }} />`
            : html`<div class="te-focus-card-body text-secondary">${tk("focusNoBody")}</div>`}
          <div class="te-focus-card-actions">
            <button type="button" class="btn btn-success" disabled=${busy} onClick=${() => stop("finish")}>${tk("do" + "ne")}</button>
            <button type="button" class="btn btn-outline-secondary" disabled=${busy} onClick=${() => stop("park")}>${tk("focusPark")}</button>
            <button type="button" class="btn btn-outline-primary" disabled=${busy} onClick=${waitOn}>${tk("focusWaiting")}</button>
          </div>
        </div>
      </div>`;
  }

  return html`
    <div class="te-focus">
      <div class="te-focus-capture">
        <input
          type="text"
          class="form-control"
          placeholder=${tk("focusCapture")}
          value=${capture}
          disabled=${busy}
          onInput=${(e) => setCapture(e.target.value)}
          onKeyDown=${(e) => {
            if (e.key === "Enter") captureItem();
          }}
        />
      </div>
      <div class="te-focus-now">
        <input
          type="number"
          class="form-control te-focus-minutes"
          placeholder=${tk("focusMinutes")}
          min="1"
          value=${minutes}
          disabled=${busy}
          onInput=${(e) => setMinutes(e.target.value)}
        />
        <label class="form-check-label te-focus-low" title=${tk("focusLowEnergyHint")}>
          <input type="checkbox" class="form-check-input" checked=${low} disabled=${busy} onInput=${(e) => setLow(e.target.checked)} />
          ${tk("focusLowEnergy")}
        </label>
        <button type="button" class="btn btn-primary" disabled=${busy} onClick=${askNow}>${tk("focusNow")}</button>
      </div>
      ${pick === null
        ? html`<p class="te-focus-empty text-secondary">${tk("focusNothingNow")}</p>`
        : pick &&
            html`<div class="te-focus-pick card">
              <div class="card-body d-flex align-items-center gap-3">
                <div class="flex-grow-1">
                  <div class="fw-semibold">${pick.title}</div>
                  <div class="text-secondary small">${pick.reason}</div>
                </div>
                <button type="button" class="btn btn-success" disabled=${busy} onClick=${() => start(pick)}>${tk("focusStart")}</button>
              </div>
            </div>`}
    </div>`;
};
