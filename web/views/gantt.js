// TE-0641 / G2 — the generic gantt screen: /api/view/<id> answers the
// gantt shape (bars or group_by bands, finish-to-start links and the
// unscheduled list — src/core/pack/view.ts) and this module hands it to
// the kit's GanttChart, the one control pack screens share. The toolbar
// carries the shared query grammar like the other generic views; a bar
// survives the query when it matches or a descendant does, the same rule
// the tree applies.
import { useMemo, useState } from "preact/hooks";
import { html, GanttChart, loadSearch, SmartSearch } from "../kit/index.js";
import { tk } from "../i18n.js";
import { matchViewQuery } from "./common.js";

/** Every bar in the forest — the search pool and the row count. */
const allBars = (bars, out = []) => {
  for (const b of bars ?? []) {
    out.push(b);
    allBars(b.children, out);
  }
  return out;
};

/** A bar survives the query when it matches or a descendant does — ancestors stay so the match is reachable. */
const filterBars = (bars, keep) =>
  (bars ?? [])
    .map((b) => ({ ...b, children: filterBars(b.children, keep) }))
    .filter((b) => keep(b) || b.children.length > 0);

export const GanttView = ({ data, onOpen, reload, searchCtx, searchKey }) => {
  const [q, setQ] = useState(() => loadSearch(searchKey ?? ""));
  const bands = data?.bands;
  const bars = data?.bars ?? [];
  const links = data?.links ?? [];
  const unscheduled = data?.unscheduled ?? [];
  const keep = useMemo(() => (b) => matchViewQuery(b, q, searchCtx), [q, searchCtx]);
  const fBars = useMemo(() => (bands === undefined ? filterBars(bars, keep) : bars), [bars, bands, keep]);
  const fBands = useMemo(
    () => bands?.map((bd) => ({ ...bd, bars: filterBars(bd.bars, keep) })).filter((bd) => bd.bars.length > 0),
    [bands, keep],
  );
  const fUnscheduled = useMemo(() => unscheduled.filter(keep), [unscheduled, keep]);
  const everyBar = useMemo(() => allBars(bands === undefined ? bars : bands.flatMap((bd) => bd.bars)), [bands, bars]);
  const pool = useMemo(() => [...everyBar, ...unscheduled], [everyBar, unscheduled]);
  // Enter opens the item when the query hits exactly one row
  const queryHits = useMemo(() => pool.filter(keep), [pool, keep]);
  const total = everyBar.length + unscheduled.length;
  const shown =
    allBars(bands === undefined ? fBars : (fBands ?? []).flatMap((bd) => bd.bars)).length + fUnscheduled.length;
  const viewId = data?.view?.id;
  return html`
    <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
      <h2 class="h5 mb-0 me-2"><code>${viewId ?? ""}</code></h2>
      <${SmartSearch} refresh=${reload} query=${q} onQuery=${setQ} storageKey=${searchKey}
        pool=${pool} placeholder=${tk("filterRows")}
        onEnter=${() => queryHits.length === 1 && onOpen(queryHits[0].id)} />
      <span class="text-secondary small ms-auto">${shown}${shown === total ? "" : ` / ${total}`}</span>
    </div>
    ${!total && html`<p class="text-secondary">${tk("viewEmpty")}</p>`}
    ${total > 0 && !shown && html`<p class="text-secondary">${tk("noRowsMatch")}</p>`}
    ${shown > 0 && html`<${GanttChart}
      bars=${bands === undefined ? fBars : undefined}
      bands=${fBands}
      links=${links}
      unscheduled=${fUnscheduled}
      onOpen=${onOpen}
      foldKey=${`gantt:${viewId}`} />`}
  `;
};
