import { matchesSearch, type Index, type IndexedItem, type QueryFilter } from "../index/index.js";
import { parseItemRef } from "../address/refs.js";

/**
 * Mermaid renderer (DESIGN §7 graph tool, §8 Graph view). Deterministic —
 * same input, byte-identical output — so it can be diffed and cached.
 */

export interface MermaidOpts {
  /** Limit to these roots and their neighbourhood. */
  roots?: string[];
  /** Edge traversal depth from roots (default: unlimited). */
  depth?: number;
  filter?: QueryFilter;
  /** Node cap (default 40); extras collapse into a '+N more' node. */
  maxNodes?: number;
  /** daemon layer: when an item will auto-accept (ISO) — marks the node ⏱ */
  autoAcceptAt?: (it: IndexedItem) => string | undefined;
  /** out-param: filled with id → kind for every shown node — /api/graph
   * returns it as `kinds` so the web graph can title each node (TE-0276) */
  kinds?: Record<string, ItemKind>;
}

// the kind an item shows as — the web ItemKindIcon vocabulary
// (web/app.js itemKind/KIND_ICON/KIND_TITLE): plan (epic), idea,
// discussion, feature, bug (type bug or a task tagged #bug), task.
// Same rules — keep both sides in sync.
export type ItemKind = "task" | "plan" | "idea" | "discuss" | "feature" | "bug";

export function itemKind(it: IndexedItem): ItemKind {
  const t = it.meta.type;
  if (t === "epic") return "plan";
  if (t === "discussion") return "discuss";
  if (t === "idea") return "idea";
  if (t === "feature") return "feature";
  if (t === "bug" || it.meta.domains.includes("bug")) return "bug";
  return "task";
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

const CLASS_FOR: Record<string, string> = {
  draft: "draft",
  ready: "ready",
  hold: "hold",
  in_progress: "active",
  in_review: "review",
  waiting: "waiting",
  done: "done",
  dropped: "dropped",
};

// same palette as the web UI status colours (web/teamengage.css --te-st-* / ST_BADGE)
const CLASS_DEFS = `  classDef draft fill:#6c757d,color:#fff
  classDef ready fill:#0d6efd,color:#fff
  classDef hold fill:#6d4c41,color:#fff
  classDef active fill:#ffc107,color:#000
  classDef review fill:#6f42c1,color:#fff
  classDef waiting fill:#0dcaf0,color:#000
  classDef done fill:#198754,color:#fff
  classDef dropped fill:#dc3545,color:#fff
  classDef blocked stroke:#dc3545,stroke-width:2px`;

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

function passesFilter(it: IndexedItem, f?: QueryFilter): boolean {
  if (it.meta.archived && f?.archived === undefined) return false;
  if (!f) return true;
  const statuses = f.status === undefined ? undefined : Array.isArray(f.status) ? f.status : [f.status];
  if (statuses && !statuses.includes(it.meta.status)) return false;
  if (f.type && it.meta.type !== f.type) return false;
  if (f.domain && !it.meta.domains.includes(f.domain)) return false;
  if (!matchesSearch(it.meta, f.q)) return false;
  if (f.project && it.meta.project !== f.project) return false;
  if (f.resource && !it.meta.targets.some((t) => t.startsWith(`@${f.resource}`))) return false;
  if (f.text && !`${it.meta.title}\n${it.sections.map((s) => s.body).join("\n")}`.toLowerCase().includes(f.text.toLowerCase())) return false;
  return true;
}

function collect(index: Index, opts: MermaidOpts): Set<string> {
  const maxDepth = opts.depth ?? Infinity;
  const out = new Set<string>();
  if (!opts.roots || opts.roots.length === 0) {
    for (const it of index.items.values()) if (passesFilter(it, opts.filter)) out.add(it.meta.id);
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
    if (!passesFilter(it, opts.filter)) continue;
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

// board/inbox vocabulary: AI ✓ | AI ✗ (+ ⚑ needs_human) + ⏱ auto-accept armed
function reviewMark(it: IndexedItem, opts: MermaidOpts): string {
  const rv = it.meta.ai_review;
  if (!rv) return "";
  return ` · AI ${rv.verdict === "ok" ? "✓" : "✗"}${rv.needs_human ? " ⚑" : ""}${opts.autoAcceptAt?.(it) ? " ⏱" : ""}`;
}

export function renderMermaid(index: Index, opts: MermaidOpts = {}): string {
  const max = opts.maxNodes ?? 40;
  const all = [...collect(index, opts)];
  // a scoped walk visits nearest-first — keep that order so the cap folds the
  // periphery into '+N more', not whatever ids happen to sort last
  if (!opts.roots?.length) all.sort();
  const shown = all.slice(0, max);
  const hidden = all.length - shown.length;
  const shownSet = new Set(shown);

  const lines: string[] = ["flowchart LR"];
  const epicClasses: string[] = [];
  for (const id of shown) {
    const it = index.items.get(id)!;
    const cls = CLASS_FOR[it.meta.status] ?? "draft";
    const kind = itemKind(it);
    if (opts.kinds) opts.kinds[id] = kind;
    if (it.meta.type === "epic") {
      // plans wear a badge: a stacked-documents shape (folder / book-cover
      // silhouette) + the board's plan-chip fraction — instantly distinct
      // from plain task boxes. @{ } can't take :::class, so the status
      // colour is assigned with a `class` statement instead
      const p = index.planProgress(id);
      const label = `${KIND_MARK[kind]} ${id} ${it.meta.title} · ${p?.done ?? 0}/${p?.total ?? 0}${reviewMark(it, opts)}`;
      lines.push(`  ${nodeId(id)}@{ shape: docs, label: "${escLabel(label)}" }`);
      epicClasses.push(`  class ${nodeId(id)} ${cls}`);
    } else {
      lines.push(`  ${nodeId(id)}["${escLabel(`${KIND_MARK[kind]} ${id} ${it.meta.title}${reviewMark(it, opts)}`)}"]:::${cls}`);
    }
  }
  if (hidden > 0) lines.push(`  more["+${hidden} more"]:::draft`);

  const edges: string[] = [];
  for (const id of shown) {
    const it = index.items.get(id)!;
    for (const dep of it.meta.depends_on) {
      try {
        const p = parseItemRef(dep);
        if (!p.workspace && shownSet.has(p.id)) edges.push(`  ${nodeId(p.id)} --> ${nodeId(id)}`);
      } catch { /* ignore */ }
    }
    if (it.meta.parent) {
      try {
        const p = parseItemRef(it.meta.parent);
        if (!p.workspace && shownSet.has(p.id)) edges.push(`  ${nodeId(p.id)} -.-> ${nodeId(id)}`);
      } catch { /* ignore */ }
    }
    // found_by: a thick edge from the finding item to the problem — distinct
    // from depends_on (solid) and parent (dotted)
    for (const ref of it.meta.found_by ?? []) {
      try {
        const p = parseItemRef(ref);
        if (!p.workspace && shownSet.has(p.id)) edges.push(`  ${nodeId(p.id)} ==> ${nodeId(id)}`);
      } catch { /* ignore */ }
    }
  }
  lines.push(...edges.sort());
  lines.push(...epicClasses);
  lines.push(CLASS_DEFS);
  return lines.join("\n") + "\n";
}
