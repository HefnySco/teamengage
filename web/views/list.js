// TE-0543 / SV7 — the generic list screen: /api/view/<id> answers flat
// rows (id, title, status, phase, the row furniture and one values entry
// per declared column). This module renders them as a table with the
// shared query grammar (words, @holder, #domain, is:flags), status
// filter chips, a finished-rows toggle, sortable headers and the row
// actions the item admits. Scorecard views share the row shape.
import { useMemo, useState } from "preact/hooks";
import { html, loadSearch, RowBadges, SmartSearch, StatusBadge, StatusChips, TypeChip, ViewRowActions, useFolders, useFolderFilter, itemInFolderFilter, clearFolderFilter } from "../kit/index.js";
import { t, tk } from "../i18n.js";
import { Windowed } from "./window.js";
import {
  badgeColumns,
  isFinishedRow,
  matchViewQuery,
  rowStatuses,
  valueSortText,
  ValueCell,
  attrOf,
} from "./common.js";

const FIXED = ["id", "title", "status", "type", "phase"];

const cellOf = (row, key) =>
  FIXED.includes(key) ? row[key] : row.values?.[key];

/** Column sort: nulls always last, numbers numerically, the rest as text. */
const compareCells = (a, b) => {
  if (a === null || a === undefined) return b === null || b === undefined ? 0 : 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
};

const sortRows = (rows, sort) => {
  if (!sort) return rows;
  const dir = sort.dir;
  const attr = attrOf(sort.key);
  return [...rows].sort((ra, rb) => {
    const d = compareCells(
      valueSortText(cellOf(ra, sort.key), attr),
      valueSortText(cellOf(rb, sort.key), attr),
    );
    return d === 0 ? compareCells(ra.id, rb.id) : d * dir;
  });
};

const Cell = ({ row, col, onOpen }) => {
  if (col === "status") return html`<${StatusBadge} status=${row.derived_status ?? row.status} type=${row.type} />`;
  if (col === "type") return html`<${TypeChip} type=${row.type} />`;
  if (col === "id")
    return html`<a href=${"#/item/" + row.id} class="id text-nowrap te-view-link" onClick=${(e) => { e.preventDefault(); e.stopPropagation(); onOpen(row.id); }}>${row.id}</a>`;
  return html`<${ValueCell} value=${cellOf(row, col)} col=${col} onOpen=${onOpen} />`;
};

// the windowed spacer as a table row — one cell spanning every column
const tablePad = (h, key, cols) =>
  html`<tr key=${key} class="te-win-space"><td colspan=${cols} style=${{ height: `${h}px` }}></td></tr>`;

export const ListView = ({ data, spec, onOpen, reload, searchCtx, searchKey }) => {
  const [q, setQ] = useState(() => loadSearch(searchKey ?? ""));
  const [sort, setSort] = useState(null); // {key, dir}
  const [statusSel, setStatusSel] = useState(() => new Set());
  // TE-0817: a view may declare show_finished — its finished state is a
  // standing the human watches, so the rows list by default
  const [showDone, setShowDone] = useState(() => spec?.show_finished === true);
  const rows = data?.rows ?? [];
  // TE-0544 / SV8 — the folder sidebar filters this view when its page
  // name is the view id (or its #/v/<id> route)
  const { data: folderData } = useFolders();
  const folderFilter = useFolderFilter();
  const viewId = data?.view?.id;
  const folderActive =
    folderFilter && (folderFilter.page === viewId || folderFilter.page === `v/${viewId}`) ? folderFilter : null;
  const folderRows = useMemo(
    () => rows.filter((r) => !folderActive || itemInFolderFilter(folderData, folderActive, r.id)),
    [rows, folderActive, folderData],
  );
  const statuses = useMemo(() => rowStatuses(folderRows), [folderRows]);
  const toggleStatus = (s) =>
    setStatusSel((cur) => {
      const next = new Set(cur);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      return next;
    });
  // the declaration's column order wins; a missing spec falls back to the
  // keys the first rows carry (same insertion order the engine wrote).
  // Badge-covered columns (domains, the blocking field) are skipped —
  // the row badges print them once.
  const columns = useMemo(() => {
    const skip = badgeColumns();
    const seen = [...(spec?.columns ?? [])];
    for (const r of rows) for (const k of Object.keys(r.values ?? {})) if (!seen.includes(k)) seen.push(k);
    return seen.filter((c) => !FIXED.includes(c) && !skip.has(c));
  }, [spec, data]);
  const heads = ["id", "title", "status", "type", ...columns];
  const shown = useMemo(
    () =>
      sortRows(
        folderRows.filter(
          (r) =>
            matchViewQuery(r, q, searchCtx) &&
            (!statusSel.size || statusSel.has(r.derived_status ?? r.status)) &&
            (showDone || !isFinishedRow(r)),
        ),
        sort,
      ),
    [folderRows, q, sort, statusSel, showDone, searchCtx],
  );
  const toggleSort = (key) =>
    setSort((cur) => (cur?.key === key ? { key, dir: -cur.dir } : { key, dir: 1 }));
  const arrow = (key) => (sort?.key === key ? (sort.dir > 0 ? " ↑" : " ↓") : "");
  // Enter opens the item when the query hits exactly one row
  const queryHits = useMemo(
    () => folderRows.filter((r) => matchViewQuery(r, q, searchCtx)),
    [folderRows, q, searchCtx],
  );
  return html`
    <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
      <h2 class="h5 mb-0 me-2"><code>${data?.view?.id ?? ""}</code></h2>
      <${SmartSearch} refresh=${reload} query=${q} onQuery=${setQ} storageKey=${searchKey}
        pool=${folderRows} placeholder=${tk("filterRows")}
        onEnter=${() => queryHits.length === 1 && onOpen(queryHits[0].id)}>
        <${StatusChips} statuses=${statuses} selected=${statusSel} onToggle=${toggleStatus}
          type=${spec?.types?.length === 1 ? String(spec.types[0]).split(":").pop() : undefined} />
        <button type="button" class="btn btn-sm btn-outline-secondary" title="show finished rows"
          onClick=${() => setShowDone((v) => !v)}>${showDone ? "–" : "+"} ${t("finished")}</button>
      </${SmartSearch}>
      ${folderActive && html`<button class="btn btn-sm btn-outline-info py-0" title=${folderActive.label}
        onClick=${clearFolderFilter}>${folderActive.label} ×</button>`}
      <span class="text-secondary small ms-auto">${shown.length} / ${rows.length}</span>
    </div>
    ${!rows.length && html`<p class="text-secondary">${tk("viewEmpty")}</p>`}
    ${rows.length > 0 && !shown.length && html`<p class="text-secondary">${tk("noRowsMatch")}</p>`}
    ${shown.length > 0 && html`<div class="table-responsive te-view-list"><table class="table table-sm align-middle te-view-list-table">
      <thead><tr>
        ${heads.map((h) => html`<th key=${h} class="text-nowrap">
          <a href="#" class="te-view-sort" onClick=${(e) => { e.preventDefault(); toggleSort(h); }}>${h}${arrow(h)}</a>
        </th>`)}
        <th></th>
      </tr></thead>
      <tbody>
        <${Windowed} items=${shown} estimate=${34} first=${40} overscan=${10}
          pad=${(h, key) => tablePad(h, key, heads.length + 1)}>
          ${(r, i, rowRef) => html`<tr key=${r.id} ref=${rowRef} class="te-view-row" onClick=${() => onOpen(r.id)}>
            ${heads.map((h) => html`<td key=${h}>${h === "title"
              ? html`<div class="fw-semibold">${r.title}</div><${RowBadges} row=${r} />`
              : html`<${Cell} row=${r} col=${h} onOpen=${onOpen} />`}</td>`)}
            <td class="text-nowrap"><${ViewRowActions} row=${r} reload=${reload} /></td>
          </tr>`}
        </${Windowed}>
      </tbody>
    </table></div>`}
  `;
};
