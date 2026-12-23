import { matchesItem, type Index, type IndexedItem, type QueryFilter } from "../index/index.js";
import { parseItemRef } from "../address/refs.js";
import { PACK, metaTitleText } from "../model/item.js";
import { typeSpec, phaseOf, flagOf, initialStatusOf } from "../pack/load.js";
import { kindOf } from "../files/template.js";

/**
 * Mermaid renderer (DESIGN §7 graph tool, §8 Graph view). Deterministic —
 * same input, byte-identical output — so it can be diffed and cached.
 */

export interface MermaidOpts {
  /** Limit to these roots and their neighbourhood. */
  roots?: string[];
  /** Edge traversal depth from roots (default: unlimited). */
  depth?: number;
  highlight?: string[];
  filter?: QueryFilter;
  /** Node cap (default 40); extras collapse into a '+N more' node. */
  maxNodes?: number;
  /** daemon layer: when an item will auto-accept (ISO) — marks the node ⏱ */
  autoAcceptAt?: (it: IndexedItem) => string | undefined;
  /** out-param: filled with id → kind for every shown node — /api/graph
   * returns it as `kinds` so the web graph can title each node (TE-0276) */
  kinds?: Record<string, ItemKind>;
  /** out-param: filled with id → tier for every tiered shown node — the web
   * graph draws the board's one-letter chip without scraping the label text */
  tiers?: Record<string, string>;
  /** out-param: filled with id → full title for every shown node — compact
   * labels still need a full-title tooltip */
  titles?: Record<string, string>;
}

// the kind an item shows as — the pack's display.kind vocabulary
// (TE-0390 / gap 1): the web ItemKindIcon reads the same buckets
// (web/app.js itemKind/KIND_ICON/KIND_TITLE): plan, idea, discuss,
// feature, bug, task.
export type ItemKind = string;

export type GraphRelation = string;

export interface GraphDataNode {
  id: string;
  title: string;
  kind: ItemKind;
  status: string;
  tier?: string;
  parent?: string;
  plan_progress?: { done: number; total: number };
  ai_review?: { verdict: string; needs_human: boolean };
  auto_accept_at?: string;
}

export interface GraphDataEdge {
  id: string;
  source: string;
  target: string;
  relation: GraphRelation;
}

export interface GraphData {
  shown: number;
  hidden: number;
  highlight: string[];
  nodes: GraphDataNode[];
  edges: GraphDataEdge[];
}

/** The pack's problem type — its domain tag also marks a problem item. */
const PROBLEM_TYPE = PACK.types.find((t) => t.problem)?.id ?? "";

const BLOCKING_RELATION = PACK.relations?.find((r) => r.blocks !== undefined)?.id ?? "";
const CHILD_RELATION = PACK.relations?.find((r) => r.child !== undefined)?.id ?? "";
const ORIGIN_RELATION = PACK.relations?.find((r) => r.derives === "found_here")?.id ?? "";

export function itemKind(it: IndexedItem): ItemKind {
  const spec = typeSpec(PACK, it.meta.type);
  if (spec?.problem === true || it.meta.domains.includes(PROBLEM_TYPE)) {
    return kindOf(PROBLEM_TYPE);
  }
  return kindOf(it.meta.type);
}

// the compact marker each node's label opens with — matches the
// ItemKindIcon glyph: 📄 DocIcon, 📋 PlanIcon, 💡 BulbIcon,
// 💬 ChatIcon, ✨ StarsIcon, 🐞 BugIcon
export const KIND_MARK: Record<ItemKind, string> = {
  task: "📄",
  plan: "📋",
  idea: "💡",
  discuss: "💬",
  feature: "✨",
  bug: "🐞",
};

// the class a node wears — the status id itself, so every pack status
// gets a classDef below (TE-0390); a status the pack does not know falls
// back to the pack's initial one
const STATUS_IDS = new Set(PACK.statusIds);
const FALLBACK_STATUS = initialStatusOf(PACK, "");

function statusClass(status: string): string {
  return STATUS_IDS.has(status) ? status : FALLBACK_STATUS;
}

// the graph palette follows the lifecycle — one fill per kernel phase,
// the flagged statuses shade theirs; same colours as the web UI's
// --te-st-* vars (web/teamengage.css / ST_BADGE)
const PHASE_FILL: Record<string, string> = {
  draft: "#6c757d",
  ready: "#0d6efd",
  in_progress: "#ffc107",
  in_review: "#6f42c1",
  done: "#198754",
  closed: "#dc3545",
};
const FLAG_FILL: Record<string, string> = {
  pauses: "#6d4c41",
  awaiting: "#0dcaf0",
};
const DARK_TEXT = new Set(["#ffc107", "#0dcaf0"]);

const CLASS_DEFS =
  PACK.statuses
    .map((s) => {
      const fill = FLAG_FILL[flagOf(PACK, s.id) ?? ""] ?? PHASE_FILL[phaseOf(PACK, s.id) ?? ""];
      return `  classDef ${s.id} fill:${fill},color:${DARK_TEXT.has(fill) ? "#000" : "#fff"}`;
    })
    .join("\n") + `\n  classDef blocked stroke:#dc3545,stroke-width:2px`;

function nodeId(id: string): string {
  return id.replace(/-/g, "_");
}

function escLabel(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/"/g, "#quot;")
    .replace(/\[/g, "#91;")
    .replace(/\]/g, "#93;")
    .replace(/\{/g, "#123;")
    .replace(/\}/g, "#125;");
}

function passesFilter(index: Index, it: IndexedItem, f?: QueryFilter): boolean {
  if (it.meta.archived && f?.archived === undefined) return false;
  if (!f) return true;
  const statuses = f.status === undefined ? undefined : Array.isArray(f.status) ? f.status : [f.status];
  if (statuses && !statuses.includes(it.meta.status)) return false;
  if (f.type && it.meta.type !== f.type) return false;
  if (f.domain && !it.meta.domains.includes(f.domain)) return false;
  if (!matchesItem(index, it, f.q, { maxAttempts: index.maxAttempts, staleMs: index.staleAfterMs }))
    return false;
  if (f.project && it.meta.project !== f.project) return false;
  if (f.resource && !it.meta.targets.some((t) => t.startsWith(`@${f.resource}`))) return false;
  if (f.text && !`${it.meta.title}\n${it.sections.map((s) => s.body).join("\n")}`.toLowerCase().includes(f.text.toLowerCase())) return false;
  return true;
}

function collect(index: Index, opts: MermaidOpts): Set<string> {
  const maxDepth = opts.depth ?? Infinity;
  const out = new Set<string>();
  if (!opts.roots || opts.roots.length === 0) {
    for (const it of index.items.values()) if (passesFilter(index, it, opts.filter)) out.add(it.meta.id);
    return out;
  }
  // BFS over depends_on (both directions) + parent/children + found links
  // (found_by forward, found_here problems back) from each root
  const queue: Array<[string, number]> = [];
  for (const r of opts.roots) {
    const id = parseItemRef(r).id;
    if (index.items.has(id)) queue.push([id, 0]);
  }
  while (queue.length) {
    const [id, d] = queue.shift()!;
    if (out.has(id) || d > maxDepth) continue;
    const it = index.items.get(id)!;
    if (!passesFilter(index, it, opts.filter)) continue;
    out.add(id);
    for (const dep of it.meta.depends_on) {
      try {
        const p = parseItemRef(dep);
        if (!p.workspace && index.items.has(p.id)) queue.push([p.id, d + 1]);
      } catch { /* ignore */ }
    }
    for (const b of it.blocks) queue.push([b, d + 1]);
    for (const c of it.children) queue.push([c, d + 1]);
    if (it.meta.parent) {
      try {
        const p = parseItemRef(it.meta.parent);
        if (!p.workspace && index.items.has(p.id)) queue.push([p.id, d + 1]);
      } catch { /* ignore */ }
    }
    for (const ref of it.meta.found_by ?? []) {
      try {
        const p = parseItemRef(ref);
        if (!p.workspace && index.items.has(p.id)) queue.push([p.id, d + 1]);
      } catch { /* ignore */ }
    }
    for (const f of it.found_here) queue.push([f.id, d + 1]);
  }
  return out;
}

type CollectedEdge = GraphDataEdge & { line: string };

function edgeId(relation: GraphRelation, source: string, target: string): string {
  return `${relation}:${source}->${target}`;
}

function edgeLine(edge: GraphDataEdge): string {
  const arrow = edge.relation === CHILD_RELATION ? "-.->" : edge.relation === ORIGIN_RELATION ? "==>" : "-->";
  return `  ${nodeId(edge.source)} ${arrow} ${nodeId(edge.target)}`;
}

function addCollectedEdge(edges: CollectedEdge[], relation: GraphRelation, source: string, target: string): void {
  const edge = { id: edgeId(relation, source, target), source, target, relation };
  edges.push({ ...edge, line: edgeLine(edge) });
}

function collectGraph(index: Index, opts: MermaidOpts): { shown: string[]; hidden: number; edges: CollectedEdge[] } {
  const max = opts.maxNodes ?? 40;
  const all = [...collect(index, opts)];
  // a scoped walk visits nearest-first — keep that order so the cap folds the
  // periphery into '+N more', not whatever ids happen to sort last
  if (!opts.roots?.length) all.sort();
  const shown = all.slice(0, max);
  const hidden = all.length - shown.length;
  const shownSet = new Set(shown);
  const edges: CollectedEdge[] = [];
  for (const id of shown) {
    const it = index.items.get(id)!;
    for (const dep of it.meta.depends_on) {
      try {
        const p = parseItemRef(dep);
        if (!p.workspace && shownSet.has(p.id)) addCollectedEdge(edges, BLOCKING_RELATION, p.id, id);
      } catch { /* ignore */ }
    }
    if (it.meta.parent) {
      try {
        const p = parseItemRef(it.meta.parent);
        if (!p.workspace && shownSet.has(p.id)) addCollectedEdge(edges, CHILD_RELATION, p.id, id);
      } catch { /* ignore */ }
    }
    // found_by: a thick edge from the finding item to the problem — distinct
    // from depends_on (solid) and parent (dotted)
    for (const ref of it.meta.found_by ?? []) {
      try {
        const p = parseItemRef(ref);
        if (!p.workspace && shownSet.has(p.id)) addCollectedEdge(edges, ORIGIN_RELATION, p.id, id);
      } catch { /* ignore */ }
    }
  }
  edges.sort((a, b) => (a.line < b.line ? -1 : a.line > b.line ? 1 : 0));
  return { shown, hidden, edges };
}

// board/inbox vocabulary: AI ✓ | AI ✗ (+ ⚑ needs_human) + ⏱ auto-accept armed
function reviewMark(it: IndexedItem, opts: MermaidOpts): string {
  const rv = it.meta.ai_review;
  if (!rv) return "";
  return ` · AI ${rv.verdict === "ok" ? "✓" : "✗"}${rv.needs_human ? " ⚑" : ""}${opts.autoAcceptAt?.(it) ? " ⏱" : ""}`;
}

// Mermaid rejects a source by its total character count, so labels lose
// detail as the number of drawn nodes grows. The count is the number of
// shown nodes after maxNodes folds the rest into '+N more' — not the picker
// value that produced it.
function titleCharacters(shownNodes: number): number {
  if (shownNodes <= 200) return Number.POSITIVE_INFINITY;
  if (shownNodes <= 350) return 60;
  if (shownNodes <= 500) return 28;
  return 0;
}

function compactTitle(title: string, characters: number): string {
  if (title.length <= characters) return title;
  if (characters <= 1) return title.slice(0, characters);
  return `${title.slice(0, characters - 1)}…`;
}

export function renderMermaid(index: Index, opts: MermaidOpts = {}): string {
  const highlight = new Set(opts.highlight ?? []);
  const collected = collectGraph(index, opts);
  const shown = collected.shown;
  const hidden = collected.hidden;
  const titleLimit = titleCharacters(shown.length);
  const fullDetail = titleLimit === Number.POSITIVE_INFINITY;

  const lines: string[] = ["flowchart LR"];
  const epicClasses: string[] = [];
  for (const id of shown) {
    const it = index.items.get(id)!;
    const cls = statusClass(it.meta.status);
    const kind = itemKind(it);
    const title = metaTitleText(it.meta);
    if (opts.kinds) opts.kinds[id] = kind;
    if (opts.tiers && it.meta.tier) opts.tiers[id] = it.meta.tier;
    if (opts.titles) opts.titles[id] = title;
    const nodeTitle = titleLimit === 0 ? "" : ` ${compactTitle(title, titleLimit)}`;
    const review = fullDetail ? reviewMark(it, opts) : "";
    if (typeSpec(PACK, it.meta.type)?.container === true) {
      // plans wear a badge: a stacked-documents shape (folder / book-cover
      // silhouette) + the board's plan-chip fraction — instantly distinct
      // from plain task boxes. @{ } can't take :::class, so the status
      // colour is assigned with a `class` statement instead
      const p = index.planProgress(id);
      const progress = fullDetail ? ` · ${p?.done ?? 0}/${p?.total ?? 0}` : "";
      const label = `${KIND_MARK[kind]} ${id}${nodeTitle}${progress}${review}`;
      lines.push(`  ${nodeId(id)}@{ shape: docs, label: "${escLabel(label)}" }`);
      epicClasses.push(`  class ${nodeId(id)} ${cls}`);
    } else {
      lines.push(`  ${nodeId(id)}["${escLabel(`${KIND_MARK[kind] ?? KIND_MARK.task} ${id}${nodeTitle}${review}`)}"]:::${cls}`);
    }
  }
  if (hidden > 0) lines.push(`  more["+${hidden} more"]:::${FALLBACK_STATUS}`);

  lines.push(...collected.edges.map((edge) => edge.line));
  lines.push(...epicClasses);
  const searchHitIds = shown.filter((id) => highlight.has(id)).map(nodeId).sort();
  if (searchHitIds.length) lines.push(`  class ${searchHitIds.join(",")} searchHit`);
  lines.push(CLASS_DEFS + (searchHitIds.length ? `\n  classDef searchHit stroke:#d63384,stroke-width:3px` : ""));
  return lines.join("\n") + "\n";
}

export function renderGraphData(index: Index, opts: MermaidOpts = {}): GraphData {
  const collected = collectGraph(index, opts);
  const nodes = collected.shown.map((id) => {
    const it = index.items.get(id)!;
    const node: GraphDataNode = {
      id,
      title: metaTitleText(it.meta),
      kind: itemKind(it),
      status: it.meta.status,
    };
    if (it.meta.tier) node.tier = it.meta.tier;
    if (it.meta.parent) node.parent = it.meta.parent;
    const progress = index.planProgress(id);
    if (progress) node.plan_progress = progress;
    if (it.meta.ai_review) {
      node.ai_review = {
        verdict: it.meta.ai_review.verdict,
        needs_human: it.meta.ai_review.needs_human === true,
      };
    }
    const autoAcceptAt = opts.autoAcceptAt?.(it);
    if (autoAcceptAt) node.auto_accept_at = autoAcceptAt;
    return node;
  });
  return {
    shown: nodes.length,
    hidden: collected.hidden,
    highlight: [...new Set(opts.highlight ?? [])],
    nodes,
    edges: collected.edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      relation: edge.relation,
    })),
  };
}
