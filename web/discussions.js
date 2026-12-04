import { useState, useEffect, useMemo } from "preact/hooks";
import {
  html,
  api,
  post,
  useApi,
  nav,
  ItemActions,
  ItemKindIcon,
  StarBtn,
  TrashIcon,
  PageToolbar,
  useFolders,
  useFolderFilter,
  itemInFolderFilter,
  folderDragProps,
  FolderItemCheck,
  clearFolderFilter,
  withWorkspace,
} from "./app.js";
import { matchQuery } from "./page-tools.js";
import { toast, confirmDialog, promptDialog } from "./dialogs.js";
import { markdownToHtml } from "./markdown.js";

/**
 * Discussions page (TE-0159): list → view → transcript reader → paste form.
 * A discussion is a saved chat — a source document, never claimed. The
 * distilled DISC file renders as cards; the raw transcript pages ~200
 * lines at a time with tool calls folded. Kept in its own module so it
 * can move to the shared kernel later.
 */

const STATE_BADGE = {
  draft: "text-bg-secondary",
  ready: "text-bg-info",
  done: "text-bg-success",
  dropped: "text-bg-dark",
};

const StateChip = ({ st }) =>
  html`<span class=${`badge ${STATE_BADGE[st] ?? "text-bg-secondary"}`}>${st ?? "?"}</span>`;

/** `## ` sections of a DISC/markdown file → [{heading, body}] in document order. */
/** `- <path> — <caption>` lines in ## Artifacts → the filename is a link. */
const ArtifactList = ({ text }) => {
  const rows = (text ?? "")
    .split("\n")
    .map((l) => /^-\s+(\S+)\s+[—–]\s*(.*)$/.exec(l.trim()))
    .filter(Boolean);
  if (!rows.length)
    return html`<div class="small md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(text || "—") }} />`;
  return html`<ul class="small mb-0 ps-3">
    ${rows.map((m, i) => html`<li key=${i}>
      <a href=${withWorkspace(`/api/artifacts/file?path=${encodeURIComponent(m[1])}`)} target="_blank" rel="noopener">${m[1]}</a>${m[2] ? ` — ${m[2]}` : ""}
    </li>`)}
  </ul>`;
};

const sectionsOf = (text) => {
  const body = (text ?? "").replace(/^---\n[\s\S]*?\n---\n?/, "");
  const out = [];
  for (const line of body.split("\n")) {
    const m = /^##\s+(.+)$/.exec(line);
    if (m) out.push({ heading: m[1].trim(), body: [] });
    else if (out.length) out.at(-1).body.push(line);
  }
  return out.map((s) => ({ ...s, body: s.body.join("\n").trim() }));
};

/** `## Participants` → the `- name` lines. */
const participantsOf = (text) =>
  (sectionsOf(text).find((s) => /^participants$/i.test(s.heading))?.body ?? "")
    .split("\n")
    .map((l) => l.replace(/^[-*]\s*/, "").trim())
    .filter(Boolean);

// ---- transcript reader: ## user/assistant turn headers, ### tool blocks folded
// a ## inside a fenced code block is code, not a turn header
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
    // only the emitted turn/tool vocabulary counts as a header — "## Section"
    // or "### note" lines inside a body are content, not block starts
    if ((m = /^##\s+((?:user|assistant|human)\b.*)$/i.exec(line)))
      blocks.push({ kind: "turn", head: m[1], body: [], start: at });
    else if ((m = /^###\s+((?:tool|system)\b.*)$/i.exec(line)))
      blocks.push({ kind: "tool", head: m[1], body: [], start: at });
    else if (blocks.length) blocks.at(-1).body.push(line);
  });
  return blocks.map((b) => ({ ...b, body: b.body.join("\n").trim() }));
};

const TranscriptReader = ({ id, stamp = 0 }) => {
  const [page, setPage] = useState(1);
  const [pending, setPending] = useState(null); // file line to scroll to once its page loads
  const [active, setActive] = useState(null); // the selected turn's file line
  const { data: t, err } = useApi(`/api/discussions/${id}/transcript?page=${page}`, [id, page, stamp]);
  useEffect(() => {
    if (pending === null || !t) return;
    const el = document.getElementById(`disc-t-${pending}`);
    if (el) {
      el.scrollIntoView({ block: "start" });
      setPending(null);
    }
  }, [t, pending]);
  if (err) return html`<p class="small text-secondary">no transcript saved yet</p>`;
  if (!t) return html`<p class="text-secondary">loading…</p>`;
  const blocks = transcriptBlocks(t.text);
  // every turn of the whole transcript — numbered chips; a chip on another
  // page loads that page, then scrolls
  const turns = t.turns ?? [];
  const jumpTo = (u) => {
    setActive(u.line);
    if (u.page === t.page) {
      document.getElementById(`disc-t-${u.line}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      setPending(u.line);
      setPage(u.page);
    }
  };
  return html`
    <div class="card mt-3">
      <div class="card-header d-flex align-items-center gap-2 py-2">
        <span class="fw-semibold">transcript</span>
        <span class="small text-secondary">${t.path}</span>
        <span class="ms-auto small text-secondary">page ${t.page}/${t.pages} · ${t.total} lines</span>
        <div class="btn-group btn-group-sm">
          <button class="btn btn-outline-secondary" disabled=${t.page <= 1} onClick=${() => setPage(t.page - 1)}>‹</button>
          <button class="btn btn-outline-secondary" disabled=${t.page >= t.pages} onClick=${() => setPage(t.page + 1)}>›</button>
        </div>
      </div>
      ${turns.length > 1 && html`
        <div class="disc-jumps d-flex flex-wrap align-items-center gap-1 px-3 py-1 border-bottom">
          ${turns.map(
            (u, j) => html`<a
              key=${j}
              class=${`disc-jump ${/^assistant/i.test(u.head) ? "disc-assistant" : "disc-user"}${u.line === active ? " disc-active" : ""}${u.page === t.page ? " disc-here" : ""}`}
              title=${`turn ${j + 1} (page ${u.page}): ${u.head}`}
              onClick=${() => jumpTo(u)}
            >${j + 1}</a>`,
          )}
        </div>`}
      <div class="card-body small disc-transcript">
        ${blocks.map((b, i) =>
          b.kind === "turn"
            ? html`<div key=${i} id=${`disc-t-${t.start + b.start}`} class="disc-turn mb-3">
                <div class=${`disc-turn-head ${/^assistant/i.test(b.head) ? "disc-assistant" : "disc-user"}`}>${b.head}</div>
                ${b.body && html`<div class="mt-1 md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(b.body) }} />`}
              </div>`
            : html`<details key=${i} class="disc-tool ms-3 mb-2">
                <summary class="text-secondary">${b.head}</summary>
                <pre class="small mt-1 mb-0 disc-tool-body">${b.body}</pre>
              </details>`,
        )}
        ${!blocks.length && html`<div class="small md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(t.text) }} />`}
      </div>
    </div>`;
};

// ---- one discussion: distilled cards, referenced-by, transcript -------------
const DiscussionView = ({ id }) => {
  const { data: b, err, reload } = useApi(`/api/items/${id}`, [id]);
  // the transcript fetches on its own — a stamp re-runs its load on refresh
  const [stamp, setStamp] = useState(0);
  const refresh = () => {
    setStamp((s) => s + 1);
    return reload();
  };
  if (err) return html`<p class="text-danger">${String(err.message ?? err)}</p>`;
  if (!b) return html`<p class="text-secondary">loading…</p>`;
  const it = b.item;
  const act = async (action, body) => {
    await post(`/api/items/${id}/${action}`, body).catch((e) => toast(e.message));
    reload();
  };
  const sections = sectionsOf(b.source && !("missing" in b.source) ? b.source.text : "");
  // TE-0180: empty section cards add noise — show only filled ones plus
  // the Summary card, which always anchors the distilled view
  const shown = sections.filter((s) => s.body || /^summary$/i.test(s.heading));
  return html`
    <div>
      <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
        <a href="#/discussions" class="btn btn-sm btn-outline-secondary">‹ discussions</a>
        <${ItemKindIcon} i=${it} /><span class="id">${it.meta.id}</span>
        <${StateChip} st=${it.idea_state} />
        ${it.meta.archived && html`<span class="badge text-bg-secondary">archived</span>`}
        <h2 class="h5 mb-0">${it.meta.title}</h2>
        ${(it.meta.domains ?? []).map((d) => html`<span key=${d} class="badge text-bg-light">#${d}</span>`)}
        <${PageToolbar} refresh=${refresh} />
        <${ItemActions} mode="discuss" it=${it} act=${act} actions=${b.actions}
          filePath=${b.source && !("missing" in b.source) ? b.source.path : undefined}
          onDeleted="discussions" />
      </div>
      ${b.source && !("missing" in b.source) && html`<div class="small text-secondary mb-3">${b.source.path}</div>`}
      ${(b.referenced_by ?? []).length > 0 && html`
        <div class="mb-3 small">
          referenced by:
          ${b.referenced_by.map((r) => {
            const iid = r.ref.split(":").pop();
            return html` <a key=${r.ref} class="item id" onClick=${() => nav(`item/${iid}`)}>${iid}</a> <span class="text-secondary">(${r.status})</span>`;
          })}
        </div>`}
      <div class="row g-3">
        ${(() => {
          // with 3+ side cards split thirds at xl; with 1-2 give each a half —
          // two cards at a third leave a dead third of the row
          const side = shown.filter((s) => !/^summary$/i.test(s.heading)).length;
          const col = side >= 3 ? "col-md-6 col-xl-4" : "col-md-6";
          return shown.map((s) => html`
          <div key=${s.heading} class=${/^summary$/i.test(s.heading) ? "col-12" : col}>
            <div class="card h-100">
              <div class="card-header py-2 small fw-semibold">${s.heading}</div>
              ${/^artifacts$/i.test(s.heading)
                ? html`<div class="card-body py-2 disc-section"><${ArtifactList} text=${s.body} /></div>`
                : html`<div class="card-body py-2 small disc-section md-view" dangerouslySetInnerHTML=${{ __html: markdownToHtml(s.body || "—") }} />`}
            </div>
          </div>`);
        })()}
      </div>
      <${TranscriptReader} id=${id} stamp=${stamp} />
    </div>`;
};

// ---- paste / upload a chat → capture ----------------------------------------
const CaptureForm = ({ projects, onSaved }) => {
  const [title, setTitle] = useState("");
  const [project, setProject] = useState(projects[0] ?? "");
  const [summary, setSummary] = useState("");
  const [decisions, setDecisions] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [hits, setHits] = useState(null);
  const pickFile = (e) => {
    const f = e.target.files?.[0];
    if (f) f.text().then(setText);
  };
  const save = async (extra = {}) => {
    setBusy(true);
    try {
      const r = await post("/api/discussions", {
        title: title.trim(),
        project: project || undefined,
        // TE-0180: the distilled fields — they make the saved chat
        // searchable; both optional
        summary: summary.trim() || undefined,
        sections: decisions.trim() ? { "Decisions reached": decisions.trim() } : undefined,
        transcript_text: text,
        ...extra,
      });
      toast(`saved ${r.id}`, "success");
      onSaved(r.id);
    } catch (e) {
      const msg = String(e.message ?? e);
      // the daemon refuses and names the hit lines — show them before saving
      if (/secret-looking/.test(msg)) setHits(msg.replace(/^\d+ /, ""));
      else toast(msg);
    } finally {
      setBusy(false);
    }
  };
  return html`
    <div class="card mb-3">
      <div class="card-header py-2 small fw-semibold">save a chat as a discussion</div>
      <div class="card-body">
        <div class="row g-2 mb-2">
          <div class="col-md-8">
            <input class="form-control form-control-sm" placeholder="title — what the chat was about" value=${title}
              onInput=${(e) => setTitle(e.target.value)} />
          </div>
          <div class="col-md-4">
            <select class="form-select form-select-sm" value=${project} onChange=${(e) => setProject(e.target.value)}>
              ${projects.map((p) => html`<option key=${p} value=${p}>${p}</option>`)}
            </select>
          </div>
        </div>
        <input class="form-control form-control-sm mb-2" placeholder="summary — one or two lines of what the chat decided or covered (optional)"
          value=${summary} onInput=${(e) => setSummary(e.target.value)} />
        <textarea class="form-control form-control-sm mb-2" rows="2"
          placeholder="decisions reached — one per line, optional"
          value=${decisions} onInput=${(e) => setDecisions(e.target.value)} />
        <textarea class="form-control form-control-sm font-monospace" rows="8"
          placeholder="paste the chat — plain text, Markdown, or a Claude Code JSONL export"
          value=${text} onInput=${(e) => setText(e.target.value)} />
        <div class="d-flex align-items-center gap-2 mt-2 flex-wrap">
          <label class="btn btn-sm btn-outline-secondary mb-0">
            or pick a file…<input type="file" class="d-none" onChange=${pickFile} />
          </label>
          <button class="btn btn-sm btn-warning" disabled=${busy || !title.trim() || !text.trim()}
            title="scan for secrets, then write DISC-NN-<slug>.md and the transcript sidecar"
            onClick=${() => save()}>save discussion</button>
          <span class="small text-secondary">the transcript goes into the plans git repo</span>
        </div>
        ${hits && html`
          <div class="alert alert-warning small mt-3 mb-0">
            <div class="fw-semibold mb-1">secret scan found hits — nothing was saved</div>
            <pre class="small mb-2" style=${{ whiteSpace: "pre-wrap" }}>${hits}</pre>
            <div class="d-flex gap-2 flex-wrap">
              <button class="btn btn-sm btn-outline-danger" disabled=${busy}
                title="mask every hit as [REDACTED], then save"
                onClick=${async () => { if (await confirmDialog("save with [REDACTED] in place of each hit?", hits, { ok: "redact & save" })) save({ redact: true }); }}>redact &amp; save</button>
              <button class="btn btn-sm btn-outline-secondary" disabled=${busy}
                title="keep the text and tag the transcript artifact !sensitive"
                onClick=${async () => { if (await confirmDialog("keep the secrets and mark the transcript !sensitive?", "the text stays readable in the plans git repo", { ok: "save anyway" })) save({ sensitive: true }); }}>keep &amp; mark sensitive</button>
              <button class="btn btn-sm btn-link" onClick=${() => setHits(null)}>dismiss</button>
            </div>
          </div>`}
      </div>
    </div>`;
};

// ---- the list ----------------------------------------------------------------
const DiscussionsList = ({ onSaved }) => {
  const { data, reload } = useApi("/api/items?type=discussion");
  const { data: ws, reload: reloadWs } = useApi("/api/workspace");
  const { data: folderData, reload: reloadFolders } = useFolders();
  const folderFilter = useFolderFilter();
  const [q, setQ] = useState("");
  const [capturing, setCapturing] = useState(false);
  const [parts, setParts] = useState({}); // id → participants[]
  const items = useMemo(() => data ?? [], [data]);
  useEffect(() => {
    // participants live in the DISC file — one brief fetch per discussion
    let live = true;
    Promise.all(
      items.map((i) =>
        api(`/api/items/${i.id}`)
          .then((b) => [i.id, participantsOf(b.source && !("missing" in b.source) ? b.source.text : "")])
          .catch(() => [i.id, []]),
      ),
    ).then((rows) => live && setParts(Object.fromEntries(rows)));
    return () => {
      live = false;
    };
  }, [items]);
  if (!data) return html`<p class="text-secondary">loading…</p>`;
  const activeFolderFilter = folderFilter?.page === "discussions" ? folderFilter : null;
  const rows = items
    .filter((i) => matchQuery(`${i.id} ${i.title}`, q))
    .filter((i) => itemInFolderFilter(folderData, activeFolderFilter, i.id))
    .sort((a, b) => (b.updated ?? b.created ?? "").localeCompare(a.updated ?? a.created ?? ""));
  const projects = (ws?.projects ?? []).map((p) => p.name);
  // same flow as the detail bar's delete slot, minus the file path the
  // row does not know — confirm, optional reason, then reload the list
  const remove = async (i) => {
    if (!(await confirmDialog(`delete ${i.id}?`, "Its tracking and history entry go away. The DISC file stays as plain Markdown.", { ok: "delete", danger: true }))) return;
    const reason = await promptDialog("delete reason", { label: "reason (optional)" });
    if (reason === null) return;
    try {
      await post(`/api/items/${i.id}/delete`, { reason });
      reload();
    } catch (e) {
      toast(e.message);
    }
  };
  return html`
    <div>
      <div class="d-flex align-items-center gap-3 mb-3 flex-wrap">
        <h2 class="h4 mb-0">Discussions</h2>
        <${PageToolbar} refresh=${() => Promise.all([reload(), reloadWs(), reloadFolders()])} query=${q} onQuery=${setQ}
          style=${{ maxWidth: "22rem" }} placeholder="filter by title words…" />
        <button class="btn btn-sm btn-outline-warning" title="paste or upload a chat — secret-scanned, then saved as a source document"
          onClick=${() => setCapturing(!capturing)}>save a chat</button>
        ${activeFolderFilter && html`<button class="btn btn-sm btn-outline-info py-0" title=${activeFolderFilter.label}
          onClick=${clearFolderFilter}>${activeFolderFilter.label} ×</button>`}
        <span class="ms-auto small text-secondary">${rows.length} of ${items.length}</span>
      </div>
      ${capturing && html`<${CaptureForm} projects=${projects} onSaved=${(id) => { setCapturing(false); onSaved(id); }} />`}
      ${rows.length === 0 && (q
        ? html`<p class="text-secondary">no discussion matches “${q}”</p>`
        : html`<p class="text-secondary">no discussions — save a chat above, or an agent can call <code>capture</code></p>`)}
      <div class="card card-body py-1 dense">
      ${rows.map((i) => html`
        <div key=${i.id} class="d-flex align-items-center gap-2 py-1 border-bottom flex-wrap disc-row"
          style=${{ cursor: "pointer" }} onClick=${() => nav(`discussions/${i.id}`)} ...${folderDragProps(i)}>
          <${ItemKindIcon} i=${i} /><${FolderItemCheck} i=${i} /><span class="id text-nowrap">${i.id}</span>
          <${StarBtn} i=${i} reload=${reload} />
          <${StateChip} st=${i.idea_state} />
          <span class="fw-semibold">${i.title}</span>
          ${(parts[i.id] ?? []).map((p) => html`<span key=${p} class="badge text-bg-light">${p}</span>`)}
          <span class="ms-auto d-flex align-items-center gap-3 small text-secondary">
            <span title="items that name this discussion in relates">${(i.idea_refs ?? []).length} related</span>
            <span>${(i.updated ?? i.created ?? "").slice(0, 10)}</span>
            <button class="icon-btn text-danger" title="delete — remove tracking, keep the DISC file"
              onClick=${(e) => {
                e.stopPropagation(); // don't open the discussion
                remove(i);
              }}><${TrashIcon} /></button>
          </span>
        </div>`)}
      </div>
    </div>`;
};

/** route: #/discussions → list; #/discussions/<id> → the discussion view. */
export const Discussions = ({ id }) =>
  id
    ? html`<${DiscussionView} id=${id} />`
    : html`<${DiscussionsList} onSaved=${(newId) => nav(`discussions/${newId}`)} />`;
