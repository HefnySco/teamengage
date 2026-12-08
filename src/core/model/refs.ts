import { z } from "zod";
import { parseToType, typeSpec } from "../pack/load.js";
import type { Pack, PackRelation } from "../pack/index.js";
import type { ItemMeta } from "./item.js";

/** Item/decision ID: `GL-0013`, `TE-0001`, `D-0007`. */
export const ID_RE = /^[A-Z][A-Z0-9]*-[0-9]+$/;
/** Item reference: `MP-0042` or cross-workspace `mcp:SL-0007`. */
export const ITEM_REF_RE = /^([a-z][a-z0-9_-]*:)?[A-Z][A-Z0-9]*-[0-9]+$/;
/** Decision ID. */
export const DECISION_ID_RE = /^D-[0-9]+$/;
/** Target reference: `@res`, `@res:glob/**`, `@res:/abs/path`. */
export const TARGET_RE = /^@[a-z][a-z0-9_-]*(:.+)?$/;
/** Workspace/project name. */
export const NAME_RE = /^[a-z][a-z0-9_-]*$/;
/** ID prefix: `GL`, `TE`, `MP`. */
export const PREFIX_RE = /^[A-Z][A-Z0-9]*$/;

export const ItemId = z.string().regex(ID_RE, "expected an id like GL-0013");
export const ItemRef = z.string().regex(ITEM_REF_RE, "expected ID or ws:ID");
export const DecisionId = z.string().regex(DECISION_ID_RE, "expected D-0007");
export const TargetRef = z.string().regex(TARGET_RE, "expected @resource[:glob]");
export const Name = z.string().regex(NAME_RE, "lowercase name");
export const Prefix = z.string().regex(PREFIX_RE, "uppercase prefix");

/** `YYYY-MM-DD` or full ISO timestamp. */
export const DateStr = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}([T ].*)?$/, "expected YYYY-MM-DD or ISO datetime");

export type ItemRefT = z.infer<typeof ItemRef>;
export type TargetRefT = z.infer<typeof TargetRef>;

/**
 * Declared relations (TE-0271 / B4): the pack names each relation and the
 * meta field storing its refs; kernel code picks a relation by property
 * (blocks, pauses, child, derives), never by id — these helpers are the
 * only place a relation resolves to its field.
 */

/**
 * The single relation matching a kernel role — a pack declaring several is
 * a load-time error, the name would be ambiguous. A pack that declares
 * none answers an inert relation (TE-0650): the role is absent — no typed
 * edges resolve through it — and boot survives a primary pack that omits
 * it.
 */
export function soleRelation(
  pack: Pack,
  role: string,
  pred: (r: PackRelation) => boolean,
): PackRelation {
  const hits = (pack.relations ?? []).filter(pred);
  if (hits.length > 1) {
    throw new Error(`pack declares ${hits.length} ${role} relations — at most one expected`);
  }
  return hits[0] ?? ({ id: "", field: "" } as PackRelation);
}

/** The fields of the matching relations, deduped, in pack order (several relations may share one field). */
export function relationFields(pack: Pack, pred: (r: PackRelation) => boolean): string[] {
  return [...new Set((pack.relations ?? []).filter(pred).map((r) => r.field))];
}

/** The fields of the relations declared `ordered` — their list order is relation data (TE-0293 / C6). */
export function orderedFields(pack: Pack): string[] {
  return relationFields(pack, (r) => !!r.ordered);
}

/**
 * The ref ids a meta field carries — scalar ref → one, list → all,
 * absent → none. The stored order comes back verbatim: on an `ordered`
 * relation field that order is relation data (never sorted, never
 * deduped); which way a consumer walks it — forward or reverse — is the
 * consumer's choice.
 *
 * A ref may be stored bare or as an edge object `{to: <ref>, …}` — the
 * instance-fields form (TE-0292 / C5), where `to` is the fixed ref key.
 * Resolving `to` here means every consumer — blocks, rolls_up, pauses,
 * acyclic, child — reads edge objects unchanged. Anything that is
 * neither a string nor a `{to}` object passes through raw for the
 * consumers' ref-parse guards to flag.
 */
export function metaRefs(meta: ItemMeta, field: string): string[] {
  const v = (meta as unknown as Record<string, unknown>)[field];
  if (v === undefined || v === null) return [];
  return (Array.isArray(v) ? v : [v]).map(edgeRef);
}

/** One stored ref entry → its ref id: a bare ref passes, an edge object resolves `to`. */
export function edgeRef(v: unknown): string {
  if (v !== null && typeof v === "object" && typeof (v as { to?: unknown }).to === "string") {
    return (v as { to: string }).to;
  }
  return v as string;
}

/** The ref a scalar relation field carries — absent → undefined. */
export function metaRef(meta: ItemMeta, field: string): string | undefined {
  return metaRefs(meta, field)[0];
}

/**
 * The refs one relation sees (TE-0294 / C7): a relation declared `match`
 * shares its object-list field with other relations — it reads only the
 * edge objects whose named instance fields equal the match values. A
 * bare string entry never matches. A relation without `match` sees
 * every entry — the same read as metaRefs.
 */
export function relationRefs(meta: ItemMeta, relation: PackRelation): string[] {
  const v = (meta as unknown as Record<string, unknown>)[relation.field];
  if (v === undefined || v === null) return [];
  const entries = Array.isArray(v) ? v : [v];
  if (!relation.match) return entries.map(edgeRef);
  return entries.filter((e) => edgeMatch(e, relation.match!)).map(edgeRef);
}

/**
 * The raw entries a relation's field carries — bare refs and edge
 * objects alike, match-filtered the same way relationRefs is (TE-0396 /
 * K-f): a consumer that needs an edge's instance fields (the `reason` a
 * waiver carries) reads the stored object here and the ref off edgeRef.
 */
export function relationEdgeEntries(meta: ItemMeta, relation: PackRelation): unknown[] {
  const v = (meta as unknown as Record<string, unknown>)[relation.field];
  if (v === undefined || v === null) return [];
  const entries = Array.isArray(v) ? v : [v];
  if (!relation.match) return entries;
  return entries.filter((e) => edgeMatch(e, relation.match!));
}

/** An edge object belongs to a match relation when every match key equals its instance field value. */
function edgeMatch(v: unknown, match: Record<string, unknown>): boolean {
  return (
    v !== null &&
    typeof v === "object" &&
    Object.entries(match).every(([k, val]) => (v as Record<string, unknown>)[k] === val)
  );
}

/**
 * Does a resolved node satisfy the relation's `to` spec (TE-0298 / C11)?
 * The stored ref is a plain node id resolved in the shared index; a bare
 * type entry checks the node's type in the relation's own pack, a
 * `pack:type` entry checks the resolved node's pack name and type. A node
 * carrying no pack mark counts as the relation's own pack — the
 * single-pack behavior; an empty `to` admits any node.
 */
export function targetAllowed(
  rel: PackRelation,
  selfPack: string,
  node: { pack?: string; type: string } | undefined,
): boolean {
  if (!node) return false;
  const to = rel.to ?? [];
  if (!to.length) return true;
  const nodePack = node.pack ?? selfPack;
  return to.some((entry) => {
    const q = parseToType(entry);
    return node.type === q.type && nodePack === (q.pack ?? selfPack);
  });
}

/**
 * TE-0538 / SV2: the tree-shape rule on a relation — `shape` maps a source
 * type to the target types it may point at. Returns undefined when the
 * map does not govern this source type (the relation's `to` rule stands,
 * unchanged); otherwise whether the resolved node's pack and type are
 * admitted — entries take the `to` vocabulary, a bare type of the
 * relation's own pack or `pack:type`.
 */
export function shapeAllowed(
  rel: PackRelation,
  selfPack: string,
  sourceType: string,
  node: { pack?: string; type: string } | undefined,
): boolean | undefined {
  const allowed = rel.shape?.[sourceType];
  if (allowed === undefined) return undefined;
  if (!node) return false;
  const nodePack = node.pack ?? selfPack;
  return allowed.some((entry) => {
    const q = parseToType(entry);
    return node.type === q.type && nodePack === (q.pack ?? selfPack);
  });
}

/**
 * One `resolve` candidate (TE-0396 / K-f): `key` is the string the
 * `to` types' keys match against; `path` is the remainder after
 * `extract.before`'s delimiter — the path-scope part an `inherits`
 * edge's `paths` narrows on. Absent when the relation declares no
 * `extract` or the string ends at the delimiter.
 */
export interface ResolveEntry {
  key: string;
  path?: string;
}

/**
 * The candidate entries a `resolve` relation's field carries
 * (TE-0327 / K-b): `member` picks the string out of an object-list entry
 * (absent member an object entry's `to` is read — the member a stored
 * ref lives in); `extract.before` then keeps the part before the
 * delimiter's first occurrence as the key and the part after as the
 * path — a value without the delimiter yields no candidate. Stored
 * order is kept; non-strings and empty keys are skipped. A bare string
 * in a member relation carries no member, so it yields no candidate.
 */
export function resolveEntries(meta: ItemMeta, relation: PackRelation): ResolveEntry[] {
  const v = (meta as unknown as Record<string, unknown>)[relation.field];
  if (v === undefined || v === null) return [];
  const rs = typeof relation.resolve === "object" ? relation.resolve : undefined;
  const out: ResolveEntry[] = [];
  for (const e of Array.isArray(v) ? v : [v]) {
    let raw: unknown = e;
    if (e !== null && typeof e === "object") {
      raw = (e as Record<string, unknown>)[rs?.member ?? "to"];
    } else if (rs?.member !== undefined) {
      continue; // a bare string holds no member
    }
    if (typeof raw !== "string") continue;
    let s = raw.trim();
    let path: string | undefined;
    const before = rs?.extract?.before;
    if (before !== undefined) {
      const i = s.indexOf(before);
      if (i < 0) continue;
      const rest = s.slice(i + before.length).trim();
      if (rest) path = rest;
      s = s.slice(0, i).trim();
    }
    if (s) out.push({ key: s, path });
  }
  return out;
}

/** The candidate key strings a `resolve` relation's field carries (TE-0327 / K-b). */
export function resolveStrings(meta: ItemMeta, relation: PackRelation): string[] {
  return resolveEntries(meta, relation).map((e) => e.key);
}

/**
 * The strings a node answers to (TE-0327 / K-b): every value of the
 * fields its type's `keys` declares — a scalar contributes itself, a
 * list every member. Non-strings are skipped.
 */
export function keyValues(pack: Pack, meta: ItemMeta): string[] {
  const out: string[] = [];
  for (const field of typeSpec(pack, meta.type)?.keys ?? []) {
    const v = (meta as unknown as Record<string, unknown>)[field];
    for (const s of Array.isArray(v) ? v : [v]) {
      if (typeof s === "string" && s) out.push(s);
    }
  }
  return out;
}
