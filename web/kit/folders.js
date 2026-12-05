// The folder parts every screen shares, moved out of app.js: the /api/folders
// store (one fetch per event burst), the folder-filter and folder-selection
// singletons, the membership test the generic views apply, the per-item
// checkbox and drag props, and the folder glyphs the sidebar and chips draw.
// The sidebar and move dialog themselves stay in app.js — they are page
// furniture, not shared controls.
import { useEffect, useState } from "preact/hooks";
import { api } from "./net.js";
import { onEvent } from "./events.js";
import { html } from "./html.js";
import { tk } from "../i18n.js";
import * as pack from "../pack.js";
import { glyph } from "../page-tools.js";

export const FolderIcon = () => glyph([
  "M.54 3.87 1 5.83v7.313A1.15 1.15 0 0 0 2.15 14.3h11.7A1.15 1.15 0 0 0 15 13.14V5.83a1.15 1.15 0 0 0-1.15-1.15H8.41L7.1 3.37a1.15 1.15 0 0 0-.82-.34H2.15A1.15 1.15 0 0 0 .54 3.87zm1.61.16h4.13l1.31 1.31c.17.17.4.26.63.26h5.63v7.55H2.15z",
]);
export const FolderOpenIcon = () => glyph([
  "M8.41 4.68H2.15v8.46h11.7V5.83H8.22l-.18-.14zM7.1 3.37a1.15 1.15 0 0 0-.82-.34H2.15A1.15 1.15 0 0 0 1 4.18v8.96A1.15 1.15 0 0 0 2.15 14.3h11.7A1.15 1.15 0 0 0 15 13.14V5.83a1.15 1.15 0 0 0-1.15-1.15H8.41z",
]);

export const FOLDER_ITEM_MIME = "application/x-te-item";

export const folderNodesOf = (set) => {
  const { folders: nodes } = set ?? {};
  return nodes ?? [];
};
const folderTypeName = (entry) => entry.split(":").pop();
export const folderTypeAccepted = (set, type) =>
  (set?.accepts ?? []).some((entry) => folderTypeName(entry) === type);
export const folderSetTitle = (set) => {
  const labels = [...new Set((set?.accepts ?? []).map((entry) => pack.typeLabel(folderTypeName(entry))).filter(Boolean))];
  return `${labels.length ? labels.join(" / ") : (set?.set ?? "").replaceAll("_", " ")} ${tk("folders")}`;
};
export const folderNodeMap = (set) => new Map(folderNodesOf(set).map((node) => [node.id, node]));
export const folderChildrenMap = (set) => {
  const out = new Map();
  for (const node of folderNodesOf(set)) {
    const key = node.parent ?? "";
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(node);
  }
  return out;
};
export const folderPathNodes = (set, id) => {
  const byId = folderNodeMap(set);
  const out = [];
  for (let cur = id, seen = new Set(); cur && !seen.has(cur);) {
    seen.add(cur);
    const node = byId.get(cur);
    if (!node) break;
    out.unshift(node);
    cur = node.parent;
  }
  return out;
};
export const folderItemLocation = (set, id) => {
  for (const node of folderNodesOf(set)) {
    if ((node.items ?? []).some((item) => item.id === id)) return node.id;
  }
  if ((set?.root_items ?? []).some((item) => item.id === id)) return undefined;
  return null;
};
export const folderSetItemIds = (set) => [
  ...folderNodesOf(set).flatMap((node) => (node.items ?? []).map((item) => item.id)),
  ...(set?.root_items ?? []).map((item) => item.id),
];
export const folderDescendantCount = (set, id) => {
  const children = folderChildrenMap(set);
  const walk = (node) => (node.items?.length ?? 0) + (children.get(node.id) ?? []).reduce((n, child) => n + walk(child), 0);
  const node = folderNodeMap(set).get(id);
  return node ? walk(node) : 0;
};
export const folderTreeRows = (set) => {
  const children = folderChildrenMap(set);
  const rows = [];
  const walk = (parent, depth, path) => {
    for (const node of children.get(parent ?? "") ?? []) {
      const rowPath = [...path, node.name];
      rows.push({ node, depth, path: rowPath });
      walk(node.id, depth + 1, rowPath);
    }
  };
  walk(undefined, 0, []);
  return rows;
};
export const folderSetByKey = (data, key) => (data?.sets ?? []).find((set) => set.key === key);
export const folderUiSets = (data) => (data?.sets ?? []).filter((set) => (set.show ?? []).includes("ui"));
export const folderSetForType = (data, type) => folderUiSets(data).find((set) => folderTypeAccepted(set, type));
export const folderTypeHasUiSet = (data, type) => Boolean(folderSetForType(data, type));
export const folderRouteForSet = (set) => {
  const T = pack.primaryIds("types");
  const types = (set?.accepts ?? []).map(folderTypeName);
  if (types.some((type) => pack.kindIs(type, T.discussion))) return "discussions";
  if (types.some((type) => pack.kindIs(type, T.idea))) return "ideas";
  if (types.some((type) => pack.kindIs(type, T.epic))) return "plans";
  return "board";
};
const folderWithin = (set, location, root) => {
  const byId = folderNodeMap(set);
  for (let cur = location, seen = new Set(); cur && !seen.has(cur);) {
    if (cur === root) return true;
    seen.add(cur);
    cur = byId.get(cur)?.parent;
  }
  return false;
};
export const itemInFolderFilter = (data, filter, id) => {
  if (!filter) return true;
  const set = folderSetByKey(data, filter.set);
  if (!set) return false;
  const location = folderItemLocation(set, id);
  return filter.folder === "root" ? location === undefined : location !== undefined && location !== null && folderWithin(set, location, filter.folder);
};

let folderData = null;
let folderDataError = null;
let folderFetch = null;
let folderFetchAt = 0;
let folderFetchSeq = 0;
const folderDataListeners = new Set();
const refreshFolders = (force = false) => {
  if (!force && folderFetch) return folderFetch;
  if (!force && folderData && Date.now() - folderFetchAt < 5_000) return Promise.resolve(folderData);
  folderFetchAt = Date.now();
  const seq = ++folderFetchSeq;
  const request = api("/api/folders").then(
    (data) => {
      if (seq === folderFetchSeq) {
        folderData = data;
        folderDataError = null;
        folderDataListeners.forEach((f) => f());
      }
      return data;
    },
    (err) => {
      if (seq === folderFetchSeq) {
        folderDataError = err;
        folderDataListeners.forEach((f) => f());
      }
      throw err;
    },
  ).finally(() => {
    if (folderFetch === request) folderFetch = null;
  });
  folderFetch = request;
  return request;
};
void refreshFolders(true).catch(() => {});
export function useFolders() {
  const [data, setData] = useState(folderData);
  const [err, setErr] = useState(folderDataError);
  useEffect(() => {
    const update = () => {
      setData(folderData);
      setErr(folderDataError);
    };
    folderDataListeners.add(update);
    refreshFolders().catch(() => {});
    const off = onEvent(() => refreshFolders().catch(() => {}));
    return () => {
      folderDataListeners.delete(update);
      off();
    };
  }, []);
  return { data, err, reload: () => refreshFolders(true) };
}

let folderSelection = new Map();
const folderSelectionListeners = new Set();
const emitFolderSelection = () => folderSelectionListeners.forEach((f) => f());
const toggleFolderSelection = (item) => {
  const next = new Map(folderSelection);
  if (next.has(item.id)) next.delete(item.id);
  else next.set(item.id, { id: item.id, title: item.title ?? item.id, type: item.type });
  folderSelection = next;
  emitFolderSelection();
};
const clearFolderSelection = () => {
  if (!folderSelection.size) return;
  folderSelection = new Map();
  emitFolderSelection();
};
export function useFolderSelection() {
  const [, setVersion] = useState(0);
  useEffect(() => {
    const update = () => setVersion((v) => v + 1);
    folderSelectionListeners.add(update);
    return () => folderSelectionListeners.delete(update);
  }, []);
  return {
    selected: [...folderSelection.values()],
    has: (id) => folderSelection.has(id),
    toggle: toggleFolderSelection,
    clear: clearFolderSelection,
  };
}

let folderFilterState = null;
const folderFilterListeners = new Set();
export const setFolderFilter = (next) => {
  folderFilterState = next;
  folderFilterListeners.forEach((f) => f());
};
export const clearFolderFilter = () => setFolderFilter(null);
export function useFolderFilter() {
  const [filter, setFilter] = useState(folderFilterState);
  useEffect(() => {
    const update = () => setFilter(folderFilterState);
    folderFilterListeners.add(update);
    return () => folderFilterListeners.delete(update);
  }, []);
  return filter;
}

export const FolderItemCheck = ({ i }) => {
  const { data } = useFolders();
  const selection = useFolderSelection();
  if (!folderTypeHasUiSet(data, i.type)) return null;
  return html`<input type="checkbox" class="folder-item-check" aria-label=${`${tk("selectForMove")} ${i.id}`}
    title=${`${tk("selectForMove")} — ${i.id}`} checked=${selection.has(i.id)}
    onClick=${(e) => e.stopPropagation()} onChange=${() => selection.toggle(i)} />`;
};

// one shared dragstart keeps the props referentially stable — the memoized
// board card (TE-0568) can only skip unchanged rows when every prop is
const folderItemDragStart = (e) => {
  const payload = e.currentTarget.dataset.dragItem;
  if (!payload) return;
  e.dataTransfer.setData(FOLDER_ITEM_MIME, payload);
  e.dataTransfer.effectAllowed = "move";
};
export const folderDragProps = (i) => ({
  draggable: true,
  onDragStart: folderItemDragStart,
  "data-drag-item": JSON.stringify({ id: i.id, title: i.title ?? i.id, type: i.type }),
});
