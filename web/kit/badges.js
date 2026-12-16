// The row badges and row actions every screen shares, moved out of
// web/views/common.js: one status mark, the type chip, the badge row and
// the compact human action set a generic row offers (approve on drafts,
// approve-all-draft-parts on a plan, graph on containers, the star the
// kernel admits, delete on a live unclaimed row).
import { useEffect, useRef, useState } from "preact/hooks";
import { html } from "./html.js";
import { api, nav, post } from "./net.js";
import { itemStore } from "../store.js";
import { confirmDialog, promptDialog, toast } from "../dialogs.js";
import * as pack from "../pack.js";
import { rowUiControls } from "../item-actions.js";
import { actionLabel, fireItemAction } from "./item-fire.js";
import { DomainTags } from "./domains.js";
import { StarBtn } from "./star.js";
import { GraphIcon, TrashIcon, uiActionIcon } from "./icons.js";
import { glossText } from "./glossary.js";

// the titled status mark app.js has always used — StatusBadge below is the
// quiet variant the generic rows carry; this one keeps the glossary tooltip
export const Badge = ({ s, type }) =>
  html`<span class="badge ${pack.statusBadge(s, type)}" title=${glossText(s)}>${pack.statusLabel(s, type)}</span>`;

export const StatusBadge = ({ status, type }) =>
  html`<span class=${`badge ${pack.statusBadge(status, type)}`}>${pack.statusLabel(status, type)}</span>`;

export const TypeChip = ({ type }) =>
  html`<span class=${`badge border ${pack.typeTint(type)}`}>${pack.typeLabel(type)}</span>`;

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

export const StatusChips = ({ statuses, selected, onToggle, type }) =>
  html`<span class="d-inline-flex gap-1 flex-wrap">
    ${(statuses ?? []).map((s) =>
      html`<button key=${s} type="button"
        class=${`btn btn-sm ${selected?.has(s) ? "btn-primary" : "btn-outline-secondary"}`}
        title=${pack.statusLabel(s, type)}
        onClick=${(e) => {
          e.stopPropagation();
          onToggle(s);
        }}>${pack.statusLabel(s, type)}</button>`)}
  </span>`;

/* ---- row actions ------------------------------------------------------------ */

const draftPhase = () => pack.primaryPack()?.phases?.[0];
const isDraftRow = (row) => pack.phaseIs(row.status, draftPhase()) || row.phase === draftPhase();

const CheckGlyph = () => html`
  <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M12.736 3.97a.733.733 0 0 1 1.047 0c.286.289.29.756.01 1.05L7.88 12.01a.733.733 0 0 1-1.065.02L3.217 8.384a.757.757 0 0 1 0-1.06.733.733 0 0 1 1.047 0l3.052 3.093 5.4-6.425z"/>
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

/**
 * The kernel's admitted human actions for one row. A row that already
 * carries `actions` (the view embedded them) uses them as-is — no fetch.
 * Otherwise the fetch waits until the row's action cell scrolls into
 * view, so opening a big list does not burst one request per row; the
 * refetches fire when row facts move, like before (TE-0659).
 */
const useRowActions = (row, hostRef) => {
  const embedded = Array.isArray(row?.actions) ? row.actions : null;
  const [actions, setActions] = useState(embedded);
  const [shown, setShown] = useState(false);
  const key = actionsKey(row);
  // finished or archived rows admit nothing worth a fetch — skip the call
  const live = embedded === null && !pack.isTerminal(row.status) && !row.archived;
  useEffect(() => {
    if (embedded !== null) {
      setActions(embedded);
      return;
    }
    if (!live || shown) return;
    const el = hostRef?.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setShown(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((en) => en.isIntersecting)) {
          setShown(true);
          io.disconnect();
        }
      },
      { rootMargin: "300px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [key, live, shown, embedded]);
  useEffect(() => {
    if (embedded !== null || !live || !shown) return;
    let alive = true;
    api(`/api/items/${encodeURIComponent(row.id)}/actions`).then(
      (a) => alive && setActions(a),
      () => alive && setActions([]),
    );
    return () => {
      alive = false;
    };
  }, [key, live, shown, embedded]);
  const reload = () =>
    live && shown && embedded === null
      ? api(`/api/items/${encodeURIComponent(row.id)}/actions`).then(
          (a) => setActions(a),
          () => setActions([]),
        )
      : Promise.resolve();
  return { actions, reload };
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

export const RowQuickActions = ({ row, star = true, graph }) => {
  const showGraph = graph ?? (pack.typeFlag(row.type, "container") || Boolean(row.plan_state));
  if (!star && !showGraph) return null;
  const openGraph = (e) => {
    e.stopPropagation();
    nav(`graph/${row.id}`);
  };
  return html`<span class="te-row-quick" onClick=${(e) => e.stopPropagation()}>
    ${star && html`<${StarBtn} i=${row} />`}
    ${showGraph && html`<button type="button" class="icon-btn te-row-graph" title="open this plan's dependency graph" aria-label="open this plan's dependency graph" onClick=${openGraph}><${GraphIcon} /></button>`}
  </span>`;
};

/**
 * The compact action set a generic row offers: the pack's ui-hinted
 * actions the kernel admits (start, park, done — TE-0659), approve on
 * drafts, approve all draft parts on a plan, the dependency graph on
 * containers, the star the kernel admits and delete while nothing holds
 * a claim. A hinted control that duplicates the fixed approve (same
 * action) yields to it — one button per call.
 */
export const ViewRowActions = ({ row, reload, omit = [] }) => {
  const hostRef = useRef(null);
  const { actions, reload: reloadActions } = useRowActions(row, hostRef);
  const acts = rowActionSet(row, actions);
  const omitted = new Set(omit);
  // the pack's hinted controls, in action_groups order — refused entries
  // never draw on a row (TE-0659)
  const hinted = rowUiControls(actions, pack.actionGroups());
  const approve =
    acts.approve && hinted.some(({ a }) => a.action === acts.approve.action) ? undefined : acts.approve;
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
  const fire = (a, h) => (e) => {
    e.stopPropagation();
    fireItemAction({
      id: row.id,
      a,
      h,
      claim: row.claim,
      after: async () => {
        await reload?.();
        await reloadActions();
      },
    });
  };
  return html`<span class="d-inline-flex align-items-center gap-1 ms-auto te-view-acts" ref=${hostRef} onClick=${(e) => e.stopPropagation()}>
    ${hinted.map(({ a, h }, i) => {
      const Icon = uiActionIcon(h.icon);
      return html`<${ViewActBtn} key=${`ui-${i}`} variant=${h.variant ?? "outline-secondary"} title=${actionLabel(a, h)}
        onClick=${fire(a, h)}><${Icon} /></${ViewActBtn}>`;
    })}
    ${!omitted.has("star") && acts.star && html`<${StarBtn} i=${row} reload=${reload} />`}
    ${approve && html`<${ViewActBtn} variant="primary" title="approve this draft — it becomes ready for agents"
      onClick=${(e) => {
        e.stopPropagation();
        act(approve.action);
      }}><${CheckGlyph} /></${ViewActBtn}>`}
    ${acts.approveParts && html`<${ViewActBtn} variant="primary"
      title=${`approve the ${acts.approveParts.ids.length} draft part(s) of this plan — they become ready for agents`}
      onClick=${approveParts}><${CheckGlyph} /></${ViewActBtn}>`}
    ${!omitted.has("graph") && acts.graph && html`<${ViewActBtn} title="open this plan's dependency graph" onClick=${openGraph}><${GraphIcon} /></${ViewActBtn}>`}
    ${acts.remove && html`<${ViewActBtn} variant="outline-danger" title="delete — remove tracking, keep the file"
      onClick=${remove}><${TrashIcon} /></${ViewActBtn}>`}
  </span>`;
};

/** Convenience wrapper kept for callers that still pass a flat item row. */
export const RowActions = ViewRowActions;
