import { KERNEL_PHASES, type PackRelation, type PackViewSpec } from "./schema.js";
import { parseToType, phaseOf, typeSpec, type Pack } from "./load.js";
import { edgeRef, ITEM_REF_RE, relationRefs } from "../model/refs.js";
import { compareIds, parseItemRef } from "../address/refs.js";
import { NotFoundError, ValidationError } from "../model/errors.js";
import type { IndexedItem } from "../index/index.js";

/**
 * TE-0542 / SV6: pack views as query shapes. A `views:` entry names a
 * list, tree, board or scorecard over the workspace index; this module
 * resolves the declared types/edge/root/filter, walks the relation edges
 * and renders the same compact text and JSON data every surface shares —
 * `/agent/view/<id>` (MCP tool), `GET /api/view/<id>` and any later web
 * screen read one answer, never three.
 *
 * The module stays inside the pack layer: it reads items through the
 * small `ViewSource` shape `Index` already satisfies, so `core/index`
 * never imports back into `core/pack/view`.
 */

/** The slice of `Index` a view needs — `Index` satisfies it structurally. */
export interface ViewSource {
  items: Map<string, IndexedItem>;
  packOf(it: IndexedItem): Pack | undefined;
}

export interface ResolvedView {
  pack: Pack;
  view: PackViewSpec;
}

/** The view a pack declares under `id`, or undefined — ids are globally unique (validateRegistry). */
export function findView(packs: Pack[], id: string): ResolvedView | undefined {
  for (const pack of packs) {
    const view = (pack.views ?? []).find((v) => v.id === id);
    if (view) return { pack, view };
  }
  return undefined;
}

/** Every declared view id, in pack order — the "did you mean" list an unknown id prints. */
export function viewIds(packs: Pack[]): string[] {
  return packs.flatMap((p) => (p.views ?? []).map((v) => v.id));
}

const DONE_PHASE = KERNEL_PHASES[4];
const DRAFT_PHASE = KERNEL_PHASES[0];

/* ---- request filter ---------------------------------------------------- */

/**
 * `filter` arrives as a JSON object, a `key=value&…` string (the HTTP
 * query form) or an already-parsed record (MCP callers). Anything else
 * is a usage error, not a silent empty filter.
 */
export function parseViewFilter(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (typeof input === "string") {
    const s = input.trim();
    if (!s) return {};
    if (s.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(s);
      } catch {
        throw new ValidationError(`view filter is not JSON: '${s}'`);
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ValidationError("view filter JSON must be an object");
      }
      return { ...(parsed as Record<string, unknown>) };
    }
    const out: Record<string, unknown> = {};
    for (const pair of s.split(/[&,]/)) {
      const eq = pair.indexOf("=");
      if (eq < 0) {
        if (pair.trim()) {
          throw new ValidationError(
            `view filter must be an object or a key=value string; pair '${pair}' has no '='`,
          );
        }
        continue;
      }
      const key = decodeURIComponent(pair.slice(0, eq).trim());
      const raw = pair.slice(eq + 1).trim();
      if (!key) {
        throw new ValidationError(
          `view filter must be an object or a key=value string; pair '${pair}' has an empty key`,
        );
      }
      out[key] = raw === "true" ? true : raw === "false" ? false : raw;
    }
    return out;
  }
  if (typeof input === "object" && !Array.isArray(input)) {
    return { ...(input as Record<string, unknown>) };
  }
  throw new ValidationError("view filter must be an object or a key=value string");
}

/* ---- matching ----------------------------------------------------------- */

const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

/** One stored value → its comparable scalar: edge objects resolve `to`. */
const scalar = (v: unknown): unknown => {
  const r: unknown = edgeRef(v);
  return r !== null && typeof r === "object" ? JSON.stringify(r) : r;
};

/**
 * One ref a ref-kind view column resolves to (TE-0561 / OR2): the stored
 * ref verbatim plus the target's display name and local id — the web
 * links `id`, the text prints `name [ID]`, and an entry that names no
 * node in this index keeps its raw `ref` marked `unresolved`. `edge`
 * keeps the stored object so a `<field>.<instance>` column can read an
 * edge attribute off it.
 */
export interface ViewRef {
  ref: string;
  id?: string;
  name?: string;
  unresolved?: boolean;
  edge?: Record<string, unknown>;
}

const isViewRef = (v: unknown): v is ViewRef =>
  v !== null && typeof v === "object" && !Array.isArray(v) && typeof (v as ViewRef).ref === "string";

/** The target's display name — its `name` node field when it carries one, else the title. */
function displayNameOf(it: IndexedItem): string {
  const name = (it.meta as unknown as Record<string, unknown>).name;
  return typeof name === "string" && name ? name : it.meta.title;
}

/**
 * One stored entry of a ref-kind field → its view value: a well-formed
 * item ref becomes a ViewRef resolved against the index (edge objects
 * keep their instance fields), anything else passes through scalar()
 * unchanged — key strings and other non-ref values stay plain text.
 */
function refColumnValue(src: ViewSource, entry: unknown): unknown {
  let refText: string | undefined;
  let edge: Record<string, unknown> | undefined;
  if (entry !== null && typeof entry === "object") {
    const to = (entry as { to?: unknown }).to;
    if (typeof to === "string") {
      refText = to;
      edge = entry as Record<string, unknown>;
    }
  } else if (typeof entry === "string") {
    refText = entry;
  }
  if (refText === undefined || !ITEM_REF_RE.test(refText)) return scalar(entry);
  let localId: string | undefined;
  try {
    const p = parseItemRef(refText);
    if (p.workspace === undefined) localId = p.id;
  } catch {
    localId = undefined;
  }
  const target = localId !== undefined ? src.items.get(localId) : undefined;
  return {
    ref: refText,
    ...(target ? { id: target.meta.id, name: displayNameOf(target) } : { unresolved: true }),
    ...(edge !== undefined ? { edge } : {}),
  };
}

const looseEq = (a: unknown, b: unknown): boolean =>
  a === b || (a != null && b != null && String(a) === String(b));

/** The reverse facet a `~<id>`/`#~<id>` view column names, when the name is one. */
function reverseColumnId(column: string): { id: string; count: boolean } | undefined {
  if (column.startsWith("#~")) return { id: column.slice(2), count: true };
  if (column.startsWith("~")) return { id: column.slice(1), count: false };
  return undefined;
}

/** Field equality: scalar or list field, scalar or list expectation — any overlap matches. */
function fieldMatch(
  src: ViewSource,
  it: IndexedItem,
  field: string,
  expected: unknown,
): boolean {
  const inherited = (src.packOf(it)?.relations ?? []).filter(
    (r) => r.field === field && r.inherits_down !== undefined,
  );
  if (inherited.length) {
    return inherited.some((rel) => {
      const refs = it.effective_values?.[rel.id]?.refs ?? relationRefs(it.meta, rel);
      return asList(expected).some((e) => refs.some((ref) => looseEq(ref, scalar(e))));
    });
  }
  const raw = (it.meta as unknown as Record<string, unknown>)[field];
  if (raw === undefined || raw === null) return false;
  const actual = (Array.isArray(raw) ? raw : [raw]).map(scalar);
  return asList(expected).some((e) => actual.some((a) => looseEq(a, scalar(e))));
}

/** The pack name a node resolves to — its stamp, else the index's own. */
function packNameOf(src: ViewSource, it: IndexedItem): string | undefined {
  return src.packOf(it)?.name ?? it.pack;
}

/** A `type`/`types` entry (`type` or `pack:type`) against one node; bare names the view's own pack. */
function typeEntryMatches(entry: string, ownPack: string, src: ViewSource, it: IndexedItem): boolean {
  const q = parseToType(entry);
  const pn = packNameOf(src, it);
  if (q.pack !== undefined) return pn === q.pack && it.meta.type === q.type;
  return pn === ownPack && it.meta.type === q.type;
}

const BOOL_KEYS = new Set(["claimed", "starred", "archived", "sub", "unfiled"]);

function boolOf(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  const s = String(v).toLowerCase();
  return s === "true" || s === "1" || s === "yes";
}

/** The words a `q`/`text` filter searches — id, title and the tag/project context. */
function textHay(it: IndexedItem): string {
  return [it.meta.id, it.meta.type, it.meta.status, it.meta.title, it.meta.project, ...it.meta.domains]
    .filter((x): x is string => typeof x === "string")
    .join(" ")
    .toLowerCase();
}

/**
 * The effective filter: the view's declared `filter` under the request's
 * entries — a request key wins, an empty request filter leaves the pack's.
 */
export function effectiveFilter(view: PackViewSpec, request: Record<string, unknown>): Record<string, unknown> {
  return { ...(view.filter ?? {}), ...request };
}

/** Does one item survive the view's type scope plus the merged filter? */
export function viewItemMatches(
  src: ViewSource,
  resolved: ResolvedView,
  it: IndexedItem,
  filter: Record<string, unknown>,
): boolean {
  const { pack, view } = resolved;
  if (view.types !== undefined && !view.types.some((t) => typeEntryMatches(t, pack.name, src, it))) {
    return false;
  }
  if (view.types === undefined && packNameOf(src, it) !== pack.name) return false;
  for (const [key, expected] of Object.entries(filter)) {
    if (expected === undefined) continue;
    switch (key) {
      case "status":
        if (!asList(expected).some((e) => looseEq(it.meta.status, e))) return false;
        break;
      case "type":
        if (!asList(expected).some((e) => typeEntryMatches(String(e), pack.name, src, it))) return false;
        break;
      case "domain":
        if (!asList(expected).some((e) => it.meta.domains.includes(String(e)))) return false;
        break;
      case "project":
        if (!asList(expected).some((e) => looseEq(it.meta.project, e))) return false;
        break;
      case "idea_state":
        if (!asList(expected).some((e) => looseEq(it.idea_state, e))) return false;
        break;
      case "resource":
        if (
          !asList(expected).some((e) =>
            it.meta.targets.some((t) => t.startsWith(`@${String(e)}`)),
          )
        )
          return false;
        break;
      case "claimed":
        if (boolOf(expected) !== Boolean(it.claim)) return false;
        break;
      case "starred":
        if (boolOf(expected) !== Boolean(it.meta.star_color)) return false;
        break;
      case "archived": {
        const want = String(expected).toLowerCase();
        if (want === "all") break;
        if (boolOf(expected) !== Boolean(it.meta.archived)) return false;
        break;
      }
      case "q":
      case "text": {
        const hay = textHay(it);
        if (!asList(expected).every((e) => hay.includes(String(e).toLowerCase()))) return false;
        break;
      }
      default:
        if (BOOL_KEYS.has(key)) {
          if (boolOf(expected) !== Boolean((it.meta as unknown as Record<string, unknown>)[key])) {
            return false;
          }
        } else if (!fieldMatch(src, it, key, expected)) {
          return false;
        }
    }
  }
  return true;
}

/** The view's candidate items, id-sorted — the deterministic base every kind renders from. */
export function viewCandidates(
  src: ViewSource,
  resolved: ResolvedView,
  filter: Record<string, unknown>,
): IndexedItem[] {
  return [...src.items.values()]
    .filter((it) => !it.meta.archived || filter.archived === "all" || filter.archived === true)
    .filter((it) => viewItemMatches(src, resolved, it, filter))
    .sort((a, b) => compareIds(a.meta.id, b.meta.id));
}

/* ---- shared row shape ---------------------------------------------------- */

export interface ViewRow {
  id: string;
  type: string;
  title: string;
  status: string;
  phase?: string;
  /** the view's `columns` values, in declared order — only declared columns appear */
  values?: Record<string, unknown>;
  /** row furniture the generic screens render — kept flat like the item list rows */
  project?: string;
  domains?: string[];
  depends_on?: string[];
  claim?: IndexedItem["claim"];
  blocked?: boolean;
  paused?: boolean;
  paused_by?: string;
  star_color?: string;
  starred?: boolean;
  archived?: boolean;
  ready?: boolean;
  attempts?: number;
  created?: string;
  updated?: string;
  legacy_id?: string;
  source?: string;
  plan_state?: IndexedItem["plan_state"];
  plan_progress?: IndexedItem["plan_progress"];
  plan_problems?: IndexedItem["plan_problems"];
  rollup_progress?: IndexedItem["rollup_progress"];
  idea_state?: IndexedItem["idea_state"];
  idea_progress?: IndexedItem["idea_progress"];
  idea_refs?: string[];
  idea_superseded?: boolean;
  /** `## Participants` lines on source documents — the discussion row chips */
  participants?: string[];
  /** direct children still on the draft phase — the plan row's approve-all set */
  draft_children?: string[];
}

/** The `## Participants` body as a chip list — one name per list line. */
function participantsOf(it: IndexedItem): string[] | undefined {
  const body = it.sections
    .find((s) => s.heading.toLowerCase() === "participants")
    ?.body;
  if (!body?.trim()) return undefined;
  const names = body
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, "").trim())
    .filter(Boolean);
  return names.length ? names : undefined;
}

/** Direct children on the draft phase — ids only, titles stay on the tree nodes. */
function draftChildrenOf(src: ViewSource, it: IndexedItem): string[] | undefined {
  const children = it.children ?? [];
  if (!children.length) return undefined;
  const ids = children.filter((cid) => {
    const child = src.items.get(cid);
    const p = child ? src.packOf(child) : undefined;
    return child !== undefined && p !== undefined && phaseOf(p, child.meta.status) === DRAFT_PHASE;
  });
  return ids.length ? ids : undefined;
}

function rowOf(src: ViewSource, it: IndexedItem, columns?: string[]): ViewRow {
  const p = src.packOf(it);
  const participants = participantsOf(it);
  const draftChildren = draftChildrenOf(src, it);
  const row: ViewRow = {
    id: it.meta.id,
    type: it.meta.type,
    title: it.meta.title,
    status: it.meta.status,
    ...(p ? { phase: phaseOf(p, it.meta.status) } : {}),
    ...(it.meta.project !== undefined ? { project: it.meta.project } : {}),
    domains: [...(it.meta.domains ?? [])],
    depends_on: [...(it.meta.depends_on ?? [])],
    ...(it.claim ? { claim: it.claim } : {}),
    blocked: it.blocked,
    paused: it.paused,
    ...(it.paused_by !== undefined ? { paused_by: it.paused_by } : {}),
    ...(it.meta.star_color !== undefined ? { star_color: it.meta.star_color } : {}),
    ...(it.meta.starred !== undefined ? { starred: it.meta.starred } : {}),
    ...(it.meta.archived !== undefined ? { archived: it.meta.archived } : {}),
    ...(it.ready !== undefined ? { ready: it.ready } : {}),
    ...(it.meta.attempts !== undefined ? { attempts: it.meta.attempts } : {}),
    ...(it.meta.created !== undefined ? { created: it.meta.created } : {}),
    ...(it.meta.updated !== undefined ? { updated: it.meta.updated } : {}),
    ...(it.meta.legacy_id !== undefined ? { legacy_id: it.meta.legacy_id } : {}),
    ...(it.meta.source !== undefined ? { source: it.meta.source } : {}),
    ...(it.plan_state !== undefined ? { plan_state: it.plan_state } : {}),
    ...(it.plan_progress !== undefined ? { plan_progress: it.plan_progress } : {}),
    ...(it.plan_problems !== undefined ? { plan_problems: it.plan_problems } : {}),
    ...(it.rollup_progress !== undefined ? { rollup_progress: it.rollup_progress } : {}),
    ...(it.idea_state !== undefined ? { idea_state: it.idea_state } : {}),
    ...(it.idea_progress !== undefined ? { idea_progress: it.idea_progress } : {}),
    ...(it.idea_refs !== undefined ? { idea_refs: [...it.idea_refs] } : {}),
    ...(it.idea_superseded !== undefined ? { idea_superseded: it.idea_superseded } : {}),
    ...(participants ? { participants } : {}),
    ...(draftChildren ? { draft_children: draftChildren } : {}),
  };
  if (columns?.length) {
    const values: Record<string, unknown> = {};
    for (const col of columns) {
      const reverse = reverseColumnId(col);
      if (reverse !== undefined) {
        const refs = it.linked_from?.[reverse.id]?.refs ?? [];
        values[col] = reverse.count ? refs.length : refs.map((r) => r.id);
        continue;
      }
      // TE-0561 / OR2: `<field>.<instance>` reads the base ref field —
      // consumers take the attribute off each entry's edge object; an
      // exact field name still wins over the dotted reading
      const dot = col.indexOf(".");
      const fieldName = dot > 0 && p?.fields?.[col] === undefined ? col.slice(0, dot) : col;
      const spec = p?.fields?.[fieldName];
      const isRefField =
        spec?.kind === "ref" || (spec?.kind === "array" && spec?.items === "ref");
      const raw = (it.meta as unknown as Record<string, unknown>)[fieldName];
      if (isRefField && raw !== undefined && raw !== null) {
        const mapped = (Array.isArray(raw) ? raw : [raw]).map((e) => refColumnValue(src, e));
        values[col] = Array.isArray(raw) ? mapped : mapped[0];
        continue;
      }
      const v = (it.meta as unknown as Record<string, unknown>)[col];
      values[col] = v === undefined ? null : Array.isArray(v) ? v.map(scalar) : scalar(v);
    }
    row.values = values;
  }
  return row;
}

/** The edge-attribute suffix a dotted column key carries — `member_of.job_title` → `job_title`. */
const columnAttr = (key: string): string | undefined => {
  const i = key.indexOf(".");
  return i > 0 ? key.slice(i + 1) : undefined;
};

/** One edge-instance value → compact text (the same shape the web's valueText prints). */
function edgeValueText(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return v.map(edgeValueText).join(", ");
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** `name [ID]` for a resolved ref; the raw id marked unresolved for one the index misses. */
function refValueText(ref: ViewRef): string {
  return ref.id !== undefined ? `${ref.name ?? ref.ref} [${ref.id}]` : `${ref.ref} (unresolved)`;
}

/** One column value → its compact text: refs by name, the edge attribute appended on dotted columns. */
function columnValueText(key: string, v: unknown): string {
  if (v === null || v === undefined) return "—";
  const attr = columnAttr(key);
  const one = (e: unknown): string => {
    if (isViewRef(e)) {
      const base = refValueText(e);
      return attr === undefined ? base : `${base} ${attr}=${edgeValueText(e.edge?.[attr])}`;
    }
    return e === null || e === undefined ? "—" : String(e);
  };
  return Array.isArray(v) ? v.map(one).join(", ") : one(v);
}

/** `key=value` pairs a row prints — compact, declaration order. */
function columnText(row: ViewRow): string {
  if (!row.values) return "";
  return Object.entries(row.values)
    .map(([k, v]) => `${k}=${columnValueText(k, v)}`)
    .join(" ");
}

/* ---- tree ---------------------------------------------------------------- */

export interface ViewTreeNode extends ViewRow {
  pack?: string;
  progress?: { done: number; total: number };
  children: ViewTreeNode[];
}

/** The relation a view walks — `pack:id` resolves in that pack, bare in the view's own. */
export function viewEdge(
  packs: Pack[],
  resolved: ResolvedView,
): { pack: Pack; relation: PackRelation } | undefined {
  const { pack, view } = resolved;
  if (view.edge === undefined) return undefined;
  const q = parseToType(view.edge);
  if (q.pack === undefined) {
    const relation = (pack.relations ?? []).find((r) => r.id === q.type);
    return relation ? { pack, relation } : undefined;
  }
  const target = packs.find((p) => p.name === q.pack);
  const relation = (target?.relations ?? []).find((r) => r.id === q.type);
  return target && relation ? { pack: target, relation } : undefined;
}

/** The local node id a stored ref names — foreign-workspace refs never resolve here. */
function localRefId(ref: string): string | undefined {
  try {
    const p = parseItemRef(ref);
    return p.workspace === undefined ? p.id : undefined;
  } catch {
    return undefined;
  }
}

interface TreeBuild {
  nodes: Map<string, ViewTreeNode>;
  childrenOf: Map<string, string[]>;
  parentOf: Map<string, string>;
  /** nodes with a local parent ref that fell outside the candidate set — filter-promoted roots */
  orphaned: Set<string>;
}

/**
 * The candidate forest: each node's first in-scope edge ref is its parent,
 * `root:` (a type selector or a node id) picks the displayed roots, and a
 * cycle in the data degrades to extra roots instead of hanging the render.
 */
function buildTree(
  src: ViewSource,
  resolved: ResolvedView,
  candidates: IndexedItem[],
  edge: { pack: Pack; relation: PackRelation },
): TreeBuild {
  const { view } = resolved;
  const inScope = new Set(candidates.map((it) => it.meta.id));
  const parentOf = new Map<string, string>();
  const childrenOf = new Map<string, string[]>();
  const orphaned = new Set<string>();
  for (const it of candidates) {
    let parent: string | undefined;
    let sawLocalRef = false;
    for (const ref of relationRefs(it.meta, edge.relation)) {
      const id = localRefId(ref);
      if (id === undefined || id === it.meta.id) continue;
      sawLocalRef = true;
      if (inScope.has(id)) {
        parent = id;
        break;
      }
    }
    if (parent !== undefined) {
      parentOf.set(it.meta.id, parent);
      const kids = childrenOf.get(parent) ?? [];
      kids.push(it.meta.id);
      childrenOf.set(parent, kids);
    } else if (sawLocalRef) {
      orphaned.add(it.meta.id);
    }
  }
  const nodes = new Map<string, ViewTreeNode>();
  for (const it of candidates) {
    const p = src.packOf(it);
    nodes.set(it.meta.id, {
      ...rowOf(src, it, view.columns),
      ...(p ? { pack: p.name } : {}),
      children: [],
    });
  }
  for (const kids of childrenOf.values()) kids.sort((a, b) => compareIds(a, b));
  return { nodes, childrenOf, parentOf, orphaned };
}

/* ---- render ---------------------------------------------------------------- */

export interface ViewData {
  view: { id: string; kind: PackViewSpec["kind"]; pack: string };
  filter: Record<string, unknown>;
  roots?: ViewTreeNode[];
  rows?: ViewRow[];
  groups?: { phase: string; lanes: { lane: string | null; rows: ViewRow[] }[] }[];
}

export interface ViewAnswer {
  data: ViewData;
  text: string;
}

/** The lane key one item lands in — a relation lane reads its first ref, a field lane its scalar. */
function laneKeyOf(
  resolved: ResolvedView,
  it: IndexedItem,
  lane: string,
  packsByName: Map<string, Pack>,
): string {
  const rel = resolved.pack.relations?.find((r) => r.id === lane)
    ?? [...packsByName.values()].flatMap((p) => p.relations ?? []).find((r) => r.id === lane);
  if (rel) {
    const ref = relationRefs(it.meta, rel)[0];
    return ref === undefined ? "—" : (localRefId(ref) ?? ref);
  }
  const raw = (it.meta as unknown as Record<string, unknown>)[lane];
  if (raw === undefined || raw === null) return "—";
  const first = Array.isArray(raw) ? raw[0] : raw;
  const s = scalar(first);
  return s === undefined || s === null ? "—" : String(s);
}

/** Assemble the tree with progress — done/total counts the descendant leaves on the done phase. */
function assembleTree(
  src: ViewSource,
  build: TreeBuild,
  rootIds: string[],
): ViewTreeNode[] {
  const out = new Map<string, ViewTreeNode>();
  const visit = (id: string, stack: Set<string>): ViewTreeNode | undefined => {
    const node = build.nodes.get(id);
    if (!node) return undefined;
    if (out.has(id)) return out.get(id);
    if (stack.has(id)) return { ...node, children: [] }; // data cycle — render the node once, no descent
    stack.add(id);
    const kids = (build.childrenOf.get(id) ?? [])
      .map((kid) => visit(kid, stack))
      .filter((k): k is ViewTreeNode => k !== undefined);
    stack.delete(id);
    const item = src.items.get(id);
    const p = item ? src.packOf(item) : undefined;
    const isLeaf = kids.length === 0;
    let prog: { done: number; total: number } | undefined;
    if (!isLeaf && item && p) {
      // leaves under this node: descendants with no children of their own
      let done = 0;
      let total = 0;
      const walk = (nid: string, seen: Set<string>) => {
        if (seen.has(nid)) return;
        seen.add(nid);
        const childIds = build.childrenOf.get(nid) ?? [];
        if (!childIds.length) {
          const leaf = src.items.get(nid);
          const lp = leaf ? src.packOf(leaf) : undefined;
          total += 1;
          if (leaf && lp && phaseOf(lp, leaf.meta.status) === DONE_PHASE) done += 1;
          return;
        }
        for (const c of childIds) walk(c, seen);
      };
      walk(id, new Set());
      prog = { done, total };
    }
    const assembled: ViewTreeNode = { ...node, children: kids, ...(prog ? { progress: prog } : {}) };
    out.set(id, assembled);
    return assembled;
  };
  return rootIds.map((id) => visit(id, new Set())).filter((n): n is ViewTreeNode => n !== undefined);
}

const indent = (depth: number) => "  ".repeat(depth);

function treeLines(nodes: ViewTreeNode[], depth = 0): string[] {
  const lines: string[] = [];
  for (const n of nodes) {
    const prog = n.progress ? ` progress ${n.progress.done}/${n.progress.total}` : "";
    const cols = columnText(n);
    lines.push(
      `${indent(depth)}- ${n.id} ${n.status}${n.phase ? ` (${n.phase})` : ""} — ${n.title}${prog}${cols ? ` ${cols}` : ""}`,
    );
    lines.push(...treeLines(n.children, depth + 1));
  }
  return lines;
}

function rowLine(row: ViewRow): string {
  const cols = columnText(row);
  return `- ${row.id} ${row.status}${row.phase ? ` (${row.phase})` : ""} — ${row.title}${cols ? ` ${cols}` : ""}`;
}

/**
 * Resolve and render one view. `filter` is the raw request value —
 * JSON string, `key=value` pairs or a record; the pack's declared
 * `filter:` merges under it.
 */
export function renderView(
  src: ViewSource,
  packs: Pack[],
  resolved: ResolvedView,
  filterInput: unknown,
): ViewAnswer {
  const { pack, view } = resolved;
  const request = parseViewFilter(filterInput);
  const filter = effectiveFilter(view, request);
  const candidates = viewCandidates(src, resolved, filter);
  const packsByName = new Map(packs.map((p) => [p.name, p]));
  const header = `view ${view.id} (${view.kind}) pack=${pack.name}` +
    (Object.keys(filter).length ? ` filter=${JSON.stringify(filter)}` : "");

  if (view.kind === "tree") {
    const edge = viewEdge(packs, resolved);
    if (!edge) throw new ValidationError(`view '${view.id}' edge '${view.edge}' does not resolve`);
    const build = buildTree(src, resolved, candidates, edge);
    // rebuild root selection here — buildTree keeps it internal to the walk
    const inScope = new Set(candidates.map((it) => it.meta.id));
    let rootIds: string[];
    if (view.root !== undefined) {
      const q = parseToType(view.root);
      const isType =
        q.pack !== undefined
          ? (() => {
              const target = packsByName.get(q.pack!);
              return target !== undefined && typeSpec(target, q.type) !== undefined;
            })()
          : typeSpec(pack, q.type) !== undefined;
      if (isType) {
        // a node whose parent the filter hid is a root of the visible
        // forest even when it is not the declared root type
        rootIds = candidates
          .filter(
            (it) =>
              build.parentOf.get(it.meta.id) === undefined &&
              (build.orphaned.has(it.meta.id) ||
                typeEntryMatches(view.root!, pack.name, src, it)),
          )
          .map((it) => it.meta.id);
      } else {
        const id = localRefId(view.root) ?? view.root;
        rootIds = inScope.has(id) ? [id] : [];
      }
    } else {
      rootIds = candidates.filter((it) => !build.parentOf.has(it.meta.id)).map((it) => it.meta.id);
    }
    rootIds.sort((a, b) => compareIds(a, b));
    const roots = assembleTree(src, build, rootIds);
    const lines = [header, ...(roots.length ? treeLines(roots) : ["- (empty)"])];
    return {
      data: { view: { id: view.id, kind: view.kind, pack: pack.name }, filter, roots },
      text: lines.join("\n"),
    };
  }

  if (view.kind === "board") {
    const phaseOrder = (phase: string): number => {
      const i = KERNEL_PHASES.indexOf(phase as (typeof KERNEL_PHASES)[number]);
      return i === -1 ? KERNEL_PHASES.length : i;
    };
    const groups = new Map<string, Map<string | null, ViewRow[]>>();
    for (const it of candidates) {
      const p = src.packOf(it);
      const phase = (p ? phaseOf(p, it.meta.status) : undefined) ?? "";
      const row = rowOf(src, it, view.columns);
      let lanes = groups.get(phase);
      if (!lanes) groups.set(phase, (lanes = new Map<string | null, ViewRow[]>()));
      const lane = view.lanes?.length
        ? view.lanes
            .map((l) => laneKeyOf(resolved, it, l, packsByName))
            .join(" / ")
        : null;
      const rows = lanes.get(lane) ?? [];
      rows.push(row);
      lanes.set(lane, rows);
    }
    const out = [...groups.entries()]
      .sort((a, b) => phaseOrder(a[0]) - phaseOrder(b[0]) || a[0].localeCompare(b[0]))
      .map(([phase, lanes]) => ({
        phase,
        lanes: [...lanes.entries()]
          .sort((a, b) => (a[0] ?? "").localeCompare(b[0] ?? ""))
          .map(([lane, rows]) => ({ lane, rows })),
      }));
    const lines = [header];
    for (const g of out) {
      lines.push(`${g.phase} (${g.lanes.reduce((n, l) => n + l.rows.length, 0)})`);
      for (const l of g.lanes) {
        if (l.lane !== null) lines.push(`  ${l.lane} (${l.rows.length})`);
        for (const r of l.rows) lines.push(`    ${rowLine(r)}`);
      }
    }
    if (!out.length) lines.push("- (empty)");
    return {
      data: { view: { id: view.id, kind: view.kind, pack: pack.name }, filter, groups: out },
      text: lines.join("\n"),
    };
  }

  // list and scorecard share the row shape — scorecard's columns carry the
  // value-vs-target fields the pack declares
  const rows = candidates.map((it) => rowOf(src, it, view.columns));
  const lines = [header, ...(rows.length ? rows.map(rowLine) : ["- (empty)"])];
  return {
    data: { view: { id: view.id, kind: view.kind, pack: pack.name }, filter, rows },
    text: lines.join("\n"),
  };
}

/** The unknown-id refusal — names every view the workspace does declare. */
export function unknownViewError(packs: Pack[], id: string): NotFoundError {
  const ids = viewIds(packs);
  return new NotFoundError(
    ids.length
      ? `unknown view '${id}' — views: ${ids.join(", ")}`
      : `unknown view '${id}' — no pack declares views`,
  );
}
