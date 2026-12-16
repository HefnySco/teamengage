import { createHash } from "node:crypto";
import { touchesOverlap, type Touch } from "./overlap.js";
import { digestFieldsOf, liveBody, liveRecords } from "../files/records.js";
import { DIGEST_SECTION, DIGEST_STREAM, type DigestFields } from "../model/record.js";
import { globToRegExp } from "../files/source.js";
import type { LessonAudience, LessonScope } from "../files/lessons.js";
import { agentKind, agentModel } from "../metrics/metrics.js";
import type { Pack } from "../pack/index.js";
import {
  defaultAutonomy,
  type AutonomyLevel,
  type EffectivePolicy,
  type Policy,
  type PolicyWorkspace,
} from "../policy/policy.js";
import { readResultRecordsSync, resultStreamOf } from "../verify/results.js";

/**
 * TE-0405 — context assembly. The brief picks the decisions, lessons and
 * done items that apply to an item instead of listing a domain's newest —
 * a fixed block of "answers with no question and no link" is noise. Pure
 * ranking, no model call (src/daemon/no-model-api.test.ts stays green).
 *
 * Rank signals, in order: same parent or dependency, Touches path overlap
 * (or a path word in the candidate's text, for records that carry none),
 * same domain, title-word overlap, then age as the tiebreak. The first
 * signal that matches is the entry's reason — the tag its line shows.
 */

/** The small item shape digest lookup needs — the indexed item satisfies it. */
export interface DigestItemShape {
  meta: { id: string };
  sections: { heading: string; body: string }[];
}

/**
 * The live five-field digest of an item (TE-0436). The correction machinery
 * folds a replacement into the superseded record's live body, so the first
 * parseable live record is the item's current memory. Returns undefined when
 * the item has no valid digest.
 */
export function digestOfItem(
  item: DigestItemShape,
  pack?: Parameters<typeof liveRecords>[3],
): DigestFields | undefined {
  const body =
    item.sections.find((s) => s.heading.toLowerCase() === DIGEST_SECTION.toLowerCase())?.body ?? "";
  if (!body.trim()) return undefined;
  for (const rec of liveRecords(DIGEST_STREAM, body, item.meta.id, pack)) {
    const fields = digestFieldsOf(liveBody(rec));
    if (fields) return fields;
  }
  return undefined;
}

/** The digest's outcome line — the short text similar-work rows show. */
export function digestOutcomeOfItem(
  item: DigestItemShape,
  pack?: Parameters<typeof liveRecords>[3],
): string | undefined {
  return digestOfItem(item, pack)?.outcome;
}

/** Why a candidate placed where it did — the tag its brief line shows. */
export type ContextReason =
  | "dependency"
  | "same plan"
  | "same app"
  | "used app"
  | "same path"
  | "same domain"
  | "title words"
  | "recent";

/** The tier order the task fixes — lower ranks first. */
export const CONTEXT_TIER: Record<ContextReason, number> = {
  dependency: 0,
  "same plan": 1,
  "same app": 2,
  "used app": 3,
  "same path": 4,
  "same domain": 5,
  "title words": 6,
  recent: 7,
};

/** The item the context is assembled for — ids already parsed to bare form. */
export interface ContextItem {
  id: string;
  title: string;
  domains: string[];
  touches: Touch[];
  /** bare ids of `**Depends on:**` */
  depends_on: string[];
  /** the direct parent's bare id, when set */
  parent?: string;
  /** the parent chain's bare ids, nearest first */
  ancestors: string[];
  /** TE-0783: the App node ids the item's Touches resolve to (a
   *  container's derived set) — empty or absent without the apps pack */
  apps?: string[];
  /** TE-0784: the Apps the item's Apps reach through the apps pack's
   *  `uses` edges — `id` is the used App node id, `via` the App whose
   *  `uses` edge reached it (the reason line prints both). Empty or
   *  absent when knowledge_uses_hops is 0 or no edge resolves. */
  used_apps?: { id: string; via: string }[];
}

/** One record the ranker can place — a decision, a done item, a lesson line. */
export interface ContextCandidate {
  /** the candidate's own id — a D-NNNN, an item id, a `domain#line` key */
  id: string;
  /** the item it belongs to — a decision's `item`, a done item's own id;
   *  unset for item-less records (a lesson line) */
  item?: string;
  /** the words the title-overlap signal reads (the owner's title for a decision) */
  title?: string;
  domains?: string[];
  touches?: Touch[];
  /** the owning item's parent — a sibling of the item ranks 'same plan' */
  parent?: string;
  /** ISO stamp for the age tiebreak — bigger sorts first */
  date?: string;
  /** extra free text the path-word probe also reads (a lesson line's body) */
  text?: string;
  /** TE-0783: the App node ids the candidate binds to — its owning
   *  item's resolved Apps, its own `apps` field, or a lesson scope's
   *  apps axis, all resolved to ids before ranking */
  apps?: string[];
}

export interface RankedCandidate<C extends ContextCandidate> {
  candidate: C;
  /** the top signal that placed it */
  reason: ContextReason;
  /** CONTEXT_TIER[reason] — the primary sort key */
  tier: number;
  /** TE-0783: the App node id a 'same app' match names — the brief's
   *  reason line prints 'same app <id>'; a 'used app' match names the
   *  used App's id here */
  app?: string;
  /** TE-0784: the App whose `uses` edge reached a 'used app' match —
   *  the reason line prints 'used app <app> (used by <via>)' */
  via?: string;
}

/** Words too common to relate two records — the title-word signal skips
 *  them. Joined, not listed: the kernel guard reads quoted pack words. */
const WORD_STOP = new Set(
  ("the and for with without this that these those from into over under its are was were been " +
    "being not then than when while what which who how all each every any some one two can may " +
    "must shall should would could will does did done make makes made keep keeps show shows " +
    "use uses used get set new old only also still just now out off too very more most " +
    "less least same other own first last next per via them they their there here where why " +
    "because but about between before after again never always task tasks item items work works " +
    "call calls read line lines").split(" "),
);

/** Significant words of a text — lowercase, ≥4 chars, no stop words. */
export function contextWords(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z][a-z0-9_-]{3,}/g) ?? []).filter(
      (w) => !WORD_STOP.has(w),
    ),
  );
}

/** Path segments too generic to relate a record — `src/daemon/**` keeps `daemon`. */
const PATH_WORD_STOP = new Set(
  "src test tests docs doc web dist lib app apps node main index out bin share core ts js md yaml yml json".split(
    " ",
  ),
);

/** The distinctive words of a Touches list — `repo: src/daemon/**` → {daemon}. */
export function touchPathWords(touches: Touch[]): Set<string> {
  const out = new Set<string>();
  for (const t of touches) {
    for (const w of t.path.toLowerCase().split(/[\\/*._-]+/)) {
      if (w.length >= 3 && !PATH_WORD_STOP.has(w)) out.add(w);
    }
  }
  return out;
}

/**
 * TE-0428: the entities an item names — the apps its Touches resolve to
 * (each id plus its declared aliases, TE-0612 / RL6) and the machines
 * its targets declare — the two keys a scoped lesson binds on. Ids
 * compare case-insensitively. TE-0605 / RL1 widened it to the item's
 * full scope target: Touches repos and paths, domains.
 */
export interface ContextScope {
  apps: string[];
  machines: string[];
  /** repo names the item's Touches carry (bare-path Touches add none) */
  repos?: string[];
  /** the item's Touches as repo+path pairs — the paths axis matches these */
  paths?: Touch[];
  domains?: string[];
}

/**
 * What one scope selector matches against (TE-0605 / RL1): an item's
 * Touches (repos and paths), domains, apps and machines for claim/brief
 * scope; a session's role, model and kind for memory delivery. Every
 * field is optional — an axis the target cannot answer never matches a
 * selector that declares it.
 */
export interface ScopeTarget {
  repos?: string[];
  /** Touches path globs — a `repo:`-prefixed selector entry narrows to one repo */
  paths?: Touch[];
  domains?: string[];
  apps?: string[];
  machines?: string[];
  role?: string;
  model?: string;
  /** the agent_models family the session's agent name maps to */
  modelFamily?: string;
  /** the effective agent kind — an explicit kind wins over agent_kinds */
  kind?: string;
}

/** Glob match — `ci` folds case (names and ids), paths stay sensitive. */
function scopeGlobMatch(pattern: string, value: string, ci = true): boolean {
  const re = globToRegExp(pattern);
  return ci ? new RegExp(re.source, "i").test(value) : re.test(value);
}

/** `repo:glob` qualifier split — the repo part may itself be a glob. */
function scopePathEntry(entry: string): { repo?: string; glob: string } {
  const m = /^([^\s/:][^:]*):(.*)$/.exec(entry);
  return m ? { repo: m[1], glob: m[2] } : { glob: entry };
}

/**
 * A concrete sample of a Touches path glob — Touches are globs
 * (src/daemon/…), a selector entry is a glob too, and glob-vs-glob has
 * no cheap exact test. Star and question-mark sample as `x`, a doubled
 * star with its slash collapses to `x/`, so a recursive hpp glob samples
 * like `src/x/x.hpp` and a leading-double-star selector reaches it.
 */
function touchPathSample(path: string): string {
  return path
    .replace(/\*\*\//g, "x/")
    .replace(/\*\*/g, "x")
    .replace(/\*/g, "x")
    .replace(/\?/g, "x");
}

/** The first selector entry that hits the target on one axis — for the reason tag. */
function scopeAxisHit(
  entries: string[] | undefined,
  hit: (entry: string) => boolean,
): string | undefined {
  return entries?.find(hit);
}

/** Per-axis hits of a selector against a target — empty when nothing matches. */
export function scopeAxisHits(
  selector: LessonScope,
  target: ScopeTarget,
): { axis: keyof LessonScope; entry: string }[] {
  const out: { axis: keyof LessonScope; entry: string }[] = [];
  const repos = target.repos ?? [];
  const paths = target.paths ?? [];
  const domains = target.domains ?? [];
  const apps = target.apps ?? [];
  const machines = target.machines ?? [];
  const eq = (list: string[]) => (entry: string) =>
    list.some((v) => v.toLowerCase() === entry.toLowerCase());
  const checks: {
    axis: keyof LessonScope;
    hit: (entry: string) => boolean;
  }[] = [
    {
      axis: "repos",
      hit: (e) => repos.some((r) => scopeGlobMatch(e, r)),
    },
    {
      axis: "paths",
      hit: (e) => {
        const { repo, glob } = scopePathEntry(e);
        return paths.some(
          (t) =>
            (repo === undefined || scopeGlobMatch(repo, t.repo)) &&
            scopeGlobMatch(glob, touchPathSample(t.path), false),
        );
      },
    },
    { axis: "domains", hit: eq(domains) },
    { axis: "apps", hit: eq(apps) },
    { axis: "machines", hit: eq(machines) },
    {
      axis: "roles",
      hit: (e) =>
        target.role !== undefined &&
        e.toLowerCase() === target.role.toLowerCase(),
    },
    {
      axis: "models",
      hit: (e) => memoryModelMatch(e, target.model, target.modelFamily),
    },
    {
      axis: "kinds",
      hit: (e) =>
        target.kind !== undefined &&
        e.toLowerCase() === target.kind.toLowerCase(),
    },
  ];
  for (const { axis, hit } of checks) {
    const entry = scopeAxisHit(selector[axis], hit);
    if (entry !== undefined) out.push({ axis, entry });
  }
  return out;
}

/**
 * TE-0605 / RL1: the one match function — a selector matches a target
 * when every axis it declares hits. An axis left undeclared (or an empty
 * list) matches anything; a target that cannot answer a declared axis
 * (no role for a roles-scoped memory, no Touches for a paths-scoped
 * lesson) does not match.
 */
export function scopeMatches(selector: LessonScope | undefined, target: ScopeTarget): boolean {
  if (!selector) return true;
  for (const axis of Object.keys(selector) as (keyof LessonScope)[]) {
    const entries = selector[axis];
    if (!entries?.length) continue;
    if (!scopeAxisHits({ [axis]: entries } as LessonScope, target).length) return false;
  }
  return true;
}

/** The brief reason's axis word — every axis name minus its plural s. */
const scopeAxisLabel = (axis: keyof LessonScope): string => axis.replace(/s$/, "");

/**
 * TE-0428 / TE-0605: does a lesson's scope name an entity the item
 * carries — and why. Every axis the scope declares must match the item's
 * target; the reason names each matched axis ('for app <id>', 'for repo
 * <glob>', …). Undefined when the lesson does not apply — the caller
 * lists the scope matches first, so a scoped lesson outranks a
 * domain-only one by construction.
 */
export function lessonScopeReason(
  item: ContextScope,
  scope: LessonScope | undefined,
): string | undefined {
  if (!scope) return undefined;
  const target: ScopeTarget = {
    repos: item.repos,
    paths: item.paths,
    domains: item.domains,
    apps: item.apps,
    machines: item.machines,
  };
  if (!scopeMatches(scope, target)) return undefined;
  const hits = scopeAxisHits(scope, target);
  return hits.length
    ? hits.map((h) => `for ${scopeAxisLabel(h.axis)} ${h.entry}`).join(", ")
    : undefined;
}

/** Count of significant words two texts share. */
function sharedWords(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
}

/**
 * Rank candidates for an item — sorted by tier, then newest first, then id.
 * A candidate's `item` is what the parent/dependency signals compare; the
 * path-word probe reads `title` and `text` so records with no Touches (a
 * lesson line) can still place 'same path'. One shared significant word is
 * a coincidence — 'title words' needs two.
 */
export function rankContext<C extends ContextCandidate>(
  item: ContextItem,
  candidates: C[],
): RankedCandidate<C>[] {
  const dep_ids = new Set(item.depends_on);
  const plan_ids = new Set(
    [item.parent, ...item.ancestors].filter((x): x is string => Boolean(x)),
  );
  const item_domains = new Set(item.domains);
  const item_apps = new Set(item.apps ?? []);
  // TE-0784: used App id → the App whose `uses` edge reached it — the
  // smallest id keeps the pick stable when a candidate binds several
  const used_by = new Map<string, string>();
  for (const u of item.used_apps ?? []) {
    if (!used_by.has(u.id)) used_by.set(u.id, u.via);
  }
  const item_words = contextWords(item.title);
  const path_words = touchPathWords(item.touches);
  // whole-word match — 'ops' must not hit inside 'drops'
  const pathWordRe =
    path_words.size > 0
      ? new RegExp(
          `\\b(${[...path_words].map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
        )
      : undefined;
  const pathWordHit = (c: C) =>
    pathWordRe !== undefined &&
    pathWordRe.test(`${c.title ?? ""}\n${c.text ?? ""}`.toLowerCase());
  const out = candidates.map((candidate) => {
    const owner = candidate.item;
    // TE-0783: the App both sides resolve to — ids only, the caller
    // already ran alias resolution; the smallest id keeps the pick stable
    const app_hit =
      item_apps.size === 0 || !candidate.apps?.length
        ? undefined
        : candidate.apps
            .filter((a) => item_apps.has(a))
            .sort()[0];
    // TE-0784: a 'used app' match — the candidate binds an App one of
    // the item's Apps uses; the smallest used id keeps the pick stable
    const used_hit =
      used_by.size === 0 || !candidate.apps?.length
        ? undefined
        : candidate.apps
            .filter((a) => used_by.has(a))
            .sort()[0];
    let reason: ContextReason;
    let app: string | undefined;
    let via: string | undefined;
    if (owner !== undefined && dep_ids.has(owner)) reason = "dependency";
    else if (
      owner !== undefined &&
      (plan_ids.has(owner) ||
        (candidate.parent !== undefined &&
          item.parent !== undefined &&
          candidate.parent === item.parent))
    )
      reason = "same plan";
    else if (app_hit !== undefined) {
      reason = "same app";
      app = app_hit;
    } else if (used_hit !== undefined) {
      reason = "used app";
      app = used_hit;
      via = used_by.get(used_hit);
    } else if (touchesOverlap(item.touches, candidate.touches ?? []).length > 0 || pathWordHit(candidate))
      reason = "same path";
    else if ((candidate.domains ?? []).some((d) => item_domains.has(d)))
      reason = "same domain";
    else if (sharedWords(item_words, contextWords(candidate.title ?? "")) >= 2)
      reason = "title words";
    else reason = "recent";
    return { candidate, reason, tier: CONTEXT_TIER[reason], app, via };
  });
  out.sort(
    (a, b) =>
      a.tier - b.tier ||
      (b.candidate.date ?? "").localeCompare(a.candidate.date ?? "") ||
      a.candidate.id.localeCompare(b.candidate.id),
  );
  return out;
}


/** The few install facts a brief token can carry for one machine. */
export interface MachineMatrixFact {
  machine: string;
  role?: string;
  version?: string;
  artifact_hash?: string;
  result?: string;
}

const sameMachineName = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** One machine's repeated install entries merge into one matrix row. */
function mergeMachineRows(rows: MachineMatrixFact[]): MachineMatrixFact[] {
  const byMachine = new Map<string, MachineMatrixFact>();
  for (const row of rows) {
    const key = row.machine.trim().toLowerCase();
    const cur = byMachine.get(key);
    if (!cur) {
      byMachine.set(key, { ...row });
      continue;
    }
    if (row.role) {
      const roles = new Set((cur.role ? cur.role.split(",") : []).filter(Boolean));
      roles.add(row.role);
      cur.role = [...roles].sort().join(",");
    }
    cur.version ??= row.version;
    cur.artifact_hash ??= row.artifact_hash;
    cur.result ??= row.result;
  }
  return [...byMachine.values()].sort((a, b) => a.machine.localeCompare(b.machine));
}

const matrixValue = (v: string | undefined) => (v === undefined || v === "" ? null : v);

/** The facts the short matrix compares — its token fields plus the installed binary hash. */
function machineRowsDiffer(a: MachineMatrixFact, b: MachineMatrixFact): boolean {
  return (["role", "version", "artifact_hash", "result"] as const).some(
    (k) => matrixValue(a[k]) !== matrixValue(b[k]),
  );
}

const tokenPart = (v: string | undefined, missing: string) =>
  (v?.trim() ? v.trim() : missing).replace(/[\s/]+/g, "_");

/**
 * The compact matrix line a brief can afford: one whitespace-free token per
 * machine, `<machine>:<role>/<version>/<result>`. A token ends in `≠` when
 * its machine differs from another machine in the compared facts. With one
 * machine no comparison exists, so no difference mark appears.
 */
export function shortMachineMatrix(
  plansDir: string,
  pack: Pack | undefined,
  nodeId: string,
  rows: MachineMatrixFact[],
): string {
  const merged = mergeMachineRows(rows);
  if (!merged.length || !resultStreamOf(pack)) return "";
  try {
    const records = readResultRecordsSync(plansDir, pack, nodeId);
    for (const row of merged) {
      const live = records
        .filter(
          (r) =>
            r.fields.superseded !== true &&
            sameMachineName(String(r.fields.machine ?? ""), row.machine),
        )
        .sort(
          (a, b) =>
            a.at.localeCompare(b.at) || Number(a.fields.line ?? 0) - Number(b.fields.line ?? 0),
        )
        .at(-1);
      if (typeof live?.fields.verdict === "string") row.result = live.fields.verdict;
    }
  } catch {
    // a malformed result stream must never break a brief — the token keeps result '?'
  }
  const differs = new Set<number>();
  for (let i = 0; i < merged.length; i++) {
    for (let j = i + 1; j < merged.length; j++) {
      if (!machineRowsDiffer(merged[i], merged[j])) continue;
      differs.add(i);
      differs.add(j);
    }
  }
  const tokens = merged.map(
    (row, i) =>
      `${tokenPart(row.machine, "?")}:${tokenPart(row.role, "-")}/${tokenPart(row.version, "?")}/${tokenPart(row.result, "?")}${differs.has(i) ? "≠" : ""}`,
  );
  return `matrix=${tokens.join(" ")}`;
}

/**
 * TE-0785/TE-0817: one workspace skill node as the App-facing lookup
 * sees it — `name` is the skill's own-case name (the node id or the
 * declared `name` field), `status` its stored lifecycle state and
 * `active` whether that state is the type's terminal one (a done skill
 * is in use; draft and hold are not).
 */
export interface WorkspaceSkillRef {
  name: string;
  status: string;
  active: boolean;
}

/**
 * TE-0785: the workspace's skill node names — a lowercase lookup key
 * (the node id and the declared `name`, both ways an App's `skill`
 * field may spell it) mapped to the skill's own-case name and state.
 * Skill nodes are the document types whose files glob lives under
 * `skills/` (TE-0746/TE-0753); a workspace declaring none yields an
 * empty map. TE-0817: every lifecycle state resolves — callers decide
 * which states count (the brief prints only an active skill's line).
 */
export function workspaceSkillNames(
  packs: readonly Pack[],
  items: Iterable<{ meta: { id: string; type: string; status?: string }; pack?: string }>,
): Map<string, WorkspaceSkillRef> {
  const skillPacks = new Map<string, Pack>();
  for (const p of packs) {
    for (const t of p.types) {
      if (t.files !== undefined && t.files.startsWith("skills/") && t.files.endsWith("SKILL.md")) {
        skillPacks.set(t.id, p);
      }
    }
  }
  const out = new Map<string, WorkspaceSkillRef>();
  if (!skillPacks.size) return out;
  for (const it of items) {
    const p = skillPacks.get(it.meta.type);
    if (p === undefined) continue;
    const status = it.meta.status ?? "";
    const ref: WorkspaceSkillRef = {
      name: "",
      status,
      active: status !== "" && p.terminal.has(status),
    };
    const declared = (it.meta as unknown as Record<string, unknown>).name;
    ref.name = typeof declared === "string" && declared ? declared : it.meta.id;
    for (const key of [it.meta.id, ref.name]) out.set(key.toLowerCase(), ref);
  }
  return out;
}

/* --- team memory delivery (TE-0584 / MM2) --------------------------------- */

/**
 * Who a memory's audience is matched against — a session's declared role,
 * model and agent, or the identity GET /agent/memory's query names. `kind`
 * is an explicit agent kind that wins over the agent-name resolution.
 */
export interface MemoryIdentity {
  role?: string;
  model?: string;
  /** the agent name — resolves the agent_models family and the agent_kinds kind */
  agent?: string;
  kind?: string;
}

/** A session as a memory identity — its declared role, model and agent name. */
export function memoryIdentityOf(
  session: { role?: string; model?: string; agent?: string } | undefined,
): MemoryIdentity {
  if (!session) return {};
  return { role: session.role, model: session.model, agent: session.agent };
}

/** One approved memory ready for delivery — kind, bare text, confirm stamp, source domain. */
export interface SessionMemory {
  /** the record's stable id when the stream carries one (TE-0605 / RL1) */
  id?: string;
  kind: string;
  text: string;
  /** the record's confirm date — ISO, newer sorts first */
  at: string;
  /** the lessons file's domain — "_team" is the domain-free team memory */
  domain?: string;
  /**
   * TE-0586 / MM4: the linked workspace name a memory was read from via
   * `memory_from:` — local memories carry none and print no mark.
   */
  source?: string;
  /**
   * TE-0587 / MM5: the memory's confirm date is older than the workspace's
   * memory_review_after — it is still delivered, marked (unconfirmed),
   * until the human confirms or drops it.
   */
  unconfirmed?: boolean;
}

/** The workspace config slices the audience match reads. */
export interface MemoryMatchConfig {
  agent_kinds?: Record<string, string[]>;
  agent_models?: Record<string, string[]>;
}

/** Id tokens of a model or audience entry — `claude-opus-5-5` → {claude, opus, 5}. */
function modelTokens(id: string): Set<string> {
  return new Set(id.toLowerCase().split(/[-_./\s]+/).filter(Boolean));
}

/**
 * Does one audience `models` entry name this session? An entry matches the
 * declared model id exactly, the agent_models family the agent name maps
 * to, or a family whose every token the model id carries — `opus` reaches
 * `claude-opus-5-5`, `swe-2` reaches `swe-2-flash`.
 */
function memoryModelMatch(
  entry: string,
  model: string | undefined,
  family: string | undefined,
): boolean {
  const e = entry.toLowerCase();
  if (family !== undefined && e === family.toLowerCase()) return true;
  if (model === undefined) return false;
  const m = model.toLowerCase();
  if (e === m) return true;
  const want = [...modelTokens(e)];
  if (!want.length) return false;
  const have = modelTokens(m);
  return want.every((t) => have.has(t));
}

/**
 * The scope target a session identity answers (TE-0605 / RL1): role,
 * model and the agent_models family / agent_kinds kind its agent name
 * resolves to — an explicit `kind` wins over the resolution, as before.
 */
export function scopeTargetOfIdentity(
  identity: MemoryIdentity,
  config?: MemoryMatchConfig,
): ScopeTarget {
  return {
    role: identity.role,
    model: identity.model,
    modelFamily: identity.agent
      ? agentModel(identity.agent, config?.agent_models)
      : undefined,
    kind:
      identity.kind ??
      (identity.agent ? agentKind(identity.agent, config?.agent_kinds) : undefined),
  };
}

/**
 * TE-0584 / MM2, TE-0605 / RL1: does a lesson record's audience reach this
 * identity? An empty audience reaches everyone; each declared list must
 * contain the identity's value — role, model (id or agent_models family)
 * or agent kind. The match is `scopeMatches` on the session axes.
 */
export function memoryAudienceMatches(
  audience: LessonAudience | undefined,
  identity: MemoryIdentity,
  config?: MemoryMatchConfig,
): boolean {
  const selector: LessonScope = {};
  for (const key of ["roles", "models", "kinds"] as const) {
    const ids = audience?.[key];
    if (ids?.length) selector[key] = ids;
  }
  return scopeMatches(selector, scopeTargetOfIdentity(identity, config));
}

/* --- rules in the brief (TE-0606 / RL2) ------------------------------------ */

/**
 * One live rule a brief serves — a lesson record of kind `rule` whose
 * scope matched the item and the session. `id` is the `#domain:n` ref,
 * `version` the supersede-chain count plus one.
 */
export interface ServedRule {
  id: string;
  version: number;
  /** the dedupe key — `id@version`, what rulesSetHash folds */
  hashKey: string;
  /** the rule's bare text — selector suffix already off */
  text: string;
  /** the record's confirm stamp — ISO, newer sorts first */
  at: string;
  /** declared scope axes — more means narrower, sorts first */
  axes: number;
  /** the optional see: detail file */
  see?: string;
  /** TE-0608 / RL4: the workspace `rule_checks` name this rule enforces */
  check?: string;
  /** TE-0608 / RL4: enforced by the check — kept out of the rules: block */
  quiet?: boolean;
  /** review briefs: what changed since the claim, when it did */
  changed?: string;
}

/**
 * The served-rules record a claim carries (RL2): the id, version, text
 * and see: of every rule the brief served at claim time — the review
 * brief reads it back to mark what changed since.
 */
export interface ClaimServedRule {
  id: string;
  version: number;
  text: string;
  see?: string;
  /** TE-0608 / RL4: the rule_checks name and quiet mark the claim served */
  check?: string;
  quiet?: boolean;
}

/** A claim's served rules — [] for claims written before RL2 or without rules. */
export function claimRulesOf(claim: unknown): ClaimServedRule[] {
  const raw = (claim as { rules?: unknown } | null | undefined)?.rules;
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (r): r is ClaimServedRule =>
      typeof r === "object" &&
      r !== null &&
      typeof (r as ClaimServedRule).id === "string" &&
      typeof (r as ClaimServedRule).version === "number" &&
      typeof (r as ClaimServedRule).text === "string",
  );
}

/** The rules block's hard limits — 15 lines and 1500 characters (RL2). */
export const RULE_BLOCK_MAX_LINES = 15;
export const RULE_BLOCK_MAX_CHARS = 1500;

/** One rule as a list line — `  - <id> v<n> — <text>` plus a change mark. */
export function ruleLine(r: ServedRule): string {
  const text = r.text.replace(/\s+/g, " ").trim();
  return `  - ${r.id} v${r.version} — ${text}${r.changed ? ` (${r.changed})` : ""}`;
}

/**
 * The `rules:` block a brief prints (RL2): one line per served rule,
 * narrower scope first. Past RULE_BLOCK_MAX_LINES lines or
 * RULE_BLOCK_MAX_CHARS characters one `N more — GET /agent/rules?item=<id>`
 * line names the full matching list — the same fold the memory block uses.
 */
export function rulesBlockLines(
  rules: ServedRule[],
  itemId: string,
  head = "rules:",
): string[] {
  // TE-0608 / RL4: a quiet rule that names a check is enforced, not
  // printed — the block counts it on one line instead.
  const hidden = (r: ServedRule) => r.quiet === true && r.check !== undefined;
  const shown = rules.filter((r) => !hidden(r));
  const enforced = rules.length - shown.length;
  if (!shown.length && !enforced) return [];
  const render = (items: ServedRule[], more: number) => [
    head,
    ...items.map(ruleLine),
    ...(enforced > 0 ? [`${enforced} more rules are enforced by checks`] : []),
    ...(more > 0 ? [`${more} more — GET /agent/rules?item=${itemId}`] : []),
  ];
  const fits = (lines: string[]) =>
    lines.length <= RULE_BLOCK_MAX_LINES &&
    lines.join("\n").length <= RULE_BLOCK_MAX_CHARS;
  for (let n = shown.length; n >= 0; n--) {
    const lines = render(shown.slice(0, n), shown.length - n);
    if (fits(lines)) return lines;
  }
  return render([], shown.length);
}

/**
 * The session dedupe stamp (RL2): a short hash of the served set —
 * `id@version` pairs in print order. The same set in the next brief of
 * the session prints `rules: unchanged (<hash>)` instead.
 */
export function rulesSetHash(rules: { hashKey: string }[]): string {
  const canon = rules.map((r) => r.hashKey).join("\n");
  return createHash("sha256").update(canon).digest("hex").slice(0, 12);
}

/** The uncapped list GET /agent/rules?item=<id> prints — same lines, no limit. */
export function rulesListLines(rules: ServedRule[], itemId: string): string[] {
  if (!rules.length) return [`no rules match ${itemId}`];
  return [
    `rules for ${itemId}:`,
    ...rules.map((r) => ruleLine({ ...r, changed: undefined })),
  ];
}

/** The memory block's hard limits — 12 lines and 1500 characters (TE-0584). */
export const MEMORY_BLOCK_MAX_LINES = 12;
export const MEMORY_BLOCK_MAX_CHARS = 1500;

/** One memory as a list line — `  - <kind>: <text> (#domain @source)`; _team carries no domain tag. */
export function memoryLine(m: SessionMemory): string {
  const text = m.text.replace(/\s+/g, " ").trim();
  const marks = [
    m.domain && m.domain !== "_team" ? `#${m.domain}` : undefined,
    m.source ? `@${m.source}` : undefined,
    m.unconfirmed ? "unconfirmed" : undefined,
  ].filter((x): x is string => Boolean(x));
  return `  - ${m.kind}: ${text}${marks.length ? ` (${marks.join(" ")})` : ""}`;
}

/** Preferences first, then facts — newest confirm date first inside each kind. */
export function sortSessionMemories(memories: SessionMemory[]): SessionMemory[] {
  const rank = (kind: string) => (kind === "preference" ? 0 : 1);
  return [...memories].sort(
    (a, b) =>
      rank(a.kind) - rank(b.kind) ||
      b.at.localeCompare(a.at) ||
      a.text.localeCompare(b.text),
  );
}

/**
 * The `memory:` block hello, start and the rules tool carry (TE-0584):
 * preferences first, then facts, newest confirm date first. Past
 * MEMORY_BLOCK_MAX_LINES lines or MEMORY_BLOCK_MAX_CHARS characters one
 * `N more — GET /agent/memory` line names the full matching list.
 */
export function memoryBlockLines(memories: SessionMemory[]): string[] {
  const sorted = sortSessionMemories(memories);
  if (!sorted.length) return [];
  const render = (items: SessionMemory[], more: number) => [
    "memory:",
    ...items.map(memoryLine),
    ...(more > 0 ? [`${more} more — GET /agent/memory`] : []),
  ];
  const fits = (lines: string[]) =>
    lines.length <= MEMORY_BLOCK_MAX_LINES &&
    lines.join("\n").length <= MEMORY_BLOCK_MAX_CHARS;
  // the largest prefix that fits — with the overflow line reserved while
  // memories remain, so the reply never passes the limits
  for (let n = sorted.length; n >= 0; n--) {
    const lines = render(sorted.slice(0, n), sorted.length - n);
    if (fits(lines)) return lines;
  }
  return render([], sorted.length);
}

/** The uncapped list GET /agent/memory prints — same lines, no limit. */
export function memoryListLines(memories: SessionMemory[]): string[] {
  const sorted = sortSessionMemories(memories);
  return sorted.length ? ["memory:", ...sorted.map(memoryLine)] : [];
}

/* --- the brief knowledge budget (TE-0788) --------------------------------- */

/** The workspace config slices the knowledge budget reads. */
export interface KnowledgeBudgetConfig {
  brief_knowledge_budget?: number;
  brief_knowledge_budget_by_tier?: Partial<
    Record<"light" | "standard" | "heavy", number>
  >;
}

/** The flat default when workspace.yaml sets nothing. */
export const KNOWLEDGE_BUDGET_DEFAULT = 4000;

/**
 * The character budget a session's tier gets: the per-tier override wins
 * over the flat `brief_knowledge_budget`; no tier or no override reads
 * the flat setting, and no setting at all reads the 4000 default.
 */
export function knowledgeBudgetChars(
  config: KnowledgeBudgetConfig,
  tier?: string,
): number {
  const flat = config.brief_knowledge_budget ?? KNOWLEDGE_BUDGET_DEFAULT;
  if (tier === undefined) return flat;
  const over =
    config.brief_knowledge_budget_by_tier?.[
      tier as "light" | "standard" | "heavy"
    ];
  return over ?? flat;
}

/** The char cost of one printed line — its length plus the newline it rides. */
export const knowledgeLineChars = (line: string): number => line.length + 1;

/**
 * One ranked knowledge candidate — every line it prints, title line
 * first. `tier` is the CONTEXT_TIER value it ranked at (scope-matched
 * lessons sit above every rank signal at -1); `date` is the newest-first
 * tiebreak inside a tier.
 */
export interface KnowledgeCandidate {
  /** stable key — unique across the knowledge kinds */
  key: string;
  tier: number;
  date: string;
  lines: string[];
}

export interface KnowledgeFillEntry<C extends KnowledgeCandidate> {
  candidate: C;
  /** "full" — every line printed; "title" — only the title line fit */
  mode: "full" | "title";
  /** how many of the candidate's lines fit — 1 up to lines.length */
  shown: number;
}

export interface KnowledgeFill<C extends KnowledgeCandidate> {
  /** the printed candidates, in fill order */
  entries: KnowledgeFillEntry<C>[];
  /** characters spent — fixedChars plus the shown candidates' lines */
  used: number;
  /** candidates not fully printed — title-cut or hidden entirely */
  left: number;
}

/**
 * Fill the knowledge budget: `fixedChars` — the rules block and the
 * item's own decisions — is spent first and never cut. Each candidate,
 * in the caller's rank order, prints its title line while it fits, then
 * its body lines while they fit; what does not fit waits for
 * `more=knowledge`.
 */
export function fillKnowledgeBudget<C extends KnowledgeCandidate>(
  budget: number,
  fixedChars: number,
  candidates: C[],
): KnowledgeFill<C> {
  let used = fixedChars;
  const entries: KnowledgeFillEntry<C>[] = [];
  let left = 0;
  for (const c of candidates) {
    if (!c.lines.length) continue;
    const titleCost = knowledgeLineChars(c.lines[0]);
    if (used + titleCost > budget) {
      left += 1;
      continue;
    }
    let cost = titleCost;
    let body = 1;
    for (let i = 1; i < c.lines.length; i++) {
      const lineCost = knowledgeLineChars(c.lines[i]);
      if (used + cost + lineCost > budget) break;
      cost += lineCost;
      body += 1;
    }
    used += cost;
    entries.push({
      candidate: c,
      mode: body === c.lines.length ? "full" : "title",
      shown: body,
    });
    if (body < c.lines.length) left += 1;
  }
  return { entries, used, left };
}

// ---- delegation policy display (TE-0801) -----------------------------------
//
// The one-line policy brief, claim and start print, and the per-App
// policy listing the App page shows. Pure formatting and matching over
// the TE-0797 PolicyWorkspace/EffectivePolicy shapes — the daemon hands
// in the item's fold and the guideline check names it collected.

/** What the agent may do alone at each autonomy level — the policy line's first clause. */
export function policyAutonomyText(level: AutonomyLevel): string {
  switch (level) {
    case "human_only":
      return "you may claim and submit; approve, accept and dispatch are human-only";
    case "approve_each":
      return "you may submit; approve and accept are human-only";
    case "auto_approve":
      return "you may submit; the daemon may approve — accept is human-only";
    case "auto_accept":
      return "you may submit; the daemon may approve and accept";
  }
}

/**
 * The one policy line every agent surface prints, e.g.
 * `policy: droneengage_mavlink — you may submit; approve and accept are
 * human-only; min tier standard; deep review; check parity (GD-0001)`.
 * `checks` names the guideline checks (K-f) landing on the item — each
 * already carries its source id.
 */
export function policyBriefLine(opts: {
  label: string;
  policy: EffectivePolicy;
  checks?: readonly string[];
}): string {
  const parts = [policyAutonomyText(opts.policy.autonomy.value)];
  if (opts.policy.min_tier) parts.push(`min tier ${opts.policy.min_tier.value}`);
  if (opts.policy.review) parts.push(`${opts.policy.review.value} review`);
  for (const c of opts.checks ?? []) parts.push(`check ${c}`);
  return `policy: ${opts.label} — ${parts.join("; ")}`;
}

export interface AppPolicyEntry {
  /** the workspace.yaml key as written — an App id/alias or `group:<name>` */
  key: string;
  policy: Policy;
}

export interface AppPolicyGroups {
  own: AppPolicyEntry[];
  groups: (AppPolicyEntry & { group: string })[];
}

const policyKeyLower = (s: string) => s.trim().toLowerCase();

/**
 * Which `app_policies` entries reach one App — `own` the keys naming the
 * App (id or alias, case-insensitive like every name in the file),
 * `groups` the `group:<name>` policies whose group lists it. The same
 * matching effectivePolicy folds; the App page lists them instead of
 * collapsing to the strictest.
 */
export function appPolicyKeys(
  appNames: readonly string[],
  ws: PolicyWorkspace,
): AppPolicyGroups {
  const mine = new Set(appNames.map(policyKeyLower).filter(Boolean));
  const hit = (key: string) => mine.has(policyKeyLower(key));
  const groupsByLower = new Map<string, { name: string; members: readonly string[] }>();
  for (const [name, members] of Object.entries(ws.app_groups ?? {})) {
    groupsByLower.set(policyKeyLower(name), { name, members });
  }
  const own: AppPolicyEntry[] = [];
  const groups: AppPolicyGroups["groups"] = [];
  for (const [key, policy] of Object.entries(ws.app_policies ?? {})) {
    const lk = policyKeyLower(key);
    if (lk.startsWith("group:")) {
      const group = groupsByLower.get(lk.slice("group:".length));
      if (group && group.members.some((m) => hit(m))) {
        groups.push({ key, group: group.name, policy });
      }
      continue;
    }
    if (hit(key)) own.push({ key, policy });
  }
  return { own, groups };
}

/** The workspace default policy — what an unreached item gets. */
export function workspaceDefaultPolicy(ws: PolicyWorkspace): { autonomy: AutonomyLevel } {
  return { autonomy: defaultAutonomy(ws.autonomy) };
}
