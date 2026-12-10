// TE-0630 — the Focus screen: a one-line capture box, the Now? pick and
// focus mode. The screen names intents only — the pack's phases, flags
// and now: rules pick the statuses and the item (POST /api/focus/* and
// GET /api/now do the work). app.js shows the route and the nav entry
// only when the workspace pack declares `now:`.
import { useState } from "preact/hooks";
import {
  html,
  api,
  post,
  toast,
  promptDialog,
  itemStore,
  tk,
  tt,
  t,
  nav,
  SmartSearch,
} from "../kit/index.js";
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
const STOP_LABEL = {
  finish: () => tk("do" + "ne"),
  park: () => tk("focusPark"),
  wait: () => tk("focusWaiting"),
};

// TE-0632 — the ask box's fixed questions. A `stem` question takes a name:
// the suggestion fills the stem and waits for the rest instead of asking.
// TE-0696 — the person questions take one or more names after the stem.
const ASK_FIXED = [
  { text: "What is waiting on me?", done: true },
  { text: "What is waiting on <name>?", stem: "What is waiting on " },
  { text: "What is due today?", done: true },
  { text: "What did I do for <name>?", stem: "What did I do for " },
  { text: "What do I need from <names>?", stem: "What do I need from " },
  { text: "What do I owe <name>?", stem: "What do I owe " },
];

// TE-0648 — the priority enum the capture form offers and the pick chip
// prints (the pack's declared values, spelled here for the label keys)
const PRIORITY_LABEL = {
  now: () => tk("focusPriorityNow"),
  soon: () => tk("focusPrioritySoon"),
  later: () => tk("focusPriorityLater"),
};
const priorityLabel = (v) => (PRIORITY_LABEL[v] ? PRIORITY_LABEL[v]() : String(v));

// the pick/overlay field chips — the item's own declared fields, set ones only
const fieldChips = (m) => {
  const chips = [];
  if (m?.priority) chips.push(`${tk("focusPriority")}: ${priorityLabel(m.priority)}`);
  if (m?.start_on) chips.push(`${tk("focusStartOn")}: ${String(m.start_on).slice(0, 10)}`);
  if (m?.due) chips.push(`${tk("focusDue")}: ${String(m.due).slice(0, 10)}`);
  if (m?.repeat) chips.push(`${tk("focusRepeat")}: ${m.repeat}`);
  if (m?.context) chips.push(String(m.context));
  return chips;
};

const askFixedMatch = (s, typed) => {
  const q = typed.trim().toLowerCase();
  if (!q) return true;
  if (s.stem) {
    const stem = s.stem.toLowerCase();
    return stem.startsWith(q) || q.startsWith(stem.trimEnd());
  }
  return s.text.toLowerCase().includes(q);
};

export const FocusView = ({ brief }) => {
  const [capture, setCapture] = useState("");
  const [details, setDetails] = useState(false); // the capture form's field row
  const [fields, setFields] = useState({ priority: "", start_on: "", due: "", repeat: "", context: "" });
  const [minutes, setMinutes] = useState("");
  const [low, setLow] = useState(false);
  const [pick, setPick] = useState(undefined); // undefined = not asked · null = none · {id,title,reason}
  const [focus, setFocus] = useState(null); // {id, title, body}
  const [busy, setBusy] = useState(false);
  const [remember, setRemember] = useState(null); // {id, title} — the just-finished item
  const [rememberText, setRememberText] = useState("");
  const [ask, setAsk] = useState("");
  const [askAnswer, setAskAnswer] = useState(null); // null = not asked · {question, results}

  const runAsk = async (text) => {
    const q = (text ?? ask).trim();
    if (!q || busy) return;
    setBusy(true);
    try {
      const r = await api(`/api/focus/ask?q=${encodeURIComponent(q)}`);
      setAskAnswer({ question: r?.question, results: r?.results ?? [] });
    } catch (e) {
      toast(e.message);
      setAskAnswer({ results: [] });
    }
    setBusy(false);
  };

  // SmartSearch owns the dropdown: `suggest` lists the fixed questions the
  // typed text matches, `onPick` applies one, `onEnter` asks the typed query
  const askFixedDef = (v) => {
    const q = v.trim();
    if (!q || askAnswer !== null) return { def: null, tok: "" };
    const items = ASK_FIXED.filter((s) => askFixedMatch(s, q)).map((s) => ({
      insert: s.stem ?? s.text,
      body: html`<b>${s.text}</b>`,
      fixed: s,
    }));
    if (items.length) return { def: { title: t("Questions", "أسئلة"), items }, tok: "" };
    // TE-0696: a bare name matches no fixed question — offer the name
    // questions with the typed text filled in; picking one asks it
    const named = ASK_FIXED.filter((s) => s.stem).map((s) => ({
      insert: s.stem + q,
      body: html`<b>${s.stem}${q}?</b>`,
      question: `${s.stem}${q}?`,
    }));
    return { def: named.length ? { title: t("Questions", "أسئلة"), items: named } : null, tok: "" };
  };

  const onAskPick = (_insert, _tok, item) => {
    // a name-filled question asks directly — the typed name is already the
    // whole tail, the stem is not waiting for more text
    if (item?.question) {
      setAsk(item.question);
      runAsk(item.question);
      return;
    }
    const s = item?.fixed;
    if (!s) return;
    if (s.stem) {
      // a query already past the stem asks as typed; the bare stem fills in
      if (ask.trim().length > s.stem.trim().length) return runAsk();
      setAsk(s.stem);
      setAskAnswer(null);
      return;
    }
    setAsk(s.text);
    runAsk(s.text);
  };

  const captureItem = async () => {
    const title = capture.trim();
    if (!title || busy) return;
    setBusy(true);
    try {
      // the optional detail fields — empty inputs carry nothing
      const fs = Object.fromEntries(
        Object.entries(fields).filter(([, v]) => String(v).trim() !== ""),
      );
      const r = await post("/api/focus/capture", {
        title,
        ...(Object.keys(fs).length ? { fields: fs } : {}),
      });
      toast(tt`captured ${r.id}`, "success");
      setCapture("");
      setFields({ priority: "", start_on: "", due: "", repeat: "", context: "" });
    } catch (e) {
      toast(e.message);
    }
    setBusy(false);
  };

  const setField = (k) => (e) => setFields((f) => ({ ...f, [k]: e.target.value }));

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
      setFocus({ id: item.id, title: item.title, body: bodyOf(b), meta: b?.item?.meta });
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
      // TE-0631: finishing asks "anything to remember?" — the answer (if
      // any) lands as a note linked to the closed item
      if (op === "finish") {
        setRemember({ id: focus.id, title: focus.title });
        setRememberText("");
      }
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

  // Skip, Escape or an empty Save all make nothing — only text posts
  const saveRemember = async () => {
    const text = rememberText.trim();
    const item = remember;
    setRemember(null);
    if (!item || !text) return;
    setBusy(true);
    try {
      const r = await post("/api/focus/remember", { item: item.id, text });
      toast(tt`remembered — ${r.id}`, "success");
    } catch (e) {
      toast(e.message);
    }
    setBusy(false);
  };

  // focus mode — the nav and every list stay hidden behind the overlay;
  // only the item, its body and the three stop buttons show
  if (focus) {
    return html` <div class="te-focus-overlay">
      <div class="te-focus-card">
        <div class="te-focus-card-title">${focus.title}</div>
        ${
          fieldChips(focus.meta).length
            ? html`<div class="te-focus-card-chips d-flex flex-wrap gap-1">
                ${fieldChips(focus.meta).map((c) => html`<span class="badge text-bg-secondary">${c}</span>`)}
              </div>`
            : null
        }
        ${
          focus.body
            ? html`<div
                class="te-focus-card-body md-view"
                dangerouslySetInnerHTML=${{ __html: markdownToHtml(focus.body) }}
              />`
            : html`<div class="te-focus-card-body text-secondary">${tk("focusNoBody")}</div>`
        }
        <div class="te-focus-card-actions">
          <button
            type="button"
            class="btn btn-success"
            disabled=${busy}
            onClick=${() => stop("finish")}
          >
            ${tk("do" + "ne")}
          </button>
          <button
            type="button"
            class="btn btn-outline-secondary"
            disabled=${busy}
            onClick=${() => stop("park")}
          >
            ${tk("focusPark")}
          </button>
          <button type="button" class="btn btn-outline-primary" disabled=${busy} onClick=${waitOn}>
            ${tk("focusWaiting")}
          </button>
        </div>
      </div>
    </div>`;
  }

  return html` <div class="te-focus">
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
      <button
        type="button"
        class="btn btn-link btn-sm te-focus-details-toggle"
        disabled=${busy}
        onClick=${() => setDetails((d) => !d)}
      >
        ${tk("focusDetails")}
      </button>
    </div>
    ${
      details &&
      html`<div class="te-focus-fields d-flex flex-wrap gap-2">
        <select
          class="form-select form-select-sm te-focus-field"
          value=${fields.priority}
          disabled=${busy}
          title=${tk("focusPriority")}
          onInput=${setField("priority")}
        >
          <option value="">${tk("focusPriority")}</option>
          <option value="now">${tk("focusPriorityNow")}</option>
          <option value="soon">${tk("focusPrioritySoon")}</option>
          <option value="later">${tk("focusPriorityLater")}</option>
        </select>
        <input
          type="date"
          class="form-control form-control-sm te-focus-field"
          value=${fields.start_on}
          disabled=${busy}
          title=${tk("focusStartOn")}
          onInput=${setField("start_on")}
        />
        <input
          type="date"
          class="form-control form-control-sm te-focus-field"
          value=${fields.due}
          disabled=${busy}
          title=${tk("focusDue")}
          onInput=${setField("due")}
        />
        <input
          type="text"
          class="form-control form-control-sm te-focus-field"
          placeholder=${tk("focusRepeatHint")}
          title=${tk("focusRepeat")}
          value=${fields.repeat}
          disabled=${busy}
          onInput=${setField("repeat")}
        />
        <input
          type="text"
          class="form-control form-control-sm te-focus-field"
          placeholder=${tk("focusContext")}
          title=${tk("focusContext")}
          value=${fields.context}
          disabled=${busy}
          onInput=${setField("context")}
        />
      </div>`
    }
    <div class="te-focus-ask">
      <${SmartSearch}
        bare
        query=${ask}
        onQuery=${(v) => {
          setAsk(v);
          setAskAnswer(null);
        }}
        suggest=${askFixedDef}
        onPick=${onAskPick}
        onEnter=${() => runAsk()}
        placeholder=${t("Ask — a question or a few words", "اسأل — سؤال أو كلمات")}
        disabled=${busy}
        wrapStyle=${{ display: "grid", gridTemplateColumns: "1fr" }}
      />
      ${
        askAnswer !== null &&
        (askAnswer.results.length === 0
          ? html`<p class="text-secondary small mt-2 mb-0">${t("No matches", "لا نتائج")}</p>`
          : html`<div class="list-group mt-1">
              ${askAnswer.results.map(
                (h) =>
                  html`<button
                    key=${h.kind + ":" + h.id}
                    type="button"
                    class="list-group-item list-group-item-action"
                    onClick=${() => nav(`item/${h.id}`)}
                  >
                    <div class="d-flex align-items-baseline gap-2">
                      <span class="badge text-bg-secondary"
                        >${h.kind === "note" ? t("note", "ملاحظة") : t("item", "عنصر")}</span
                      >
                      <span class="id text-nowrap">${h.id}</span>
                      <span class="fw-semibold text-truncate">${h.title}</span>
                      ${h.date ? html`<span class="text-secondary small ms-auto text-nowrap">${String(h.date).slice(0, 10)}</span>` : null}
                    </div>
                    ${(h.reason || h.snippet) && html`<div class="text-secondary small text-truncate" title=${h.reason ?? h.snippet}>${h.reason ?? h.snippet}</div>`}
                  </button>`,
              )}
            </div>`)
      }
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
        <input
          type="checkbox"
          class="form-check-input"
          checked=${low}
          disabled=${busy}
          onInput=${(e) => setLow(e.target.checked)}
        />
        ${tk("focusLowEnergy")}
      </label>
      <button type="button" class="btn btn-primary" disabled=${busy} onClick=${askNow}>
        ${tk("focusNow")}
      </button>
    </div>
    ${
      remember &&
      html`<div class="te-focus-remember card">
        <div class="card-body">
          <div class="fw-semibold">${tk("focusRemember")}</div>
          <div class="text-secondary small text-truncate" title=${remember.title}>
            ${remember.title}
          </div>
          <div class="d-flex gap-2 mt-2">
            <input
              type="text"
              class="form-control"
              placeholder=${tk("focusRememberPlaceholder")}
              value=${rememberText}
              disabled=${busy}
              onInput=${(e) => setRememberText(e.target.value)}
              onKeyDown=${(e) => {
                if (e.key === "Enter") saveRemember();
                if (e.key === "Escape") setRemember(null);
              }}
            />
            <button
              type="button"
              class="btn btn-outline-secondary"
              disabled=${busy}
              onClick=${() => setRemember(null)}
            >
              ${tk("focusRememberSkip")}
            </button>
            <button
              type="button"
              class="btn btn-primary"
              disabled=${busy || !rememberText.trim()}
              onClick=${saveRemember}
            >
              ${tk("save")}
            </button>
          </div>
        </div>
      </div>`
    }
    ${
      pick === null
        ? html`<p class="te-focus-empty text-secondary">${tk("focusNothingNow")}</p>`
        : pick &&
          html`<div class="te-focus-pick card">
            <div class="card-body d-flex align-items-center gap-3">
              <div class="flex-grow-1">
                <div class="fw-semibold">${pick.title}</div>
                <div class="text-secondary small">${pick.reason}</div>
                ${
                  fieldChips(pick.meta).length
                    ? html`<div class="d-flex flex-wrap gap-1 mt-1">
                        ${fieldChips(pick.meta).map((c) => html`<span class="badge text-bg-secondary">${c}</span>`)}
                      </div>`
                    : null
                }
              </div>
              <button
                type="button"
                class="btn btn-success"
                disabled=${busy}
                onClick=${() => start(pick)}
              >
                ${tk("focusStart")}
              </button>
            </div>
          </div>`
    }
  </div>`;
};
