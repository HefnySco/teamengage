// TE-0554 / SV11 — the generic board screen: /api/view/<id> answers the
// board as phase groups of lanes of rows (src/core/pack/view.ts). This
// module renders one column per phase group, a labelled block per lane
// inside it and one card per row; clicking a card opens its item page
// through the same onOpen the other pages use. Cards carry the shared
// row badges and the actions the item admits. Same column/card classes
// the bespoke board uses — no new CSS.
import { useMemo, useState } from "preact/hooks";
import { html, loadSearch, SmartSearch, RowBadges, StatusBadge, TypeChip, ViewRowActions, useFolders, useFolderFilter, itemInFolderFilter, clearFolderFilter } from "../kit/index.js";
import { tk } from "../i18n.js";
import { Windowed } from "./window.js";
import {
  matchViewQuery,
  valueEntries,
  ValueCell,
} from "./common.js";

const BoardCard = ({ row, onOpen, reload, mref }) => html`
  <div class="card bcard p-2" ref=${mref} onClick=${() => onOpen(row.id)}>
    <div class="d-flex align-items-center gap-1 flex-wrap">
      <a href=${"#/item/" + row.id} class="id" onClick=${(e) => { e.preventDefault(); e.stopPropagation(); onOpen(row.id); }}>${row.id}</a>
      <${TypeChip} type=${row.type} />
      <span class="ms-auto"><${StatusBadge} status=${row.status} /></span>
    </div>
    <div class="bcard-title">${row.title}</div>
    <${RowBadges} row=${row} />
    ${valueEntries(row).length > 0 && html`
      <div class="bcard-meta d-flex align-items-center gap-1 flex-wrap">
        ${valueEntries(row).map(([k, v]) =>
          html`<span key=${k} class="badge text-bg-secondary border" title=${k}>${k}: <${ValueCell} value=${v} col=${k} onOpen=${onOpen} /></span>`)}
      </div>`}
    <div class="d-flex justify-content-end"><${ViewRowActions} row=${row} reload=${reload} /></div>
  </div>`;

/** One lane's cards, led by a label when the lane has a name (or there is more than one). */
const LaneRows = ({ lane, rows, showLabel, onOpen, reload }) => html`
  ${showLabel && html`<div class="small fw-semibold text-secondary pt-1">${lane ?? "—"} <span class="text-body-tertiary">${rows.length}</span></div>`}
  <${Windowed} items=${rows} estimate=${60} first=${40} overscan=${8}>
    ${(r, i, rowRef) => html`<${BoardCard} key=${r.id} row=${r} onOpen=${onOpen} reload=${reload} mref=${rowRef} />`}
  </${Windowed}>`;

export const BoardView = ({ data, onOpen, reload, searchCtx, searchKey }) => {
  const [q, setQ] = useState(() => loadSearch(searchKey ?? ""));
  const groups = data?.groups ?? [];
  // TE-0544 / SV8 — the folder sidebar filters this view when its page
  // name is the view id (or its #/v/<id> route), same rule as tree/list
  const { data: folderData } = useFolders();
  const folderFilter = useFolderFilter();
  const viewId = data?.view?.id;
  const folderActive =
    folderFilter && (folderFilter.page === viewId || folderFilter.page === `v/${viewId}`) ? folderFilter : null;
  const shown = useMemo(
    () =>
      groups
        .map((g) => ({
          ...g,
          lanes: g.lanes
            .map((l) => ({
              ...l,
              rows: l.rows.filter(
                (r) =>
                  (!folderActive || itemInFolderFilter(folderData, folderActive, r.id)) &&
                  matchViewQuery(r, q, searchCtx),
              ),
            }))
            .filter((l) => l.rows.length > 0 || (!q && !folderActive)),
        }))
        .filter((g) => g.lanes.length > 0),
    [groups, q, folderActive, folderData, searchCtx],
  );
  const total = shown.reduce((n, g) => n + g.lanes.reduce((m, l) => m + l.rows.length, 0), 0);
  // Enter opens the item when the query hits exactly one row
  const pool = useMemo(
    () => groups.flatMap((g) => g.lanes.flatMap((l) => l.rows)),
    [groups],
  );
  const queryHits = useMemo(
    () => pool.filter((r) => matchViewQuery(r, q, searchCtx)),
    [pool, q, searchCtx],
  );
  return html`
    <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
      <h2 class="h5 mb-0 me-2"><code>${data?.view?.id ?? ""}</code></h2>
      <${SmartSearch} refresh=${reload} query=${q} onQuery=${setQ} storageKey=${searchKey}
        pool=${pool} placeholder=${tk("filterRows")}
        onEnter=${() => queryHits.length === 1 && onOpen(queryHits[0].id)} />
      ${folderActive && html`<button class="btn btn-sm btn-outline-info py-0" title=${folderActive.label}
        onClick=${clearFolderFilter}>${folderActive.label} ×</button>`}
      <span class="text-secondary small ms-auto">${total}</span>
    </div>
    ${!groups.length && html`<p class="text-secondary">${tk("viewEmpty")}</p>`}
    ${groups.length > 0 && !total && html`<p class="text-secondary">${tk("noRowsMatch")}</p>`}
    ${shown.length > 0 && html`<div class="board-cols">
      ${shown.map((g) => {
        const count = g.lanes.reduce((n, l) => n + l.rows.length, 0);
        const multiLane = g.lanes.length > 1 || g.lanes.some((l) => l.lane !== null);
        return html`<div class="board-col" key=${g.phase}>
          <div class="col-hd"><span>${g.phase ? g.phase.replaceAll("_", " ") : "—"}</span> <span class="n">${count}</span></div>
          <div class="col-body">
            ${g.lanes.map((l) => html`<${LaneRows} key=${l.lane ?? ""} lane=${l.lane} rows=${l.rows} showLabel=${multiLane} onOpen=${onOpen} reload=${reload} />`)}
          </div>
        </div>`;
      })}
    </div>`}
  `;
};
