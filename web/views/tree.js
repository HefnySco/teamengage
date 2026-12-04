// TE-0543 / SV7 — the generic tree screen: /api/view/<id> answers the
// pack-declared forest (roots → children, progress on containers, one
// values entry per declared column) and this module renders it with
// per-node expand/collapse. Clicking a node opens its item page through
// the same onOpen the other pages use.
import { useMemo, useState } from "preact/hooks";
import { html, PageToolbar, useFolders, useFolderFilter, itemInFolderFilter, clearFolderFilter } from "../app.js";
import { t, tf } from "../i18n.js";
import { StatusBadge, TypeChip, valueText } from "./common.js";

/** Every node id in the forest — the collapse-all set and the progress of expand/collapse. */
const allNodeIds = (nodes, out = []) => {
  for (const n of nodes ?? []) {
    out.push(n.id);
    allNodeIds(n.children, out);
  }
  return out;
};

const TreeNode = ({ node, depth, closed, onToggle, onOpen }) => {
  const kids = node.children ?? [];
  const shut = closed.has(node.id);
  return html`<div>
    <div class="d-flex align-items-center gap-1 py-1 flex-wrap" style=${{ paddingInlineStart: `${depth * 1.25}rem` }}>
      ${kids.length
        ? html`<button type="button" class="btn btn-sm btn-link p-0 te-tree-toggle" title=${shut ? t("expand") : t("collapse")}
            onClick=${() => onToggle(node.id)}>${shut ? "▸" : "▾"}</button>`
        : html`<span class="text-secondary px-1">·</span>`}
      <a href=${"#/item/" + node.id} class="te-view-link fw-medium" onClick=${(e) => { e.preventDefault(); onOpen(node.id); }}>${node.id}</a>
      <span class="text-secondary small">${node.title}</span>
      <${TypeChip} type=${node.type} />
      <${StatusBadge} status=${node.status} />
      ${node.phase ? html`<span class="badge text-bg-light border small">${node.phase}</span>` : ""}
      ${node.progress
        ? html`<span class="d-inline-flex align-items-center gap-1" title=${tf("{done} of {total} leaves done", node.progress)}>
            <span class="progress" style=${{ width: "4.5rem", height: "0.5rem" }}>
              <span class="progress-bar" style=${{ width: `${node.progress.total ? (node.progress.done / node.progress.total) * 100 : 0}%` }}></span>
            </span>
            <span class="text-secondary small">${node.progress.done}/${node.progress.total}</span>
          </span>`
        : ""}
      ${Object.entries(node.values ?? {}).map(([k, v]) =>
        html`<span key=${k} class="badge text-bg-secondary border small" title=${k}>${k}: ${valueText(v)}</span>`)}
    </div>
    ${!shut && kids.map((k) => html`<${TreeNode} key=${k.id} node=${k} depth=${depth + 1} closed=${closed} onToggle=${onToggle} onOpen=${onOpen} />`)}
  </div>`;
};

export const TreeView = ({ data, onOpen, reload }) => {
  // closed holds collapsed node ids — the forest starts fully expanded
  const [closed, setClosed] = useState(() => new Set());
  // TE-0544 / SV8 — the folder sidebar filters this view when its page
  // name is the view id (or its #/v/<id> route); roots carry their whole
  // subtree, the same rule the bespoke plans page used
  const { data: folderData } = useFolders();
  const folderFilter = useFolderFilter();
  const viewId = data?.view?.id;
  const folderActive =
    folderFilter && (folderFilter.page === viewId || folderFilter.page === `v/${viewId}`) ? folderFilter : null;
  const allRoots = data?.roots ?? [];
  const roots = useMemo(
    () => (folderActive ? allRoots.filter((r) => itemInFolderFilter(folderData, folderActive, r.id)) : allRoots),
    [allRoots, folderActive, folderData],
  );
  const ids = useMemo(() => allNodeIds(roots), [roots]);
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
      <${PageToolbar} refresh=${reload}>
        <button type="button" class="btn btn-sm btn-outline-secondary" onClick=${() => setClosed(new Set(ids))}>${t("collapseAll")}</button>
        <button type="button" class="btn btn-sm btn-outline-secondary" onClick=${() => setClosed(new Set())}>${t("expandAll")}</button>
      </${PageToolbar}>
      ${folderActive && html`<button class="btn btn-sm btn-outline-info py-0" title=${folderActive.label}
        onClick=${clearFolderFilter}>${folderActive.label} ×</button>`}
      <span class="text-secondary small ms-auto">${ids.length}</span>
    </div>
    ${!roots.length && html`<p class="text-secondary">${t("viewEmpty")}</p>`}
    ${roots.map((n) => html`<${TreeNode} key=${n.id} node=${n} depth=${0} closed=${closed} onToggle=${toggle} onOpen=${onOpen} />`)}
  `;
};
