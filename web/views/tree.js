// TE-0543 / SV7 — the generic tree screen: /api/view/<id> answers the
// pack-declared forest (roots → children, progress on containers, one
// values entry per declared column) and this module renders it with
// per-node expand/collapse, the shared query grammar, status filter
// chips, a finished-roots toggle and the row furniture/actions the
// item admits. Clicking a node opens its item page through the same
// onOpen the other pages use.
import { useMemo, useState } from "preact/hooks";
import { html, ItemKindIcon, loadSearch, RowBadges, SmartSearch, StatusBadge, StatusChips, TypeChip, ViewRowActions, useFolders, useFolderFilter, itemInFolderFilter, clearFolderFilter } from "../kit/index.js";
import { t, tk } from "../i18n.js";
import * as pack from "../pack.js";
import { Windowed } from "./window.js";
import {
  matchViewQuery,
  quietColumns,
  rowStatuses,
  treeFinished,
  valueEntries,
  ValueCell,
} from "./common.js";

/** Every node in the forest — the status chips' set. */
const allNodes = (nodes, out = []) => {
  for (const n of nodes ?? []) {
    out.push(n);
    allNodes(n.children, out);
  }
  return out;
};

/** Every node id in the forest — the collapse-all set and the progress of expand/collapse. */
const allNodeIds = (nodes, out = []) => {
  for (const n of nodes ?? []) {
    out.push(n.id);
    allNodeIds(n.children, out);
  }
  return out;
};

/** A node survives when it matches the query+status pick, or a descendant does — ancestors stay so the match is reachable. */
const filterTree = (nodes, keep) =>
  (nodes ?? [])
    .map((n) => ({ ...n, children: filterTree(n.children, keep) }))
    .filter((n) => keep(n) || n.children.length > 0);

/** A row with a plan state shows its plan chip (derived from its parts); any other row shows its status once. TE-0656: a derived status is the shown status. */
const RowStatus = ({ node }) => {
  const st = node.derived_status ?? node.status;
  if (node.plan_state && node.derived_status === undefined) return "";
  const label = String(pack.statusLabel(st, node.type)).toLowerCase();
  const phaseShown = node.phase && node.phase !== st && String(node.phase).toLowerCase() !== label;
  return html`<${StatusBadge} status=${st} type=${node.type} />
    ${phaseShown ? html`<span class="badge text-bg-light border small" title="phase">${node.phase}</span>` : ""}`;
};

const TreeRow = ({ f, closed, onToggle, onOpen, reload, mref, quiet }) => {
  const { node, depth } = f;
  const kids = node.children ?? [];
  const shut = closed.has(node.id);
  return html`<div ref=${mref}>
    <div class="d-flex align-items-center gap-1 py-1 flex-wrap te-view-row" style=${{ paddingInlineStart: `${depth * 1.25}rem` }}
      onClick=${() => onOpen(node.id)}>
      ${kids.length
        ? html`<button type="button" class="btn btn-sm btn-link p-0 te-tree-toggle" title=${shut ? t("expand") : t("collapse")}
            onClick=${(e) => { e.stopPropagation(); onToggle(node.id); }}>${shut ? "▸" : "▾"}</button>`
        : html`<span class="text-secondary px-1">·</span>`}
      <${ItemKindIcon} i=${node} />
      <a href=${"#/item/" + node.id} class="te-view-link fw-medium" onClick=${(e) => { e.preventDefault(); e.stopPropagation(); onOpen(node.id); }}>${node.id}</a>
      <span class="text-secondary small">${node.title}</span>
      <${TypeChip} type=${node.type} />
      <${RowStatus} node=${node} />
      <${RowBadges} row=${node} progress=${node.progress} />
      ${valueEntries(node, quiet).map(([k, v]) =>
        html`<span key=${k} class="badge text-bg-secondary border small" title=${k}>${k}: <${ValueCell} value=${v} col=${k} onOpen=${onOpen} /></span>`)}
      <${ViewRowActions} row=${node} reload=${reload} />
    </div>
  </div>`;
};

/** The forest flattened to visible rows in display order — collapsed subtrees drop out, so windowing sees exactly what would paint. */
const flatRows = (roots, closed) => {
  const out = [];
  const walk = (nodes, depth) => {
    for (const n of nodes ?? []) {
      out.push({ node: n, depth, key: n.id });
      if (!closed.has(n.id)) walk(n.children, depth + 1);
    }
  };
  walk(roots, 0);
  return out;
};

export const TreeView = ({ data, onOpen, reload, searchCtx, searchKey }) => {
  // closed holds collapsed node ids — the forest starts fully expanded
  const [closed, setClosed] = useState(() => new Set());
  const [q, setQ] = useState(() => loadSearch(searchKey ?? ""));
  const [statusSel, setStatusSel] = useState(() => new Set());
  const [showDone, setShowDone] = useState(false);
  // TE-0544 / SV8 — the folder sidebar filters this view when its page
  // name is the view id (or its #/v/<id> route); roots carry their whole
  // subtree, the same rule the bespoke plans page used
  const { data: folderData } = useFolders();
  const folderFilter = useFolderFilter();
  const viewId = data?.view?.id;
  const folderActive =
    folderFilter && (folderFilter.page === viewId || folderFilter.page === `v/${viewId}`) ? folderFilter : null;
  const allRoots = data?.roots ?? [];
  const folderRoots = useMemo(
    () => (folderActive ? allRoots.filter((r) => itemInFolderFilter(folderData, folderActive, r.id)) : allRoots),
    [allRoots, folderActive, folderData],
  );
  const everyNode = useMemo(() => allNodes(folderRoots), [folderRoots]);
  const statuses = useMemo(() => rowStatuses(everyNode), [everyNode]);
  // a column with one value (or none) on the whole forest prints no chip
  const quiet = useMemo(() => quietColumns(everyNode), [everyNode]);
  const toggleStatus = (s) =>
    setStatusSel((cur) => {
      const next = new Set(cur);
      if (next.has(s)) next.delete(s);
      else next.add(s);
      return next;
    });
  const roots = useMemo(() => {
    const keep = (n) =>
      matchViewQuery(n, q, searchCtx) && (!statusSel.size || statusSel.has(n.derived_status ?? n.status));
    const tree = filterTree(folderRoots, keep);
    return showDone ? tree : tree.filter((r) => !treeFinished(r));
  }, [folderRoots, q, statusSel, showDone, searchCtx]);
  const ids = useMemo(() => allNodeIds(roots), [roots]);
  const flat = useMemo(() => flatRows(roots, closed), [roots, closed]);
  // Enter opens the item when the query hits exactly one node
  const queryHits = useMemo(
    () => everyNode.filter((n) => matchViewQuery(n, q, searchCtx)),
    [everyNode, q, searchCtx],
  );
  const toggle = (id) =>
    setClosed((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return html`
    <div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
      <h2 class="h5 mb-0 me-2"><code>${data?.view?.id ?? ""}</code></h2>
      <${SmartSearch} refresh=${reload} query=${q} onQuery=${setQ} storageKey=${searchKey}
        pool=${everyNode} placeholder=${tk("filterRows")}
        onEnter=${() => queryHits.length === 1 && onOpen(queryHits[0].id)}>
        <${StatusChips} statuses=${statuses} selected=${statusSel} onToggle=${toggleStatus} />
        <button type="button" class="btn btn-sm btn-outline-secondary" title="show finished plans"
          onClick=${() => setShowDone((v) => !v)}>${showDone ? "–" : "+"} ${t("finished")}</button>
        <button type="button" class="btn btn-sm btn-outline-secondary" onClick=${() => setClosed(new Set(ids))}>${tk("collapseAll")}</button>
        <button type="button" class="btn btn-sm btn-outline-secondary" onClick=${() => setClosed(new Set())}>${tk("expandAll")}</button>
      </${SmartSearch}>
      ${folderActive && html`<button class="btn btn-sm btn-outline-info py-0" title=${folderActive.label}
        onClick=${clearFolderFilter}>${folderActive.label} ×</button>`}
      <span class="text-secondary small ms-auto">${ids.length}</span>
    </div>
    ${!roots.length && html`<p class="text-secondary">${tk("viewEmpty")}</p>`}
    <${Windowed} items=${flat} estimate=${30} first=${40} overscan=${10}>
      ${(f, i, rowRef) => html`<${TreeRow} key=${f.key} f=${f} closed=${closed} onToggle=${toggle} onOpen=${onOpen} reload=${reload} mref=${rowRef} quiet=${quiet} />`}
    </${Windowed}>
  `;
};
