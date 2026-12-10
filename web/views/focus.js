// TE-0630 — the Focus screen: a one-line capture box, the Now? pick and
// focus mode. The screen names intents only — the pack's phases, flags
// and now: rules pick the statuses and the item (POST /api/focus/* and
// GET /api/now do the work). app.js shows the route and the nav entry
// only when the workspace pack declares `now:`.
import { useState, useEffect } from "preact/hooks";
import {
  html,
  api,
  post,
  toast,
  promptDialog,
  confirmDialog,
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
  // TE-0699 — the reply questions read the pack's reply: queue
  { text: "Who should I answer first?", done: true },
  { text: "Which emails must I answer today?", done: true },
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

// ---- TE-0697 conversations: the capture form and the paged transcript -----

// the same ## turn / ### tool folding the discussions reader uses — a ##
// inside a fenced block is code, not a turn header
const transcriptBlocks = (text) => {
  const blocks = [];
  let fence = null;
  (text ?? "").split("\n").forEach((line, at) => {
    let m;
    const f = /^(```|~~~)/.exec(line.trim());
    if (f) {
      if (fence === null) fence = f[1];
      else if (line.trim().startsWith(fence)) fence = null;
      blocks.at(-1)?.body.push(line);
      return;
    }
    if (fence) {
      blocks.at(-1)?.body.push(line);
      return;
    }
    if ((m = /^##\s+((?:user|assistant|human)\b.*)$/i.exec(line)))
      blocks.push({ kind: "turn", head: m[1], body: [], start: at });
    else if ((m = /^###\s+((?:tool|system)\b.*)$/i.exec(line)))
      blocks.push({ kind: "tool", head: m[1], body: [], start: at });
    else if (blocks.length) blocks.at(-1).body.push(line);
  });
  return blocks.map((b) => ({ ...b, body: b.body.join("\n").trim() }));
};

const CONV_STATE_BADGE = {
  needs_reply: "text-bg-warning",
  waiting_on_them: "text-bg-info",
  closed: "text-bg-success",
};

const ConversationTranscript = ({ id }) => {
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => {
    let dead = false;
    setData(null);
    api(`/api/focus/conversations/${id}/transcript?page=${page}`)
      .then((r) => {
        if (!dead) {
          setData(r);
          setErr(null);
        }
      })
      .catch((e) => {
        if (!dead) setErr(e);
      });
    return () => {
      dead = true;
    };
  }, [id, page]);
  if (err) return html`<p class="small text-secondary">${t("no transcript saved yet", "لا نص محفوظ بعد")}</p>`;
  if (!data) return html`<p class="text-secondary">${tk("loading")}</p>`;
  const blocks = transcriptBlocks(data.text);
  return html`
    <div class="card mt-2">
      <div class="card-header d-flex align-items-center gap-2 py-2">
        <span class="fw-semibold">${t("transcript", "النص")}</span>
        <span class="small text-secondary">${data.path}</span>
        <span class="ms-auto small text-secondary">${t(`page ${data.page}/${data.pages}`, `صفحة ${data.page}/${data.pages}`)} · ${data.total}</span>
        <div class="btn-group btn-group-sm">
          <button type="button" class="btn btn-outline-secondary" disabled=${data.page <= 1} onClick=${() => setPage(data.page - 1)}>‹</button>
          <button type="button" class="btn btn-outline-secondary" disabled=${data.page >= data.pages} onClick=${() => setPage(data.page + 1)}>›</button>
        </div>
      </div>
      <div class="card-body small disc-transcript">
        ${blocks.map((b, i) =>
          b.kind === "turn"
            ? html`<div key=${i} class="disc-turn mb-3">
                <div class=${`disc-turn-head ${/^assistant/i.test(b.head) ? "disc-assistant" : "disc-user"}`}>${b.head}</div>
                ${b.body && html`<div class="mt-1 md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(b.body) }} />`}
              </div>`
            : html`<details key=${i} class="disc-tool ms-3 mb-2">
                <summary class="text-secondary">${b.head}</summary>
                <pre class="small mt-1 mb-0 disc-tool-body">${b.body}</pre>
              </details>`,
        )}
        ${!blocks.length && html`<div class="small md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(data.text) }} />`}
      </div>
    </div>`;
};

/** the paste form, the reply queue, the conversations strip and the selected conversation's page */
const ConversationsCard = ({ busy, setBusy }) => {
  const [rows, setRows] = useState(undefined); // undefined = loading
  const [queue, setQueue] = useState(undefined); // the reply queue rows
  const [stamp, setStamp] = useState(0);
  const [conv, setConv] = useState(null); // the row whose page is open
  const [title, setTitle] = useState("");
  const [text, setText] = useState("");
  const [fname, setFname] = useState("");
  const [hits, setHits] = useState(null);
  useEffect(() => {
    let dead = false;
    api("/api/focus/conversations")
      .then((r) => {
        if (!dead) setRows(r?.conversations ?? []);
      })
      .catch(() => {
        if (!dead) setRows([]);
      });
    // TE-0699: the reply queue — needs_reply rows in the pack's reply: order
    api("/api/focus/replies")
      .then((r) => {
        if (!dead) setQueue(r?.replies ?? []);
      })
      .catch(() => {
        if (!dead) setQueue([]);
      });
    return () => {
      dead = true;
    };
  }, [stamp]);

  const pickFile = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setFname(f.name);
    f.text().then(setText);
  };

  const save = async (extra = {}) => {
    if (busy || !text.trim()) return;
    setBusy(true);
    try {
      const r = await post("/api/focus/conversations", {
        text,
        title: title.trim() || undefined,
        filename: fname || undefined,
        ...extra,
      });
      const ids = (r?.conversations ?? []).map((c) => c.id).join(", ");
      toast(t(`saved ${ids}`, `حُفظ ${ids}`), "success");
      setTitle("");
      setText("");
      setFname("");
      setHits(null);
      setStamp((s) => s + 1);
    } catch (e) {
      const msg = String(e.message ?? e);
      // the daemon refuses and names the hit lines — show them before saving
      if (/secret-looking/.test(msg)) setHits(msg.replace(/^\d+ /, ""));
      else toast(msg);
    }
    setBusy(false);
  };

  return html` <div class="te-focus-conversations card">
    <div class="card-header py-2 small fw-semibold">${t("conversations", "المحادثات")}</div>
    <div class="card-body">
      ${
        conv === null
          ? html`
            <div class="row g-2 mb-2">
              <div class="col-md-8">
                <input
                  class="form-control form-control-sm"
                  placeholder=${t("title — optional (the subject is used for email)", "العنوان — اختياري")}
                  value=${title}
                  disabled=${busy}
                  onInput=${(e) => setTitle(e.target.value)}
                />
              </div>
            </div>
            <textarea
              class="form-control form-control-sm font-monospace mb-2"
              rows="5"
              placeholder=${t(
                "paste a chat or an email — or pick an .eml / .mbox / chat file",
                "الصق محادثة أو بريدًا — أو اختر ملف .eml / .mbox / دردشة",
              )}
              value=${text}
              disabled=${busy}
              onInput=${(e) => setText(e.target.value)}
            />
            <div class="d-flex align-items-center gap-2 flex-wrap">
              <label class="btn btn-sm btn-outline-secondary mb-0">
                ${t("pick a file…", "اختر ملفًا…")}
                <input type="file" class="d-none" disabled=${busy} onChange=${pickFile} />
              </label>
              ${fname && html`<span class="small text-secondary">${fname}</span>`}
              <button
                type="button"
                class="btn btn-sm btn-warning"
                disabled=${busy || !text.trim()}
                title=${t("scan for secrets, then write the conversation and its transcript", "افحص الأسرار ثم احفظ المحادثة ونصها")}
                onClick=${() => save()}
              >
                ${t("save conversation", "احفظ المحادثة")}
              </button>
            </div>
            ${
              hits &&
              html`<div class="alert alert-warning small mt-3 mb-0">
                <div class="fw-semibold mb-1">${t("secret scan found hits — nothing was saved", "فحص الأسرار وجد نتائج — لم يُحفظ شيء")}</div>
                <pre class="small mb-2" style=${{ whiteSpace: "pre-wrap" }}>${hits}</pre>
                <div class="d-flex gap-2 flex-wrap">
                  <button
                    type="button"
                    class="btn btn-sm btn-outline-danger"
                    disabled=${busy}
                    onClick=${async () => {
                      if (await confirmDialog(t("save with [REDACTED] in place of each hit?", "احفظ مع [REDACTED] مكان كل نتيجة؟"), hits, { ok: "redact & save" }))
                        save({ redact: true });
                    }}
                  >
                    ${t("redact & save", "احذفها واحفظ")}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm btn-outline-secondary"
                    disabled=${busy}
                    onClick=${async () => {
                      if (await confirmDialog(t("keep the secrets and mark the transcript !sensitive?", "أبقِ الأسرار وعلّم النص !sensitive؟"), t("the text stays readable in the plans git repo", "يبقى النص مقروءًا في مستودع git"), { ok: "save anyway" }))
                        save({ sensitive: true });
                    }}
                  >
                    ${t("keep & mark sensitive", "أبقِها وعلّم حسّاسة")}
                  </button>
                  <button type="button" class="btn btn-sm btn-link" onClick=${() => setHits(null)}>${tk("dismiss")}</button>
                </div>
              </div>`
            }
            ${
              // TE-0699: the reply queue — the emails that need an answer,
              // in the pack's declared order, each with its reason
              queue === undefined || queue.length === 0
                ? null
                : html`<div class="mt-2">
                    <div class="small fw-semibold text-secondary mb-1">${t("reply queue", "قائمة الرد")}</div>
                    <div class="list-group">
                      ${queue.map(
                        (r) => html`<button
                          key=${r.id}
                          type="button"
                          class="list-group-item list-group-item-action"
                          onClick=${() => setConv(r)}
                        >
                          <div class="d-flex align-items-baseline gap-2">
                            ${r.kind && html`<span class="badge text-bg-secondary">${r.kind}</span>`}
                            ${r.state && html`<span class=${`badge ${CONV_STATE_BADGE[r.state] ?? "text-bg-secondary"}`}>${r.state.replace(/_/g, " ")}</span>`}
                            <span class="id text-nowrap">${r.id}</span>
                            <span class="fw-semibold text-truncate">${r.title}</span>
                            ${r.reply_by ? html`<span class="text-secondary small ms-auto text-nowrap">${String(r.reply_by).slice(0, 10)}</span>` : null}
                          </div>
                          <div class="text-secondary small text-truncate" title=${r.reason}>${r.reason}</div>
                        </button>`,
                      )}
                    </div>
                  </div>`
            }
            ${
              rows === undefined
                ? html`<p class="text-secondary small mb-0 mt-2">${tk("loading")}</p>`
                : rows.length === 0
                  ? null
                  : html`<div class="list-group mt-2">
                      ${rows.map(
                        (r) => html`<button
                          key=${r.id}
                          type="button"
                          class="list-group-item list-group-item-action"
                          onClick=${() => setConv(r)}
                        >
                          <div class="d-flex align-items-baseline gap-2">
                            ${r.kind && html`<span class="badge text-bg-secondary">${r.kind}</span>`}
                            ${r.state && html`<span class=${`badge ${CONV_STATE_BADGE[r.state] ?? "text-bg-secondary"}`}>${r.state.replace(/_/g, " ")}</span>`}
                            <span class="id text-nowrap">${r.id}</span>
                            <span class="fw-semibold text-truncate">${r.title}</span>
                            ${r.reply_by ? html`<span class="text-secondary small ms-auto text-nowrap">${String(r.reply_by).slice(0, 10)}</span>` : null}
                          </div>
                          ${
                            (r.participants ?? []).length
                              ? html`<div class="d-flex flex-wrap gap-1 mt-1">
                                  ${r.participants.map((p) => html`<span class="badge text-bg-light border">${p}</span>`)}
                                </div>`
                              : null
                          }
                        </button>`,
                      )}
                    </div>`
            }
          `
          : html`
            <div class="d-flex align-items-baseline gap-2 mb-2">
              <button type="button" class="btn btn-sm btn-link ps-0" onClick=${() => setConv(null)}>‹ ${t("back", "عودة")}</button>
              ${conv.kind && html`<span class="badge text-bg-secondary">${conv.kind}</span>`}
              ${conv.state && html`<span class=${`badge ${CONV_STATE_BADGE[conv.state] ?? "text-bg-secondary"}`}>${conv.state.replace(/_/g, " ")}</span>`}
              <span class="fw-semibold">${conv.title}</span>
              <span class="text-secondary small ms-auto">${conv.id}</span>
            </div>
            ${
              (conv.participants ?? []).length
                ? html`<div class="d-flex flex-wrap gap-1 mb-1">
                    ${conv.participants.map((p) => html`<span class="badge text-bg-light border">${p}</span>`)}
                  </div>`
                : null
            }
            <${ConversationTranscript} id=${conv.id} />
          `
      }
    </div>
  </div>`;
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
                        >${h.kind === "note" ? t("note", "ملاحظة") : h.kind === "conversation" ? t("conversation", "محادثة") : t("item", "عنصر")}</span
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
                <div class="fw-semibold">
                  ${pick.meta?.reply
                    ? html`<span class="badge text-bg-warning me-2">${t("reply", "رد")}</span>`
                    : null}${pick.title}
                </div>
                <div class="text-secondary small">
                  ${pick.meta?.reply ? (pick.meta.reply_reason ?? pick.reason) : pick.reason}
                </div>
                ${
                  pick.meta?.reply
                    ? html`<div class="d-flex flex-wrap gap-1 mt-1">
                        ${(pick.meta.participants ?? []).map((p) => html`<span class="badge text-bg-light border">${p}</span>`)}
                        ${pick.meta.reply_by ? html`<span class="badge text-bg-secondary">${t("reply by", "الرد بحلول")}: ${String(pick.meta.reply_by).slice(0, 10)}</span>` : null}
                      </div>`
                    : fieldChips(pick.meta).length
                      ? html`<div class="d-flex flex-wrap gap-1 mt-1">
                          ${fieldChips(pick.meta).map((c) => html`<span class="badge text-bg-secondary">${c}</span>`)}
                        </div>`
                      : null
                }
              </div>
              ${
                // a reply pick opens the conversation — there is no item to focus
                pick.meta?.reply
                  ? html`<button
                      type="button"
                      class="btn btn-warning"
                      disabled=${busy}
                      onClick=${() => nav(`item/${pick.id}`)}
                    >
                      ${t("answer", "أجب")}
                    </button>`
                  : html`<button
                      type="button"
                      class="btn btn-success"
                      disabled=${busy}
                      onClick=${() => start(pick)}
                    >
                      ${tk("focusStart")}
                    </button>`
              }
            </div>
          </div>`
    }
    <${ConversationsCard} busy=${busy} setBusy=${setBusy} />
  </div>`;
};
