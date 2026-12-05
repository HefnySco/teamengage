import { touchesOverlap, type Touch } from "./overlap.js";
import { digestFieldsOf, liveBody, liveRecords } from "../files/records.js";
import { DIGEST_SECTION, DIGEST_STREAM, type DigestFields } from "../model/record.js";
import type { LessonAudience } from "../files/lessons.js";
import { agentKind, agentModel } from "../metrics/metrics.js";
import type { Pack } from "../pack/index.js";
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
  | "same path"
  | "same domain"
  | "title words"
  | "recent";

/** The tier order the task fixes — lower ranks first. */
export const CONTEXT_TIER: Record<ContextReason, number> = {
  dependency: 0,
  "same plan": 1,
  "same path": 2,
  "same domain": 3,
  "title words": 4,
  recent: 5,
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
}

export interface RankedCandidate<C extends ContextCandidate> {
  candidate: C;
  /** the top signal that placed it */
  reason: ContextReason;
  /** CONTEXT_TIER[reason] — the primary sort key */
  tier: number;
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
 * and the machines its targets declare — the two keys a scoped lesson
 * binds on. Ids compare case-insensitively.
 */
export interface ContextScope {
  apps: string[];
  machines: string[];
}

/**
 * TE-0428: does a lesson's scope name an entity the item carries — and
 * why. Returns the brief reason tag ('for app <id>' / 'for machine <id>'
 * — both when both match), undefined when the lesson does not apply.
 * A scoped lesson outranks a domain-only one by construction: the caller
 * lists the scope matches first.
 */
export function lessonScopeReason(
  item: ContextScope,
  scope: { apps?: string[]; machines?: string[] },
): string | undefined {
  const apps = new Set(item.apps.map((x) => x.toLowerCase()));
  const machines = new Set(item.machines.map((x) => x.toLowerCase()));
  const app = scope.apps?.find((a) => apps.has(a.toLowerCase()));
  const machine = scope.machines?.find((m) => machines.has(m.toLowerCase()));
  if (!app && !machine) return undefined;
  return [app && `for app ${app}`, machine && `for machine ${machine}`]
    .filter(Boolean)
    .join(", ");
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
    let reason: ContextReason;
    if (owner !== undefined && dep_ids.has(owner)) reason = "dependency";
    else if (
      owner !== undefined &&
      (plan_ids.has(owner) ||
        (candidate.parent !== undefined &&
          item.parent !== undefined &&
          candidate.parent === item.parent))
    )
      reason = "same plan";
    else if (touchesOverlap(item.touches, candidate.touches ?? []).length > 0 || pathWordHit(candidate))
      reason = "same path";
    else if ((candidate.domains ?? []).some((d) => item_domains.has(d)))
      reason = "same domain";
    else if (sharedWords(item_words, contextWords(candidate.title ?? "")) >= 2)
      reason = "title words";
    else reason = "recent";
    return { candidate, reason, tier: CONTEXT_TIER[reason] };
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
 * TE-0584 / MM2: does a lesson record's audience reach this identity? An
 * empty audience reaches everyone; each declared list must contain the
 * identity's value — role, model (id or agent_models family) or agent kind.
 */
export function memoryAudienceMatches(
  audience: LessonAudience | undefined,
  identity: MemoryIdentity,
  config?: MemoryMatchConfig,
): boolean {
  const a = audience ?? {};
  if (a.roles?.length) {
    const role = identity.role?.toLowerCase();
    if (!role || !a.roles.some((r) => r.toLowerCase() === role)) return false;
  }
  if (a.models?.length) {
    const family = identity.agent
      ? agentModel(identity.agent, config?.agent_models)?.toLowerCase()
      : undefined;
    if (!a.models.some((m) => memoryModelMatch(m, identity.model, family))) return false;
  }
  if (a.kinds?.length) {
    const kind = (
      identity.kind ??
      (identity.agent ? agentKind(identity.agent, config?.agent_kinds) : undefined)
    )?.toLowerCase();
    if (!kind || !a.kinds.some((k) => k.toLowerCase() === kind)) return false;
  }
  return true;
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
