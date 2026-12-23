// TE-0886 — the canvas graph renderer. Cytoscape owns hit testing, pan and
// wheel zoom; TeamEngage owns the deterministic layered layout so the same
// graph draws in the same place on every machine.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { html } from "./kit/index.js";
import { tfk, tk } from "./i18n.js";
import * as pack from "./pack.js";

export const NODE_WIDTH = 190;
export const NODE_HEIGHT = 58;
const RANK_GAP = 250;
const ROW_GAP = 88;
const COMPONENT_GAP = 122;
const GRID_GAP_X = 214;
const GRID_GAP_Y = 88;
const MARGIN_X = 110;
const MARGIN_Y = 52;
const CANVAS_MINI_W = 160;
const CANVAS_MINI_H = 120;

// The palette follows the kernel lifecycle phases, exactly like CLASS_DEFS
// in src/core/mermaid/mermaid.ts. The pack answers which phase and flag a
// status carries, so this surface never names a pack status or relation.
const PHASE_FILL = {
  draft: "#6c757d",
  ready: "#0d6efd",
  in_progress: "#ffc107",
  in_review: "#6f42c1",
  done: "#198754",
  closed: "#dc3545",
};
const FLAG_FILL = {
  pauses: "#6d4c41",
  awaiting: "#0dcaf0",
};
const DARK_TEXT = new Set(["#ffc107", "#0dcaf0"]);

// The pack marks the blocking, child and origin relations semantically;
// their ids change with the pack, so every comparison reads these ids.
const graphRelations = () => {
  const relations = pack.primaryPack()?.relations ?? [];
  return {
    blocking: relations.find((r) => r.blocks !== undefined)?.id,
    child: relations.find((r) => r.child !== undefined)?.id,
    origin: relations.find((r) => r.derives === "found_here")?.id,
  };
};

const KIND_MARK = {
  task: "📄",
  plan: "📋",
  idea: "💡",
  discuss: "💬",
  feature: "✨",
  bug: "🐞",
};

const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const edgeSort = (a, b) => byId(a.id || `${a.relation}:${a.source}->${a.target}`, b.id || `${b.relation}:${b.source}->${b.target}`);

function validGraphParts(data) {
  const nodes = [...(data?.nodes ?? [])].sort((a, b) => byId(a.id, b.id));
  const ids = new Set(nodes.map((n) => n.id));
  const seen = new Set();
  const edges = [];
  for (const edge of [...(data?.edges ?? [])].sort(edgeSort)) {
    if (!ids.has(edge.source) || !ids.has(edge.target)) continue;
    const key = `${edge.relation}:${edge.source}->${edge.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ ...edge, id: edge.id || key });
  }
  return { nodes, edges, ids };
}

function sortedInsert(list, id) {
  let at = 0;
  while (at < list.length && list[at] < id) at += 1;
  list.splice(at, 0, id);
}

function dependencyRanks(nodes, edges, blockingRelation) {
  const ids = nodes.map((n) => n.id);
  const rank = new Map(ids.map((id) => [id, 0]));
  const indegree = new Map(ids.map((id) => [id, 0]));
  const outgoing = new Map(ids.map((id) => [id, []]));
  const incident = new Set();
  const depEdges = edges.filter((edge) => edge.relation === blockingRelation);
  for (const edge of depEdges) {
    incident.add(edge.source);
    incident.add(edge.target);
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
    outgoing.get(edge.source).push(edge.target);
  }
  for (const list of outgoing.values()) list.sort();
  const ready = ids.filter((id) => (indegree.get(id) ?? 0) === 0).sort();
  const seen = new Set();
  while (ready.length) {
    const id = ready.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const target of outgoing.get(id) ?? []) {
      if ((rank.get(id) ?? 0) + 1 > (rank.get(target) ?? 0)) rank.set(target, (rank.get(id) ?? 0) + 1);
      indegree.set(target, (indegree.get(target) ?? 0) - 1);
      if ((indegree.get(target) ?? 0) === 0) sortedInsert(ready, target);
    }
  }
  const cyclic = ids.filter((id) => incident.has(id) && !seen.has(id));
  let after = Math.max(0, ...[...rank.values()]) + 1;
  for (const id of cyclic.sort()) rank.set(id, after++);
  const cycleFlags = dependencyCycleFlags(depEdges, blockingRelation);
  const cyclicEdgeIds = new Set(depEdges.filter((edge) => cycleFlags.get(edge.id)).map((edge) => edge.id));
  return { rank, incident, cyclicEdgeIds };
}

// Parent and found_by edges do not replace dependency ranks. They do give a
// column to a node that has no dependency edge at all, so parent-only and
// found-only tasks cannot collect in rank zero (the TE-0884 review gap).
function applyLinkRanks(nodes, edges, rank, dependencyIncident, blockingRelation) {
  const fixed = new Set([...dependencyIncident]);
  const links = edges.filter((edge) => edge.relation !== blockingRelation).sort(edgeSort);
  const limit = Math.max(1, nodes.length + 1);
  for (let pass = 0; pass < limit; pass += 1) {
    let changed = false;
    for (const edge of links) {
      if (fixed.has(edge.target)) continue;
      const want = (rank.get(edge.source) ?? 0) + 1;
      if (want > (rank.get(edge.target) ?? 0)) {
        rank.set(edge.target, want);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return rank;
}

function dependencyCycleFlags(edges, blockingRelation) {
  const links = edges.filter((edge) => edge.relation === blockingRelation);
  const forward = new Map();
  for (const edge of links) {
    if (!forward.has(edge.source)) forward.set(edge.source, []);
    forward.get(edge.source).push(edge.target);
  }
  const reaches = (from, goal) => {
    const seen = new Set([from]);
    const stack = [from];
    while (stack.length) {
      const at = stack.pop();
      if (at === goal) return true;
      for (const next of forward.get(at) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    return false;
  };
  // An edge is cyclic only when its target can reach its source again. A
  // downstream edge out of a legacy cycle is unrankable, but it is not part
  // of the cycle and must not take the red cyclic meaning.
  return new Map(links.map((edge) => [edge.id, edge.source === edge.target || reaches(edge.target, edge.source)]));
}

function componentTable(nodes, edges) {
  const parentOf = new Map(nodes.map((n) => [n.id, n.id]));
  const find = (id) => {
    let root = id;
    while (parentOf.get(root) !== root) root = parentOf.get(root);
    let cur = id;
    while (parentOf.get(cur) !== cur) {
      const next = parentOf.get(cur);
      parentOf.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parentOf.set(rb, ra);
    else parentOf.set(ra, rb);
  };
  const linked = new Set();
  for (const edge of edges) {
    linked.add(edge.source);
    linked.add(edge.target);
    union(edge.source, edge.target);
  }
  const comps = new Map();
  for (const node of nodes) {
    if (!linked.has(node.id)) continue;
    const root = find(node.id);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(node.id);
  }
  const list = [...comps.values()].map((ids) => ids.sort());
  list.sort((a, b) => b.length - a.length || byId(a[0], b[0]));
  return { linked, list };
}

function nearestRank(ranks, from, step) {
  for (let rank = from + step; rank >= ranks[0] && rank <= ranks[ranks.length - 1]; rank += step) {
    if (ranks.includes(rank)) return rank;
  }
  return undefined;
}

function orderRanks(ids, edges, rank) {
  const ranks = [...new Set(ids.map((id) => rank.get(id) ?? 0))].sort((a, b) => a - b);
  const groups = new Map(ranks.map((r) => [r, ids.filter((id) => (rank.get(id) ?? 0) === r).sort()]));
  const adjacent = new Map(ids.map((id) => [id, []]));
  const inComponent = new Set(ids);
  for (const edge of edges) {
    if (!inComponent.has(edge.source) || !inComponent.has(edge.target)) continue;
    adjacent.get(edge.source).push(edge.target);
    adjacent.get(edge.target).push(edge.source);
  }
  for (const list of adjacent.values()) list.sort();
  const scoreWith = (id, reference) => {
    const at = new Map(reference.map((rid, index) => [rid, index]));
    const hits = (adjacent.get(id) ?? []).filter((rid) => at.has(rid)).map((rid) => at.get(rid)).sort((a, b) => a - b);
    if (!hits.length) return undefined;
    const middle = Math.floor((hits.length - 1) / 2);
    return hits.length % 2 ? hits[middle] : (hits[middle] + hits[middle + 1]) / 2;
  };
  for (let sweep = 0; sweep < 6; sweep += 1) {
    const forward = sweep % 2 === 0;
    const orderedRanks = forward ? [...ranks] : [...ranks].reverse();
    for (const r of orderedRanks) {
      const refRank = nearestRank(ranks, r, forward ? -1 : 1);
      if (refRank === undefined) continue;
      const reference = groups.get(refRank) ?? [];
      const current = groups.get(r) ?? [];
      const currentAt = new Map(current.map((id, index) => [id, index]));
      groups.set(
        r,
        [...current].sort((a, b) => {
          const sa = scoreWith(a, reference) ?? currentAt.get(a) + 0.5;
          const sb = scoreWith(b, reference) ?? currentAt.get(b) + 0.5;
          return sa - sb || byId(a, b);
        }),
      );
    }
  }
  return { ranks, groups };
}

export function layoutGraph(data) {
  const { nodes, edges } = validGraphParts(data);
  const relations = graphRelations();
  const { rank, cyclicEdgeIds } = dependencyRanks(nodes, edges, relations.blocking);
  const dependencyIncident = new Set();
  for (const edge of edges) {
    if (edge.relation !== relations.blocking) continue;
    dependencyIncident.add(edge.source);
    dependencyIncident.add(edge.target);
  }
  applyLinkRanks(nodes, edges, rank, dependencyIncident, relations.blocking);
  const positions = {};
  const { linked, list: components } = componentTable(nodes, edges);
  let cursorY = MARGIN_Y;
  let maxX = 0;
  for (const component of components) {
    const { ranks, groups } = orderRanks(component, edges, rank);
    const rowsAtRank = new Map([...groups.entries()].map(([r, ids]) => [r, ids.length]));
    const maxRows = Math.max(1, ...rowsAtRank.values());
    const componentHeight = Math.max(1, maxRows) * ROW_GAP;
    const rankColumns = new Map(ranks.map((r, index) => [r, index]));
    for (const r of ranks) {
      const ids = groups.get(r) ?? [];
      const firstY = cursorY + ((maxRows - ids.length) * ROW_GAP) / 2;
      ids.forEach((id, index) => {
        const x = MARGIN_X + (rankColumns.get(r) ?? 0) * RANK_GAP;
        const y = firstY + index * ROW_GAP;
        positions[id] = { x, y, rank: r };
        maxX = Math.max(maxX, x);
      });
    }
    cursorY += componentHeight + COMPONENT_GAP;
  }

  // Nodes with no shown link at all get their own row-major grid. The same
  // grid also catches a parent/found_by node whose other end is outside the
  // shown set, so neither kind rebuilds the one tall Mermaid column.
  const unlinked = nodes.map((n) => n.id).filter((id) => !linked.has(id)).sort();
  const gridColumns = Math.max(1, Math.ceil(Math.sqrt(unlinked.length)));
  if (unlinked.length && components.length) cursorY += COMPONENT_GAP / 2;
  const gridTop = unlinked.length ? cursorY : cursorY - COMPONENT_GAP;
  unlinked.forEach((id, index) => {
    const col = index % gridColumns;
    const row = Math.floor(index / gridColumns);
    const x = MARGIN_X + col * GRID_GAP_X;
    const y = gridTop + row * GRID_GAP_Y;
    positions[id] = { x, y, rank: -1 };
    maxX = Math.max(maxX, x);
  });
  const gridRows = Math.ceil(unlinked.length / gridColumns);
  const bottom = Math.max(
    cursorY,
    unlinked.length ? gridTop + Math.max(0, gridRows - 1) * GRID_GAP_Y + NODE_HEIGHT + MARGIN_Y : MARGIN_Y * 2,
  );
  return {
    positions,
    width: Math.max(400, maxX + MARGIN_X),
    height: Math.max(240, bottom),
    gridColumns,
    unlinked,
    cyclicEdgeIds: [...cyclicEdgeIds].sort(),
  };
}

const compact = (title, characters) => {
  const text = String(title ?? "");
  if (text.length <= characters) return text;
  if (characters <= 1) return text.slice(0, characters);
  return `${text.slice(0, characters - 1)}…`;
};

export function titleCharacters(shown) {
  if (shown <= 200) return 72;
  if (shown <= 350) return 48;
  if (shown <= 500) return 30;
  return 18;
}

const tierLetter = (tier) => {
  const text = String(tier ?? "").trim();
  return text ? text[0].toUpperCase() : "";
};

export function nodeLabel(node, shown) {
  const title = compact(node.title, titleCharacters(shown));
  const tier = tierLetter(node.tier);
  const progress = node.plan_progress ? ` · ${node.plan_progress.done ?? 0}/${node.plan_progress.total ?? 0}` : "";
  const review = node.ai_review ? ` · AI ${node.ai_review.verdict === "ok" ? "✓" : "✗"}${node.ai_review.needs_human ? " ⚑" : ""}${node.auto_accept_at ? " ⏱" : ""}` : "";
  return `${KIND_MARK[node.kind] ?? KIND_MARK.task} ${node.id}${tier ? ` ${tier}` : ""} ${title}${progress}${review}`.trim();
}

export function statusFill(status) {
  return FLAG_FILL[pack.flagOf(status) ?? ""] ?? PHASE_FILL[pack.phaseOf(status) ?? ""] ?? "#6c757d";
}

// The canvas minimap is a small drawing of the same deterministic layout,
// not a second cytoscape instance. The viewport rectangle reads cy.extent()
// and click/drag recentres the main camera on the chosen model point.
export function miniMapFrame(layout) {
  const scale = Math.min(CANVAS_MINI_W / Math.max(1, layout.width), CANVAS_MINI_H / Math.max(1, layout.height));
  const contentWidth = layout.width * scale;
  const contentHeight = layout.height * scale;
  return {
    scale,
    width: CANVAS_MINI_W,
    height: CANVAS_MINI_H,
    contentWidth,
    contentHeight,
    offsetX: (CANVAS_MINI_W - contentWidth) / 2,
    offsetY: (CANVAS_MINI_H - contentHeight) / 2,
  };
}

function drawMiniMap(canvas, data, layout, frame) {
  if (!canvas || typeof canvas.getContext !== "function") return;
  const ratio = Math.max(1, globalThis.devicePixelRatio || 1);
  const pixelWidth = Math.max(1, Math.round(frame.width * ratio));
  const pixelHeight = Math.max(1, Math.round(frame.height * ratio));
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  canvas.style.width = `${frame.width}px`;
  canvas.style.height = `${frame.height}px`;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { nodes, edges } = validGraphParts(data);
  const relations = graphRelations();
  const cyclic = new Set(layout.cyclicEdgeIds ?? []);
  const highlight = new Set(data?.highlight ?? []);
  ctx.save();
  ctx.scale(ratio, ratio);
  ctx.clearRect(0, 0, frame.width, frame.height);
  ctx.lineCap = "round";
  for (const edge of edges) {
    const a = layout.positions[edge.source];
    const b = layout.positions[edge.target];
    if (!a || !b) continue;
    ctx.beginPath();
    ctx.moveTo(frame.offsetX + a.x * frame.scale, frame.offsetY + a.y * frame.scale);
    ctx.lineTo(frame.offsetX + b.x * frame.scale, frame.offsetY + b.y * frame.scale);
    ctx.strokeStyle = cyclic.has(edge.id) ? "#dc3545" : edge.relation === relations.origin ? "#495057" : "#8d959d";
    ctx.lineWidth = cyclic.has(edge.id) || edge.relation === relations.origin ? 1.3 : 0.7;
    ctx.stroke();
  }
  const nodeW = Math.max(1.4, NODE_WIDTH * frame.scale);
  const nodeH = Math.max(1, NODE_HEIGHT * frame.scale);
  for (const node of nodes) {
    const p = layout.positions[node.id];
    if (!p) continue;
    const x = frame.offsetX + p.x * frame.scale - nodeW / 2;
    const y = frame.offsetY + p.y * frame.scale - nodeH / 2;
    ctx.fillStyle = statusFill(node.status);
    ctx.fillRect(x, y, nodeW, nodeH);
    if (highlight.has(node.id)) {
      ctx.strokeStyle = "#d63384";
      ctx.lineWidth = 1;
      ctx.strokeRect(x - 0.5, y - 0.5, nodeW + 1, nodeH + 1);
    }
  }
  ctx.restore();
}

const CanvasMiniMap = ({ data, layout, cy }) => {
  const boxRef = useRef(null);
  const canvasRef = useRef(null);
  const viewportRef = useRef(null);
  const dragging = useRef(false);
  const frame = useMemo(() => miniMapFrame(layout), [layout]);
  useEffect(() => {
    drawMiniMap(canvasRef.current, data, layout, frame);
  }, [data, layout, frame]);
  useEffect(() => {
    if (!cy) return undefined;
    const update = () => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      const extent = cy.extent();
      const left = frame.offsetX;
      const top = frame.offsetY;
      const right = frame.offsetX + frame.contentWidth;
      const bottom = frame.offsetY + frame.contentHeight;
      const x1 = Math.max(left, frame.offsetX + extent.x1 * frame.scale);
      const y1 = Math.max(top, frame.offsetY + extent.y1 * frame.scale);
      const x2 = Math.min(right, frame.offsetX + extent.x2 * frame.scale);
      const y2 = Math.min(bottom, frame.offsetY + extent.y2 * frame.scale);
      viewport.style.left = `${x1}px`;
      viewport.style.top = `${y1}px`;
      viewport.style.width = `${Math.max(0, x2 - x1)}px`;
      viewport.style.height = `${Math.max(0, y2 - y1)}px`;
    };
    update();
    cy.on("pan zoom resize", update);
    return () => cy.off("pan zoom resize", update);
  }, [cy, frame]);
  const jump = (event) => {
    if (!cy || !boxRef.current) return;
    const box = boxRef.current.getBoundingClientRect();
    const px = Math.min(frame.offsetX + frame.contentWidth, Math.max(frame.offsetX, event.clientX - box.left));
    const py = Math.min(frame.offsetY + frame.contentHeight, Math.max(frame.offsetY, event.clientY - box.top));
    const x = (px - frame.offsetX) / frame.scale;
    const y = (py - frame.offsetY) / frame.scale;
    const zoom = cy.zoom();
    cy.pan({ x: cy.width() / 2 - x * zoom, y: cy.height() / 2 - y * zoom });
  };
  const end = () => {
    dragging.current = false;
  };
  return html`
    <div ref=${boxRef} class="graph-canvas-mini" style=${{ width: `${frame.width}px`, height: `${frame.height}px` }} title=${tk("overviewDrag")}
      onPointerDown=${(event) => {
        event.preventDefault();
        dragging.current = true;
        boxRef.current?.setPointerCapture?.(event.pointerId);
        jump(event);
      }}
      onPointerMove=${(event) => dragging.current && jump(event)}
      onPointerUp=${end}
      onPointerCancel=${end}>
      <canvas ref=${canvasRef}></canvas>
      <div ref=${viewportRef} class="vp"></div>
    </div>`;
};

export function canvasElements(data, layout = layoutGraph(data)) {
  const { nodes, edges } = validGraphParts(data);
  const relations = graphRelations();
  const highlight = new Set(data?.highlight ?? []);
  const shown = nodes.length;
  const cyclic = new Set(layout.cyclicEdgeIds ?? []);
  const edgeClass = (relation) =>
    relation === relations.blocking ? "blocking" : relation === relations.child ? "child" : relation === relations.origin ? "origin" : "relation";
  return [
    ...nodes.map((node) => {
      const fill = statusFill(node.status);
      return {
        data: {
          id: node.id,
          label: nodeLabel(node, shown),
          title: node.title ?? "",
          kind: node.kind ?? "",
          status: node.status ?? "",
          tier: node.tier ?? "",
          fill,
          textColor: DARK_TEXT.has(fill) ? "#000" : "#fff",
          searchHit: highlight.has(node.id),
        },
        position: layout.positions[node.id] ?? { x: 0, y: 0 },
        classes: highlight.has(node.id) ? "searchHit" : "",
      };
    }),
    ...edges.map((edge) => ({
      data: {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        relation: edge.relation,
      },
      classes: `${edgeClass(edge.relation)}${cyclic.has(edge.id) ? " cyclic" : ""}`,
    })),
  ];
}

export function canvasStyle() {
  const edgeBase = {
    "curve-style": "bezier",
    "target-arrow-shape": "triangle",
    "target-arrow-color": "#6c757d",
    "line-color": "#6c757d",
    "arrow-scale": 0.9,
    width: 1.6,
  };
  return [
    {
      selector: "node",
      style: {
        shape: "round-rectangle",
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        "background-color": "data(fill)",
        color: "data(textColor)",
        label: "data(label)",
        "font-size": 11,
        "font-weight": 500,
        "text-wrap": "wrap",
        "text-max-width": NODE_WIDTH - 22,
        "text-valign": "center",
        "text-halign": "center",
        "line-height": 1.16,
        padding: 8,
        "border-width": 1.2,
        "border-color": "rgba(0,0,0,0.25)",
        "min-zoomed-font-size": 6,
      },
    },
    {
      selector: "node.searchHit",
      style: {
        "border-color": "#d63384",
        "border-width": 3,
      },
    },
    { selector: "edge", style: edgeBase },
    { selector: "edge.child", style: { "line-style": "dotted", width: 2.1 } },
    { selector: "edge.origin", style: { width: 4.2, "line-color": "#495057", "target-arrow-color": "#495057" } },
    { selector: "edge.cyclic", style: { "line-color": "#dc3545", "target-arrow-color": "#dc3545", "line-style": "dashed" } },
  ];
}

const nodeAtPoint = (cy, clientX, clientY) => {
  const box = cy.container().getBoundingClientRect();
  const zoom = cy.zoom();
  const pan = cy.pan();
  const x = (clientX - box.left - pan.x) / zoom;
  const y = (clientY - box.top - pan.y) / zoom;
  let hit = null;
  cy.nodes().forEach((node) => {
    const p = node.position();
    if (Math.abs(x - p.x) <= NODE_WIDTH / 2 && Math.abs(y - p.y) <= NODE_HEIGHT / 2) hit = node.id();
  });
  return hit;
};

export const CanvasGraph = ({ data, onOpen, onFocus }) => {
  const hostRef = useRef(null);
  const tipRef = useRef(null);
  const openRef = useRef(onOpen);
  const focusRef = useRef(onFocus);
  const [packVersion, setPackVersion] = useState(0);
  const [cyInstance, setCyInstance] = useState(null);
  useEffect(() => pack.onPack(() => setPackVersion((v) => v + 1)), []);
  useEffect(() => {
    openRef.current = onOpen;
    focusRef.current = onFocus;
  }, [onOpen, onFocus]);
  const packReady = pack.packReady();
  const layout = useMemo(() => (data && packReady ? layoutGraph(data) : null), [data, packReady, packVersion]);
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !data || !packReady || !layout) return undefined;
    let cy = null;
    let cancelled = false;
    const hideTip = () => {
      if (tipRef.current) tipRef.current.style.display = "none";
    };
    const moveTip = (event) => {
      const tip = tipRef.current;
      if (!tip) return;
      const node = event.target;
      const original = event.originalEvent ?? {};
      const box = host.getBoundingClientRect();
      tip.textContent = `${node.data("kind")} · ${node.id()}${node.data("tier") ? ` · tier ${node.data("tier")}` : ""}\n${node.data("title") || node.id()}`;
      tip.style.left = `${(original.clientX ?? box.left) - box.left + 14}px`;
      tip.style.top = `${(original.clientY ?? box.top) - box.top + 14}px`;
      tip.style.display = "block";
    };
    const tapNode = (event) => {
      const id = event.target.id();
      const original = event.originalEvent ?? {};
      if (original.ctrlKey || original.metaKey) focusRef.current?.(id);
      else openRef.current?.(id);
    };
    const middleDown = (event) => {
      if (event.button === 1) event.preventDefault();
    };
    const auxClick = (event) => {
      if (event.button !== 1 || !cy) return;
      event.preventDefault();
      const id = nodeAtPoint(cy, event.clientX, event.clientY);
      if (id) focusRef.current?.(id);
    };
    host.addEventListener("mousedown", middleDown);
    host.addEventListener("auxclick", auxClick);
    // Only the canvas mode pays the cytoscape download; the renderer module
    // itself stays in the app bundle so no shared surface moves into a chunk.
    import("cytoscape").then(({ default: cytoscape }) => {
      if (cancelled) return;
      cy = cytoscape({
        container: host,
        elements: canvasElements(data, layout),
        style: canvasStyle(),
        layout: { name: "preset", fit: true, padding: 28 },
        minZoom: 0.04,
        maxZoom: 4,
        wheelSensitivity: 0.25,
        userPanningEnabled: true,
        userZoomingEnabled: true,
        boxSelectionEnabled: false,
        autoungrabify: true,
        autolock: true,
      });
      setCyInstance(cy);
      cy.on("tap", "node", tapNode);
      cy.on("mouseover", "node", moveTip);
      cy.on("mousemove", "node", moveTip);
      cy.on("mouseout", "node", hideTip);
      cy.on("pan zoom", hideTip);
    });
    return () => {
      cancelled = true;
      host.removeEventListener("mousedown", middleDown);
      host.removeEventListener("auxclick", auxClick);
      setCyInstance(null);
      cy?.destroy();
    };
  }, [data, packReady, packVersion, layout]);
  return html`
    <div class="graph-canvas-box">
      <div ref=${hostRef} class="graph-canvas" aria-label=${tk("graphCanvas")}></div>
      <div ref=${tipRef} class="graph-canvas-tip" role="tooltip"></div>
      ${layout && (data?.nodes?.length ?? 0) > 0 && html`<${CanvasMiniMap} data=${data} layout=${layout} cy=${cyInstance} />`}
      ${!packReady && html`<div class="graph-canvas-loading small text-secondary">${tk("graphCanvasLoading")}</div>`}
      ${(data?.nodes?.length ?? 0) === 0 && html`<div class="graph-canvas-empty small text-secondary">${tk("graphNoMatches")}</div>`}
      ${(data?.hidden ?? 0) > 0 && html`<div class="graph-canvas-hidden small">${tfk("graphHiddenMore", { count: data.hidden })}</div>`}
    </div>`;
};
