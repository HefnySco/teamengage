// TE-0543 / SV7 — the small pieces the generic view screens share: one
// stored column value → display text, the status/type chips a row or
// tree node prints, the row furniture (claim, deps, domains, plan state,
// progress, participants) and the human row actions the item admits.
// DOM-free like pack.js so tests can exercise the formatting and the
// query grammar without a browser.
// The shared controls themselves — StatusBadge/TypeChip/StatusChips,
// RowBadges, the row actions — live in the screen kit (web/kit/) since
// TE-0575; screens import them from ../kit/index.js.
import { html, matchSearch } from "../kit/index.js";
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

/** TE-0656 / D-0044 — the status a row shows and filters on: the pack-declared derived status where the type has one, else the stored status. */
export const rowStatus = (row) => row?.derived_status ?? row?.status;

/** The haystack a list filter box searches — id, title, kind words and every column value. */
export const rowHay = (row) =>
  [
    row.id,
    row.title,
    rowStatus(row),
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

/**
 * Value columns the row badges already print — `domains` is a meta field
 * and the blocking relation's `field` is read off the pack, so no pack
 * literal sits here (kernel-guard). Skipping them keeps one tag per fact.
 */
export const badgeColumns = () => {
  // derived_status prints through the row's status badge (TE-0656)
  const out = new Set(["domains", "derived_status"]);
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
// TE-0576 / PS2 — the grammar itself (words, @holder, #domain, is:flag,
// in:<plan>) lives in the kit's matchSearch; this module keeps only the
// view-local haystack (rowHay) and the finished-row test. is:stuck and
// the flag table moved to web/kit/search.js with it.

const phaseIndex = (row) => {
  const phases = pack.primaryPack()?.phases ?? [];
  const st = rowStatus(row);
  return phases.indexOf(row.phase ?? pack.phaseOf(st) ?? pack.phaseOf(row.status));
};
export const isFinishedRow = (row) => {
  const st = rowStatus(row);
  return phaseIndex(row) >= 4 || pack.isTerminal(st) || pack.isTerminal(row.status);
};

/**
 * The generic view filter: the shared grammar (matchSearch) over rowHay —
 * plain words, @holder, #domain, is:flags and in:<plan>. ctx carries
 * {maxAttempts, staleMs} off /api/workspace for is:stuck.
 */
export const matchViewQuery = (row, query, ctx) => matchSearch(row, query, { ...ctx, hay: rowHay });

/** Unique row statuses in pack order, then alpha — the filter chips' set. Rows with a derived status chip on the derived name. */
export const rowStatuses = (rows) => {
  const present = new Set((rows ?? []).map((r) => rowStatus(r)).filter(Boolean));
  const order = pack.statuses();
  return [...present].sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    if (ia !== ib) return (ia === -1 ? order.length : ia) - (ib === -1 ? order.length : ib);
    return a.localeCompare(b);
  });
};

/* ---- row furniture and row actions live in the screen kit -------------------
 * StatusChips, RowBadges, rowActionSet, ViewRowActions and RowActions moved
 * to web/kit/badges.js (TE-0575) — screens import them from ../kit/index.js.
 * What stays here is the view-local grammar: value/ref cells, the query
 * matcher, status ordering and the finished-tree test.
 */

/** A finished tree: the row and every descendant sit on terminal statuses — the derived status where a type declares one (TE-0656). */
export const treeFinished = (node) =>
  pack.isTerminal(rowStatus(node)) && (node.children ?? []).every(treeFinished);
