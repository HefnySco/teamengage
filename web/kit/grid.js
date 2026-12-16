// TE-0619 / PG2 — the grid row every aligned screen shares. The caller
// hands a column list ({key, cell, width, label?, max?, hide_below?});
// GridHeader and GridRow draw the same tracks so every row's cells line
// up. Cell types: ref, text, chip, state, progress, domains, problems,
// actions. The flexible column takes width "rest" (minmax(8rem,1fr)) — the
// title column: it is cut with an ellipsis, keeps room for the controls
// beside it, and carries the full value in its title attribute. A row never wraps; `depth` indents the whole row
// while the fixed right-hand columns keep their place; `hide_below`
// drops a column under that viewport width.
import { useEffect, useState } from "preact/hooks";
import { html } from "./html.js";
import { domainColor } from "./domains.js";
import { StatusBadge } from "./badges.js";
import * as pack from "../pack.js";
// the kit namespace, read lazily at render time: PG1 (TE-0618) adds
// PlanProblems to it — until that module lands the problems cell falls
// back to a dot. The cycle (index re-exports this file) is safe: nothing
// here touches kitNs during module evaluation.
import * as kitNs from "./index.js";

// the pack view spec a screen reads for its declared columns/group_by —
// a served screen cannot import web/pack.js itself, so the kit carries it
export { viewSpec } from "../pack.js";

// ---- columns ---------------------------------------------------------------

/**
 * The columns a row shows at `viewportWidth`: a column with `hide_below`
 * drops out under that width (at the width itself it stays). Each entry
 * gains a `label` (label ?? key) for the header.
 */
export const gridColumns = (columns, viewportWidth = Infinity) =>
  (columns ?? [])
    .filter((c) => c && (c.hide_below === undefined || viewportWidth >= c.hide_below))
    .map((c) => ({ label: c.key, ...c }));

/**
 * The grid-template-columns value for a column list at a viewport width.
 * width: a number is px, "rest" (or a missing width) is minmax(8rem,1fr) —
 * the title column — and any other string passes through verbatim.
 */
export const gridTemplate = (columns, viewportWidth = Infinity) =>
  gridColumns(columns, viewportWidth)
    .map((c) =>
      typeof c.width === "number"
        ? `${c.width}px`
        : c.width === undefined || c.width === "rest"
          ? "minmax(8rem,1fr)"
          : String(c.width),
    )
    .join(" ");

/** Viewport width for hide_below — `override` wins (tests, embeds);
 *  otherwise window.innerWidth, live on resize. No window → Infinity
 *  (nothing hides). */
const useViewportWidth = (override) => {
  const read = () =>
    override ??
    (typeof window !== "undefined" && typeof window.innerWidth === "number"
      ? window.innerWidth
      : Infinity);
  const [w, setW] = useState(read);
  useEffect(() => {
    setW(read());
    if (
      override !== undefined ||
      typeof window === "undefined" ||
      typeof window.addEventListener !== "function"
    )
      return;
    const onResize = () => setW(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [override]);
  return w;
};

// ---- cells -----------------------------------------------------------------

const full = (v) => (v === undefined || v === null ? "" : String(v));

// a plan row's lifecycle chip — same class/text rules as the badges module
const planChipClass = (state) => `ps-${String(state).replaceAll("_", "-")}`;
const planChipText = (state) => String(state).replaceAll("_", " ");

// a row counts as dropped when its plan state or its status sits in the
// pack's closed phase — plan_state names share status spellings, so both
// read through phaseIs (never a literal: the kernel guard scans web/)
const isDroppedRow = (row) =>
  [row?.plan_state, row?.status].some(
    (s) => s !== undefined && pack.phaseIs(s, pack.phaseMap().closed),
  );

const RefCell = ({ row, col }) => {
  const v = row[col.key] ?? row.id;
  return html`<span class="te-grid-ref" title=${full(v)}>${full(v)}</span>`;
};

const TextCell = ({ row, col }) => {
  const v = full(row[col.key]);
  return html`<span class="te-grid-text" title=${v}>${v}</span>`;
};

const ChipCell = ({ row, col }) => html`<span class="te-grid-chip">${full(row[col.key])}</span>`;

// state: a row with a derived status prints it (TE-0656 / D-0044), a
// container without one prints its derived plan state, any other row
// its status — one chip either way.
const StateCell = ({ row }) => {
  if (row?.derived_status) // a declared column emits null on rows without one
    return html`<${StatusBadge} status=${row.derived_status} type=${row.type} />`;
  if (row?.plan_state)
    return html`<span
      class=${`plan-chip ${planChipClass(row.plan_state)}`}
      title=${`plan ${row.plan_state} — derived from its parts`}
      >${planChipText(row.plan_state)}</span
    >`;
  if (row?.status === undefined) return null;
  return html`<${StatusBadge} status=${row.status} type=${row.type} />`;
};

// progress: a bar plus done/total; a dropped row gets the grey bar
const ProgressCell = ({ row, col }) => {
  const p = row[col.key] ?? row.plan_progress ?? row.progress;
  if (!p || p.total === undefined) return null;
  const pct = p.total ? Math.min(100, Math.max(0, (p.done / p.total) * 100)) : 0;
  return html`<span class="te-grid-progress">
    <span class="te-grid-bar"><i style=${{ width: `${pct}%` }}></i></span>
    <span class="te-grid-count">${p.done ?? 0}/${p.total}</span>
  </span>`;
};

// domains: at most `max` chips (the column's max), then +n — the same
// quiet chip the board cards wear, with the domain colour as the dot
const DomainsCell = ({ row, col }) => {
  const ds = row[col.key] ?? row.domains ?? [];
  const max = col.max ?? ds.length;
  const shown = ds.slice(0, max);
  return html`<span class="te-grid-domains">
    ${shown.map((d) => html`<span key=${d} class="triage-tag" style=${`--c:${domainColor(d)}`}><i></i>${d}</span>`)}
    ${ds.length > shown.length && html`<span class="te-grid-more">+${ds.length - shown.length}</span>`}
  </span>`;
};

// problems: PlanProblems from PG1 when the kit carries it, else a dot
// that only marks rows with open problems
const ProblemsCell = ({ row, col, onOpen }) => {
  const PlanProblems = kitNs.PlanProblems;
  const p = row[col.key] ?? row.plan_problems;
  if (typeof PlanProblems === "function")
    return html`<${PlanProblems} id=${row.id} p=${p} onOpen=${onOpen} />`;
  const open = p?.open ?? 0;
  return open > 0
    ? html`<span
        class="te-grid-dot te-grid-dot-open"
        title=${`${open} open problem${open === 1 ? "" : "s"}`}
      ></span>`
    : null;
};

// actions: the row menu trigger — the screen wires onActions(row, event)
const ActionsCell = ({ row, onActions }) =>
  html`<button
    type="button"
    class="te-grid-act"
    title="actions"
    onClick=${(e) => {
      e.stopPropagation();
      onActions?.(row, e);
    }}
  >
    ⋮
  </button>`;

const GridCell = ({ row, col, onOpen, onActions }) => {
  switch (col.cell) {
    case "ref":
      return html`<${RefCell} row=${row} col=${col} />`;
    case "text":
      return html`<${TextCell} row=${row} col=${col} />`;
    case "chip":
      return html`<${ChipCell} row=${row} col=${col} />`;
    case "state":
      return html`<${StateCell} row=${row} />`;
    case "progress":
      return html`<${ProgressCell} row=${row} col=${col} />`;
    case "domains":
      return html`<${DomainsCell} row=${row} col=${col} />`;
    case "problems":
      return html`<${ProblemsCell} row=${row} col=${col} onOpen=${onOpen} />`;
    case "actions":
      return html`<${ActionsCell} row=${row} onActions=${onActions} />`;
    case "custom":
      // the screen owns this cell — col.render({row, col, onOpen, onActions})
      return col.render ? col.render({ row, col, onOpen, onActions }) : null;
    default:
      // an unknown cell type falls back to text — the column still lines up
      return html`<${TextCell} row=${row} col=${col} />`;
  }
};

// ---- the two controls --------------------------------------------------------

/**
 * The column header row — same columns, same tracks as GridRow. `label`
 * on a column wins over its key.
 */
export const GridHeader = ({ columns, viewportWidth, class: cls }) => {
  const vw = useViewportWidth(viewportWidth);
  const cols = gridColumns(columns, vw);
  return html`<div
    class=${`te-grid te-grid-head${cls ? ` ${cls}` : ""}`}
    style=${{ gridTemplateColumns: gridTemplate(cols, vw) }}
    role="row"
  >
    ${cols.map((c) => html`<span key=${c.key} class="te-grid-head-cell" title=${full(c.label)}>${full(c.label)}</span>`)}
  </div>`;
};

/**
 * One grid row. `columns` is the column list (see gridColumns); `row` the
 * item — cells read row[col.key] with the type's own fallbacks (state
 * reads plan_state/status, progress plan_progress/progress, domains
 * domains, problems plan_problems). `depth` indents the whole row;
 * `onOpen(id)` fires on row click; `onActions(row, event)` on the ⋮.
 * `rowProps` spreads onto the row element (folder drag attributes).
 */
export const GridRow = ({
  columns,
  row,
  depth = 0,
  onOpen,
  onActions,
  viewportWidth,
  class: cls,
  rowProps,
}) => {
  const vw = useViewportWidth(viewportWidth);
  const cols = gridColumns(columns, vw);
  const dropped = isDroppedRow(row);
  return html`<div
    class=${`te-grid te-grid-row${dropped ? " is-dropped" : ""}${onOpen ? " te-grid-clickable" : ""}${cls ? ` ${cls}` : ""}`}
    style=${{
      gridTemplateColumns: gridTemplate(cols, vw),
      paddingLeft: `${0.75 + depth * 1.25}rem`,
    }}
    role="row"
    ...${rowProps}
    onClick=${onOpen ? () => onOpen(row?.id ?? row) : undefined}
  >
    ${cols.map((c) => html`<span key=${c.key} class=${`te-grid-cell te-grid-cell-${c.cell}`}><${GridCell} row=${row} col=${c} onOpen=${onOpen} onActions=${onActions} /></span>`)}
  </div>`;
};
