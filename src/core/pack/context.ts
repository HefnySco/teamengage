import { parseItemRef } from "../address/refs.js";
import type { Clock } from "../clock/clock.js";
import { resolveRepoDirs, type LoadedWorkspace } from "../config/config.js";
import type { IndexedItem } from "../index/index.js";
import { shortMachineMatrix, workspaceSkillNames, type MachineMatrixFact } from "../index/context.js";
import type { DecisionMeta } from "../model/decision.js";
import type { ItemMeta } from "../model/item.js";
import { keyValues, targetAllowed } from "../model/refs.js";
import {
  freshness,
  ObservedStore,
  resolveObservedMaxAgeMs,
  type Freshness,
  type ObservedValue,
} from "../observed/observed.js";
import {
  appLinkTypes,
  APPS_PACK,
  edgeObservedSpec,
  loadWorkspacePacks,
  typeSpec,
  type Pack,
} from "./load.js";
import type { ContextSurface, PackRelation } from "./schema.js";

/**
 * The relation context projection (TE-0328 / K-c): a relation declaring
 * `context: {show, on}` makes brief/claim print one line per linked node,
 * each `show` entry rendered in declaration precedence — a relation id
 * (the node's incoming edges on it with their instance fields), an
 * instance field of the relation (the edge's own value, or the
 * observation + freshness when `observed`), an `observed:` name (the
 * node's observation + freshness), then a pack field (the node's stored
 * value).
 * validateRegistry refuses a show entry resolving to none of these.
 */

/**
 * parseItemRef that never throws: a relation edge's `to` is a node id in
 * the target's pack, and a pack may name its nodes freely (an apps-pack
 * guideline is `fit-pack-rule`, not `GD-0001`). A ref the ITEM_REF shape
 * cannot read is the bare id of a local node — `ws:xx` stays a foreign
 * ref.
 */
const nodeRef = (ref: string): { workspace?: string; id: string } => {
  try {
    return parseItemRef(ref);
  } catch {
    const i = ref.indexOf(":");
    return i === -1 ? { id: ref } : { workspace: ref.slice(0, i), id: ref.slice(i + 1) };
  }
};

/** What the projection needs that the item's own pack does not carry. */
export interface ContextEnv {
  /** the workspace's loaded packs (loadWorkspacePacks result) */
  packs: Map<string, Pack>;
  /** the workspace's own pack — an unstamped node's pack */
  primary: string;
  plansDir: string;
  /** the workspace name — scopes local observed entries */
  workspace: string;
  home?: string;
  /** this machine's name — the synced edge-observation writer key (SC-16) */
  machine?: string;
  clock?: Clock;
  /** repo name → machine-local checkout dir (resolveRepoDirs) — a field
   *  declared `repo_dir` renders the dir beside the name (TE-0414) */
  repoDirs?: Map<string, string>;
  /** TE-0768: the workspace's decision records — the bound-sources
   *  listing reads their stored `apps` strings; absent in hand-built
   *  envs (tests, standalone indexes) where only items resolve */
  decisions?: ReadonlyMap<string, { meta: DecisionMeta }>;
}

/**
 * The env a daemon WorkspaceOps hands the projection — the runtime's
 * plans dir, workspace name and machine, plus the ~/.teamengage home.
 */
export function contextEnvFor(
  rt: {
    ws: LoadedWorkspace | Pick<LoadedWorkspace, "plansDir" | "name">;
    store: {
      machine: string;
      idx?: { decisions?: ReadonlyMap<string, { meta: DecisionMeta }> };
    };
  },
  home?: string,
  clock?: Clock,
): ContextEnv {
  const reg = loadWorkspacePacks(rt.ws.plansDir);
  const ws = rt.ws;
  // a repo_dir render resolves through the workspace's repo dirs — only a
  // fully loaded workspace carries them (a hand-built env passes the Pick)
  const repoDirs =
    "config" in ws && "resources" in ws && "root" in ws
      ? resolveRepoDirs(ws, home)
      : undefined;
  return {
    packs: reg.packs,
    primary: reg.primary,
    plansDir: ws.plansDir,
    workspace: ws.name,
    home,
    machine: rt.store.machine,
    clock,
    repoDirs,
    decisions: rt.store.idx?.decisions,
  };
}

/** One stored edge entry on the context relation, with its link targets. */
interface ContextEdge {
  /** the edge object of an object-list entry — where instance fields live */
  obj?: Record<string, unknown>;
  /** the observed-edge key (K-a) — the stored ref or the raw member string */
  edgeKey: string;
  /** the source node carrying the edge — max_age_field resolves on it */
  src?: IndexedItem;
  /** the nodes the edge lands on — an unresolved candidate or a
   *  foreign/dangling ref renders by its stored name with no node */
  targets: { id: string; node?: IndexedItem }[];
}

const metaField = (meta: ItemMeta, field: string): unknown =>
  (meta as unknown as Record<string, unknown>)[field];

const edgeObject = (e: unknown): Record<string, unknown> | undefined =>
  e !== null && typeof e === "object" ? (e as Record<string, unknown>) : undefined;

/** Does an object-list entry belong to a `match` relation (refs.ts edgeMatch). */
const edgeMatch = (e: unknown, match?: Record<string, unknown>): boolean => {
  if (match === undefined) return true;
  const obj = edgeObject(e);
  return obj !== undefined && Object.entries(match).every(([k, v]) => obj[k] === v);
};

/** The ref an edge entry carries — an edge object resolves `to` (refs.ts edgeRef). */
const edgeRef = (e: unknown): unknown => {
  const to = edgeObject(e)?.to;
  return typeof to === "string" ? to : e;
};

/** A value on a context line — JSON-quoted, `?` for the unreadable. */
const fmt = (v: unknown): string => JSON.stringify(v) ?? "?";

/**
 * The bounded-series suffix an observed value renders (TE-0399 / G3):
 * ` history=["v"@<iso>, …]` — the earlier sightings, newest first, each
 * with the time it was seen. No history declared means no suffix, and
 * the line is exactly what a latest-only observation printed before.
 */
const seriesSuffix = (obs?: ObservedValue): string =>
  obs?.history?.length
    ? ` history=[${obs.history.map((h) => `${fmt(h.value)}@${h.observed_at}`).join(", ")}]`
    : "";

/**
 * One stored entry's resolve candidate (refs.ts resolveStrings): the
 * member string (or `to`, or the bare entry), then `extract.before` —
 * `key` is the candidate the index resolved, `edgeKey` the member string
 * an edge observation is keyed by.
 */
function resolveCandidate(
  e: unknown,
  rel: PackRelation,
): { key: string; edgeKey: string } | undefined {
  const rs = typeof rel.resolve === "object" ? rel.resolve : undefined;
  const obj = edgeObject(e);
  let raw: unknown = e;
  if (obj) raw = obj[rs?.member ?? "to"];
  else if (rs?.member !== undefined) return undefined;
  if (typeof raw !== "string") return undefined;
  const edgeKey = raw.trim();
  let key = edgeKey;
  const before = rs?.extract?.before;
  if (before !== undefined) {
    const i = key.indexOf(before);
    if (i < 0) return undefined;
    key = key.slice(0, i).trim();
  }
  return key ? { key, edgeKey } : undefined;
}

/** The stored edges `rel` sees on `it`, each paired with its link targets. */
function contextEdges(
  it: IndexedItem,
  rel: PackRelation,
  items: Map<string, IndexedItem>,
): ContextEdge[] {
  const v = metaField(it.meta, rel.field);
  if (v === undefined || v === null) return [];
  const entries = Array.isArray(v) ? v : [v];
  const out: ContextEdge[] = [];
  if (rel.resolve !== undefined) {
    // K-b: the field stores key strings — the index's resolved map carries
    // each candidate's nodes; an unresolved one renders by its own key
    const resolved = new Map((it.resolved?.[rel.id] ?? []).map((r) => [r.key, r.nodes]));
    for (const e of entries) {
      const c = resolveCandidate(e, rel);
      if (!c) continue;
      const nodes = (resolved.get(c.key) ?? []).map((id) => ({ id, node: items.get(id) }));
      out.push({
        obj: edgeObject(e),
        edgeKey: c.edgeKey,
        src: it,
        targets: nodes.length ? nodes : [{ id: c.key }],
      });
    }
    return out;
  }
  for (const e of entries) {
    if (!edgeMatch(e, rel.match)) continue;
    const ref = edgeRef(e);
    if (typeof ref !== "string") continue;
    const obj = edgeObject(e);
    let id = ref;
    const parsed = nodeRef(ref);
    if (parsed.workspace !== undefined) {
      // a foreign-workspace ref — no local node to read fields from
      out.push({ obj, edgeKey: ref, src: it, targets: [{ id: ref }] });
      continue;
    }
    id = parsed.id;
    out.push({ obj, edgeKey: ref, src: it, targets: [{ id, node: items.get(id) }] });
  }
  return out;
}

/** One stored edge on `rel` landing on `targetId`, found across the index. */
interface IncomingEdge {
  src: IndexedItem;
  obj?: Record<string, unknown>;
  edgeKey: string;
}

function incomingEdges(
  env: ContextEnv,
  items: Map<string, IndexedItem>,
  pack: Pack,
  rel: PackRelation,
  targetId: string,
): IncomingEdge[] {
  const out: IncomingEdge[] = [];
  for (const s of items.values()) {
    if ((s.pack ?? env.primary) !== pack.name) continue;
    const v = metaField(s.meta, rel.field);
    if (v === undefined || v === null) continue;
    for (const e of Array.isArray(v) ? v : [v]) {
      if (!edgeMatch(e, rel.match)) continue;
      if (rel.resolve !== undefined) {
        const c = resolveCandidate(e, rel);
        if (!c) continue;
        const hit = (s.resolved?.[rel.id] ?? []).some(
          (r) => r.key === c.key && r.nodes.includes(targetId),
        );
        if (hit) out.push({ src: s, obj: edgeObject(e), edgeKey: c.edgeKey });
      } else {
        const ref = edgeRef(e);
        if (typeof ref !== "string") continue;
        const parsed = nodeRef(ref);
        if (parsed.workspace === undefined && parsed.id === targetId) {
          out.push({ src: s, obj: edgeObject(e), edgeKey: ref });
        }
      }
    }
  }
  return out;
}

/**
 * The observation on one edge + its freshness (K-a): a synced field names
 * the writer machine — synced sightings fold across every writer machine
 * to the newest `observed_at` (SC-16); a local field has only the local
 * store to read.
 */
function edgeObservation(
  env: ContextEnv,
  store: ObservedStore,
  relation: string,
  field: string,
  edgeKey: string,
  writer?: string,
  sourceNode?: IndexedItem,
): { obs?: ObservedValue; fresh: Freshness } {
  const spec = edgeObservedSpec(storePack(store), relation, field);
  if (!spec) return { fresh: "unknown" };
  const maxAge = resolveObservedMaxAgeMs(
    spec,
    sourceNode?.meta as Record<string, unknown> | undefined,
  );
  let obs: ObservedValue | undefined;
  if (spec?.local) {
    obs = store.getEdge(relation, field, edgeKey);
  } else {
    // two writers may have seen the same edge — the read folds to the
    // newest observed_at (SC-16/gap-observed-multi-writer)
    obs = store.getEdgeFolded(relation, field, edgeKey) ?? (writer ? store.getEdge(relation, field, edgeKey, writer) : undefined);
  }
  return { obs, fresh: freshness(obs, maxAge, env.clock) };
}

/** The pack a store was built for — kept beside it so callers need not track it. */
const storePacks = new WeakMap<ObservedStore, Pack>();
function storePack(store: ObservedStore): Pack {
  return storePacks.get(store)!;
}

/**
 * The exact writer's sighting of one edge field. Matrix rows mean the
 * machine named by the edge's source; only when it is absent does the
 * folded read provide the compatibility fallback, mirroring the matrix API.
 */
function edgeObservationExactFirst(
  store: ObservedStore,
  relation: string,
  field: string,
  edgeKey: string,
  writer?: string,
): ObservedValue | undefined {
  const spec = edgeObservedSpec(storePack(store), relation, field);
  if (!spec) return undefined;
  if (spec.local) return store.getEdge(relation, field, edgeKey);
  const exact = writer ? store.getEdge(relation, field, edgeKey, writer) : undefined;
  return exact ?? store.getEdgeFolded(relation, field, edgeKey);
}

/**
 * One show entry rendered for one linked node, in declaration precedence:
 * relation id → instance field → observed name → pack field. The relation
 * id wins the collision a same-named relation field causes (a `served_by`
 * relation on a `served_by` field) — the edge render is what the entry
 * means; the node's stored field remains reachable under a relation id
 * that is not a field.
 */
function renderShow(
  env: ContextEnv,
  pack: Pack,
  rel: PackRelation,
  items: Map<string, IndexedItem>,
  storeFor: (p: Pack) => ObservedStore,
  edge: ContextEdge,
  t: { id: string; node?: IndexedItem },
  name: string,
): string | undefined {
  // a relation id — the node's incoming edges on it, each rendered with
  // its declared instance fields: `desk(path="/opt", version="1.2" fresh)`
  const found = findRelation(env, pack, name);
  if (found) {
    const incoming = incomingEdges(env, items, found.pack, found.rel, t.id);
    if (!incoming.length) return undefined;
    const matrixRows: MachineMatrixFact[] = [];
    // The short matrix reads only the instance facts this relation actually
    // declares. The literal names are generic field names, not pack vocabulary —
    // the apps pack's shape is what makes them appear here.
    const matrixFields = (["role", "version", "artifact_hash"] as const).filter(
      (f) => found.rel.instance_fields?.[f] !== undefined,
    );
    const rendered = incoming
      .map((ie) => {
        const matrixRow: MachineMatrixFact = { machine: ie.src.meta.id };
        const parts: string[] = [];
        for (const [f, fspec] of Object.entries(found.rel.instance_fields ?? {})) {
          let matrixValue: unknown;
          if (fspec.observed) {
            const { obs, fresh } = edgeObservation(
              env,
              storeFor(found.pack),
              found.rel.id,
              f,
              ie.edgeKey,
              ie.src.meta.id,
              ie.src,
            );
            matrixValue = obs?.value;
            // TE-0414: a `?` means no value is known — when the field is
            // also a show entry and the node stores it, the line carries
            // the value already and the mark is noise
            if (
              obs === undefined &&
              rel.context?.show.includes(f) === true &&
              t.node !== undefined &&
              metaField(t.node.meta, f) !== undefined
            )
              continue;
            parts.push(`${f}=${obs ? fmt(obs.value) : "?"} ${fresh}${seriesSuffix(obs)}`);
          } else {
            const v = ie.obj?.[f];
            matrixValue = v;
            if (v !== undefined) parts.push(`${f}=${fmt(v)}`);
          }
          if (matrixFields.includes(f as (typeof matrixFields)[number]) && fspec.observed) {
            matrixValue = edgeObservationExactFirst(
              storeFor(found.pack),
              found.rel.id,
              f,
              ie.edgeKey,
              ie.src.meta.id,
            )?.value;
          }
          if (
            matrixFields.includes(f as (typeof matrixFields)[number]) &&
            typeof matrixValue === "string" &&
            matrixValue !== ""
          ) {
            matrixRow[f as "role" | "version" | "artifact_hash"] = matrixValue;
          }
        }
        matrixRows.push(matrixRow);
        return `${ie.src.meta.id}${parts.length ? `(${parts.join(", ")})` : ""}`;
      })
      .join(", ");
    const targetPack = t.node ? env.packs.get(t.node.pack ?? env.primary) : undefined;
    const matrix = t.node
      ? shortMachineMatrix(env.plansDir, targetPack, t.node.meta.id, matrixRows)
      : "";
    return `${name}=${rendered}${matrix ? ` ${matrix}` : ""}`;
  }
  // an instance field of the context relation — the edge's stored value,
  // or its observation + freshness when declared observed (K-a)
  const ispec = rel.instance_fields?.[name];
  if (ispec !== undefined) {
    if (ispec.observed) {
      const { obs, fresh } = edgeObservation(
        env,
        storeFor(pack),
        rel.id,
        name,
        edge.edgeKey,
        env.machine,
        edge.src,
      );
      return `${name}=${obs ? fmt(obs.value) : "?"} ${fresh}${seriesSuffix(obs)}`;
    }
    const v = edge.obj?.[name];
    if (v === undefined) return undefined;
    // TE-0397 / K-f: a `pin` drifted — the target's current value differs
    // from what the edge copied at write; the line marks it changed
    if (ispec.pin !== undefined && t.node !== undefined) {
      const cur = metaField(t.node.meta, ispec.pin);
      if (cur !== undefined && cur !== v) {
        return `${name}=${fmt(v)} changed (current ${fmt(cur)})`;
      }
    }
    return `${name}=${fmt(v)}`;
  }
  // an observed: name — the node's own observation keyed by its id + freshness
  const ospec = pack.observed?.[name];
  if (ospec !== undefined) {
    const obs = storeFor(pack).get(name, t.id);
    const fresh = freshness(
      obs,
      resolveObservedMaxAgeMs(ospec, t.node?.meta as Record<string, unknown> | undefined),
      env.clock,
    );
    return `${name}=${obs ? fmt(obs.value) : "?"} ${fresh}${seriesSuffix(obs)}`;
  }
  // a pack field — the node's stored value. TE-0657: a dotted name walks
  // an object field (`de.unit_id` reads the unit's DroneEngage identity);
  // the base segment must be a declared pack field, the rest free-form
  const segs = name.split(".");
  const head = pack.fields[segs[0]!];
  if (head !== undefined) {
    let v: unknown = t.node ? metaField(t.node.meta, segs[0]!) : undefined;
    for (const s of segs.slice(1)) {
      if (v === null || typeof v !== "object" || Array.isArray(v)) {
        v = undefined;
        break;
      }
      v = (v as Record<string, unknown>)[s];
    }
    if (v === undefined) return undefined;
    // TE-0414: a `repo_dir` field names a workspace repo — append the
    // machine-local checkout dir it resolves to; an unknown name keeps
    // the bare value
    if (segs.length === 1 && head.repo_dir === true && typeof v === "string") {
      const dir = env.repoDirs?.get(v);
      if (dir !== undefined) return `${name}=${fmt(v)} path=${fmt(dir)}`;
    }
    return `${name}=${fmt(v)}`;
  }
  return undefined;
}

/** The relation `name` declares — the item's pack first, then the registry. */
function findRelation(
  env: ContextEnv,
  pack: Pack,
  name: string,
): { pack: Pack; rel: PackRelation } | undefined {
  for (const p of [pack, ...[...env.packs.values()].filter((q) => q !== pack)]) {
    const rel = (p.relations ?? []).find((r) => r.id === name);
    if (rel) return { pack: p, rel };
  }
  return undefined;
}

/**
 * The context lines one item prints on `surface` (TE-0328 / K-c): for
 * every relation declaring `context` with the surface in `on`, one line
 * per linked node — `<relation> <node> <name=value>…`. An item on a pack
 * with no context relations yields no lines.
 */
export function relationContextLines(
  env: ContextEnv,
  items: Map<string, IndexedItem>,
  it: IndexedItem,
  surface: ContextSurface,
): string[] {
  const pack = env.packs.get(it.pack ?? env.primary);
  if (!pack) return [];
  const cache = new Map<string, ObservedStore>();
  const storeFor = (p: Pack): ObservedStore => {
    let s = cache.get(p.name);
    if (!s) {
      s = new ObservedStore({
        pack: p,
        workspace: env.workspace,
        plansDir: env.plansDir,
        home: env.home,
        machine: env.machine,
        clock: env.clock,
      });
      storePacks.set(s, p);
      cache.set(p.name, s);
    }
    return s;
  };
  const lines: string[] = [];
  for (const rel of pack.relations ?? []) {
    const ctx = rel.context;
    if (!ctx || !ctx.on.includes(surface)) continue;
    const renderTargets = (edge: ContextEdge, t: ContextEdge["targets"][number]) => {
      const parts = ctx.show
        .map((s) => renderShow(env, pack, rel, items, storeFor, edge, t, s))
        .filter((x): x is string => x !== undefined);
      lines.push(`${rel.id} ${t.id}${parts.length ? " " + parts.join(" ") : ""}`);
    };
    // the item's own edges print verbatim — duplicates included, as
    // before; their ids seed the descendant dedupe below
    const ownIds = new Set<string>();
    for (const edge of contextEdges(it, rel, items)) {
      for (const t of edge.targets) {
        ownIds.add(t.id);
        renderTargets(edge, t);
      }
    }
    // TE-0763: on an App-link relation a container also prints each
    // derived App's line — the same key-resolved links its subtree
    // stores, deduped against the lines above and against each other.
    // Only resolved apps-pack nodes print (an unresolved descendant
    // prefix is the child's own finding, not a derived App); the walk
    // covers child edges and the plans a delivery edge names,
    // recursively.
    const appTypes = appLinkTypes(rel, pack.name);
    if (appTypes !== undefined) {
      const seen = new Set(ownIds);
      const visited = new Set([it.meta.id]);
      const stack = [...it.children, ...(it.feature_plans ?? [])];
      while (stack.length) {
        const cid = stack.pop()!;
        if (visited.has(cid)) continue;
        visited.add(cid);
        const c = items.get(cid);
        if (!c) continue;
        for (const edge of contextEdges(c, rel, items)) {
          for (const t of edge.targets) {
            if (t.node === undefined || seen.has(t.id)) continue;
            if (!appTypes.has(t.node.meta.type) || (t.node.pack ?? env.primary) !== APPS_PACK) continue;
            seen.add(t.id);
            renderTargets(edge, t);
          }
        }
        stack.push(...c.children, ...(c.feature_plans ?? []));
      }
    }
  }
  lines.push(...boundSourceLines(env, items, it));
  lines.push(...appSkillLines(env, items, it));
  return lines;
}

/**
 * TE-0785: the persona skill each resolved App names — one line per App,
 * `skill: <name> — load it before you start`, so brief, claim and start
 * tell the agent which workspace skill to load before it starts. The
 * App's `skill` field stores the skill node's name; the lookup is
 * case-insensitive and prints the skill's own case — a wrong-case value
 * converts, never refuses. TE-0817: the line prints only for an active
 * (done) skill — a draft or held skill stays out of the brief. An App
 * carrying no `skill` prints nothing; one naming a skill no node
 * answers prints its stored value while `te validate` flags it.
 */
function appSkillLines(
  env: ContextEnv,
  items: Map<string, IndexedItem>,
  it: IndexedItem,
): string[] {
  const appIds = it.resolved_apps;
  if (!appIds?.length) return [];
  const skills = workspaceSkillNames([...env.packs.values()], items.values());
  if (!skills.size) return [];
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const appId of appIds) {
    const app = items.get(appId);
    const raw =
      app === undefined
        ? undefined
        : (app.meta as unknown as Record<string, unknown>).skill;
    if (typeof raw !== "string" || !raw.trim()) continue;
    const ref = skills.get(raw.trim().toLowerCase());
    if (ref !== undefined && !ref.active) continue;
    const name = ref?.name ?? raw.trim();
    const line = `skill: ${name} — load it before you start`;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }
  return lines;
}

/**
 * TE-0768: the sources bound to the item's resolved Apps — the ideas,
 * discussions and decisions naming them through an App-link relation
 * (`apps` here; any pack's key-resolved App edge counts). One line each
 * — `apps <app> <id> "<title>"` — newest first, at most five per App.
 * Decisions carry no resolved map: their stored `apps` strings resolve
 * ad hoc against the same App keys. Dormant without the apps pack —
 * resolved_apps is empty everywhere then.
 */
function boundSourceLines(
  env: ContextEnv,
  items: Map<string, IndexedItem>,
  it: IndexedItem,
): string[] {
  const appIds = it.resolved_apps;
  if (!appIds?.length) return [];
  const wanted = new Set(appIds);
  // every App-link relation in the loaded packs — a source's resolved
  // edges on one name the Apps it is bound to; grouped by pack because
  // `resolved` keys on the relation id of the item's own pack
  const linksByPack = new Map<string, PackRelation[]>();
  for (const p of env.packs.values()) {
    const rels = (p.relations ?? []).filter((r) => appLinkTypes(r, p.name) !== undefined);
    if (rels.length) linksByPack.set(p.name, rels);
  }
  if (!linksByPack.size) return [];
  const packOfNode = (s: { pack?: string }) => env.packs.get(s.pack ?? env.primary);
  // sources: source-type items whose resolved edges land on a wanted App
  const hits = new Map<string, { id: string; title: string; created: string }[]>();
  const add = (appId: string, src: { id: string; title: string; created: string }) => {
    const list = hits.get(appId) ?? [];
    if (!list.some((s) => s.id === src.id)) list.push(src);
    hits.set(appId, list);
  };
  for (const s of items.values()) {
    if (s.meta.id === it.meta.id) continue;
    const sp = packOfNode(s);
    if (!sp || typeSpec(sp, s.meta.type)?.source !== true) continue;
    for (const rel of linksByPack.get(sp.name) ?? []) {
      const nodes = new Set((s.resolved?.[rel.id] ?? []).flatMap((r) => r.nodes));
      for (const appId of appIds) {
        if (nodes.has(appId)) {
          add(appId, {
            id: s.meta.id,
            title: s.meta.title,
            created: s.meta.created ?? "",
          });
        }
      }
    }
  }
  // decisions: their stored `apps` strings resolve against the App keys
  // the link relations admit — the same K-b lookup the item pass ran
  if (env.decisions?.size) {
    const keyMap = new Map<string, Set<string>>();
    for (const s of items.values()) {
      if ((s.pack ?? env.primary) !== APPS_PACK) continue;
      const np = packOfNode(s);
      if (!np) continue;
      const admitted = [...linksByPack.entries()].some(([lp, rels]) =>
        rels.some((rel) => targetAllowed(rel, lp, { pack: APPS_PACK, type: s.meta.type })),
      );
      if (!admitted) continue;
      for (const key of keyValues(np, s.meta)) {
        const l = key.toLowerCase();
        const set = keyMap.get(l) ?? new Set<string>();
        set.add(s.meta.id);
        keyMap.set(l, set);
      }
    }
    if (keyMap.size) {
      for (const d of env.decisions.values()) {
        const raw = (d.meta as unknown as Record<string, unknown>).apps;
        if (!Array.isArray(raw)) continue;
        for (const v of raw) {
          if (typeof v !== "string") continue;
          for (const appId of keyMap.get(v.trim().toLowerCase()) ?? []) {
            if (wanted.has(appId)) {
              add(appId, {
                id: d.meta.id,
                title: d.meta.title,
                created: d.meta.created ?? "",
              });
            }
          }
        }
      }
    }
  }
  const lines: string[] = [];
  for (const appId of appIds) {
    const list = (hits.get(appId) ?? [])
      .sort((a, b) => b.created.localeCompare(a.created) || b.id.localeCompare(a.id))
      .slice(0, 5);
    for (const s of list) lines.push(`apps ${appId} ${s.id} ${fmt(s.title)}`);
  }
  return lines;
}
