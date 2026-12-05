// TE-0543 / SV7 — the small pieces the generic view screens share: one
// stored column value → display text, the status/type chips a row or
// tree node prints, the row furniture (claim, deps, domains, plan state,
// progress, participants) and the human row actions the item admits.
// DOM-free like pack.js so tests can exercise the formatting and the
// query grammar without a browser.
import { useEffect, useState } from "preact/hooks";
import { api, DomainTags, html, itemStore, nav, post, StarBtn, TrashIcon } from "../app.js";
import { confirmDialog, promptDialog, toast } from "../dialogs.js";
import * as pack from "../pack.js";

/** One column value → text: lists join, objects stringify, nulls print an em dash. */
export const valueText = (v) => {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return v.map(valueText).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
};

/** A resolved view ref — the {ref,id,name,unresolved,edge} shape view.ts emits for ref-kind columns (TE-0561 / OR2). */
export const isViewRef = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v) && typeof v.ref === "string";

/** The edge-attribute suffix a dotted column key carries — `member_of.job_title` → `job_title`. */
export const attrOf = (col) => {
  const i = typeof col === "string" ? col.indexOf(".") : -1;
  return i > 0 ? col.slice(i + 1) : undefined;
};

/** One stored column value → render items: ref entries keep their object, the rest become display text. */
export const valueItems = (v) => {
  if (v === null || v === undefined) return [{ text: "—" }];
  return (Array.isArray(v) ? v : [v]).map((e) => (isViewRef(e) ? { ref: e } : { text: valueText(e) }));
};

/** The display text a ref entry sorts and searches by — its name, else the raw ref. */
const refSortText = (entry, attr) =>
  `${entry.name ?? entry.ref}${attr !== undefined ? ` ${valueText(entry.edge?.[attr] ?? null)}` : ""}`;

/** The string a column sorts by — the displayed name for refs, valueText otherwise; nulls stay null (sort last). */
export const valueSortText = (v, attr) => {
  if (v === null || v === undefined) return null;
  return valueItems(v)
    .map((it) => (it.ref ? refSortText(it.ref, attr) : it.text))
    .join(", ");
};

/** Searchable text for one column value — ref names, ids and edge attributes all count. */
const columnHay = (v) => {
  if (v === null || v === undefined) return "";
  const list = Array.isArray(v) ? v : [v];
  return list
    .map((e) => {
      if (!isViewRef(e)) return valueText(e);
      return [
        e.name,
        e.id,
        e.ref,
        ...(e.unresolved ? ["unresolved"] : []),
        ...Object.values(e.edge ?? {}).flatMap((x) => (Array.isArray(x) ? x : [x])).map(valueText),
      ]
        .filter((s) => s !== undefined && s !== null && s !== "")
        .join(" ");
    })
    .join(" ");
};

/** The haystack a list filter box searches — id, title, kind words and every column value. */
export const rowHay = (row) =>
  [
    row.id,
    row.title,
    row.status,
    row.type,
    row.phase,
    row.project,
    row.legacy_id,
    row.source,
    row.claim?.holder,
    row.claim?.machine,
    ...(row.domains ?? []).flatMap((d) => [`#${d}`, d]),
    ...(row.depends_on ?? []),
    ...(row.participants ?? []),
    ...(row.idea_refs ?? []),
    ...Object.values(row.values ?? {}).map(columnHay),
  ]
    .map(valueText)
    .join(" ");

export const StatusBadge = ({ status }) =>
  html`<span class=${`badge ${pack.statusBadge(status)}`}>${pack.statusLabel(status)}</span>`;

export const TypeChip = ({ type }) =>
  html`<span class=${`badge border ${pack.typeTint(type)}`}>${pack.typeLabel(type)}</span>`;

/**
 * Value columns the row badges already print — `domains` is a meta field
 * and the blocking relation's `field` is read off the pack, so no pack
 * literal sits here (kernel-guard). Skipping them keeps one tag per fact.
 */
export const badgeColumns = () => {
  const out = new Set(["domains"]);
  const field = pack.primaryPack()?.relations?.find((r) => r.blocks)?.field;
  if (field) out.add(field);
  return out;
};

/** An empty column value — null, an empty string or an empty list prints nothing worth a chip. */
export const isEmptyValue = (v) =>
  v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/**
 * Columns that tell the reader nothing on this screen: every row holds the
 * same value, or no row holds one. A tree of one project need not print
 * "project: X" on 400 rows. A screen of one row keeps all its columns.
 */
export const quietColumns = (rows) => {
  const out = new Set();
  const list = rows ?? [];
  if (list.length < 2) return out;
  const keys = new Set(list.flatMap((r) => Object.keys(r.values ?? {})));
  for (const k of keys) {
    const seen = new Set(list.map((r) => JSON.stringify(isEmptyValue(r.values?.[k]) ? null : r.values[k])));
    if (seen.size === 1) out.add(k);
  }
  return out;
};

/** Declared-column entries minus the badge-covered ones, and — when given — the quiet and empty ones. */
export const valueEntries = (row, quiet) =>
  Object.entries(row.values ?? {}).filter(
    ([k, v]) => !badgeColumns().has(k) && (!quiet || (!quiet.has(k) && !isEmptyValue(v))),
  );

/* ---- ref cells (TE-0561 / OR2) ---------------------------------------------- */

/**
 * One resolved ref as a link: the target's display name opens its item
 * page; an unresolved ref prints its raw id marked unresolved. On a
 * dotted column (`member_of.job_title`) the edge attribute follows.
 */
export const RefEntry = ({ entry, attr, onOpen }) => {
  const open = (e) => {
    e.preventDefault();
    e.stopPropagation();
    onOpen?.(entry.id);
  };
  const link =
    entry.id !== undefined
      ? html`<a href=${"#/item/" + entry.id} class="te-view-link" title=${entry.ref} onClick=${open}>${entry.name ?? entry.ref}</a>`
      : html`<span class="text-secondary">${entry.ref} <span class="badge text-bg-warning border">unresolved</span></span>`;
  return html`<span class="d-inline-flex align-items-center gap-1">
    ${link}
    ${attr !== undefined &&
      html`<span class="text-secondary small" title=${attr}>${attr}: ${valueText(entry.edge?.[attr] ?? null)}</span>`}
  </span>`;
};

/** A column value as render items — ref entries link by name, everything else prints its text. */
export const ValueCell = ({ value, col, onOpen }) =>
  html`<span class="d-inline-flex flex-wrap align-items-center gap-1">
    ${valueItems(value).map((it, i) =>
      it.ref
        ? html`<${RefEntry} key=${i} entry=${it.ref} attr=${attrOf(col)} onOpen=${onOpen} />`
        : html`<span key=${i}>${it.text}</span>`,
    )}
  </span>`;

/* ---- query grammar -------------------------------------------------------- */

const STALE_MS = 24 * 3600 * 1000;
const phaseIndex = (row) => {
  const phases = pack.primaryPack()?.phases ?? [];
  return phases.indexOf(row.phase ?? pack.phaseOf(row.status));
};
const phaseAt = (index) => pack.primaryPack()?.phases?.[index];
const isFinishedRow = (row) => phaseIndex(row) >= 4 || pack.isTerminal(row.status);
export { isFinishedRow };

const staleClaim = (claim, staleMs) =>
  !claim?.conflicted &&
  Date.now() - Date.parse(claim?.last_seen ?? claim?.claimed_at ?? "") > staleMs;

/** is:stuck — open work past max attempts, on a pausing status, or a stale claim. */
const isStuckRow = (row, ctx = {}) =>
  Boolean(
    !pack.isTerminal(row.status) &&
      !row.archived &&
      ((ctx.maxAttempts !== undefined && (row.attempts ?? 0) >= ctx.maxAttempts) ||
        pack.flagOf(row.status) === "pauses" ||
        (row.claim && staleClaim(row.claim, ctx.staleMs ?? STALE_MS))),
  );

/** The is:flag tests the generic screens know — unknown flags stay ignored like the old grammar. */
const flagTest = (row, name, ctx) => {
  const flags = {
    starred: (r) => Boolean(r.star_color || r.starred),
    claimed: (r) => Boolean(r.claim),
    unclaimed: (r) => !r.claim,
    blocked: (r) => Boolean(r.blocked),
    paused: (r) => Boolean(r.paused),
    plan: (r) => pack.typeFlag(r.type, "container"),
    source: (r) => pack.typeFlag(r.type, "source"),
    stuck: (r) => isStuckRow(r, ctx),
  };
  const donePhase = phaseAt(4);
  const closedPhase = phaseAt(5);
  if (donePhase) flags[donePhase] = (r) => phaseIndex(r) === 4;
  if (closedPhase) flags[closedPhase] = (r) => phaseIndex(r) === 5;
  return flags[name]?.(row) ?? true;
};

/**
 * The generic view filter: plain words hit rowHay, @holder narrows the
 * claim, #domain names a tag, and is:flag runs the shared flag tests —
 * is:stuck included. ctx carries {maxAttempts, staleMs} off /api/workspace.
 */
export const matchViewQuery = (row, query, ctx) => {
  const words = (query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = rowHay(row).toLowerCase();
  const holder = (row.claim?.holder ?? "").toLowerCase();
  return words.every((w) => {
    if (w === "@" || w === "#") return true;
    if (w.startsWith("is:")) return flagTest(row, w.slice(3), ctx);
    if (w.startsWith("@")) {
      const x = w.slice(1);
      return x.includes("@") ? holder.startsWith(x) : holder.startsWith(`${x}@`);
    }
    return hay.includes(w);
  });
};

/** Unique row statuses in pack order, then alpha — the filter chips' set. */
export const rowStatuses = (rows) => {
  const present = new Set((rows ?? []).map((r) => r.status).filter(Boolean));
  const order = pack.statuses();
  return [...present].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    if (ia !== ib) return (ia === -1 ? order.length : ia) - (ib === -1 ? order.length : ib);
    return a.localeCompare(b);
  });
};

export const StatusChips = ({ statuses, selected, onToggle }) =>
  html`<span class="d-inline-flex gap-1 flex-wrap">
    ${(statuses ?? []).map((s) =>
      html`<button key=${s} type="button"
        class=${`btn btn-sm ${selected?.has(s) ? "btn-primary" : "btn-outline-secondary"}`}
        title=${pack.statusLabel(s)}
        onClick=${(e) => {
          e.stopPropagation();
          onToggle(s);
        }}>${pack.statusLabel(s)}</button>`)}
  </span>`;

/* ---- row furniture --------------------------------------------------------- */

const planChipClass = (state) => `ps-${String(state).replaceAll("_", "-")}`;
const planChipText = (state) => String(state).replaceAll("_", " ");

/** The badges a generic row carries: claim, blocks, deps, domains, plan state/progress, participants. */
export const RowBadges = ({ row, progress }) => {
  const prog = row.plan_progress ?? progress ?? row.rollup_progress ?? row.idea_progress;
  const deps = row.depends_on ?? [];
  const related = row.idea_refs?.length ?? 0;
  return html`<span class="d-inline-flex align-items-center gap-1 flex-wrap">
    ${row.claim && html`<span class="av" title=${`${row.claim.holder}@${row.claim.machine}`}>${(row.claim.holder?.[0] ?? "?").toUpperCase()}</span>`}
    ${row.blocked && html`<span class="small text-warning-emphasis">blocked</span>`}
    ${row.paused && html`<span class="small text-warning-emphasis" title=${`paused — plan ${row.paused_by} is on hold`}>paused</span>`}
    ${deps.length > 0 && html`<span class="small text-secondary" title="depends on">← ${deps.join(", ")}</span>`}
    <${DomainTags} ds=${row.domains} />
    ${row.plan_state && html`<span class="plan-chip ${planChipClass(row.plan_state)}" title=${`plan ${row.plan_state} — derived from its parts`}>${planChipText(row.plan_state)}</span>`}
    ${prog && html`<span class="d-inline-flex align-items-center gap-1" title=${`${prog.done}/${prog.total} finished`}>
      <span class="progress" style=${{ width: "4.5rem", height: "0.5rem" }}>
        <span class="progress-bar bg-success" style=${{ width: `${prog.total ? (prog.done / prog.total) * 100 : 0}%` }}></span>
      </span>
      <span class="text-secondary small">${prog.done}/${prog.total}</span>
    </span>`}
    ${row.idea_state && html`<span class="plan-chip ${planChipClass(row.idea_state)}" title="state derived from the items that name this source">${planChipText(row.idea_state)}</span>`}
    ${(row.participants ?? []).map((p) => html`<span key=${p} class="badge text-bg-light">${p}</span>`)}
    ${row.idea_superseded && html`<span class="plan-chip ps-dropped" title="a newer source names it in supersedes, or every item made from it is closed">superseded</span>`}
    ${related > 0 && html`<span class="small text-secondary" title="items that name this row in relates">${related} related</span>`}
  </span>`;
};

/* ---- row actions ------------------------------------------------------------ */

const draftPhase = () => pack.primaryPack()?.phases?.[0];
const isDraftRow = (row) => pack.phaseIs(row.status, draftPhase()) || row.phase === draftPhase();

const CheckGlyph = () => html`
  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M12.736 3.97a.733.733 0 0 1 1.047 0c.286.289.29.756.01 1.05L7.88 12.01a.733.733 0 0 1-1.065.02L3.217 8.384a.757.757 0 0 1 0-1.06.733.733 0 0 1 1.047 0l3.052 3.093 5.4-6.425z"/>
  </svg>`;
const GraphGlyph = () => html`
  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M4.9 4.6 11.3 7.5M4.9 11.4l6.4-2.9" stroke="currentColor" stroke-width="1.1" fill="none"/>
    <circle cx="3.5" cy="3.5" r="2.2"/><circle cx="13" cy="8" r="2.2"/><circle cx="3.5" cy="12.5" r="2.2"/>
  </svg>`;
const ViewActBtn = ({ variant = "outline-secondary", title, disabled, onClick, children }) => html`
  <button class="btn btn-sm btn-${variant} act-btn" disabled=${disabled} title=${title} onClick=${onClick}>${children}</button>`;

const actionsKey = (row) =>
  [
    row.id,
    row.status,
    row.updated,
    row.star_color,
    row.claim?.holder,
    row.claim?.machine,
    row.claim?.last_seen,
    row.blocked,
    row.paused,
    row.plan_state,
    row.idea_state,
  ].join("|");

/** The kernel's admitted human actions for one row — fetched once per live row, refetched when row facts move. */
const useRowActions = (row) => {
  const [actions, setActions] = useState(null);
  const key = actionsKey(row);
  // finished or archived rows admit nothing worth a fetch — skip the call
  const live = !pack.isTerminal(row.status) && !row.archived;
  const load = () =>
    live
      ? api(`/api/items/${encodeURIComponent(row.id)}/actions`).then(
          (a) => setActions(a),
          () => setActions([]),
        )
      : Promise.resolve(setActions([]));
  useEffect(() => {
    if (!live) {
      setActions([]);
      return;
    }
    let alive = true;
    api(`/api/items/${encodeURIComponent(row.id)}/actions`).then(
      (a) => alive && setActions(a),
      () => alive && setActions([]),
    );
    return () => {
      alive = false;
    };
  }, [key, live]);
  return { actions, reload: load };
};

/**
 * The action set a generic row offers, as data — approve on drafts,
 * approve-all-draft-parts on a plan with draft parts, the graph on
 * containers/plans, the star the kernel admits and delete on a live row
 * that nothing holds a claim on. Pure so tests pin the set without a DOM.
 */
export const rowActionSet = (row, actions) => {
  const list = actions ?? [];
  const approve = isDraftRow(row) ? list.find((a) => a.ok && /approve/i.test(a.action)) : undefined;
  const starable = list.some((a) => (a.action === "star" || a.action === "unstar") && a.ok);
  const draftKids = (row.children ?? []).filter((c) => pack.phaseIs(c.status, draftPhase()));
  const draftIds = row.draft_children?.length ? row.draft_children : draftKids.map((c) => c.id);
  const approveParts = !isDraftRow(row) && draftIds.length > 0 ? { ids: draftIds, kids: draftKids } : undefined;
  const graph = pack.typeFlag(row.type, "container") || Boolean(row.plan_state);
  // delete only on live rows: a finished row is history — archive is its way out
  const remove = !row.claim && !pack.isTerminal(row.status) && !row.archived;
  return { approve, approveParts, graph, star: starable, remove };
};

/**
 * The compact action set a generic row offers: approve on drafts, approve
 * all draft parts on a plan, the dependency graph on containers, the star
 * the kernel admits and delete while nothing holds a claim.
 */
export const ViewRowActions = ({ row, reload }) => {
  const { actions, reload: reloadActions } = useRowActions(row);
  const acts = rowActionSet(row, actions);
  const act = async (action, body) => {
    try {
      itemStore.applyWrite(await post(`/api/items/${row.id}/${action}`, body));
    } catch (e) {
      toast(e.message);
      return;
    }
    await reload?.();
    await reloadActions();
  };
  const approveParts = async (e) => {
    e.stopPropagation();
    const { ids, kids } = acts.approveParts;
    const names = kids.length ? kids.map((c) => `${c.id} — ${c.title}`).join("\n") : ids.join("\n");
    if (!(await confirmDialog(`approve ${ids.length} draft part(s) of ${row.id}?`, names, { ok: `approve ${ids.length}` }))) return;
    const r = await post("/api/batch", { op: "approve", plan: row.id }).catch((err) => (toast(err.message), null));
    if (!r) return;
    if (r.skipped?.length) toast(`skipped ${r.skipped.length} — ${r.skipped.map((s) => `${s.id} (${s.reason})`).join(", ")}`);
    await reload?.();
  };
  const openGraph = (e) => {
    e.stopPropagation();
    nav(`graph/${row.id}`);
  };
  const remove = async (e) => {
    e.stopPropagation();
    const fileLabel = pack.typeFlag(row.type, "source") ? "source file" : "item file";
    if (!(await confirmDialog(`delete ${row.id}?`, `Its tracking and history entry go away. The ${fileLabel} stays as plain Markdown.`, { ok: "delete", danger: true }))) return;
    const reason = await promptDialog("delete reason", { label: "reason (optional)" });
    if (reason === null) return;
    try {
      itemStore.applyWrite(await post(`/api/items/${row.id}/delete`, { reason }));
      await reload?.();
    } catch (err) {
      toast(err.message);
    }
  };
  return html`<span class="d-inline-flex align-items-center gap-1 ms-auto te-view-acts" onClick=${(e) => e.stopPropagation()}>
    ${acts.star && html`<${StarBtn} i=${row} reload=${reload} />`}
    ${acts.approve && html`<${ViewActBtn} variant="primary" title="approve this draft — it becomes ready for agents"
      onClick=${(e) => {
        e.stopPropagation();
        act(acts.approve.action);
      }}><${CheckGlyph} /></${ViewActBtn}>`}
    ${acts.approveParts && html`<${ViewActBtn} variant="primary"
      title=${`approve the ${acts.approveParts.ids.length} draft part(s) of this plan — they become ready for agents`}
      onClick=${approveParts}><${CheckGlyph} /></${ViewActBtn}>`}
    ${acts.graph && html`<${ViewActBtn} title="open this plan's dependency graph" onClick=${openGraph}><${GraphGlyph} /></${ViewActBtn}>`}
    ${acts.remove && html`<${ViewActBtn} variant="outline-danger" title="delete — remove tracking, keep the file"
      onClick=${remove}><${TrashIcon} /></${ViewActBtn}>`}
  </span>`;
};

/** A finished tree: the row and every descendant sit on terminal statuses. */
export const treeFinished = (node) =>
  pack.isTerminal(node.status) && (node.children ?? []).every(treeFinished);

/** Convenience wrapper kept for callers that still pass a flat item row. */
export const RowActions = ViewRowActions;
