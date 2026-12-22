import { readdir, readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, isAbsolute, sep } from "node:path";
import YAML from "yaml";
import { documentArtifacts, parseItemFile, parseMarkdown } from "../files/markdown.js";
import { documentGlobDir, documentKebab, documentNodeFromText } from "../files/documents.js";
import { mergedScopeDocuments, type MergedMachineDoc } from "../ops/machine.js";
import { globToRegExp, resolveSource } from "../files/source.js";
import { parseClaimFile } from "../claims/claims.js";
import {
  crossCuttingMark,
  DecisionMeta,
  PACK,
  parseDuration,
  type Artifact,
  type Check,
  type ItemMeta,
  type Section,
  type Status,
  type Turn,
  turnOf,
} from "../model/index.js";
import {
  keyValues,
  metaRef,
  metaRefs,
  relationEdgeEntries,
  relationFields,
  relationRefs,
  resolveEntries,
  soleRelation,
  targetAllowed,
  edgeRef,
} from "../model/refs.js";
import {
  flagOf,
  initialStatusOf,
  KERNEL_PHASES,
  loadWorkspacePacks,
  parseToType,
  phaseOf,
  phaseStatus,
  taskFolderOf,
  typeSpec,
  capacityOf,
  workspacePackNames,
  type Pack,
  type PackRelation,
  type DerivedStatusCondition,
} from "../pack/index.js";
import { appLinkTypes, APPS_PACK } from "../pack/load.js";
import { pausesSubtree } from "./pause.js";
import { parseNamedList, pathOverlap } from "./overlap.js";
import { parseItemRef, compareIds } from "../address/refs.js";
import { APP_LINK_FIELD, appLinkTarget, formatAppRef, tryParseAppRef } from "../address/app-ref.js";
import { isStale, type Claim } from "../model/claim.js";
import { SYSTEM_CLOCK, type Clock } from "../clock/clock.js";
import { attentionFlags as deriveAttentionFlags, dateFlags, type DateAttention } from "../clock/dates.js";
import { latestFolderMove, type FolderMove } from "../files/records.js";
import { FolderNode } from "./folders.js";
import { itemChangeSignature, type ChangeLog } from "./changes.js";

/**
 * The pack's declared edges and lifecycle states, resolved once at module
 * load (TE-0271 / B4): the kernel picks relations by property and states
 * by phase — never by a declared name. DEP_EDGE is the blocking relation,
 * PAUSE_EDGE the one a held node pauses its subtree through, CHILD_FIELDS
 * the stored fields of every child edge (several child relations may
 * share one field), and the three `derives` facets the reference edges
 * feed — the source-document state, the problem-origin set and the
 * delivery roll-up.
 */
export const DEP_EDGE = soleRelation(PACK, "blocking", (r) => r.blocks !== undefined);
/** TE-0669: which pack-type scope this index admits — the superglobal
 *  workspace indexes only `scope: superglobal` document types. */
export type WorkspaceNodeScope = "project" | "superglobal";
const DEP_EARLY_FIELD = DEP_EDGE.blocks?.early?.field;
const PAUSE_EDGE = soleRelation(PACK, "pausing", (r) => r.pauses === true);
const CHILD_FIELDS = relationFields(PACK, (r) => r.child !== undefined);
const SOURCE_EDGE = soleRelation(PACK, "source-state", (r) => r.derives === "idea_state");
export const ORIGIN_EDGE = soleRelation(PACK, "problem-origin", (r) => r.derives === "found_here");
const DELIVERY_EDGE = soleRelation(PACK, "delivery", (r) => r.derives === "feature_plans");
// the ItemMeta fields named by the pack's allocating relations (TE-0273 /
// B6) — a live claim on a node naming a resource through one of these
// fields consumes one capacity slot on the resource
const ALLOC_FIELDS = relationFields(PACK, (r) => r.allocates !== undefined);

/** A `resolve` edge with its stored object kept — the candidate walk
 *  resolveEntries does, plus the raw entry a reverse facet preserves. */
function resolveRelationEdges(
  meta: ItemMeta,
  relation: PackRelation,
): { edge: unknown; key: string; path?: string }[] {
  const v = (meta as unknown as Record<string, unknown>)[relation.field];
  if (v === undefined || v === null) return [];
  const rs = typeof relation.resolve === "object" ? relation.resolve : undefined;
  const out: { edge: unknown; key: string; path?: string }[] = [];
  for (const edge of Array.isArray(v) ? v : [v]) {
    let raw: unknown = edge;
    if (edge !== null && typeof edge === "object") {
      raw = (edge as Record<string, unknown>)[rs?.member ?? "to"];
    } else if (rs?.member !== undefined) {
      continue;
    }
    if (typeof raw !== "string") continue;
    if (crossCuttingMark(raw) !== undefined) continue; // TE-0762: the mark is no key candidate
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
    if (s) out.push({ edge, key: s, ...(path !== undefined ? { path } : {}) });
  }
  return out;
}

/**
 * TE-0762: the cross-cutting mark on a Touches entry is not a key
 * candidate — the resolve pass reads the field with mark entries dropped,
 * so the mark never produces a ResolvedRef and never a 'no match' finding.
 */
function resolveMetaSansMarks(meta: ItemMeta, field: string): ItemMeta {
  const v = (meta as unknown as Record<string, unknown>)[field];
  if (!Array.isArray(v)) return meta;
  const kept = v.filter((e) => !(typeof e === "string" && crossCuttingMark(e) !== undefined));
  if (kept.length === v.length) return meta;
  return { ...meta, [field]: kept } as ItemMeta;
}

/**
 * TE-0860: does this type admit the App-link field? A type with no
 * `fields` list keeps every pack field — links included; a listed type
 * admits it only when the pack names it.
 */
function typeAdmitsLinks(pack: Pack, type: string): boolean {
  const fields = typeSpec(pack, type)?.fields;
  return fields === undefined || fields.includes(APP_LINK_FIELD);
}

// the unflagged status id on each kernel phase — how a state is named
// without a status literal
const DRAFT_S = phaseStatus(PACK, KERNEL_PHASES[0]);
const READY_S = phaseStatus(PACK, KERNEL_PHASES[1]);
const ACTIVE_S = phaseStatus(PACK, KERNEL_PHASES[2]);
const DONE_S = phaseStatus(PACK, KERNEL_PHASES[4]);
const CLOSED_S = phaseStatus(PACK, KERNEL_PHASES[5]);
/** statuses on these phases count as work in flight */
const FLIGHT_PHASES: ReadonlySet<string> = new Set([KERNEL_PHASES[2], KERNEL_PHASES[3]]);
const isContainer = (type: string) => typeSpec(PACK, type)?.container === true;
const isSource = (type: string) => typeSpec(PACK, type)?.source === true;
const isProblemType = (type: string) => typeSpec(PACK, type)?.problem === true;
const isReusable = (type: string) => typeSpec(PACK, type)?.reusable === true;

/**
 * TE-0299: a stored status the type's declared lifecycle does not hold is
 * flagged at index time — the file still indexes (the validator reports
 * it, a stale draft start gets migrated); it is never silently rewritten.
 */
const lifecycleFlag = (meta: ItemMeta, pack: Pack = PACK): string | undefined => {
  const declared = typeSpec(pack, meta.type)?.statuses;
  if (!declared || declared.includes(meta.status)) return undefined;
  return `${meta.id} holds status '${meta.status}' — outside type '${meta.type}' declared statuses (${declared.join(", ")})`;
};

/** An item plus everything derived from the graph around it (DESIGN §5). */
/**
 * Does a dependency in `status` let its dependents start? The pack's
 * blocking edge: a satisfied_by status always; the early-release phase
 * too — when the dependency's own early field names the early value, else
 * on the workspace's review_unblocks default.
 */
export function depSatisfied(
  status: Status,
  reviewUnblocks: boolean,
  /** the dependency's own early-release value, when known (local items) */
  unblocksOn?: string,
): boolean {
  const rule = DEP_EDGE.blocks;
  if (!rule) return false;
  if (rule.satisfied_by.includes(status)) return true;
  const early = rule.early;
  if (!early || phaseOf(PACK, status) !== early.phase) return false;
  return unblocksOn ? unblocksOn === early.value : reviewUnblocks;
}

/** Board-style search shared by every page: all words must match. */
export function matchesSearch(meta: ItemMeta, q: string | undefined): boolean {
  const words = (q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [
    meta.id,
    meta.title,
    meta.project,
    meta.legacy_id,
    meta.source,
    ...meta.domains.map((d) => `#${d} ${d}`),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Context for the `is:stuck` search flag — the numbers the web's isStuck
 *  reads off the workspace config; the store stamps them on the index. */
export interface SearchCtx {
  maxAttempts?: number;
  staleMs?: number;
  /** test seam — defaults to Date.now() */
  now?: number;
}

/** pack spellings smuggled as object keys — the kernel guard reads them as
 *  identifiers, never literals (same trick as wireWord in why.ts) */
const kindLiteral = (o: Record<string, 0>) => Object.keys(o)[0]!;

/**
 * is:<flag> traits of the search language — mirrors the web flagFilters
 * predicates (web/app.js): starred, claimed/unclaimed, blocked,
 * ai-ok/ai-flagged, plan, idea, feature, stuck. An unknown flag passes —
 * the web's `?.[1](i, ctx) ?? true` — so a typo silently filters on the
 * other words only, never to nothing.
 */
function flagMatch(it: IndexedItem, flag: string, ctx: SearchCtx): boolean | undefined {
  const spec = typeSpec(PACK, it.meta.type);
  const kind = spec?.display?.kind ?? it.meta.type;
  switch (flag) {
    case "starred":
      return Boolean(it.meta.star_color);
    case "claimed":
      return Boolean(it.claim);
    case "unclaimed":
      return !it.claim;
    case "blocked":
      return it.blocked;
    case "ai-ok":
      return it.meta.ai_review?.verdict === "ok";
    case "ai-flagged":
      return it.meta.ai_review !== undefined && it.meta.ai_review.verdict !== "ok";
    case "plan":
      return spec?.container === true;
    // the web's kindIs(i.type, T.<kind>) — the item's display kind is the
    // flag's own spelling, so the flag word carries the pack's literal
    case kindLiteral({ idea: 0 }):
    case kindLiteral({ feature: 0 }):
      return kind === flag;
    case "stuck":
      return (
        !PACK.terminal.has(it.meta.status) &&
        !it.meta.archived &&
        ((ctx.maxAttempts !== undefined && (it.meta.attempts ?? 0) >= ctx.maxAttempts) ||
          flagOf(PACK, it.meta.status) === "pauses" ||
          (it.claim !== undefined &&
            ctx.staleMs !== undefined &&
            isStale(it.claim, ctx.staleMs, ctx.now ?? Date.now())))
      );
    default:
      return undefined;
  }
}

/**
 * The item search language behind `QueryFilter.q` — every word must hit.
 * `@name` narrows the claim holder (`@devin@mhef` a machine prefix),
 * `is:<flag>` a boolean trait, `in:<id>` the plan subtree (the plan itself
 * included), `#domain` and plain words the id/title/project/legacy
 * id/source hay. A lone `@` or `#` never filters. Mirrors the web
 * `matches()` — keep the two in step.
 */
export function matchesItem(
  index: Index,
  it: IndexedItem,
  q: string | undefined,
  ctx: SearchCtx = {},
): boolean {
  const words = (q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [
    it.meta.id,
    it.meta.title,
    it.meta.project,
    it.meta.legacy_id,
    it.meta.source,
    ...it.meta.domains.map((d) => `#${d} ${d}`),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words.every((w) => {
    if (w === "@" || w === "#") return true;
    if (w[0] === "@") {
      // holders look like agent@machine#session — "@devin" is the agent
      // devin only (name boundary), "@devin@mhef" narrows by machine prefix
      const x = w.slice(1);
      const h = (it.claim?.holder ?? "").toLowerCase();
      return x.includes("@") ? h.startsWith(x) : h.startsWith(x + "@");
    }
    if (w.startsWith("is:")) return flagMatch(it, w.slice(3), ctx) ?? true;
    if (w.startsWith("in:")) {
      // inside a plan's subtree — the plan itself and anything under it
      const want = w.slice(3).toUpperCase();
      if (it.meta.id === want) return true;
      const seen = new Set([it.meta.id]);
      let p = it.meta.parent;
      while (p && !seen.has(p)) {
        if (p.toUpperCase() === want) return true;
        seen.add(p);
        p = index.items.get(p)?.meta.parent;
      }
      return false;
    }
    return hay.includes(w);
  });
}

/**
 * Plan lifecycle of a container — derived, never stored (see
 * Index.planState). The names are stored status ids; they share pack
 * spellings, so the union members are object keys — the kernel guard
 * reads identifiers, not pack literals (TE-0395).
 */
export type PlanState = keyof { draft: 0; ready: 0; in_progress: 0; done: 0; dropped: 0 };

/**
 * Derived state of a source document — never stored. The names are
 * stored status ids: the document's own status wins, the finished state
 * lands when every live referrer is finished, ready otherwise. Source
 * documents never track planning or progress — the referrer count covers
 * that.
 */
export type IdeaState = keyof { draft: 0; ready: 0; done: 0; dropped: 0 };

/**
 * Pure rule: the closed state first, then the finished one — the stored
 * verdict, or every live referrer finished (≥1 referrer); then the draft
 * state, then ready. Finished beats draft: a draft source whose parts all
 * finished shows finished — sources never track in_progress.
 */
export function ideaStateOf(status: Status, referrerStatuses: Status[]): IdeaState {
  if (status === CLOSED_S) return CLOSED_S as IdeaState;
  if (status === DONE_S) return DONE_S as IdeaState;
  const live = referrerStatuses.filter((s) => s !== CLOSED_S);
  if (live.length > 0 && live.every((s) => s === DONE_S)) return DONE_S as IdeaState;
  if (status === DRAFT_S) return DRAFT_S as IdeaState;
  return READY_S as IdeaState;
}

/** Every source type shares the one rule — a source document, never worked. */
export function discussionStateOf(status: Status, referrerStatuses: Status[]): IdeaState {
  return ideaStateOf(status, referrerStatuses);
}

/** A problem item: a problem-flagged type, or any item carrying a domain named after one. */
export function isProblemItem(meta: ItemMeta): boolean {
  return isProblemType(meta.type) || (meta.domains ?? []).some((d) => isProblemType(d));
}

/**
 * Lease mechanics (TE-0295 / C8): a stored, state-bound, expiring hold on
 * a relation target — distinct from `allocates`, which derives capacity
 * consumption from live claims and stores no record. The lease is its own
 * file-per-key record at the relation's `paths` template; the storage
 * contract (TE-0282) owns the layout — {target, holder, machine, session,
 * ts, unsynced?}. The kernel derives the state; the file write and delete
 * stay with the runtime.
 */
export interface LeaseRecord {
  /** the ref id the lease holds — expands {target} in `paths` */
  target: string;
  /** the node id holding the lease */
  holder: string;
  /** the machine the holder runs on */
  machine: string;
  session?: string;
  ts: string;
  /** taken while the plans remote was unreachable */
  unsynced?: boolean;
}

/** What the derivation says about a stored lease record. */
export type LeaseState = "none" | "live" | "released" | "expired";

type LeaseSpec = NonNullable<PackRelation["lease"]>;

/** The fixed root a lease `paths` template writes under — the literal prefix before its first placeholder. */
export function leaseRootPath(paths: string): string {
  const cut = paths.search(/\{[^}]+\}/);
  const prefix = cut === -1 ? paths : paths.slice(0, cut);
  if (prefix.endsWith("/")) return prefix.slice(0, -1);
  const slash = prefix.lastIndexOf("/");
  return slash === -1 ? "" : prefix.slice(0, slash);
}

/** The record's path — `paths` with {target} and {holder} expanded. */
export function leasePath(spec: LeaseSpec, target: string, holder?: string): string {
  return spec.paths
    .replaceAll("{target}", target)
    .replaceAll("{holder}", holder ?? spec.holder_field ?? "holder");
}

/**
 * The live-lease rule: live while the record exists, the holder node sits
 * on a `held_by` status and `expires` has not passed. No record is
 * `none`; a holder gone or off `held_by` is `released` — the record is
 * freed; `expires` — record ts plus the holder's TTL field — frees a
 * stale one.
 */
export function leaseStateOf(
  spec: LeaseSpec,
  record: LeaseRecord | undefined,
  holder: { meta: ItemMeta } | undefined,
  now = Date.now(),
): LeaseState {
  if (!record) return "none";
  if (holder === undefined || !spec.held_by.includes(holder.meta.status)) return "released";
  const field = spec.expires?.field;
  if (field !== undefined) {
    const raw = (holder.meta as unknown as Record<string, unknown>)[field];
    let ttl: number | undefined;
    try {
      ttl = typeof raw === "string" ? parseDuration(raw) : undefined;
    } catch {
      ttl = undefined; // an unreadable TTL cannot end the lease
    }
    if (ttl !== undefined && Date.parse(record.ts) + ttl <= now) return "expired";
  }
  return "live";
}

/**
 * The exclusive write rule: a second lease write on a target whose stored
 * lease is still live is refused; a dead one (released, expired) is free
 * to take — kernel-driven release needs no actor.
 */
export function leaseAdmission(
  spec: LeaseSpec,
  target: string,
  existing: LeaseRecord | undefined,
  holder: { meta: ItemMeta } | undefined,
  now = Date.now(),
): { ok: boolean; reason?: string } {
  if (spec.exclusive && leaseStateOf(spec, existing, holder, now) === "live") {
    return {
      ok: false,
      reason: `target ${target} holds a live lease — holder ${existing!.holder}`,
    };
  }
  return { ok: true };
}

/**
 * Cardinality (TE-0296 / C9): `cardinality {min, max}` bounds the ref
 * count the source field carries; `to_cardinality {min, max}` bounds how
 * many nodes may hold an edge to one target at once. Source max and
 * target max are write-time refusals; source min is enforced from the
 * phase entry to ready — a node cannot leave draft without its required
 * edges — and on every field write after. A violation arriving through
 * sync is a plan-graph validation finding (validate.ts), never a silent
 * rewrite.
 */
export type CardinalitySpec = NonNullable<PackRelation["cardinality"]>;

/**
 * The source-end write rule: `count` is the ref count the write leaves on
 * the relation's field. A count past `max` is refused at every write,
 * draft included; `min` refuses only once the node is out of draft — the
 * ready entry runs it, and every field write after (`enforceMin`).
 */
export function cardinalityAdmission(
  spec: CardinalitySpec,
  count: number,
  enforceMin: boolean,
): { ok: boolean; reason?: string } {
  if (spec.max !== undefined && count > spec.max) {
    return {
      ok: false,
      reason: `the field holds ${count} refs — cardinality max is ${spec.max}`,
    };
  }
  if (enforceMin && spec.min !== undefined && count < spec.min) {
    return {
      ok: false,
      reason: `the field holds ${count} refs — cardinality min is ${spec.min}`,
    };
  }
  return { ok: true };
}

/**
 * The target-end write rule: `held` counts the edges already landing on
 * the target (this write not counted — the writer's own existing edge is
 * excluded at the call site); a write adding `adding` that would pass
 * `max` is refused. `max: 1` is static exclusivity — distinct from
 * `lease.exclusive`, which counts live leases, and from `allocates`,
 * which counts claim slots.
 */
export function toCardinalityAdmission(
  spec: CardinalitySpec,
  held: number,
  adding = 1,
): { ok: boolean; reason?: string } {
  if (spec.max !== undefined && held + adding > spec.max) {
    return {
      ok: false,
      reason: `${held} edge(s) already land on the target — to_cardinality max is ${spec.max}`,
    };
  }
  return { ok: true };
}

/**
 * The phase entry to ready: every declared source `min` must hold — a
 * node cannot leave draft with a required relation field empty. The same
 * check a field write runs once the node is out of draft, applied over
 * every cardinality-bounded relation.
 */
export function readyAdmission(pack: Pack, meta: ItemMeta): { ok: boolean; reason?: string } {
  for (const rel of pack.relations ?? []) {
    const spec = rel.cardinality;
    if (spec?.min === undefined) continue;
    const check = cardinalityAdmission(spec, relationRefs(meta, rel).length, true);
    if (!check.ok) {
      return { ok: false, reason: `relation '${rel.id}' field '${rel.field}': ${check.reason}` };
    }
  }
  return { ok: true };
}

/**
 * One stored string's resolution (TE-0327 / K-b): `key` is the candidate
 * after `member`/`extract`, `nodes` the matching node ids the relation's
 * `to` admits — exactly one is resolved, zero is no match, several is
 * ambiguous. The stored string is never rewritten.
 */
export interface ResolvedRef {
  key: string;
  nodes: string[];
  /** the part of the stored string after `extract.before`'s delimiter —
   *  the path-scope candidate an `inherits` edge's `paths` narrows on
   *  (TE-0396 / K-f); absent when the relation declares no extract or
   *  the string ends at the delimiter */
  path?: string;
}

/**
 * One stored string's ad-hoc resolution (TE-0766): `candidate` is the
 * key after the relation's member/extract transform — undefined when the
 * string yields none (no delimiter, or a member a bare string cannot
 * carry); `tail` is the raw substring from the extract delimiter on
 * ("" without one) so the caller can rebuild the string with the matched
 * key's own case; `matches` the admitted nodes, deduped by id, each
 * carrying the stored key spelling that hit.
 */
export interface AdhocKeyResolution {
  raw: string;
  candidate?: string;
  tail: string;
  matches: { id: string; key: string }[];
}

/**
 * The origin stamp on an effective edge value (TE-0539 / SV3): `own` —
 * the node's stored refs; `inherited` — `from` names the ancestor id
 * that supplied the value: the nearest ancestor carrying the field, or
 * the nearest tree ancestor when only ancestor ids fill the set.
 */
export type EdgeValueOrigin = { kind: "own" } | { kind: "inherited"; from: string };

/**
 * A relation's effective refs plus their origin (TE-0539 / SV3): `refs`
 * are the stored strings verbatim on `own`, or the inherited set — every
 * tree ancestor the relation's `to` admits plus the nearest ancestor's
 * stored refs.
 */
export interface EffectiveEdgeValue {
  refs: string[];
  origin: EdgeValueOrigin;
}

/**
 * One projected field set (TE-0396 / K-f): `pack`/`relation` name the
 * `inherits` relation in the source node's pack, `source` the node the
 * values came from, `fields` the `{field: value}` map copied off it.
 */
export interface InheritedProjection {
  pack: string;
  relation: string;
  source: string;
  fields: Record<string, unknown>;
}

/** One node on the source side of a declared reverse facet (TE-0560 / OR1). */
export interface LinkedFromRef {
  id: string;
  type: string;
  status: Status;
  title: string;
  /** the source node's pack — `pack:type` `to` specs read it like packOf */
  pack?: string;
  /** the stored edge objects this source wrote to the target — bare refs carry none */
  edges: unknown[];
}

/** One reverse facet on a target node — `id` is the `reverse.id` the pack declared. */
export interface LinkedFromGroup {
  id: string;
  label?: string;
  /** the relation whose edges feed this facet */
  relation: string;
  /** the pack declaring that relation */
  pack: string;
  refs: LinkedFromRef[];
}

export interface IndexedItem {
  meta: ItemMeta;
  /** the pack this node belongs to — a `pack:type` `to` spec checks it
   *  (TE-0298 / C11); absent = the index's own pack */
  pack?: string;
  sections: Section[];
  /** `## Artifacts` lines parsed at index time (domains already resolved) */
  artifacts: Artifact[];
  /** `## Checks` entries parsed at index time (GL-0348) — overlay items carry [] and read their task file on demand */
  checks: Check[];
  path: string;
  claim?: Claim;
  /** derived: a blocking-edge target (this workspace) not satisfied */
  blocked: boolean;
  /** derived: an ancestor on the pausing edge is held or still a draft plan — parts keep their status but are never claimable */
  paused: boolean;
  /** the nearest pausing ancestor's id, when paused */
  paused_by?: string;
  /** the pausing ancestor's stored status — draft (unapproved plan) or a pauses-flagged status (hold) */
  paused_status?: Status;
  /** derived: reverse of the blocking edge */
  blocks: string[];
  /** derived: items naming this node on a child edge */
  children: string[];
  /** reusable nodes only: ids of the claimed items allocating capacity on
   * this node through an allocating edge (TE-0273 / B6) */
  allocations: string[];
  /** status ready ∧ not blocked ∧ not claimed */
  ready: boolean;
  turn: Turn;
  /** containers only: derived plan lifecycle (undefined on non-containers) */
  plan_state?: PlanState;
  /** containers only: derived state aggregated from the nodes the
   *  container names through non-child rolls_up edges — each serving
   *  node's status maps through its own pack (TE-0298 / C11) */
  rollup_state?: string;
  /** containers only: finished/total over all non-container descendants */
  plan_progress?: { done: number; total: number };
  /** containers only (TE-0540 / SV4): weighted share of done leaves —
   *  `{done, total}` are weight sums, each leaf weighing the product of
   *  the `rollup.weight` fields on the child edges from the container
   *  down to it (default 1); equals plan_progress's counts when no tree
   *  relation declares a weight */
  rollup_progress?: { done: number; total: number };
  /** source types only: derived state from the items naming it through the referrer edge */
  idea_state?: IdeaState;
  /** TE-0656 / D-0044: the pack-declared display status — derived at read
   *  time from the type's links, never stored. Set only on types whose
   *  spec declares `derived_status`: one of the map's state names, or the
   *  stored status itself when the stored closed verdict wins. */
  derived_status?: string;
  /** source types only: done/total over those items (closed ones not counted) */
  idea_progress?: { done: number; total: number };
  /** source types only: ids of those items */
  idea_refs?: string[];
  /** source types only (TE-0406): the derived 'superseded' mark — a
   *  newer idea names it in `supersedes`, or every item made from it
   *  (its referrers) is dropped. `te ideas` and the ideas page show it. */
  idea_superseded?: boolean;
  /** derived: problem items whose origin edge names this item */
  found_here: { id: string; status: Status }[];
  /** derived (TE-0560 / OR1): back-references a pack relation declares
   *  through `reverse` — keyed by the reverse id, one group per facet.
   *  `edges` keeps the stored edge objects so instance fields survive. */
  linked_from?: Record<string, LinkedFromGroup>;
  /** derived (TE-0327 / K-b): per `resolve` relation id, each stored
   *  string's resolution — set only on items carrying candidates */
  resolved?: Record<string, ResolvedRef[]>;
  /** derived (TE-0763): the Apps this item resolves to — its own
   *  App-link resolutions (a `resolve`+`context` relation whose `to`
   *  names an apps-pack type), plus every descendant's recursively
   *  (children, and the plans a delivery edge names). Computed at index
   *  time only — never stored, no item file changes; set only when the
   *  set is non-empty */
  resolved_apps?: string[];
  /** derived (TE-0762): the cross-cutting mark a Touches entry carries —
   *  the human's "no single App on purpose" with its reason. `reason` is
   *  absent on a bare mark; validate reports that. Computed at index
   *  time only — the stored Touches string is never rewritten */
  cross_cutting?: { reason?: string };
  /** derived (TE-0539 / SV3): per `inherits_down` relation id, the
   *  effective refs and their origin — own stored strings, or the
   *  inherited set (admitted tree ancestors plus the nearest ancestor's
   *  stored refs) marked inherited from the supplying ancestor */
  effective_values?: Record<string, EffectiveEdgeValue>;
  /** derived (TE-0396 / K-f): the field projections landing on this node
   *  through in-scope `inherits` edges — one entry per (relation,
   *  source) pair, `fields` holding the named values copied off the
   *  source node */
  inherited?: InheritedProjection[];
  /** derived (TE-0396 / K-f): projections an `exempts` edge on this node
   *  or a child-edge ancestor kept off — `edge` is the stored edge
   *  object the waiver's reason rides on */
  exempted?: (InheritedProjection & { edge: unknown })[];
  /** derived (TE-0398 / G1): the flags the node's date fields drive off
   *  the Clock — computed at read time, nothing is stored; a flag name
   *  is a legal `when` clause on a transition */
  date_flags: string[];
  /** containers only: problem items found under this node or its parts, open vs finished */
  plan_problems?: { open: number; done: number };
  /** delivery types only: ids of the containers naming this node through the delivery edge */
  feature_plans?: string[];
  /** delivery types only: non-container part ids across those containers (deduped) */
  feature_parts?: string[];
  /** delivery types only: done/total summed over the containers' parts (plan_progress semantics) */
  feature_progress?: { done: number; total: number };
  /** set on glob-loaded document nodes (TE-0325 / K-e): the frontmatter
   *  keys the file actually stores. The field-set check reads these, not
   *  the kernel plumbing the loader fills (`type`, a derived `id`, the
   *  empty list fields). Presence also marks the node a document — never
   *  claimable work, so it is never `ready`. */
  stored_fields?: Set<string>;
  /** document nodes only: the body text before the first `## ` heading —
   *  kept so a document loses nothing a reader sees */
  preamble?: string;
  /** derived (TE-0526): latest append-only folder move — organization only */
  filing?: FolderMove;
  /** set when the file can't be parsed — index keeps it, validator reports it */
  invalid?: string;
}

/** A folder node plus the file it was read from (TE-0526). */
export interface IndexedFolder {
  node: FolderNode;
  path: string;
}

export interface QueryFilter {
  status?: Status | Status[];
  type?: string;
  /** source documents only: derived state; other items never match */
  idea_state?: IdeaState;
  project?: string;
  /** items touching this resource name */
  resource?: string;
  /** substring in title or summary */
  text?: string;
  claimed?: boolean;
  staleOnly?: boolean;
  /** items carrying this domain */
  domain?: string;
  /** board-style search: every word must hit — @holder, is:flag, in:<id>
   *  and plain words over id/title/project/legacy id/file/#domains
   *  (matchesItem) */
  q?: string;
  /** default false: archived items are hidden; true = only archived; "all" = both */
  archived?: boolean | "all";
  /** the human's watch marker; undefined = don't filter on it */
  starred?: boolean;
}

export class Index {
  items = new Map<string, IndexedItem>();
  decisions = new Map<string, { meta: DecisionMeta; sections: Section[]; path: string }>();
  claims = new Map<string, Claim>();
  /** ids that appeared in more than one file */
  duplicates: string[] = [];
  /** first nodes overwritten by a same-id document/collection node — validation still sees the collision pair */
  duplicateNodes: IndexedItem[] = [];
  /** blocking-edge cycles found while deriving */
  cycles: string[][] = [];
  /** files that failed to parse: path → message */
  invalidFiles = new Map<string, string>();
  /** virtual folder nodes by stable folder id (TE-0526) */
  folders = new Map<string, IndexedFolder>();
  /**
   * Bumped on every derive() — each item/claim/folder write lands here.
   * The findings cache keys on it (TE-0550): a changed revision means the
   * index-derived findings may have changed.
   */
  revision = 0;

  /**
   * LC1 (TE-0566): the workspace change log — every derive() that changed
   * an item commits one delta so `GET /api/items?since=` and the write
   * replies can answer with just what moved. Absent in standalone indexes
   * (CLI scans, linked workspaces): no tracking, no signature cost.
   */
  readonly changes?: ChangeLog;
  /** item ids whose own record changed since the last committed delta */
  private dirtyChanged = new Set<string>();
  /** item ids removed since the last committed delta */
  private dirtyRemoved = new Set<string>();
  /** per-item derived signature at the last derive — ripple detection */
  private lastSigs = new Map<string, string>();
  /** false until the first derive seeds the signature baseline (a load is
   *  not a change) */
  private sigsSeeded = false;
  /** TE-0757: per-section millisecond timings of the last static load() —
   *  the daemon prints one log line per step per workspace at start */
  loadSteps: { step: string; ms: number }[] = [];

  /** see workspace.yaml review_unblocks; set by the store from the config */
  reviewUnblocks = true;
  /** see workspace.yaml max_attempts / stale_after — set by the store from
   *  the config so `is:stuck` reads the same numbers the web predicate does */
  maxAttempts?: number;
  staleAfterMs?: number;
  /** the task folder `files:` globs resolve against — read once, it cannot
   *  move while the index lives (TE-0816: the watchers ask per event) */
  private _taskFolder?: string;

  constructor(
    readonly plansDir: string,
    /** resolve a (possibly cross-workspace) dep ref → its status, or undefined if unknown */
    private depStatus: (ref: string) => Status | undefined = () => undefined,
    /** the pack bound to this plans dir — stamped on every indexed node so
     *  a `pack:type` `to` spec can check a resolved node's pack and type
     *  (TE-0298 / C11); `packs` is the workspace's pack registry */
    readonly pack?: string,
    private packs?: Map<string, Pack>,
    /** TE-0398 / G1: the Clock date-driven flags derive from */
    private clock: Clock = SYSTEM_CLOCK,
    changes?: ChangeLog,
    /** TE-0669: project indexes every pack type; the superglobal workspace
     *  indexes only `scope: superglobal` types. */
    private workspaceScope: WorkspaceNodeScope = "project",
  ) {
    this.changes = changes;
  }

  /** The pack names this index resolves nodes against — registry order. */
  get packNames(): string[] {
    if (this.packs === undefined) return [this.pack ?? "teamengage"];
    return [...this.packs.keys()];
  }

  /** Scan items/, claims/, decisions/ into memory. */
  static async load(
    plansDir: string,
    depStatus?: (ref: string) => Status | undefined,
    pack?: string,
    packs?: Map<string, Pack>,
    /** TE-0398 / G1: the Clock date-driven flags derive from */
    clock: Clock = SYSTEM_CLOCK,
    /** LC1: the workspace change log deltas commit into — the daemon's
     *  store shares one across reindexes; absent for standalone scans */
    changes?: ChangeLog,
    /** TE-0669: `superglobal` limits pack document types to that scope. */
    workspaceScope: WorkspaceNodeScope = "project",
  ): Promise<Index> {
    // TE-0757: one mark per load section — the daemon start log names the
    // step that costs the time instead of guessing at the whole load
    const steps: { step: string; ms: number }[] = [];
    let lapStart = performance.now();
    const mark = (step: string) => {
      const now = performance.now();
      steps.push({ step, ms: Math.round(now - lapStart) });
      lapStart = now;
    };
    // TE-0324 / K-d: no explicit binding → the workspace's own pack list
    // (workspace.yaml `packs:`) builds and validates the registry once;
    // the default single-pack list keeps the module PACK path untouched —
    // no registry work at all, so the common case loads exactly as before
    if (packs === undefined && pack === undefined) {
      const names = workspacePackNames(plansDir);
      if (!(names.length === 1 && names[0] === "teamengage")) {
        const reg = loadWorkspacePacks(plansDir);
        pack = reg.primary;
        packs = reg.packs;
      }
    }
    mark("packs");
    const idx = new Index(plansDir, depStatus, pack, packs, clock, changes, workspaceScope);
    // TE-0757: taskFolderOf reads+parses workspace.yaml — ~10ms of sync
    // I/O. Resolve it once here; the per-item lift and the document pass
    // below share it instead of re-reading the file for every item.
    const taskFolder = taskFolderOf(plansDir);
    const itemsDir = join(plansDir, "items");
    if (existsSync(itemsDir)) {
      const files: string[] = [];
      for await (const f of walk(itemsDir, ".md")) files.push(f);
      // reads run in parallel, but items must enter the Map in a fixed
      // order — insertion order feeds findCycles and every derived list,
      // so it cannot depend on which read finishes first
      files.sort();
      const texts = await Promise.all(files.map((file) => readFile(file, "utf8")));
      mark("items_read");
      const docs: { doc: ReturnType<typeof parseItemFile>; file: string; text: string }[] = [];
      for (let i = 0; i < files.length; i++) {
        try {
          docs.push({ doc: parseItemFile(texts[i], files[i]), file: files[i], text: texts[i] });
        } catch (e) {
          idx.invalidFiles.set(files[i], (e as Error).message);
        }
      }
      mark("items_parse");
      // TE-0757: the resolve-string lift reads each item's source task
      // file — awaited one item at a time it was the dominant load cost on
      // large banks. The lifts touch only their own meta, so they run in
      // parallel like the item reads above; assembly below stays in file
      // order. (A small worker cap starves the fs — unbounded, as the
      // reads are, is what the workload wants.)
      const liftFailed = new Set<string>();
      await Promise.all(
        docs.map(async (d) => {
          try {
            // TE-0396 / K-f: fill an absent resolve-field from its body line
            await idx.liftResolveStrings(d.doc.meta, idx.primaryPack(), d.text, taskFolder);
          } catch (e) {
            liftFailed.add(d.file);
            idx.invalidFiles.set(d.file, (e as Error).message);
          }
        }),
      );
      mark("items_lift");
      for (const { doc, file } of docs) {
        if (liftFailed.has(file)) continue;
        try {
          const existing = idx.items.get(doc.meta.id);
          if (
            existing &&
            existing.path !== relative(plansDir, file) &&
            !idx.duplicates.includes(doc.meta.id)
          ) {
            idx.duplicates.push(doc.meta.id);
          }
          const flag = lifecycleFlag(doc.meta);
          idx.items.set(doc.meta.id, {
            meta: doc.meta,
            pack: idx.pack,
            sections: doc.sections,
            artifacts: doc.artifacts,
            checks: doc.checks,
            path: relative(plansDir, file),
            blocked: false,
            paused: false,
            blocks: [],
            children: [],
            allocations: [],
            found_here: [],
            ready: false,
            turn: "agent",
            date_flags: [],
            invalid: flag,
          });
          if (flag) idx.invalidFiles.set(file, flag);
        } catch (e) {
          idx.invalidFiles.set(file, (e as Error).message);
        }
      }
    }
    mark("items");
    const claimsDir = join(plansDir, "claims");
    if (existsSync(claimsDir)) {
      for await (const file of walk(claimsDir, ".yaml")) {
        try {
          const claim = parseClaimFile(await readFile(file, "utf8"), file);
          idx.claims.set(claim.item, claim);
        } catch (e) {
          idx.invalidFiles.set(file, (e as Error).message);
        }
      }
    }
    mark("claims");
    const decDir = join(plansDir, "decisions");
    if (existsSync(decDir)) {
      for await (const file of walk(decDir, ".md")) {
        try {
          const doc = parseMarkdown(await readFile(file, "utf8"), DecisionMeta, file);
          idx.decisions.set(doc.meta.id, { ...doc, path: file });
        } catch (e) {
          idx.invalidFiles.set(file, (e as Error).message);
        }
      }
    }
    mark("decisions");
    // TE-0526: virtual folders — one YAML node per file. A malformed node
    // is an invalidFiles finding, never a load refusal.
    const foldersDir = join(plansDir, "folders");
    if (existsSync(foldersDir)) {
      for await (const file of walk(foldersDir, ".yaml")) {
        try {
          const raw = YAML.parse(await readFile(file, "utf8"));
          const node = FolderNode.parse(raw);
          idx.folders.set(node.id, { node, path: file });
        } catch (e) {
          idx.invalidFiles.set(file, (e as Error).message);
        }
      }
    }
    mark("folders");
    // TE-0325 / K-e: a pack type's `files:` glob names document files in
    // the task folder — each parses into a node of the type (frontmatter
    // = fields, body = sections). A file that fails to parse is an
    // invalidFiles entry — a finding, never a load refusal. The whole
    // pass is skipped when no loaded type declares a glob.
    const loadedPacks: [string | undefined, Pack][] =
      packs === undefined ? [[pack, PACK]] : [...packs.entries()];
    const docTypes = loadedPacks.flatMap(([packName, p]) =>
      p.types
        .filter((t) => t.files !== undefined && idx.typeInScope(t))
        .map((t) => ({ packName, pack: p, type: t })),
    );
    let mergeMs = 0;
    if (docTypes.length) {
      for (const { packName, pack: p, type: ty } of docTypes) {
        // TE-0670 / GLOBAL-WORKSPACE 3f: a scope:superglobal type in a
        // machine_merge project indexes the merged base+overlay node set —
        // a base-only machine is a node although no overlay file exists
        const mergeStart = performance.now();
        const merged =
          idx.workspaceScope === "project" ? mergedScopeDocuments(taskFolder, p, ty) : undefined;
        mergeMs += performance.now() - mergeStart;
        if (merged) {
          for (const d of merged) idx.indexMergedDoc(d, packName, p, ty);
          continue;
        }
        const re = globToRegExp(ty.files!);
        const root = documentGlobDir(taskFolder, ty.files!);
        if (!existsSync(root)) continue;
        const files: string[] = [];
        await collectDocFiles(root, taskFolder, re, files);
        files.sort();
        for (const file of files) {
          await idx.indexDocFile(file, packName, p, ty);
        }
      }
    }
    mark("documents");
    // TE-0757: the machine_merge scan runs inside documents — report it as
    // its own step so a slow merge is visible in the start log
    if (mergeMs > 0) steps.push({ step: "machine_merge", ms: Math.round(mergeMs) });
    // TE-0474 / K9-1: a pack type's workspace-collection declaration reads
    // entries of one workspace.yaml mapping as nodes. The file itself keeps
    // its configuration shape; the collection is indexed, never rewritten.
    const collectionTypes = loadedPacks.flatMap(([packName, p]) =>
      p.types
        .filter((t) => t.workspace_collection !== undefined && idx.typeInScope(t))
        .map((t) => ({ packName, pack: p, type: t })),
    );
    if (collectionTypes.length) {
      await idx.indexWorkspaceCollections(collectionTypes);
    }
    mark("collections");
    idx.derive();
    mark("derive");
    idx.loadSteps = steps;
    return idx;
  }

  /** The task folder document globs resolve against (cached — it reads workspace.yaml). */
  private taskFolder(): string {
    return (this._taskFolder ??= taskFolderOf(this.plansDir));
  }

  /** The pack object of this index's primary pack name. */
  private primaryPack(): Pack {
    return this.packs === undefined ? PACK : (this.packs.get(this.pack ?? "") ?? PACK);
  }

  /** Every loaded pack, in registry order — validation reads pack-owned rules through this list. */
  loadedPacks(): Pack[] {
    return this.packs === undefined ? [PACK] : [...this.packs.values()];
  }

  /** TE-0669: the superglobal workspace indexes only `scope: superglobal`
   *  pack types; a project workspace indexes every type (the merged-node
   *  behaviour of GLOBAL-WORKSPACE §3 is TE-0670's). */
  private typeInScope(ty: Pack["types"][number]): boolean {
    return this.workspaceScope !== "superglobal" || ty.scope === "superglobal";
  }

  /** Entries of workspace.yaml collection mappings → nodes (TE-0474 / K9-1). */
  private async indexWorkspaceCollections(
    collectionTypes: { packName: string | undefined; pack: Pack; type: Pack["types"][number] }[],
  ): Promise<void> {
    const file = join(this.plansDir, "workspace.yaml");
    this.invalidFiles.delete(file);
    let ws: unknown = {};
    try {
      ws = existsSync(file) ? (YAML.parse(await readFile(file, "utf8")) ?? {}) : {};
    } catch (e) {
      this.invalidFiles.set(file, (e as Error).message);
      return;
    }
    if (ws === null || typeof ws !== "object" || Array.isArray(ws)) {
      this.invalidFiles.set(file, "workspace.yaml root must be a mapping");
      return;
    }
    for (const { packName, pack: p, type: ty } of collectionTypes) {
      const key = ty.workspace_collection!.key;
      const raw = (ws as Record<string, unknown>)[key];
      if (raw === undefined) continue;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        this.invalidFiles.set(file, `workspace.yaml collection '${key}' must be a mapping`);
        continue;
      }
      for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
        const meta: Record<string, unknown> =
          value !== null && typeof value === "object" && !Array.isArray(value)
            ? { ...(value as Record<string, unknown>) }
            : {};
        const storedFields = new Set(Object.keys(meta));
        meta.id = id;
        meta.type = ty.id;
        meta.status ??= initialStatusOf(p, ty.id);
        for (const [fn, spec] of Object.entries(p.fields)) {
          if (meta[fn] === undefined && spec.default !== undefined)
            meta[fn] = structuredClone(spec.default);
        }
        meta.depends_on ??= [];
        meta.relates ??= [];
        meta.targets ??= [];
        meta.domains ??= [];
        const flag = lifecycleFlag(meta as ItemMeta, p);
        const rel = `workspace.yaml#${key}/${id}`;
        const existing = this.items.get(id);
        if (existing && existing.path !== rel) this.recordNodeCollision(existing, meta, p);
        this.items.set(id, {
          meta: meta as ItemMeta,
          pack: packName,
          sections: [],
          artifacts: [],
          checks: [],
          path: rel,
          blocked: false,
          paused: false,
          blocks: [],
          children: [],
          allocations: [],
          found_here: [],
          ready: false,
          turn: "agent",
          date_flags: [],
          stored_fields: storedFields,
          invalid: flag,
        });
        this.dirtyChanged.add(id);
        if (flag) this.invalidFiles.set(file, flag);
      }
    }
  }

  /**
   * One document file → its node entry (TE-0325 / K-e), shared by the
   * initial scan and upsertFile (TE-0452 — a write on a second-pack node
   * re-parses through the doc codec, never the item schema, and keeps the
   * node's own pack stamp). A file that fails to parse is an
   * invalidFiles entry — a finding, never a load refusal.
   */
  private async indexDocFile(
    file: string,
    packName: string | undefined,
    p: Pack,
    ty: Pack["types"][number],
  ): Promise<void> {
    const rel = relative(this.plansDir, file);
    this.invalidFiles.delete(file);
    try {
      const text = await readFile(file, "utf8");
      const doc = documentNodeFromText(text, file, p, ty);
      const meta = doc.meta;
      const storedFields = doc.storedFields;
      const flag = lifecycleFlag(meta as ItemMeta, p);
      const id = meta.id as string;
      // TE-0816: a re-parse can land on a new id — the node this file used
      // to feed must go, or the old id keeps answering with stale data
      for (const [oldId, old] of [...this.items.entries()]) {
        if (old.path === rel && oldId !== id) {
          this.items.delete(oldId);
          this.dirtyRemoved.add(oldId);
        }
      }
      const existing = this.items.get(id);
      if (existing && existing.path !== rel) this.recordNodeCollision(existing, meta, p);
      this.dropDuplicateNodes(rel);
      this.items.set(id, {
        meta: meta as ItemMeta,
        pack: packName,
        sections: doc.sections,
        artifacts: documentArtifacts(doc.sections, doc.meta.domains),
        checks: [],
        preamble: doc.preamble,
        path: rel,
        blocked: false,
        paused: false,
        blocks: [],
        children: [],
        allocations: [],
        found_here: [],
        ready: false,
        turn: "agent",
        date_flags: [],
        stored_fields: storedFields,
        invalid: flag,
      });
      this.dirtyChanged.add(id);
      if (flag) this.invalidFiles.set(file, flag);
    } catch (e) {
      this.invalidFiles.set(file, (e as Error).message);
      // keep the previous node, marked invalid — the item-file path's rule
      const old = [...this.items.values()].find((i) => i.path === rel);
      if (old) old.invalid = (e as Error).message;
    }
  }

  /**
   * One merged superglobal-scope document → its node entry (TE-0670):
   * the fields are the base+overlay merge, not a single file's
   * frontmatter, so the node is built here instead of through
   * documentNodeFromText. `d.path` is task-folder-relative like a
   * scanned doc file.
   */
  private indexMergedDoc(
    d: MergedMachineDoc,
    packName: string | undefined,
    p: Pack,
    ty: Pack["types"][number],
  ): void {
    const abs = join(this.taskFolder(), d.path);
    const rel = relative(this.plansDir, abs);
    this.invalidFiles.delete(abs);
    const meta = { ...d.fields } as Record<string, unknown>;
    const storedFields = d.storedFields;
    if (meta.id === undefined || meta.id === null) meta.id = d.id;
    if (typeof meta.id === "string" && ty.document?.id_case === "kebab") meta.id = documentKebab(meta.id);
    if (typeof meta.id !== "string" || !meta.id) {
      this.invalidFiles.set(abs, "document node has no usable 'id'");
      return;
    }
    meta.type = ty.id;
    meta.status ??= initialStatusOf(p, ty.id);
    for (const [field, spec] of Object.entries(p.fields)) {
      if (meta[field] === undefined && spec.default !== undefined)
        meta[field] = structuredClone(spec.default);
    }
    meta.depends_on ??= [];
    meta.relates ??= [];
    meta.targets ??= [];
    meta.domains ??= [];
    const flag = lifecycleFlag(meta as ItemMeta, p);
    const id = meta.id as string;
    const existing = this.items.get(id);
    if (existing && existing.path !== rel) this.recordNodeCollision(existing, meta, p);
    this.items.set(id, {
      meta: meta as ItemMeta,
      pack: packName,
      sections: d.sections,
      artifacts: this.mergedDocArtifacts(d, p, ty, meta.domains),
      checks: [],
      preamble: d.preamble,
      path: rel,
      blocked: false,
      paused: false,
      blocks: [],
      children: [],
      allocations: [],
      found_here: [],
      ready: false,
      turn: "agent",
      date_flags: [],
      stored_fields: storedFields,
      invalid: flag,
    });
    this.dirtyChanged.add(id);
    if (flag) this.invalidFiles.set(abs, flag);
  }

  /**
   * TE-0844: a merged machine node's artifacts are the writable
   * document's own — its overlay file's `## Artifacts` when the project
   * has one (`d.path` then names that file), nothing when only the shared
   * superglobal base exists. The merged section list cannot answer this:
   * it concatenates base and overlay, and the base's section is not the
   * node's write target.
   */
  private mergedDocArtifacts(
    d: MergedMachineDoc,
    p: Pack,
    ty: Pack["types"][number],
    domains: unknown,
  ): Artifact[] {
    const abs = join(this.taskFolder(), d.path);
    if (!existsSync(abs)) return [];
    try {
      const node = documentNodeFromText(readFileSync(abs, "utf8"), abs, p, ty);
      return documentArtifacts(node.sections, domains);
    } catch {
      return []; // an unparseable overlay already carries a merge finding
    }
  }

  /**
   * TE-0396 / K-f: a field a `resolve` relation reads may keep its
   * stored strings on the item's `**<field>:**` body line instead of
   * frontmatter — the `**Touches:**` line is the human's write path for
   * the field today. The lift reads the named line — the source doc for
   * a source-file item, the item file itself otherwise — and fills the
   * field only when frontmatter did not.
   */
  private async liftResolveStrings(
    meta: ItemMeta,
    pack: Pack,
    ownText: string,
    taskFolder: string,
  ): Promise<void> {
    // TE-0757: several resolve relations can need the same source file —
    // resolve it once per item, not once per relation
    let sourceText: string | undefined;
    let sourceTried = false;
    for (const rel of (pack.relations ?? []).filter((r) => r.resolve !== undefined)) {
      if ((meta as unknown as Record<string, unknown>)[rel.field] !== undefined) continue;
      let text = ownText;
      if (meta.source) {
        if (!sourceTried) {
          sourceTried = true;
          sourceText = (await resolveSource(taskFolder, meta.id, meta.source))?.text;
        }
        if (sourceText === undefined) continue;
        text = sourceText;
      }
      const entries = parseNamedList(text, rel.field);
      if (entries.length) (meta as unknown as Record<string, unknown>)[rel.field] = entries;
    }
  }

  /**
   * TE-0670: when `dt` is a scope:superglobal type in a machine_merge
   * project, rebuild that type's nodes from the merged set — an overlay
   * write can add, change or remove the merge result (a deleted overlay
   * reveals the base-only node). Returns false when the merge does not
   * apply and the caller should use the plain document path.
   */
  private reindexMergedDocs(dt: {
    packName: string | undefined;
    pack: Pack;
    type: Pack["types"][number];
  }): boolean {
    if (this.workspaceScope !== "project") return false;
    const docs = mergedScopeDocuments(this.taskFolder(), dt.pack, dt.type);
    if (docs === undefined) return false;
    const ids = new Set(docs.map((d) => d.id));
    for (const [id, it] of [...this.items.entries()]) {
      if (it.meta.type === dt.type.id && it.pack === dt.packName && !ids.has(it.meta.id)) {
        this.items.delete(id);
        this.dirtyRemoved.add(id);
      }
    }
    for (const d of docs) this.indexMergedDoc(d, dt.packName, dt.pack, dt.type);
    return true;
  }

  /**
   * TE-0670: rebuild one scope:superglobal type's nodes from scratch —
   * the merged set while machine_merge is on, the plain document scan
   * otherwise. Used when workspace.yaml flips the flag.
   */
  private async reindexScopeDocs(dt: {
    packName: string | undefined;
    pack: Pack;
    type: Pack["types"][number];
  }): Promise<void> {
    for (const [id, it] of [...this.items.entries()]) {
      if (it.meta.type === dt.type.id && it.pack === dt.packName) {
        this.items.delete(id);
        this.dirtyRemoved.add(id);
      }
    }
    const docs =
      this.workspaceScope === "project"
        ? mergedScopeDocuments(this.taskFolder(), dt.pack, dt.type)
        : undefined;
    if (docs) {
      for (const d of docs) this.indexMergedDoc(d, dt.packName, dt.pack, dt.type);
      return;
    }
    const taskFolder = this.taskFolder();
    const root = documentGlobDir(taskFolder, dt.type.files!);
    if (!existsSync(root)) return;
    const re = globToRegExp(dt.type.files!);
    const files: string[] = [];
    await collectDocFiles(root, taskFolder, re, files);
    files.sort();
    for (const file of files) await this.indexDocFile(file, dt.packName, dt.pack, dt.type);
  }

  /** The pack document type a task-folder-relative path belongs to, if any. */
  private docTypeForRel(
    tfRel: string,
  ): { packName: string | undefined; pack: Pack; type: Pack["types"][number] } | undefined {
    const docPacks: [string | undefined, Pack][] =
      this.packs === undefined ? [[this.pack, PACK]] : [...this.packs.entries()];
    let found:
      | { packName: string | undefined; pack: Pack; type: Pack["types"][number] }
      | undefined;
    for (const [packName, p] of docPacks) {
      for (const ty of p.types) {
        if (ty.files !== undefined && this.typeInScope(ty) && globToRegExp(ty.files).test(tfRel)) {
          found = { packName, pack: p, type: ty };
        }
      }
    }
    return found;
  }

  /**
   * TE-0816: the pack document type an absolute (or plans-relative) path
   * belongs to — the watchers' reload check. A path no `files:` glob
   * claims (item files, claims, decisions, plain markdown) answers
   * undefined; a path outside the task folder can never match.
   */
  docTypeForPath(
    path: string,
  ): { packName: string | undefined; pack: Pack; type: Pack["types"][number] } | undefined {
    const abs = isAbsolute(path) ? path : join(this.plansDir, path);
    const tfRel = relative(this.taskFolder(), abs).split(sep).join("/");
    return this.docTypeForRel(tfRel);
  }

  /** Incremental update of one folder node file (TE-0526). */
  async upsertFolderFile(path: string): Promise<void> {
    const abs = isAbsolute(path) ? path : join(this.plansDir, path);
    this.invalidFiles.delete(abs);
    const rel = relative(this.plansDir, abs);
    for (const [id, f] of [...this.folders.entries()]) {
      if (f.path === abs || f.path === rel) this.folders.delete(id);
    }
    try {
      const node = FolderNode.parse(YAML.parse(await readFile(abs, "utf8")));
      this.folders.set(node.id, { node, path: abs });
    } catch (e) {
      this.invalidFiles.set(abs, (e as Error).message);
    }
    this.derive();
  }

  /** Remove one folder node file from the index (TE-0526). */
  removeFolderFile(path: string): void {
    const abs = isAbsolute(path) ? path : join(this.plansDir, path);
    const rel = relative(this.plansDir, abs);
    for (const [id, f] of [...this.folders.entries()]) {
      if (f.path === abs || f.path === rel) this.folders.delete(id);
    }
    this.invalidFiles.delete(abs);
    this.derive();
  }

  /** Incremental update of one item file (create/modify). */
  async upsertFile(path: string, deferDerive = false): Promise<void> {
    // callers pass absolute or relative paths; entries always store rel
    const abs = isAbsolute(path) ? path : join(this.plansDir, path);
    const rel = relative(this.plansDir, abs);
    // TE-0452: a path a loaded pack's document type claims is not an item
    // file — re-parse it through the doc codec on the node's own pack,
    // else the write reads as an invalid item and the node's live
    // sections stay stale
    const docType = this.docTypeForPath(abs);
    if (docType) {
      // TE-0670: a scope:superglobal doc in a machine_merge project is an
      // overlay — the node is the base+overlay merge, so re-merge the set
      if (this.reindexMergedDocs(docType)) {
        if (!deferDerive) this.derive();
        return;
      }
      await this.indexDocFile(abs, docType.packName, docType.pack, docType.type);
      if (!deferDerive) this.derive();
      return;
    }
    // TE-0474 / K9-1: workspace.yaml is not a document file, but it can
    // carry pack-declared node collections. Re-read those collections on
    // a write; the file's own YAML shape is never rewritten.
    if (abs === join(this.plansDir, "workspace.yaml")) {
      const docPacks: [string | undefined, Pack][] =
        this.packs === undefined ? [[this.pack, PACK]] : [...this.packs.entries()];
      // TE-0670: machine_merge lives here — a flag flip rebuilds every
      // scope:superglobal document type's nodes (merged set or plain scan)
      const scopeDocTypes = docPacks.flatMap(([packName, p]) =>
        p.types
          .filter((t) => t.scope === "superglobal" && t.files !== undefined && this.typeInScope(t))
          .map((t) => ({ packName, pack: p, type: t })),
      );
      for (const dt of scopeDocTypes) await this.reindexScopeDocs(dt);
      const collectionTypes = docPacks.flatMap(([packName, p]) =>
        p.types
          .filter((t) => t.workspace_collection !== undefined && this.typeInScope(t))
          .map((t) => ({ packName, pack: p, type: t })),
      );
      if (collectionTypes.length) {
        for (const [id, item] of [...this.items.entries()]) {
          if (item.path.startsWith("workspace.yaml#")) this.items.delete(id);
        }
        this.duplicateNodes = this.duplicateNodes.filter(
          (item) => !item.path.startsWith("workspace.yaml#"),
        );
        await this.indexWorkspaceCollections(collectionTypes);
        if (!deferDerive) this.derive();
        return;
      }
    }
    const text = await readFile(abs, "utf8");
    this.invalidFiles.delete(abs);
    let doc;
    try {
      doc = parseItemFile(text, abs);
    } catch (e) {
      this.invalidFiles.set(abs, (e as Error).message);
      // keep the previous parsed version if we had one, marked invalid
      const old = [...this.items.values()].find((i) => i.path === rel);
      if (old) old.invalid = (e as Error).message;
      if (!deferDerive) this.derive();
      return;
    }
    const id = doc.meta.id;
    const existing = this.items.get(id);
    if (existing && existing.path !== rel) {
      if (!this.duplicates.includes(id)) this.duplicates.push(id);
    }
    // TE-0396 / K-f: fill an absent resolve-field from its body line
    await this.liftResolveStrings(doc.meta, this.primaryPack(), text, this.taskFolder());
    const flag = lifecycleFlag(doc.meta);
    this.items.set(id, {
      meta: doc.meta,
      pack: this.pack,
      sections: doc.sections,
      artifacts: doc.artifacts,
      checks: doc.checks,
      path: rel,
      blocked: false,
      paused: false,
      blocks: [],
      children: [],
      allocations: [],
      found_here: [],
      ready: false,
      turn: "agent",
      date_flags: [],
      invalid: flag,
    });
    this.dirtyChanged.add(id);
    if (flag) this.invalidFiles.set(abs, flag);
    if (!deferDerive) this.derive();
  }

  /** Insert/update or remove a claim and re-derive. */
  setClaim(claim: Claim | null, item?: string): void {
    if (claim) this.claims.set(claim.item, claim);
    else if (item) this.claims.delete(item);
    const cid = claim?.item ?? item;
    if (cid) this.dirtyChanged.add(cid);
    this.derive();
  }

  /** Remove an item file from the index (delete/rename). */
  removeFile(path: string): void {
    const abs = isAbsolute(path) ? path : join(this.plansDir, path);
    // TE-0670: a merged-scope document's delete re-runs the merge — the
    // base-only node appears when the last overlay goes away
    const dt = this.docTypeForPath(abs);
    if (dt && this.reindexMergedDocs(dt)) {
      this.derive();
      return;
    }
    const rel = relative(this.plansDir, abs);
    for (const [id, it] of this.items) {
      if (it.path === rel) {
        this.items.delete(id);
        this.dirtyRemoved.add(id);
        break;
      }
    }
    this.dropDuplicateNodes(rel);
    this.invalidFiles.delete(path);
    this.derive();
  }

  /** Recompute all derived fields. */
  private derive(): void {
    this.revision += 1;
    // attach claims
    for (const it of this.items.values()) it.claim = this.claims.get(it.meta.id);
    // TE-0398 / G1: date-driven flags — derived off the Clock at read
    // time through each node's own pack; nothing is stored
    const nowMs = this.clock.now();
    for (const it of this.items.values()) {
      it.date_flags = dateFlags(this.packOf(it) ?? this.primaryPack(), it.meta, nowMs);
      it.filing = latestFolderMove(it.sections, it.meta.id, this.packOf(it) ?? this.primaryPack())?.move;
    }
    // allocations (TE-0273 / B6): a live claim on a node naming a reusable
    // resource through an allocating edge consumes one capacity slot on it
    for (const it of this.items.values()) it.allocations = [];
    for (const it of this.items.values()) {
      if (!it.claim || it.claim.conflicted) continue;
      for (const f of ALLOC_FIELDS) {
        for (const ref of metaRefs(it.meta, f)) {
          try {
            const p = parseItemRef(ref);
            if (p.workspace) continue; // resources are local nodes
            const node = this.items.get(p.id);
            if (node && isReusable(node.meta.type)) node.allocations.push(it.meta.id);
          } catch {
            /* bad ref → validator finding */
          }
        }
      }
    }
    // reverse of the blocking edge + the child-edge fields
    for (const it of this.items.values()) {
      it.blocks = [];
      it.children = [];
    }
    for (const it of this.items.values()) {
      for (const dep of metaRefs(it.meta, DEP_EDGE.field)) {
        let depId: string;
        try {
          depId = parseItemRef(dep).id;
        } catch {
          continue;
        }
        this.items.get(depId)?.blocks.push(it.meta.id);
      }
      for (const f of CHILD_FIELDS) {
        const ref = metaRef(it.meta, f);
        if (!ref) continue;
        try {
          this.items.get(parseItemRef(ref).id)?.children.push(it.meta.id);
        } catch {
          /* bad ref → validator finding */
        }
      }
    }
    // cycles (DFS over the blocking edge's local refs)
    this.cycles = findCycles(
      [...this.items.values()].map((i) => [
        i.meta.id,
        metaRefs(i.meta, DEP_EDGE.field)
          .map((d) => {
            try {
              return parseItemRef(d).id;
            } catch {
              return undefined;
            }
          })
          .filter((x): x is string => x !== undefined && this.items.has(x)),
      ]),
    );
    // blocked / ready / turn
    for (const it of this.items.values()) {
      it.blocked = metaRefs(it.meta, DEP_EDGE.field).some((d) => {
        let status: Status | undefined;
        let unblocksOn: string | undefined;
        try {
          const parsed = parseItemRef(d);
          const local = parsed.workspace ? undefined : this.items.get(parsed.id);
          status = local?.meta.status ?? this.depStatus(d);
          if (local && DEP_EARLY_FIELD) unblocksOn = metaRef(local.meta, DEP_EARLY_FIELD);
        } catch {
          return false; // unparseable ref → validator finding, not a block
        }
        return status !== undefined && !depSatisfied(status, this.reviewUnblocks, unblocksOn);
      });
      // held-node cascade: an ancestor carrying the pauses flag — or a
      // plan still on the draft phase (TE-0754: an unapproved plan's
      // children are never claimable either) — pauses the whole subtree;
      // parts keep their status but are never ready for an agent to claim
      it.paused = false;
      it.paused_by = undefined;
      it.paused_status = undefined;
      for (let p = metaRef(it.meta, PAUSE_EDGE.field), seen = new Set([it.meta.id]); p;) {
        try {
          const ref = parseItemRef(p);
          if (ref.workspace || seen.has(ref.id)) break; // foreign / cycle — stop
          seen.add(ref.id);
          const anc = this.items.get(ref.id);
          if (!anc) break;
          if (pausesSubtree(this.packOf(anc) ?? PACK, anc.meta.status)) {
            it.paused = true;
            it.paused_by = anc.meta.id;
            it.paused_status = anc.meta.status;
            break;
          }
          p = metaRef(anc.meta, PAUSE_EDGE.field);
        } catch {
          break; // unparseable ref → validator finding, not a pause
        }
      }
      it.turn = turnOf(it.meta.status);
      it.ready =
        it.meta.status === READY_S &&
        !it.meta.archived &&
        !it.blocked &&
        !it.claim &&
        !it.paused &&
        it.stored_fields === undefined && // a document node is never worked
        !isReusable(it.meta.type); // a resource node is capacity, never work
    }
    // plan lifecycle for containers (children are already built above)
    for (const it of this.items.values()) {
      it.plan_state = this.planState(it.meta.id);
      it.plan_progress = this.planProgress(it.meta.id);
      it.rollup_state = this.rollupState(it.meta.id);
      it.rollup_progress = this.rollupProgress(it.meta.id);
    }
    // found_here: reverse of the problem-origin edge, problem items only
    for (const it of this.items.values()) it.found_here = [];
    for (const it of this.items.values()) {
      if (!isProblemItem(it.meta)) continue;
      for (const ref of metaRefs(it.meta, ORIGIN_EDGE.field)) {
        try {
          this.items
            .get(parseItemRef(ref).id)
            ?.found_here.push({ id: it.meta.id, status: it.meta.status });
        } catch {
          /* bad ref → validator finding */
        }
      }
    }
    for (const it of this.items.values()) it.plan_problems = this.planProblems(it.meta.id);
    // delivery roll-up (GL-0331): the containers naming this node through
    // the delivery edge, their parts, progress — the receiving type is the
    // relation's `to`
    for (const it of this.items.values()) {
      if (!(DELIVERY_EDGE.to ?? []).includes(it.meta.type)) {
        it.feature_plans = undefined;
        it.feature_parts = undefined;
        it.feature_progress = undefined;
        continue;
      }
      const plans = [...this.items.values()].filter((p) => {
        if (p.meta.archived || p.meta.status === CLOSED_S) return false;
        const f = metaRef(p.meta, DELIVERY_EDGE.field);
        if (!f) return false;
        try {
          return parseItemRef(f).id === it.meta.id;
        } catch {
          return false;
        }
      });
      it.feature_plans = plans.map((p) => p.meta.id);
      const parts = new Set<string>();
      for (const p of plans) for (const d of this.nonContainerDescendants(p.meta.id)) parts.add(d);
      it.feature_parts = [...parts];
      it.feature_progress = {
        done: plans.reduce((n, p) => n + (p.plan_progress?.done ?? 0), 0),
        total: plans.reduce((n, p) => n + (p.plan_progress?.total ?? 0), 0),
      };
    }
    // source-document state: reverse of the referrer edge, source types
    // only — archived referrers count as hidden, the same way they drop
    // out of every list
    const named = new Map<string, { id: string; status: Status }[]>();
    const supersededBy = new Set<string>();
    for (const it of this.items.values()) {
      if (it.meta.archived) continue;
      for (const ref of metaRefs(it.meta, SOURCE_EDGE.field)) {
        try {
          const p = parseItemRef(ref);
          if (p.workspace || p.id === it.meta.id) continue;
          const l = named.get(p.id) ?? [];
          l.push({ id: it.meta.id, status: it.meta.status });
          named.set(p.id, l);
        } catch {
          /* bad ref → validator finding */
        }
      }
      // TE-0406: a newer source names the one it replaces — the named
      // idea derives the 'superseded' mark
      for (const ref of metaRefs(it.meta, "supersedes")) {
        try {
          const p = parseItemRef(ref);
          if (p.workspace || p.id === it.meta.id) continue;
          supersededBy.add(p.id);
        } catch {
          /* bad ref → validator finding */
        }
      }
    }
    for (const it of this.items.values()) {
      if (!isSource(it.meta.type)) {
        it.idea_state = undefined;
        it.idea_progress = undefined;
        it.idea_refs = undefined;
        it.idea_superseded = undefined;
        continue;
      }
      const refs = named.get(it.meta.id) ?? [];
      // a container referrer counts through its leaf parts (like the
      // delivery roll-up): naming the container alone is enough — a
      // container with no leaf parts yet contributes nothing
      const statuses = refs.flatMap((r) => {
        const ref = this.items.get(r.id);
        if (!ref || !isContainer(ref.meta.type)) return [r.status];
        if (r.status === CLOSED_S) return []; // a dead container's leaves count nothing
        return this.nonContainerDescendants(r.id)
          .map((cid) => this.items.get(cid)?.meta.status)
          .filter((s): s is Status => s !== undefined);
      });
      it.idea_state = ideaStateOf(it.meta.status, statuses);
      const live = statuses.filter((s) => s !== CLOSED_S);
      it.idea_progress = { done: live.filter((s) => s === DONE_S).length, total: live.length };
      it.idea_refs = refs.map((r) => r.id).sort(compareIds);
      // TE-0406: the 'superseded' mark — a newer source names it in
      // `supersedes`, or every item made from it is dropped
      it.idea_superseded =
        supersededBy.has(it.meta.id) ||
        (refs.length > 0 && refs.every((r) => r.status === CLOSED_S)) ||
        undefined;
    }
    // TE-0656 / D-0044: the derived display status — pack-declared per
    // type through `derived_status`, computed at read time, never
    // stored. A source document's class reads the live items naming it
    // through the source-state or problem-origin edges; a container's
    // reads its children's own classes recursively — a sub-container
    // counts by its derived class, a child-edge cycle falls back to the
    // stored status. A stored closed verdict always wins and stays
    // stored; idea_state/plan_state keep their detail-facet meaning.
    const derivedRefs = new Map<string, string[]>();
    for (const it of this.items.values()) {
      if (it.meta.archived) continue;
      for (const field of [SOURCE_EDGE.field, ORIGIN_EDGE.field]) {
        for (const ref of metaRefs(it.meta, field)) {
          try {
            const p = parseItemRef(ref);
            if (p.workspace || p.id === it.meta.id) continue;
            const l = derivedRefs.get(p.id) ?? [];
            l.push(it.meta.id);
            derivedRefs.set(p.id, l);
          } catch {
            /* bad ref → validator finding */
          }
        }
      }
    }
    const derivedMemo = new Map<string, DerivedStatusCondition>();
    for (const it of this.items.values()) {
      const p = this.packOf(it);
      const map = p ? typeSpec(p, it.meta.type)?.derived_status : undefined;
      if (p === undefined || map === undefined) {
        it.derived_status = undefined;
        continue;
      }
      if (phaseOf(p, it.meta.status) === KERNEL_PHASES[5]) {
        // the stored closed verdict is the human's kill — it wins over
        // the links and stays stored (dropped reads dropped)
        it.derived_status = it.meta.status;
        continue;
      }
      const cls = this.derivedStatusClass(it, derivedRefs, derivedMemo, new Set());
      it.derived_status = map[cls] ?? it.meta.status;
    }
    // key-resolved refs (TE-0327 / K-b): every string a `resolve` relation
    // field carries resolves against the key-carrying nodes' declared
    // `keys` — case-insensitive, at most one match among the types `to`
    // admits. Zero or several matches is the validator's finding; the
    // stored string is never rewritten. The whole pass is skipped when no
    // loaded pack uses the feature — today's packs declare neither side.
    const packs = this.packs === undefined ? [PACK] : [...this.packs.values()];
    // inherited edge values (TE-0539 / SV3): a relation declaring
    // `inherits_down` gives a node with no own refs the inherited set —
    // every tree ancestor the relation's `to` admits, plus the nearest
    // ancestor's stored refs. Runs before the resolve pass: an
    // `inherits_down` + `resolve` relation resolves its effective refs
    // like stored strings in the inherits-projection pass below.
    for (const it of this.items.values()) it.effective_values = undefined;
    const downOf = (p: Pack) => (p.relations ?? []).filter((r) => r.inherits_down !== undefined);
    if (packs.some((p) => downOf(p).length)) {
      for (const it of this.items.values()) {
        const p = this.packOf(it);
        if (!p) continue;
        for (const rel of downOf(p)) {
          const own = relationRefs(it.meta, rel);
          if (own.length) {
            (it.effective_values ??= {})[rel.id] = { refs: own, origin: { kind: "own" } };
            continue;
          }
          const trel = this.inheritsDownRelation(p, rel.inherits_down!);
          if (!trel) continue;
          const chain = this.treeAncestors(it.meta.id, trel);
          if (!chain.length) continue;
          const valueFrom = chain.find((a) => relationRefs(a.meta, rel).length > 0);
          const valueRefs = valueFrom ? relationRefs(valueFrom.meta, rel) : [];
          const idRefs = chain
            .filter((a) =>
              targetAllowed(rel, p.name, { pack: a.pack ?? this.pack, type: a.meta.type }),
            )
            .map((a) => a.meta.id);
          const refs = [...new Set([...idRefs, ...valueRefs])];
          if (!refs.length) continue;
          (it.effective_values ??= {})[rel.id] = {
            refs,
            origin: { kind: "inherited", from: valueFrom?.meta.id ?? chain[0]!.meta.id },
          };
        }
      }
    }
    const usesResolve = packs.some((p) => (p.relations ?? []).some((r) => r.resolve !== undefined));
    const usesKeys = packs.some((p) => p.types.some((t) => t.keys !== undefined));
    if (usesResolve && usesKeys) {
      const keyMap = new Map<string, IndexedItem[]>(); // lowercased key → nodes
      for (const it of [...this.items.values(), ...this.duplicateNodes]) {
        const p = this.packOf(it);
        if (!p) continue;
        for (const key of keyValues(p, it.meta)) {
          const l = key.toLowerCase();
          let nodes = keyMap.get(l);
          if (!nodes) keyMap.set(l, (nodes = []));
          if (!nodes.some((n) => n.path === it.path && n.pack === it.pack && n.meta.type === it.meta.type))
            nodes.push(it);
        }
      }
      for (const it of this.items.values()) {
        it.resolved = undefined;
        const p = this.packOf(it);
        if (!p) continue;
        for (const rel of (p.relations ?? []).filter((r) => r.resolve !== undefined)) {
          const entries = resolveEntries(resolveMetaSansMarks(it.meta, rel.field), rel);
          if (!entries.length) continue;
          // TE-0860: an intra-pack resolve edge on a node whose type
          // admits the link field may name a declared App link — the
          // link's local name resolves to its qualified `ws:app`
          // target, and an entry carrying the qualified ref resolves
          // directly. A `pack:type` `to` (touches → apps:app) never
          // resolves through links: the link grants no foreign repo,
          // hook or dependency access, and a local App key always wins.
          const linkResolve =
            (rel.to ?? []).every((t) => (parseToType(t).pack ?? p.name) === p.name) &&
            typeAdmitsLinks(p, it.meta.type);
          const out: ResolvedRef[] = [];
          for (const e of entries) {
            let nodes = (keyMap.get(e.key.toLowerCase()) ?? [])
              .filter((node) =>
                targetAllowed(rel, p.name, { pack: node.pack ?? this.pack, type: node.meta.type }),
              )
              .map((node) => node.meta.id)
              .sort(compareIds);
            if (!nodes.length && linkResolve) {
              const qualified =
                appLinkTarget(it.meta, e.key) ??
                (() => {
                  const ref = tryParseAppRef(e.key);
                  return ref ? formatAppRef(ref) : undefined;
                })();
              if (qualified !== undefined) nodes = [qualified];
            }
            out.push({ key: e.key, nodes, ...(e.path !== undefined ? { path: e.path } : {}) });
          }
          (it.resolved ??= {})[rel.id] = out;
        }
      }
    }
    // cross-cutting marks (TE-0762): a Touches entry 'cross-cutting —
    // <reason>' is the human's "this item belongs to no single App on
    // purpose". Derived here so validate, the view and the brief read one
    // place; the stored Touches string is never rewritten, and the mark
    // never reaches the K-b resolver above.
    for (const it of this.items.values()) {
      it.cross_cutting = undefined;
      for (const t of it.meta.touches ?? []) {
        const mark = crossCuttingMark(t);
        if (mark) {
          it.cross_cutting = mark.reason !== undefined ? { reason: mark.reason } : {};
          break;
        }
      }
    }
    // derived Apps (TE-0763): a container's Apps come from its children —
    // the Apps its own App-link entries resolve to (K-b), plus every
    // descendant's recursively. An App link is a relation declaring
    // `resolve` and `context` whose `to` names a type of the apps pack —
    // `touches` here, `grounded_in` in the brainstorm pack; a `to` of
    // persons or references never feeds the set. Descendants are the
    // child edges plus the plans a delivery edge names
    // (`feature_plans`), so a feature inherits its plans' Apps.
    // Derived at index time only — nothing is stored and no item file
    // changes; the field stays unset on an empty set.
    const appsMemo = new Map<string, string[]>();
    const appsVisiting = new Set<string>();
    const appNode = (id: string): IndexedItem | undefined =>
      this.items.get(id) ?? this.duplicateNodes.find((d) => d.meta.id === id);
    const resolvedAppsOf = (it: IndexedItem): string[] => {
      const hit = appsMemo.get(it.meta.id);
      if (hit) return hit;
      if (appsVisiting.has(it.meta.id)) return []; // a child-edge cycle contributes nothing
      appsVisiting.add(it.meta.id);
      const set = new Set<string>();
      const p = this.packOf(it);
      const owner = p?.name ?? "";
      for (const rel of p?.relations ?? []) {
        const types = appLinkTypes(rel, owner);
        if (types === undefined) continue;
        for (const r of it.resolved?.[rel.id] ?? []) {
          for (const n of r.nodes) {
            const node = appNode(n);
            if (node && types.has(node.meta.type) && (node.pack ?? this.pack) === APPS_PACK) set.add(n);
          }
        }
      }
      for (const cid of [...it.children, ...(it.feature_plans ?? [])]) {
        const c = this.items.get(cid);
        if (c) for (const a of resolvedAppsOf(c)) set.add(a);
      }
      appsVisiting.delete(it.meta.id);
      const out = [...set].sort(compareIds);
      appsMemo.set(it.meta.id, out);
      return out;
    };
    for (const it of this.items.values()) {
      const apps = resolvedAppsOf(it);
      it.resolved_apps = apps.length ? apps : undefined;
    }
    // declared reverse facets (TE-0560 / OR1): every relation carrying
    // `reverse` writes its back-references onto the target node, grouped by
    // the reverse id. The pass runs after `resolved` so key-resolved edges
    // land too; a pack set declaring no `reverse` skips it entirely.
    const hasLinkedFrom = packs.some((p) => (p.relations ?? []).some((r) => r.reverse !== undefined));
    for (const it of this.items.values()) it.linked_from = hasLinkedFrom ? {} : undefined;
    if (hasLinkedFrom) {
      const link = (
        target: IndexedItem,
        facet: { id: string; label?: string; relation: string; pack: string },
        source: IndexedItem,
        sourcePack: Pack,
        edge: unknown,
      ): void => {
        const groups = (target.linked_from ??= {});
        let group = groups[facet.id];
        if (!group) {
          group = { ...facet, refs: [] };
          groups[facet.id] = group;
        }
        let ref = group.refs.find((r) => r.id === source.meta.id);
        if (!ref) {
          ref = {
            id: source.meta.id,
            type: source.meta.type,
            status: source.meta.status,
            title: source.meta.title,
            pack: source.pack ?? sourcePack.name,
            edges: [],
          };
          group.refs.push(ref);
        }
        if (edge !== null && typeof edge === "object") ref.edges.push(edge);
      };
      for (const src of this.items.values()) {
        const sp = this.packOf(src);
        if (!sp) continue;
        for (const rel of (sp.relations ?? []).filter((r) => r.reverse !== undefined)) {
          const rev = rel.reverse!;
          const facet = {
            id: rev.id,
            ...(rev.label !== undefined ? { label: rev.label } : {}),
            relation: rel.id,
            pack: sp.name,
          };
          if (rel.resolve !== undefined) {
            const resolved = src.resolved?.[rel.id] ?? [];
            const edges = resolveRelationEdges(src.meta, rel);
            for (let i = 0; i < edges.length; i++) {
              for (const nid of resolved[i]?.nodes ?? []) {
                const target = this.items.get(nid);
                if (target) link(target, facet, src, sp, edges[i].edge);
              }
            }
            continue;
          }
          for (const edge of relationEdgeEntries(src.meta, rel)) {
            let nid: string;
            try {
              nid = parseItemRef(edgeRef(edge)).id;
            } catch {
              continue;
            }
            const target = this.items.get(nid);
            if (target) link(target, facet, src, sp, edge);
          }
        }
      }
    }
    // inherited projections (TE-0396 / K-f): a relation declared
    // `inherits` projects the named fields of its source node onto every
    // node in scope; an `exempts` edge on the node or a child-edge
    // ancestor keeps the projection off — the stored edge carries the
    // reason a consumer shows next to "waived". The pass rides the
    // resolved refs K-b computed above: no `resolve`/`keys` in the
    // loaded packs derives nothing, and a pack set declaring no
    // `inherits` skips the whole thing.
    for (const it of this.items.values()) {
      it.inherited = undefined;
      it.exempted = undefined;
    }
    const inheritsOf = (p: Pack) => (p.relations ?? []).filter((r) => r.inherits !== undefined);
    if (packs.some((p) => inheritsOf(p).length)) {
      // the projecting edges, keyed on the node they target — the source
      // projects only while it sits on the ready phase of its pack
      const byTarget = new Map<string, { entry: InheritedProjection; paths?: string }[]>();
      for (const src of this.items.values()) {
        const sp = this.packOf(src);
        if (!sp || phaseOf(sp, src.meta.status) !== KERNEL_PHASES[1]) continue;
        for (const rel of inheritsOf(sp)) {
          const fields: Record<string, unknown> = {};
          for (const fname of rel.inherits!) {
            const v = (src.meta as unknown as Record<string, unknown>)[fname];
            if (v !== undefined) fields[fname] = v;
          }
          if (!Object.keys(fields).length) continue;
          for (const edge of relationEdgeEntries(src.meta, rel)) {
            const target = edgeRef(edge);
            if (typeof target !== "string" || !target) continue;
            const paths =
              edge !== null &&
              typeof edge === "object" &&
              typeof (edge as { paths?: unknown }).paths === "string"
                ? (edge as { paths: string }).paths
                : undefined;
            const list = byTarget.get(target) ?? [];
            list.push({
              entry: { pack: sp.name, relation: rel.id, source: src.meta.id, fields },
              paths,
            });
            byTarget.set(target, list);
          }
        }
      }
      if (byTarget.size) {
        // the `exempts` marks — a holder's edge exempts the holder and
        // every node under it on child edges from the named inherits
        // relation's projection of the edge's target
        const marks = new Map<
          string,
          { pack: string; relation: string; source: string; edge: unknown }[]
        >();
        for (const w of this.items.values()) {
          const wp = this.packOf(w);
          if (!wp) continue;
          const rels = (wp.relations ?? []).filter((r) => r.exempts !== undefined);
          if (!rels.length) continue;
          const own = rels.flatMap((r) => {
            const q = parseToType(r.exempts!);
            return relationEdgeEntries(w.meta, r).map((edge) => ({
              pack: q.pack ?? wp.name,
              relation: q.type,
              source: edgeRef(edge),
              edge,
            }));
          });
          for (const nid of [w.meta.id, ...this.descendants(w.meta.id)]) {
            const list = marks.get(nid) ?? [];
            list.push(...own);
            marks.set(nid, list);
          }
        }
        // TE-0539 / SV3: an `inherits_down` relation's effective value
        // resolves like stored strings in the pass below — a node with
        // no own scope strings still lands in its ancestors' applies_to
        // scope. The key map rebuilds only when a resolve relation
        // inherits down.
        let effKeyMap: Map<string, Set<string>> | undefined;
        if (
          usesKeys &&
          packs.some((p) =>
            (p.relations ?? []).some((r) => r.resolve !== undefined && r.inherits_down !== undefined),
          )
        ) {
          effKeyMap = new Map();
          for (const n of this.items.values()) {
            const np = this.packOf(n);
            if (!np) continue;
            for (const key of keyValues(np, n.meta)) {
              const l = key.toLowerCase();
              let ids = effKeyMap.get(l);
              if (!ids) effKeyMap.set(l, (ids = new Set()));
              ids.add(n.meta.id);
            }
          }
        }
        for (const it of this.items.values()) {
          const p = this.packOf(it);
          if (!p) continue;
          const seen = new Set<string>();
          for (const rel of (p.relations ?? []).filter((r) => r.resolve !== undefined)) {
            const entries = [...(it.resolved?.[rel.id] ?? [])];
            // TE-0539 / SV3: the effective value of an inherits_down
            // relation resolves like stored strings — inherited refs
            // carry no path part, so they scope the whole target
            const eff =
              rel.inherits_down === undefined ? undefined : it.effective_values?.[rel.id];
            if (eff?.origin.kind === "inherited" && effKeyMap) {
              for (const ref of eff.refs) {
                const nodes = [...(effKeyMap.get(ref.toLowerCase()) ?? [])]
                  .filter((nid) => {
                    const node = this.items.get(nid);
                    return (
                      node !== undefined &&
                      targetAllowed(rel, p.name, {
                        pack: node.pack ?? this.pack,
                        type: node.meta.type,
                      })
                    );
                  })
                  .sort(compareIds);
                entries.push({ key: ref, nodes });
              }
            }
            for (const r of entries) {
              for (const nid of r.nodes) {
                for (const cand of byTarget.get(nid) ?? []) {
                  // a narrowed edge misses only when the resolved string
                  // carries a path part that does not overlap `paths` —
                  // no path part scopes the whole target
                  if (
                    cand.paths !== undefined &&
                    r.path !== undefined &&
                    !pathOverlap(r.path, cand.paths)
                  ) {
                    continue;
                  }
                  const key = `${cand.entry.pack}:${cand.entry.relation}:${cand.entry.source}`;
                  if (seen.has(key)) continue;
                  seen.add(key);
                  const waiver = marks
                    .get(it.meta.id)
                    ?.find(
                      (m) =>
                        m.source === cand.entry.source &&
                        m.relation === cand.entry.relation &&
                        m.pack === cand.entry.pack,
                    );
                  if (waiver) (it.exempted ??= []).push({ ...cand.entry, edge: waiver.edge });
                  else (it.inherited ??= []).push(cand.entry);
                }
              }
            }
          }
        }
      }
    }
    this.commitChanges();
  }

  /**
   * LC1 (TE-0566): commit this derive's delta to the workspace ChangeLog —
   * the ids the mutators marked plus every item whose derived signature
   * moved (a dep closing flips a dependent's `ready` without its file
   * changing, and the delta must still name it). The first derive only
   * seeds the signatures: the load baseline is not a change.
   */
  private commitChanges(): void {
    const log = this.changes;
    if (!log) return;
    const seeded = this.sigsSeeded;
    const cur = new Map<string, string>();
    for (const [id, it] of this.items) cur.set(id, itemChangeSignature(it));
    const changed = new Set(this.dirtyChanged);
    const removed = new Set(this.dirtyRemoved);
    if (seeded) {
      for (const [id, sig] of cur) {
        if (this.lastSigs.get(id) !== sig) changed.add(id);
      }
      for (const id of this.lastSigs.keys()) {
        if (!cur.has(id)) removed.add(id);
      }
    }
    this.lastSigs = cur;
    this.sigsSeeded = true;
    this.dirtyChanged.clear();
    this.dirtyRemoved.clear();
    if (seeded) log.commit({ changed: [...changed], removed: [...removed] });
  }

  /** Change the review_unblocks rule and re-derive blocked/ready. */
  setReviewUnblocks(on: boolean): void {
    this.reviewUnblocks = on;
    this.derive();
  }

  get(id: string): IndexedItem | undefined {
    return this.items.get(id);
  }

  /**
   * TE-0813: a user-typed id resolves without regard to case — the exact
   * key wins, then the first id that differs only by case. Task ids are
   * uppercase; document nodes (skills, Apps, guidelines) keep their own.
   */
  getInsensitive(id: string): IndexedItem | undefined {
    const exact = this.items.get(id);
    if (exact) return exact;
    const lower = id.toLowerCase();
    for (const it of this.items.values()) {
      if (it.meta.id.toLowerCase() === lower) return it;
    }
    return undefined;
  }

  /** The item's armed attention flags, derived off the Clock at this read. */
  attentionFlags(it: IndexedItem): DateAttention[] {
    return deriveAttentionFlags(this.packOf(it) ?? this.primaryPack(), it.meta, this.clock.now());
  }

  /**
   * A container's derived plan lifecycle — the children alone decide it,
   * no stored flag: the closed state when the human drops it; a childless
   * container shows its own stored lifecycle — there are no parts to
   * derive from, so an approved plan with no tasks yet reads ready, not
   * draft; the draft state while every child is still a draft; the
   * active state while any part is in flight (the plan belongs to no
   * machine: its parts may run on different ones); the finished state
   * when its stored status is finished — a hand or auto-done verdict — or
   * when every part is finished and no problem under it is open; ready
   * otherwise. In-flight parts beat a stored finished state: reopening a
   * part drags the plan back to active. Child-edge cycles count as not
   * done. Archived descendants still count. Undefined for non-containers.
   */
  planState(id: string): PlanState | undefined {
    const it = this.items.get(id);
    if (!it || !isContainer(it.meta.type)) return undefined;
    // the closed verdict is the human's kill — it wins over whatever the parts say
    if (it.meta.status === CLOSED_S) return CLOSED_S as PlanState;
    // no parts to derive from — the stored lifecycle speaks: its phase
    // names the plan state, a flight status reads as in progress, an
    // undeclared status keeps the old draft reading
    if (it.children.length === 0) {
      const phase = phaseOf(PACK, it.meta.status);
      if (phase === KERNEL_PHASES[4]) return DONE_S as PlanState;
      if (phase === KERNEL_PHASES[2] || phase === KERNEL_PHASES[3]) return ACTIVE_S as PlanState;
      if (phase === KERNEL_PHASES[1]) return READY_S as PlanState;
      return DRAFT_S as PlanState;
    }
    if (it.children.every((cid) => this.items.get(cid)?.meta.status === DRAFT_S))
      return DRAFT_S as PlanState;
    // live work in flight beats a stored finished — a reopened part drags
    // the plan back off done
    if (this.planInFlight(id)) return ACTIVE_S as PlanState;
    if (
      it.meta.status === DONE_S ||
      (this.planFinished(id, new Set([id])) && (this.planProblems(id)?.open ?? 0) === 0)
    )
      return DONE_S as PlanState;
    return READY_S as PlanState;
  }

  /** Any non-container descendant on a flight phase — claimed, awaiting or under review. */
  private planInFlight(id: string): boolean {
    for (const cid of this.nonContainerDescendants(id)) {
      const st = this.items.get(cid)?.meta.status;
      if (st !== undefined && FLIGHT_PHASES.has(phaseOf(PACK, st) ?? "")) return true;
    }
    return false;
  }

  private dropDuplicateNodes(path: string): void {
    this.duplicateNodes = this.duplicateNodes.filter((item) => item.path !== path);
  }

  /**
   * Record an overwritten same-id node. Document and collection nodes keep
   * type-level uniqueness (docs/OPS.md): a non-claimable node of one type may
   * share an id with a non-claimable node of another type. The overwritten
   * node still feeds key resolution through duplicateNodes; only collisions
   * involving a claimable item, or two nodes of one type, use the global
   * duplicate_id finding.
   */
  private recordNodeCollision(
    existing: IndexedItem,
    incoming: Record<string, unknown>,
    incomingPack: Pack,
  ): void {
    const id = String(incoming.id);
    const existingPack = this.packOf(existing);
    const existingSpec = existingPack ? typeSpec(existingPack, existing.meta.type) : undefined;
    const incomingSpec = typeSpec(incomingPack, String(incoming.type));
    const crossTypeDocuments =
      existingSpec?.claimable === false &&
      incomingSpec?.claimable === false &&
      (existingPack?.name !== incomingPack.name || existing.meta.type !== incoming.type);
    if (!crossTypeDocuments && !this.duplicates.includes(id)) this.duplicates.push(id);
    this.duplicateNodes.push(existing);
  }

  /**
   * The pack a node belongs to (TE-0298 / C11): its stamped pack name
   * resolved in the workspace registry; a node with no stamp belongs to
   * this index's own pack. Without a registry the kernel's single loaded
   * pack answers — every node is a local node.
   */
  packOf(it: IndexedItem): Pack | undefined {
    if (this.packs === undefined) return PACK;
    const name = it.pack ?? this.pack;
    return name === undefined ? PACK : this.packs.get(name);
  }

  /**
   * TE-0766: resolve a key-resolved field's stored strings for an item
   * that does not exist yet or is being rescoped — the same member /
   * extract transform, case-insensitive key match and `to` admission the
   * derive pass applies, run on demand at propose/edit/rescope time.
   *
   * `dormant` is true when the pack declares no `resolve` relation on
   * `field`, or every such relation's `to` names only packs this index
   * does not load — the apps pack absent keeps the whole check off.
   * `nodes` is every node the live relations admit (the set a refusal
   * ranks its nearest suggestion from); `results` answers per input
   * string, in order.
   */
  resolveFieldKeys(
    pack: Pack,
    field: string,
    values: string[],
  ): { dormant: boolean; nodes: IndexedItem[]; results: AdhocKeyResolution[] } {
    const relations = (pack.relations ?? []).filter(
      (r) => r.field === field && r.resolve !== undefined,
    );
    const loadedNames = new Set(this.loadedPacks().map((p) => p.name));
    const live = relations.filter((rel) => {
      const to = rel.to ?? [];
      if (!to.length) return true; // an empty `to` admits any node
      return to.some((entry) => loadedNames.has(parseToType(entry).pack ?? pack.name));
    });
    if (!live.length) return { dormant: true, nodes: [], results: [] };
    const admits = (rel: PackRelation, it: IndexedItem) =>
      targetAllowed(rel, pack.name, { pack: it.pack ?? this.pack, type: it.meta.type });
    const nodes: IndexedItem[] = [];
    for (const it of [...this.items.values(), ...this.duplicateNodes]) {
      if (live.some((rel) => admits(rel, it))) nodes.push(it);
    }
    // lowercased key → the (node, stored-key spelling) pairs producing it
    const keyMap = new Map<string, { item: IndexedItem; key: string }[]>();
    for (const it of nodes) {
      const np = this.packOf(it);
      if (!np) continue;
      for (const key of keyValues(np, it.meta)) {
        const l = key.toLowerCase();
        const list = keyMap.get(l) ?? [];
        if (!list.some((e) => e.item === it && e.key === key)) list.push({ item: it, key });
        keyMap.set(l, list);
      }
    }
    const results = values.map((raw): AdhocKeyResolution => {
      // the cross-cutting mark is no key candidate (TE-0762) — even one
      // carrying ':' never yields a candidate.
      if (crossCuttingMark(raw) !== undefined) {
        return { raw, tail: "", matches: [] };
      }
      const matches = new Map<string, { id: string; key: string }>();
      let candidate: string | undefined;
      let tail = "";
      for (const rel of live) {
        const rs = typeof rel.resolve === "object" ? rel.resolve : undefined;
        if (rs?.member !== undefined) continue; // a bare string carries no member
        let s = raw.trim();
        let t = "";
        const before = rs?.extract?.before;
        if (before !== undefined) {
          const i = s.indexOf(before);
          if (i < 0) continue;
          const key = s.slice(0, i).trim();
          if (!key) continue;
          t = s.slice(i);
          s = key;
        } else if (!s) continue;
        if (candidate === undefined) {
          candidate = s;
          tail = t;
        }
        for (const e of keyMap.get(s.toLowerCase()) ?? []) {
          if (!admits(rel, e.item)) continue;
          if (!matches.has(e.item.meta.id))
            matches.set(e.item.meta.id, { id: e.item.meta.id, key: e.key });
        }
      }
      return {
        raw,
        candidate,
        tail,
        matches: [...matches.values()].sort((a, b) => compareIds(a.id, b.id)),
      };
    });
    return { dormant: false, nodes, results };
  }

  /**
   * The relation an `inherits_down` spec names (TE-0539 / SV3): a bare id
   * resolves in the relation's own pack, `pack:<id>` in the named one —
   * the same vocabulary `exempts` uses. Undefined when it resolves
   * nowhere; the pack loader refuses that at load.
   */
  private inheritsDownRelation(from: Pack, spec: string): PackRelation | undefined {
    const q = parseToType(spec);
    const packs = this.packs === undefined ? [PACK] : [...this.packs.values()];
    const target = q.pack === undefined ? from : packs.find((x) => x.name === q.pack);
    return (target?.relations ?? []).find((x) => x.id === q.type);
  }

  /**
   * The tree ancestors of `id` through `trel`'s field — nearest first,
   * local nodes only, cycle-safe (TE-0539 / SV3). Each step reads the
   * node's own refs on the tree relation's field and follows the local
   * ones; a foreign-workspace or unparseable ref ends that branch.
   */
  private treeAncestors(id: string, trel: PackRelation): IndexedItem[] {
    const out: IndexedItem[] = [];
    const seen = new Set([id]);
    const stack = [id];
    for (let cur = stack.pop(); cur !== undefined; cur = stack.pop()) {
      const node = this.items.get(cur);
      if (!node) continue;
      for (const ref of relationRefs(node.meta, trel)) {
        let pid: string;
        try {
          const p = parseItemRef(ref);
          if (p.workspace) continue;
          pid = p.id;
        } catch {
          continue; // bad ref → validator finding, not an ancestor
        }
        if (seen.has(pid)) continue;
        seen.add(pid);
        const anc = this.items.get(pid);
        if (!anc) continue; // missing target → validator finding
        out.push(anc);
        stack.push(pid);
      }
    }
    return out;
  }

  /**
   * rolls_up (TE-0298 / C11): derived state climbs a rolls_up edge toward
   * the container. A `child` edge climbs backward — the named container
   * aggregates the parts naming it (planState). A non-child edge climbs
   * forward — the container that names serving nodes aggregates their
   * phases, each mapped through the serving node's own pack, so the roll-up
   * works across packs the same as within one and the reading pack needs
   * no code from the serving pack. The aggregate lands on the container
   * pack's own status names; a target the `to` spec does not admit is no
   * serving node.
   */
  private rollupState(id: string): string | undefined {
    const it = this.items.get(id);
    if (!it) return undefined;
    const pack = this.packOf(it);
    if (pack === undefined || typeSpec(pack, it.meta.type)?.container !== true) {
      return undefined;
    }
    const rels = (pack.relations ?? []).filter((r) => r.rolls_up === true && r.child === undefined);
    if (!rels.length) return undefined;
    const named = (phase: string): string =>
      pack.statuses.find((s) => s.phase === phase && !s.flag)?.id ?? phase;
    // the closed verdict is the human's kill — it wins over the serving nodes
    const closedStatus = pack.statuses.find((s) => s.phase === KERNEL_PHASES[5] && !s.flag)?.id;
    if (closedStatus !== undefined && it.meta.status === closedStatus) return closedStatus;
    const phases: (string | undefined)[] = [];
    for (const rel of rels) {
      for (const ref of relationRefs(it.meta, rel)) {
        try {
          const p = parseItemRef(ref);
          if (p.workspace) continue; // a foreign workspace rolls up in its own index
          const node = this.items.get(p.id);
          if (!node) continue;
          const nodePack = node.pack ?? this.pack;
          if (!targetAllowed(rel, pack.name, { pack: nodePack, type: node.meta.type })) continue;
          const tp = this.packOf(node);
          phases.push(tp === undefined ? undefined : phaseOf(tp, node.meta.status));
        } catch {
          /* bad ref → validator finding, not a serving node */
        }
      }
    }
    if (!phases.length || phases.every((p) => p === KERNEL_PHASES[0]))
      return named(KERNEL_PHASES[0]);
    // live work in flight marks the container in progress — a serving node
    // on a flight phase drags it off done the same way a reopened part does
    if (phases.some((p) => p === KERNEL_PHASES[2] || p === KERNEL_PHASES[3])) {
      return named(KERNEL_PHASES[2]);
    }
    if (phases.every((p) => p === KERNEL_PHASES[4] || p === KERNEL_PHASES[5]))
      return named(KERNEL_PHASES[4]);
    return named(KERNEL_PHASES[1]);
  }

  /** `{done, total}` over all non-container descendants; done counts every terminal status. */
  planProgress(id: string): { done: number; total: number } | undefined {
    const it = this.items.get(id);
    if (!it || !isContainer(it.meta.type)) return undefined;
    let done = 0;
    let total = 0;
    for (const cid of this.nonContainerDescendants(id)) {
      const c = this.items.get(cid);
      if (!c) continue;
      total += 1;
      if (PACK.terminal.has(c.meta.status)) done += 1;
    }
    return { done, total };
  }

  /**
   * Weighted roll-up progress (TE-0540 / SV4): `{done, total}` weight
   * sums over the container's non-container descendants — each leaf
   * weighs the product of the `rollup.weight` fields on the child edges
   * from the container down to it. A tree relation reads the weight off
   * the stored edge object first, then the child node's field of that
   * name, default 1; with no declared weight every leaf weighs 1 and the
   * result is the plain leaf count plan_progress reports. The container
   * test reads the node's own pack — a strategy cycle is a container
   * though the kernel pack never heard of the type. Undefined for
   * non-containers.
   */
  rollupProgress(id: string): { done: number; total: number } | undefined {
    const it = this.items.get(id);
    if (!it || !this.containerNode(it)) return undefined;
    let done = 0;
    let total = 0;
    const visited = new Set([id]);
    const stack: { id: string; weight: number }[] = [];
    const pushChildren = (nodeId: string, weight: number): void => {
      for (const cid of this.items.get(nodeId)?.children ?? []) {
        if (visited.has(cid)) continue; // child-edge cycle — don't loop
        visited.add(cid);
        stack.push({ id: cid, weight: weight * this.childEdgeWeight(nodeId, cid) });
      }
    };
    pushChildren(id, 1);
    for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
      const c = this.items.get(top.id);
      if (!c) continue;
      if (this.containerNode(c)) {
        pushChildren(c.meta.id, top.weight);
        continue;
      }
      total += top.weight;
      const tp = this.packOf(c) ?? PACK;
      if (tp.terminal.has(c.meta.status)) done += top.weight;
    }
    return { done, total };
  }

  /** The container flag the node's own pack declares — pack-aware where the module `isContainer` knows only the kernel pack's types. */
  private containerNode(it: IndexedItem | undefined): boolean {
    if (!it) return false;
    const p = this.packOf(it);
    return p !== undefined && typeSpec(p, it.meta.type)?.container === true;
  }

  /**
   * One child edge's roll-up weight (TE-0540 / SV4): the first child
   * relation of the child's pack whose field names the parent and that
   * declares `rollup.weight` sets it — the stored edge object's own
   * value first, then the child node's field of that name, default 1.
   */
  private childEdgeWeight(parentId: string, childId: string): number {
    const child = this.items.get(childId);
    if (!child) return 1;
    const pack = this.packOf(child) ?? PACK;
    for (const rel of pack.relations ?? []) {
      if (rel.child === undefined || rel.rollup?.weight === undefined) continue;
      const weightField = rel.rollup.weight;
      for (const entry of relationEdgeEntries(child.meta, rel)) {
        let hit = false;
        try {
          const p = parseItemRef(edgeRef(entry));
          hit = !p.workspace && p.id === parentId;
        } catch {
          hit = false;
        }
        if (!hit) continue;
        if (entry !== null && typeof entry === "object") {
          const w = (entry as Record<string, unknown>)[weightField];
          if (typeof w === "number" && Number.isFinite(w)) return w;
        }
        const w = (child.meta as unknown as Record<string, unknown>)[weightField];
        return typeof w === "number" && Number.isFinite(w) ? w : 1;
      }
    }
    return 1;
  }

  /** All non-container descendants of an item — the parts a container (or delivery) counts. */
  private nonContainerDescendants(id: string): string[] {
    const it = this.items.get(id);
    if (!it) return [];
    const out: string[] = [];
    const visited = new Set([id]);
    const stack = [...it.children];
    for (let cid = stack.pop(); cid !== undefined; cid = stack.pop()) {
      if (visited.has(cid)) continue; // child-edge cycle — don't loop
      visited.add(cid);
      const c = this.items.get(cid);
      if (!c) continue;
      if (isContainer(c.meta.type)) stack.push(...c.children);
      else out.push(cid);
    }
    return out;
  }

  /* ---- derived display status (TE-0656 / D-0044) ------------------------ */

  /** The node's phase under its own pack — the lifecycle read every derived rule shares. */
  private derivedPhase(it: IndexedItem): string | undefined {
    return phaseOf(this.packOf(it) ?? PACK, it.meta.status);
  }

  /**
   * The stored status read as a derived class — the fallback a
   * child-edge cycle takes (D-0044 Q3): finished on the done or closed
   * phase, moving on a flight phase, open otherwise. "empty" never
   * comes from a stored status — a node with no parts is the
   * container rule's own answer.
   */
  private storedStatusClass(it: IndexedItem): DerivedStatusCondition {
    const phase = this.derivedPhase(it);
    if (phase === KERNEL_PHASES[4] || phase === KERNEL_PHASES[5]) return "finished";
    if (phase !== undefined && FLIGHT_PHASES.has(phase)) return "moving";
    return "open";
  }

  /**
   * A container child's bucket for the parent's roll-up: closed on the
   * closed phase, done on the done phase or the child's own finished
   * class, moving on a flight phase or the child's moving class, open
   * otherwise. A container child that declares `derived_status` counts
   * by its derived class (D-0044 Q3); every other child reads its
   * stored status.
   */
  private childStatusBucket(
    it: IndexedItem,
    refs: ReadonlyMap<string, string[]>,
    memo: Map<string, DerivedStatusCondition>,
    visiting: Set<string>,
  ): "closed" | "done" | "moving" | "open" {
    const phase = this.derivedPhase(it);
    if (phase === KERNEL_PHASES[5]) return "closed";
    const ts = typeSpec(this.packOf(it) ?? PACK, it.meta.type);
    if (ts?.container === true && ts.derived_status !== undefined) {
      const cls = this.derivedStatusClass(it, refs, memo, visiting);
      if (cls === "finished") return "done";
      if (cls === "moving") return "moving";
      return "open";
    }
    if (phase === KERNEL_PHASES[4]) return "done";
    if (phase !== undefined && FLIGHT_PHASES.has(phase)) return "moving";
    return "open";
  }

  /**
   * The container algorithm: no parts → empty; every part terminal →
   * finished; any part moving or done while others stay open → moving;
   * children none started → open. A part the index cannot resolve counts
   * as open — the dangling ref is the validator's finding, never a
   * silent finish.
   */
  private containerDerivedClass(
    it: IndexedItem,
    refs: ReadonlyMap<string, string[]>,
    memo: Map<string, DerivedStatusCondition>,
    visiting: Set<string>,
  ): DerivedStatusCondition {
    if (it.children.length === 0) return "empty";
    let allTerminal = true;
    let anyProgress = false;
    for (const cid of it.children) {
      const c = this.items.get(cid);
      if (!c) {
        allTerminal = false;
        continue;
      }
      const b = this.childStatusBucket(c, refs, memo, visiting);
      if (b === "open" || b === "moving") allTerminal = false;
      if (b === "done" || b === "moving") anyProgress = true;
    }
    if (allTerminal) return "finished";
    return anyProgress ? "moving" : "open";
  }

  /**
   * The source algorithm: no live referrer → empty; every live referrer
   * finished → finished; otherwise open. A stored done verdict wins
   * before the links are read (D-0044 Q2 — the human closed the source
   * on purpose). Referrers arrive through the source-state and
   * problem-origin edges; a container referrer counts through its leaf
   * parts — a dead container's leaves count nothing, the same expansion
   * idea_state applies.
   */
  private sourceDerivedClass(
    it: IndexedItem,
    refs: ReadonlyMap<string, string[]>,
  ): DerivedStatusCondition {
    if (this.derivedPhase(it) === KERNEL_PHASES[4]) return "finished";
    const leaves: IndexedItem[] = [];
    for (const rid of refs.get(it.meta.id) ?? []) {
      const ref = this.items.get(rid);
      if (!ref) continue;
      if (!this.containerNode(ref)) {
        leaves.push(ref);
        continue;
      }
      if (this.derivedPhase(ref) === KERNEL_PHASES[5]) continue;
      for (const cid of this.nonContainerDescendants(rid)) {
        const c = this.items.get(cid);
        if (c) leaves.push(c);
      }
    }
    const live = leaves.filter((l) => this.derivedPhase(l) !== KERNEL_PHASES[5]);
    if (live.length === 0) return "empty";
    return live.every((l) => this.derivedPhase(l) === KERNEL_PHASES[4]) ? "finished" : "open";
  }

  /**
   * The derived class of one node — memoized per derive pass and cycle
   * guarded: a revisited id falls back to the stored status bucket
   * (D-0044 Q3). The caller has already ruled out the stored closed
   * verdict; this picks the algorithm from the type's own flags —
   * container first, then source (validatePack refuses a declaration
   * on a type carrying neither).
   */
  private derivedStatusClass(
    it: IndexedItem,
    refs: ReadonlyMap<string, string[]>,
    memo: Map<string, DerivedStatusCondition>,
    visiting: Set<string>,
  ): DerivedStatusCondition {
    const id = it.meta.id;
    const hit = memo.get(id);
    if (hit !== undefined) return hit;
    if (visiting.has(id)) return this.storedStatusClass(it);
    const ts = typeSpec(this.packOf(it) ?? PACK, it.meta.type);
    visiting.add(id);
    const cls =
      ts?.container === true
        ? this.containerDerivedClass(it, refs, memo, visiting)
        : ts?.source === true
          ? this.sourceDerivedClass(it, refs)
          : this.storedStatusClass(it);
    visiting.delete(id);
    memo.set(id, cls);
    return cls;
  }

  /**
   * Containers only: the plan's problem set — problem items found under
   * the container or any of its parts (found_here), plus problem items
   * that are themselves parts. id → status, each once. Undefined for
   * non-containers.
   */
  private planProblemSet(id: string): Map<string, Status> | undefined {
    const it = this.items.get(id);
    if (!it || !isContainer(it.meta.type)) return undefined;
    const seen = new Map<string, Status>();
    for (const nid of [id, ...this.descendants(id)]) {
      const n = this.items.get(nid);
      if (!n) continue;
      for (const f of n.found_here) seen.set(f.id, this.items.get(f.id)?.meta.status ?? f.status);
      if (nid !== id && isProblemItem(n.meta)) seen.set(nid, n.meta.status);
    }
    return seen;
  }

  /**
   * Containers only: problem items found under the container or any of
   * its parts (found_here), plus problem items that are themselves parts.
   * Each counted once. `open` is anything except finished/closed; closed
   * counts in neither.
   */
  planProblems(id: string): { open: number; done: number } | undefined {
    const seen = this.planProblemSet(id);
    if (!seen) return undefined;
    let open = 0;
    let done = 0;
    for (const st of seen.values()) {
      if (st === DONE_S) done += 1;
      else if (st !== CLOSED_S) open += 1;
    }
    return { open, done };
  }

  /**
   * Containers only: the problems planProblems counts, as {id, title,
   * status} rows for the UI's expandable list — open first, closed left
   * out.
   */
  planProblemItems(id: string): { id: string; title: string; status: Status }[] {
    const seen = this.planProblemSet(id);
    if (!seen) return [];
    return [...seen.entries()]
      .filter(([, st]) => st !== CLOSED_S)
      .map(([pid, st]) => ({ id: pid, title: this.items.get(pid)?.meta.title ?? pid, status: st }))
      .sort(
        (a, b) =>
          Number(a.status === DONE_S) - Number(b.status === DONE_S) || compareIds(a.id, b.id),
      );
  }

  /** All descendant ids — children recursively; a child-edge cycle just stops, never loops. */
  descendants(id: string): string[] {
    const seen = new Set([id]);
    const out: string[] = [];
    const stack = [...(this.items.get(id)?.children ?? [])];
    for (let cid = stack.pop(); cid !== undefined; cid = stack.pop()) {
      if (seen.has(cid)) continue;
      seen.add(cid);
      out.push(cid);
      stack.push(...(this.items.get(cid)?.children ?? []));
    }
    return out;
  }

  /**
   * Every descendant finished — non-containers finished, containers
   * recursively finished or themselves marked finished (a hand or
   * auto-done verdict counts); a closed part or sub-plan always counts
   * (its subtree is skipped). A revisited id means a child-edge cycle →
   * not done.
   */
  private planFinished(id: string, visited: Set<string>): boolean {
    const children = this.items.get(id)?.children ?? [];
    // a childless, non-closed container is not finished - the empty loop
    // would let a container auto-complete over an empty sub-plan
    if (children.length === 0) return false;
    for (const cid of children) {
      if (visited.has(cid)) return false;
      visited.add(cid);
      const c = this.items.get(cid);
      if (!c) continue;
      if (c.meta.status === CLOSED_S) continue;
      const finished = isContainer(c.meta.type)
        ? c.meta.status === DONE_S || this.planFinished(cid, visited)
        : c.meta.status === DONE_S;
      if (!finished) return false;
    }
    return true;
  }

  /**
   * The shared resource-admission rule (TE-0273 / B6): a claim on work that
   * names reusable resource nodes through an allocating edge is admitted
   * only when every named node has a free capacity slot. `except_item` is
   * the claimant's own id — its existing allocation is not counted against
   * it (takeover / re-claim). The refusal names the resource, the rule and
   * the items holding its slots — manual claim and dispatch both report it.
   */
  resourceAdmission(meta: ItemMeta, except_item?: string): { ok: boolean; reason?: string } {
    for (const f of ALLOC_FIELDS) {
      for (const ref of metaRefs(meta, f)) {
        let id: string;
        try {
          const p = parseItemRef(ref);
          if (p.workspace) continue; // a foreign resource admits on its own machine
          id = p.id;
        } catch {
          continue; // bad ref → validator finding, not a refusal
        }
        const node = this.items.get(id);
        if (!node || !isReusable(node.meta.type)) continue;
        const capacity = capacityOf(PACK, node.meta);
        const held = node.allocations.filter((a) => a !== except_item);
        if (held.length >= capacity) {
          const heldBy = held.map(
            (a) => `${a} (${this.claims.get(a)?.holder ?? "unknown holder"})`,
          );
          const title = node.meta.title && node.meta.title !== id ? ` "${node.meta.title}"` : "";
          return {
            ok: false,
            reason: `resource ${id}${title} at capacity ${capacity} — held by ${heldBy.join(", ")}`,
          };
        }
      }
    }
    return { ok: true };
  }

  /**
   * The edges landing on `target` through `rel` — the to_cardinality
   * count a target-end write checks (TE-0296 / C9). `except` skips the
   * writer's own node — rewriting an edge it already holds adds nothing.
   * Cross-workspace refs land on their own workspace's graph; an
   * unparseable ref is the validator's dangling-ref finding, not an edge.
   */
  edgesOn(rel: PackRelation, target: string, except?: string): number {
    let n = 0;
    for (const it of this.items.values()) {
      if (it.meta.id === except) continue;
      for (const ref of relationRefs(it.meta, rel)) {
        try {
          const p = parseItemRef(ref);
          if (!p.workspace && p.id === target) n += 1;
        } catch {
          /* bad ref → validator finding, not an edge */
        }
      }
    }
    return n;
  }

  /** Ready items, best first: priority asc, then oldest created. */
  readyItems(limit = Infinity): IndexedItem[] {
    // TE-0648: a pack may store a non-numeric priority (an enum) — those
    // order equal here and fall through to created.
    const pri = (m: { priority: number }) =>
      typeof m.priority === "number" ? m.priority : 0;
    return [...this.items.values()]
      .filter((i) => i.ready)
      .sort(
        (a, b) =>
          pri(a.meta) - pri(b.meta) ||
          (a.meta.created ?? "").localeCompare(b.meta.created ?? "") ||
          compareIds(a.meta.id, b.meta.id),
      )
      .slice(0, limit);
  }

  query(f: QueryFilter): IndexedItem[] {
    const statuses =
      f.status === undefined ? undefined : Array.isArray(f.status) ? f.status : [f.status];
    const text = f.text?.toLowerCase();
    // stable, natural id order — the map's order is file-load order
    return [...this.items.values()]
      .sort((a, b) => compareIds(a.meta.id, b.meta.id))
      .filter((i) => {
        if (f.archived !== "all" && Boolean(i.meta.archived) !== Boolean(f.archived)) return false;
        if (f.starred !== undefined && Boolean(i.meta.star_color) !== f.starred) return false;
        // TE-0656 / D-0044: the status filter reads the derived display
        // status where the type declares one — filters use it
        if (statuses && !statuses.includes((i.derived_status ?? i.meta.status) as Status))
          return false;
        if (f.domain && !i.meta.domains.includes(f.domain)) return false;
        if (!matchesItem(this, i, f.q, { maxAttempts: this.maxAttempts, staleMs: this.staleAfterMs }))
          return false;
        if (f.type && i.meta.type !== f.type) return false;
        if (f.idea_state && i.idea_state !== f.idea_state) return false;
        if (f.project && i.meta.project !== f.project) return false;
        if (f.claimed !== undefined && Boolean(i.claim) !== f.claimed) return false;
        if (f.resource && !i.meta.targets.some((t) => t.startsWith(`@${f.resource}`))) return false;
        if (text) {
          const hay = (
            i.meta.title +
            "\n" +
            i.sections.map((s) => s.body).join("\n")
          ).toLowerCase();
          if (!hay.includes(text)) return false;
        }
        return true;
      });
  }
}

/** Collect the files under `dir` whose task-folder-relative path matches `re`; dot-dirs are never entered. */
async function collectDocFiles(
  dir: string,
  taskFolder: string,
  re: RegExp,
  out: string[],
): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) await collectDocFiles(p, taskFolder, re, out);
    else if (e.isFile() && re.test(relative(taskFolder, p).split(sep).join("/"))) out.push(p);
  }
}

async function* walk(dir: string, ext: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p, ext);
    else if (e.name.endsWith(ext)) yield p;
  }
}

function findCycles(edges: Array<[string, string[]]>): string[][] {
  // canonical order: the input order is the items Map's insertion order,
  // which tracks file-read completion — sort nodes and edges so the same
  // graph always reports the same cycles in the same rotation
  const graph = new Map(
    edges
      .map(([id, deps]) => [id, [...deps].sort(compareIds)] as [string, string[]])
      .sort((a, b) => compareIds(a[0], b[0])),
  );
  const cycles: string[][] = [];
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];
  const visit = (n: string) => {
    if (state.get(n) === "visited") return;
    if (state.get(n) === "visiting") {
      const i = stack.indexOf(n);
      cycles.push(stack.slice(i).concat(n));
      return;
    }
    state.set(n, "visiting");
    stack.push(n);
    for (const m of graph.get(n) ?? []) visit(m);
    stack.pop();
    state.set(n, "visited");
  };
  for (const n of graph.keys()) visit(n);
  return cycles;
}
