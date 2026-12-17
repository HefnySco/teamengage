import { promises as fs, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { normalizeDomain } from "../domains/domains.js";
import {
  appendRecordFile,
  correctionsMark,
  liveBody,
  provenanceParts,
  readRecords,
  stripTrailer,
  trailerOf,
} from "./records.js";
import { NotFoundError, ValidationError } from "../model/errors.js";
import type { Record as KernelRecord, RecordBasisKind } from "../model/record.js";

/**
 * Shared lessons per domain (GL-0322). One markdown list per domain at
 * `<plansDir>/lessons/<domain>.md`; the daemon appends `- <date> <session>
 * — <text>` lines. Agents write them (lesson), `brief` reads the newest
 * few, and the human deletes single lines on the domains page. Plain
 * files — no index, no events, nothing to sync but the plans git itself.
 */

const MARK = "- ";

/** The domain-free lesson file — team memory with no domain (TE-0583). */
export const TEAM_LESSON_DOMAIN = "_team";

function fileFor(plansDir: string, domain: string): string {
  return join(plansDir, "lessons", `${normalizeDomain(domain)}.md`);
}

/** The lesson lines of one domain, oldest first. Missing file → []. */
export async function readLessons(plansDir: string, domain: string): Promise<string[]> {
  try {
    const text = await fs.readFile(fileFor(plansDir, domain), "utf8");
    return text
      .split("\n")
      .filter((l) => l.startsWith(MARK))
      .map((l) => stripTrailer(l.slice(MARK.length)).trim());
  } catch {
    return [];
  }
}

/** The typed lesson records of one domain — supersede marks resolved. */
export async function lessonRecords(plansDir: string, domain: string): Promise<KernelRecord[]> {
  try {
    return readRecords("lesson", await fs.readFile(fileFor(plansDir, domain), "utf8")).map((rec) =>
      lessonRecordMemory(rec, domain),
    );
  } catch {
    return [];
  }
}

/**
 * Every record entry of a domain with its line number (TE-0607 / RL3):
 * `n` is the 1-based `- ` line index — the same `n` updateLesson,
 * removeLesson, retireLesson and the `drop:<line>` argument take, so a
 * `#domain:n` reference resolves on it. A matched correction folds into
 * its target and keeps no `n` of its own; an unmatched one keeps its
 * own line. Retired records stay listed — `fields.retired` marks them.
 */
export async function lessonEntries(
  plansDir: string,
  domain: string,
): Promise<{ n: number; rec: KernelRecord }[]> {
  return readRecords("lesson", await storedLessons(plansDir, domain))
    .map((rec) => lessonRecordMemory(rec, domain))
    .map((rec, i) => ({ n: i + 1, rec }))
    .filter(({ rec }) => !(rec.fields.correction === true && rec.fields.supersedes_id !== undefined));
}

/**
 * The domain's live lesson records with their line number (TE-0406):
 * `n` is the 1-based `- ` line index — the same `n` updateLesson,
 * removeLesson and the `drop:<line>` argument take, so a `#domain:n`
 * reference resolves on it. A matched correction folds into its target
 * and keeps no `n` of its own; an unmatched one keeps its own line.
 * TE-0607 / RL3: a retired record is never live — it keeps its stored
 * line and its `n`, but no delivery path reads it.
 */
export async function liveLessonEntries(
  plansDir: string,
  domain: string,
): Promise<{ n: number; rec: KernelRecord }[]> {
  return (await lessonEntries(plansDir, domain)).filter(
    ({ rec }) => rec.fields.retired === undefined,
  );
}

/**
 * Synchronous twin of lessonEntries (TE-0608 / RL4): the verify badge
 * path has no await, and a rule's check list must be computable there.
 */
export function lessonEntriesSync(
  plansDir: string,
  domain: string,
): { n: number; rec: KernelRecord }[] {
  let text = "";
  try {
    text = readFileSync(fileFor(plansDir, domain), "utf8");
  } catch {
    return [];
  }
  return readRecords("lesson", text)
    .map((rec) => lessonRecordMemory(rec, domain))
    .map((rec, i) => ({ n: i + 1, rec }))
    .filter(({ rec }) => !(rec.fields.correction === true && rec.fields.supersedes_id !== undefined));
}

/** The live (non-retired) twin of lessonEntriesSync. */
export function liveLessonEntriesSync(
  plansDir: string,
  domain: string,
): { n: number; rec: KernelRecord }[] {
  return lessonEntriesSync(plansDir, domain).filter(
    ({ rec }) => rec.fields.retired === undefined,
  );
}

/**
 * The domain's live lesson records (TE-0406): correction records folded
 * into their targets — `at` is the line's confirm date.
 */
export async function liveLessonRecords(plansDir: string, domain: string): Promise<KernelRecord[]> {
  return (await liveLessonEntries(plansDir, domain)).map((e) => e.rec);
}

/** One live lesson record as a brief line: `<date> <session> — <text> (prov) (N corrections)`. */
export function liveLessonLine(rec: KernelRecord): string {
  const prov = provenanceParts(rec, true);
  return (
    stripLessonSelector(liveBody(rec)).replace(/^-\s+/, "") +
    (prov.length ? ` (${prov.join(", ")})` : "") +
    correctionsMark(rec)
  );
}

/**
 * A domain's live lesson lines for brief (TE-0388 / K4): every stored
 * record except a matched correction, each superseded lesson showing its
 * corrected value and a ` (N corrections)` mark. `<date> <session> —
 * <text>` shape, missing file → []. The line already shows the date and
 * the session; the trailer's machine and basis add a ` (on <machine>,
 * of <ref>)` suffix when they say more (TE-0387 — brief shows a record's
 * actor and basis).
 */
export async function liveLessons(plansDir: string, domain: string): Promise<string[]> {
  return (await liveLessonEntries(plansDir, domain)).map((e) => liveLessonLine(e.rec));
}

/** The raw text of a domain's lessons file — "" when missing. */
async function storedLessons(plansDir: string, domain: string): Promise<string> {
  try {
    return await fs.readFile(fileFor(plansDir, domain), "utf8");
  } catch {
    return "";
  }
}

/**
 * Append a `supersedes` correction record to a domain's lessons file
 * (TE-0388 / K4) — the line-file shape of a supersede. The file must
 * exist: an empty stream holds nothing to correct. Returns the written
 * path for the caller's commit.
 */
export async function appendLessonCorrection(
  plansDir: string,
  domain: string,
  body: string,
  rec: {
    at: string;
    actor: { session: string; machine: string };
    basis?: { kind: RecordBasisKind; ref?: string };
  },
): Promise<string> {
  const file = fileFor(plansDir, domain);
  const stored = await storedLessons(plansDir, domain);
  if (stored === "") throw new NotFoundError(`no lessons file for #${normalizeDomain(domain)}`);
  const out = appendRecordFile("lesson", stored, {
    stream: "lesson",
    at: rec.at,
    actor: rec.actor,
    basis: rec.basis,
    body,
    fields: { domain: normalizeDomain(domain) },
  });
  await fs.writeFile(file, out);
  return file;
}

/** A lesson line's provenance — the machine and the basis it was learned on. */
export interface LessonProvenance {
  machine?: string;
  basis?: { kind: RecordBasisKind; ref?: string };
}

/**
 * Append one `- <date> <session> — <text>` line; creates file + dir as
 * needed. A lesson is a record (TE-0387 / K4): the line lands through the
 * kernel append path with its actor and basis on the trailer. `memory`
 * (TE-0583) stamps the kind/audience suffix inside the lesson text.
 */
export async function appendLesson(
  plansDir: string,
  domain: string,
  session: string,
  text: string,
  now: string,
  prov: LessonProvenance = {},
  memory?: LessonMemoryInput,
): Promise<void> {
  const file = fileFor(plansDir, domain);
  await fs.mkdir(join(plansDir, "lessons"), { recursive: true });
  let head = "";
  let stored = "";
  try {
    stored = await fs.readFile(file, "utf8");
  } catch {
    head = `# lessons — #${normalizeDomain(domain)}\n\n`;
  }
  const out = appendRecordFile("lesson", stored, {
    stream: "lesson",
    at: now,
    actor: { session, machine: prov.machine ?? "unknown" },
    basis: prov.basis,
    body: memory === undefined ? text : appendLessonMemory(text, memory),
    fields: { domain: normalizeDomain(domain) },
  });
  await fs.writeFile(file, head + out);
}

/**
 * Remove lesson number `n` (1-based among the `- ` lines). Returns the
 * removed line, or null when there is no such lesson.
 */
export async function removeLesson(
  plansDir: string,
  domain: string,
  n: number,
): Promise<string | null> {
  const file = fileFor(plansDir, domain);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  let seen = 0;
  const idx = lines.findIndex((l) => l.startsWith(MARK) && ++seen === n);
  if (idx < 0) return null;
  const removed = stripTrailer(lines[idx].slice(MARK.length)).trim();
  lines.splice(idx, 1);
  await fs.writeFile(file, lines.join("\n"));
  return removed;
}

/**
 * Rewrite lesson number `n` in place with a fresh date and session — the
 * merge path (TE-0182): a repeat lesson updates the existing line's date
 * instead of appending a duplicate. Returns false when there is no such line.
 */
export async function updateLesson(
  plansDir: string,
  domain: string,
  n: number,
  session: string,
  now: string,
  prov: LessonProvenance = {},
): Promise<boolean> {
  const file = fileFor(plansDir, domain);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return false;
  }
  const lines = text.split("\n");
  let seen = 0;
  const idx = lines.findIndex((l) => l.startsWith(MARK) && ++seen === n);
  if (idx < 0) return false;
  // keep the old basis when the refresh does not name one
  const kept = trailerOf(lines[idx])?.basis;
  const prevBasis =
    kept && kept.kind !== "unknown"
      ? (kept as { kind: RecordBasisKind; ref?: string })
      : undefined;
  const body = stripTrailer(lines[idx].slice(MARK.length));
  // keep the whole lesson text — the provenance prefix strips at its own
  // first dash, never at a dash the lesson body itself holds; a retired
  // mark the line carried rides back on
  const retired = lessonRetiredOf(body);
  const lessonText = lessonBodyRest(body) + (retired !== undefined ? ` (retired: ${retired})` : "");
  lines[idx] = appendRecordFile("lesson", "", {
    stream: "lesson",
    at: now,
    actor: { session, machine: prov.machine ?? "unknown" },
    basis: prov.basis ?? prevBasis,
    body: lessonText,
    fields: { domain: normalizeDomain(domain) },
  }).trimEnd();
  await fs.writeFile(file, lines.join("\n"));
  return true;
}

/**
 * Text-only compare for lessons (TE-0182): strip the `- date session — `
 * prefix, lowercase, collapse whitespace. Two lessons whose texts
 * normalize equal are the same lesson.
 */
export function lessonKey(line: string): string {
  const body = stripLessonMemory(
    stripLessonScope(
      stripLessonRetired(
        stripTrailer(line)
          .trim()
          .replace(/^[-*]\s*/, ""),
      ),
    ),
  );
  const text = lessonBodyRest(body);
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * A lesson's scope selector (TE-0605 / RL1): the one shape every lesson,
 * preference, fact or rule record carries — repos (names or globs), paths
 * (globs matched against the paths in Touches, an optional `repo:` prefix
 * narrows to one repo), domains (extra domains beside the file the record
 * is in), apps, machines, roles, models and kinds (agent kinds). Each axis
 * is optional; an empty axis matches anything; a record matches when every
 * axis it declares matches. The selector lands inside the lesson text as a
 * ` (for kind:…; repos:[…]; …)` suffix — the file, the record trailer and
 * the pending queue carry no new shape; unscoped lessons read as before.
 */
export const LESSON_SCOPE_AXES = [
  "repos",
  "paths",
  "domains",
  "apps",
  "machines",
  "roles",
  "models",
  "kinds",
] as const;
export type LessonScopeAxis = (typeof LESSON_SCOPE_AXES)[number];

export interface LessonScope {
  /** repo names or globs — matched against the item's Touches repos */
  repos?: string[];
  /** path globs — matched against the item's Touches paths; `repo:glob` narrows to one repo */
  paths?: string[];
  /** extra domains beside the file the record is in */
  domains?: string[];
  apps?: string[];
  machines?: string[];
  roles?: string[];
  models?: string[];
  /** agent kinds, as named by workspace `agent_kinds` */
  kinds?: string[];
}

/** The record kind a selector may carry — lesson metadata, not a match axis. */
export type LessonSelectorKind = string;

/** What one parsed suffix yields — the record kind, an optional see: file, an optional check: name and quiet mark, and the scope axes. */
export interface LessonSelector {
  kind?: LessonSelectorKind;
  /** a detail file the record points at — a path in the plans repo or `repo:path` (RL2) */
  see?: string;
  /** a workspace `rule_checks` entry the record enforces (RL4) */
  check?: string;
  /** the record is enforced by its check, not printed in the rules: block (RL4) */
  quiet?: boolean;
  scope: LessonScope;
}

const SELECTOR_KEY = /^[A-Za-z]+\s*:\s*/;
// id axes take bare ids; glob axes (repos, paths) also take `*`, `?`, `/`
// and bracket classes — entries never hold whitespace, `,`, `;` or parens
const SELECTOR_ID = /^[a-zA-Z0-9_.-]+$/;
const SELECTOR_GLOB = /^[^\s,;()[\]]+$/;

/** One axis's value — `[a,b]` list or bare `a,b`; undefined when malformed. */
function selectorIdList(raw: string, glob: boolean): string[] | undefined {
  const v = raw.trim();
  const inner =
    v.startsWith("[") && v.endsWith("]") ? v.slice(1, -1) : v;
  const ids = [
    ...new Set(
      inner
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
    ),
  ];
  if (!ids.length) return undefined;
  const ok = glob ? SELECTOR_GLOB : SELECTOR_ID;
  for (const id of ids) {
    if (!ok.test(id)) return undefined;
    if (/\s/.test(id)) return undefined;
  }
  return ids;
}

/**
 * Parse the body of one ` (for …)` group — every `;` segment must be a
 * `key:value` pair whose key is `kind` or a known scope axis, or the whole
 * group is prose and stays text. `kind` takes a bare word with no space
 * after the colon (the writer's shape — "(for kind: fast)" prose stays
 * text); list axes take `[a,b]` or bare `a,b`.
 */
function selectorGroupBody(
  body: string,
): { kind?: string; see?: string; check?: string; quiet?: boolean; scope: LessonScope } | undefined {
  const scope: LessonScope = {};
  let kind: string | undefined;
  let see: string | undefined;
  let check: string | undefined;
  let quiet: boolean | undefined;
  let seen = 0;
  for (const rawSeg of body.split(";")) {
    const seg = rawSeg.trim();
    if (!SELECTOR_KEY.test(seg)) return undefined;
    const kv = /^([A-Za-z]+)\s*:\s*(.+)$/.exec(seg);
    if (!kv) return undefined;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();
    if (key === "kind") {
      // no space after the colon — "(for kind: fast)" is prose
      if (!/^kind:\S/.test(seg) || !/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value)) {
        return undefined;
      }
      kind = value.toLowerCase();
    } else if (key === "see") {
      // one detail path — no list, no spaces (TE-0606 / RL2)
      if (!SELECTOR_GLOB.test(value)) return undefined;
      see = value;
    } else if (key === "check") {
      // one rule_checks name — same compact shape as see: (TE-0608 / RL4)
      if (!SELECTOR_GLOB.test(value)) return undefined;
      check = value;
    } else if (key === "quiet") {
      // a boolean mark — anything else leaves the group prose (RL4)
      if (value !== "true" && value !== "false") return undefined;
      quiet = value === "true";
    } else if ((LESSON_SCOPE_AXES as readonly string[]).includes(key)) {
      const axis = key as LessonScopeAxis;
      const glob = axis === "repos" || axis === "paths";
      const ids = selectorIdList(value, glob);
      if (!ids) return undefined;
      const axisKey = axis as keyof LessonScope;
      const prev = scope[axisKey] as string[] | undefined;
      scope[axisKey] = [...new Set([...(prev ?? []), ...ids])] as never;
    } else {
      return undefined;
    }
    seen += 1;
  }
  return seen ? { kind, see, check, quiet, scope } : undefined;
}

/** The first ` (for …)` span that parses as a selector. */
function lessonSelectorGroupMatch(
  text: string,
): { index: number; length: number; kind?: string; see?: string; check?: string; quiet?: boolean; scope: LessonScope } | undefined {
  for (const m of text.matchAll(/\s*\(for\s+([^()]*)\)/g)) {
    const parsed = selectorGroupBody(m[1]);
    if (parsed) {
      return { index: m.index, length: m[0].length, ...parsed };
    }
  }
  return undefined;
}

/**
 * A lesson record's kind and audience (TE-0583). `kind` is `lesson`
 * (default), `preference` or `fact`; `audience` lists the roles, models
 * and agent kinds the memory is for — an empty audience reaches everyone.
 * TE-0605 / RL1: both now ride the one ` (for …)` selector — roles, models
 * and kinds are its session axes. Old lines carry the memory suffix
 * `(kind:…; roles:[…]; models:[…]; kinds:[…])` with no `for` and read with
 * the same meaning.
 */
export const LESSON_KINDS = ["lesson", "preference", "fact", "rule"] as const;
export type LessonKind = (typeof LESSON_KINDS)[number];
export const LESSON_ROLES = ["planner", "coder", "reviewer", "ops"] as const;
export type LessonRole = (typeof LESSON_ROLES)[number];

export interface LessonAudience {
  roles?: string[];
  models?: string[];
  /** agent kinds, as named by workspace `agent_kinds` */
  kinds?: string[];
}

/** What a writer may hand the memory suffix — every part optional. */
export interface LessonMemoryInput {
  kind?: string;
  audience?: LessonAudience;
}

/** A record's resolved memory fields — `kind` is never empty. */
export interface LessonMemory {
  kind: string;
  audience: LessonAudience;
}

const MEMORY_ID = /^[a-zA-Z0-9_.-]+$/;
// the writer emits `key:value` with no space around the colon — a prose
// parenthetical like "(kind: fast)" does not parse as a memory segment
const MEMORY_SEGMENT = /^(kind|roles|models|kinds):(\S.*)$/i;

function memoryIdList(raw: string): string[] | undefined {
  const v = raw.trim();
  // the writer always brackets the list — "(roles: planner)" prose stays text
  if (!v.startsWith("[") || !v.endsWith("]")) return undefined;
  const ids = [
    ...new Set(
      v
        .slice(1, -1)
        .split(",")
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  if (!ids.length || ids.some((x) => !MEMORY_ID.test(x))) return undefined;
  return ids;
}

/** A memory suffix lives at the end of the lesson text — the last ` (…)` span. */
const MEMORY_TAIL = /\s*\(([^()]*)\)\s*$/;

/** The trailing ` (…)` span that parses as a legacy memory suffix (TE-0583). */
function lessonMemoryMatch(
  text: string,
): { index: number; length: number; kind?: string; audience: LessonAudience } | undefined {
  const m = MEMORY_TAIL.exec(text);
  if (!m) return undefined;
  const audience: LessonAudience = {};
  let kind: string | undefined;
  let seen = 0;
  for (const seg of m[1].split(";")) {
    const kv = MEMORY_SEGMENT.exec(seg.trim());
    if (!kv) return undefined;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim();
    if (key === "kind") {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(value)) return undefined;
      kind = value.toLowerCase();
    } else {
      const ids = memoryIdList(value);
      if (!ids) return undefined;
      audience[key as "roles" | "models" | "kinds"] = ids;
    }
    seen += 1;
  }
  if (!seen) return undefined;
  return { index: m.index, length: m[0].length, kind, audience };
}

/**
 * The one selector a lesson text carries (TE-0605 / RL1): the ` (for …)`
 * group plus the legacy memory tail, merged — ids union per axis. The
 * tail only parses at the end of the text, the group anywhere. Undefined
 * when the text carries neither form.
 */
export function lessonSelectorOf(
  text: string,
): { kind?: string; see?: string; check?: string; quiet?: boolean; scope: LessonScope; spans: { index: number; length: number }[] } | undefined {
  const group = lessonSelectorGroupMatch(text);
  const tail = lessonMemoryMatch(text);
  // the tail can never be the group's own span — its content starts "for "
  const spans = [group, tail]
    .filter((x): x is NonNullable<typeof x> => x !== undefined)
    .map(({ index, length }) => ({ index, length }));
  if (!spans.length) return undefined;
  const scope: LessonScope = {};
  const merge = (src: LessonScope | undefined) => {
    if (!src) return;
    for (const axis of LESSON_SCOPE_AXES) {
      const ids = src[axis];
      if (!ids?.length) continue;
      const cur = (scope[axis] ??= []);
      for (const id of ids) if (!cur.includes(id)) cur.push(id);
    }
  };
  // the legacy tail reads first so the `for` group wins a shared axis
  if (tail) {
    merge({
      roles: tail.audience.roles,
      models: tail.audience.models,
      kinds: tail.audience.kinds,
    });
  }
  merge(group?.scope);
  const kind = group?.kind ?? tail?.kind;
  const see = group?.see;
  const check = group?.check;
  const quiet = group?.quiet;
  return { kind, see, check, quiet, scope, spans };
}

/** The selector a lesson text carries — kind, see and scope, no spans. */
export function parseLessonSelector(text: string): LessonSelector | undefined {
  const sel = lessonSelectorOf(text);
  if (!sel) return undefined;
  return {
    kind: sel.kind,
    ...(sel.see !== undefined ? { see: sel.see } : {}),
    ...(sel.check !== undefined ? { check: sel.check } : {}),
    ...(sel.quiet !== undefined ? { quiet: sel.quiet } : {}),
    scope: sel.scope,
  };
}

/** The scope axes a lesson text carries — undefined when it declares none. */
export function parseLessonScope(text: string): LessonScope | undefined {
  const scope = parseLessonSelector(text)?.scope;
  return scope && LESSON_SCOPE_AXES.some((a) => scope[a]?.length) ? scope : undefined;
}

/** The text without its selector suffix(es) — unchanged when it carries none. */
export function stripLessonSelector(text: string): string {
  const sel = lessonSelectorOf(text);
  if (!sel) return text;
  let out = text;
  for (const { index, length } of [...sel.spans].sort((a, b) => b.index - a.index)) {
    out = (out.slice(0, index) + out.slice(index + length)).trimEnd();
  }
  return out;
}

/**
 * The memory metadata a lesson text carries — undefined when it has no
 * kind and no audience axes. Reads both the legacy `(kind:…; roles:[…])`
 * tail and the ` (for …)` selector (TE-0605).
 */
export function parseLessonMemory(text: string): LessonMemoryInput | undefined {
  const sel = lessonSelectorOf(text);
  if (!sel) return undefined;
  const audience: LessonAudience = {};
  for (const key of ["roles", "models", "kinds"] as const) {
    const ids = sel.scope[key];
    if (ids?.length) audience[key] = ids;
  }
  if (sel.kind === undefined && !audience.roles?.length && !audience.models?.length && !audience.kinds?.length) {
    return undefined;
  }
  return { kind: sel.kind, ...(audience.roles || audience.models || audience.kinds ? { audience } : {}) };
}

/** The text without its ` (for …)` selector group — the legacy tail stays. */
export function stripLessonScope(text: string): string {
  const group = lessonSelectorGroupMatch(text);
  if (!group) return text;
  return (text.slice(0, group.index) + text.slice(group.index + group.length)).trimEnd();
}

/** The text without its memory suffix — unchanged when it carries none. */
export function stripLessonMemory(text: string): string {
  const sel = lessonSelectorOf(text);
  if (!sel) return text;
  // the legacy tail only — a ` (for …)` group is the scope's business
  const tail = lessonMemoryMatch(text);
  if (!tail) return text;
  return (text.slice(0, tail.index) + text.slice(tail.index + tail.length)).trimEnd();
}

/**
 * The canonical selector suffix — ` (for kind:…; repos:[…]; paths:[…];
 * domains:[…]; apps:[…]; machines:[…]; roles:[…]; models:[…]; kinds:[…])`,
 * empty axes omitted, "" when nothing is declared. One writer for every
 * record kind (TE-0605 / RL1).
 */
export function lessonSelectorSuffix(sel: LessonSelector | undefined): string {
  const parts: string[] = [];
  const kind = sel?.kind?.trim().toLowerCase();
  if (kind && kind !== "lesson") parts.push(`kind:${kind}`);
  const see = sel?.see?.trim();
  if (see) parts.push(`see:${see}`);
  const check = sel?.check?.trim();
  if (check) parts.push(`check:${check}`);
  if (sel?.quiet === true) parts.push("quiet:true");
  for (const axis of LESSON_SCOPE_AXES) {
    const ids = sel?.scope[axis];
    if (ids?.length) parts.push(`${axis}:[${ids.join(",")}]`);
  }
  return parts.length ? ` (for ${parts.join("; ")})` : "";
}

/** ` (for apps:[…]; machines:[…])` — "" on an empty scope. */
export function lessonScopeSuffix(scope: LessonScope | undefined): string {
  return lessonSelectorSuffix({ scope: scope ?? {} });
}

/** The lesson text with its selector applied — declared axes replace, the rest keep. */
export function appendLessonSelector(text: string, sel: LessonSelector | undefined): string {
  const cur = lessonSelectorOf(text);
  const scope: LessonScope = { ...(cur?.scope ?? {}) };
  if (sel?.scope) {
    for (const axis of LESSON_SCOPE_AXES) {
      if (!(axis in sel.scope)) continue;
      const ids = sel.scope[axis];
      if (ids?.length) scope[axis] = [...ids];
      else delete scope[axis];
    }
  }
  const kind = sel?.kind ?? cur?.kind;
  const see = sel?.see ?? cur?.see;
  const check = sel?.check ?? cur?.check;
  const quiet = sel?.quiet !== undefined ? sel.quiet : cur?.quiet;
  return stripLessonSelector(text) + lessonSelectorSuffix({ kind, see, check, quiet, scope });
}

/** The lesson text with its scope suffix applied — a suffix already there is replaced per axis. */
export function appendLessonScope(text: string, scope: LessonScope | undefined): string {
  return appendLessonSelector(text, { scope: scope ?? {} });
}

/** ` (for kind:…; roles:[…]; models:[…]; kinds:[…])` — "" for a default lesson. */
export function lessonMemorySuffix(memory: LessonMemoryInput | undefined): string {
  const scope: LessonScope = {};
  for (const key of ["roles", "models", "kinds"] as const) {
    const ids = memory?.audience?.[key];
    if (ids?.length) scope[key] = [...ids];
  }
  const kind = memory?.kind?.trim().toLowerCase();
  return lessonSelectorSuffix({ kind: kind === "lesson" ? undefined : kind, scope });
}

/** The lesson text with its memory suffix applied — the audience axes replace, other axes keep. */
export function appendLessonMemory(text: string, memory: LessonMemoryInput | undefined): string {
  const cur = lessonSelectorOf(text);
  const scope: LessonScope = { ...(cur?.scope ?? {}) };
  if (memory !== undefined) {
    // the audience is replaced as a group — an absent axis clears, like the old suffix
    for (const key of ["roles", "models", "kinds"] as const) {
      const ids = memory.audience?.[key];
      if (ids?.length) scope[key] = [...ids];
      else delete scope[key];
    }
  }
  const kind = memory?.kind?.trim().toLowerCase();
  const see = cur?.see;
  const check = cur?.check;
  const quiet = cur?.quiet;
  return (
    stripLessonSelector(text) +
    lessonSelectorSuffix({ kind: kind === "lesson" ? undefined : kind, see, check, quiet, scope })
  );
}

/** The record's kind/audience fields — defaults fill what the line does not store. */
export function lessonMemoryOf(text: string): LessonMemory {
  const stored = parseLessonMemory(text);
  const audience: LessonAudience = {};
  for (const key of ["roles", "models", "kinds"] as const) {
    const ids = stored?.audience?.[key];
    if (ids?.length) audience[key] = ids;
  }
  return { kind: stored?.kind ?? "lesson", audience };
}

/** Stamp a lesson record's domain, kind/audience, see, scope and retired mark onto its fields (TE-0583 / TE-0605 / TE-0606 / TE-0607). */
function lessonRecordMemory(rec: KernelRecord, domain: string): KernelRecord {
  const body = liveBody(rec);
  const memory = lessonMemoryOf(body);
  const selector = parseLessonSelector(body);
  const scope = selector?.scope;
  const hasScope = scope !== undefined && LESSON_SCOPE_AXES.some((a) => scope[a]?.length);
  // the retired mark rides the stored line — a superseded record's live
  // body comes from its correction, so read the mark off rec.body itself
  const retired = lessonRetiredOf(rec.body);
  return {
    ...rec,
    fields: {
      ...rec.fields,
      domain: normalizeDomain(domain),
      kind: memory.kind,
      audience: memory.audience,
      ...(selector?.see !== undefined ? { see: selector.see } : {}),
      ...(selector?.check !== undefined ? { check: selector.check } : {}),
      ...(selector?.quiet !== undefined ? { quiet: selector.quiet } : {}),
      ...(hasScope ? { scope } : {}),
      ...(retired !== undefined ? { retired } : {}),
    },
  };
}

/**
 * Every live lesson bound to an app or a machine, across all domain files
 * (TE-0428) — brief selects the ones the item's Touches/targets name.
 */
export async function scopedLessonEntries(
  plansDir: string,
): Promise<{ domain: string; n: number; rec: KernelRecord; scope: LessonScope }[]> {
  const out: { domain: string; n: number; rec: KernelRecord; scope: LessonScope }[] = [];
  let files: string[] = [];
  try {
    files = await fs.readdir(join(plansDir, "lessons"));
  } catch {
    return out;
  }
  for (const f of files.filter((x) => x.endsWith(".md"))) {
    const domain = f.slice(0, -3);
    for (const { n, rec } of await liveLessonEntries(plansDir, domain)) {
      // TE-0606 / RL2: a rule is delivered in the brief's rules: block,
      // never as a domain lesson
      if (rec.fields.kind === RULE_KIND) continue;
      const scope = parseLessonScope(liveBody(rec));
      if (scope) out.push({ domain, n, rec, scope });
    }
  }
  return out;
}

/* --- retire and selector input (TE-0607 / RL3) ------------------------------ */

/**
 * The retired mark (RL3): a record the human retired keeps its stored
 * line — the mark and the reason ride the text as a trailing
 * ` (retired: <reason>)` group after the selector suffix. It is never
 * delivered; GET /agent/rule/<id> still prints the record with the mark.
 */
const RETIRED_TAIL = /\s*\(retired:\s*(.+)\)\s*$/;

/** The retire reason a lesson text carries — undefined when it is live. */
export function lessonRetiredOf(text: string): string | undefined {
  const m = RETIRED_TAIL.exec(stripTrailer(text).trimEnd());
  return m ? m[1].trim() : undefined;
}

/** The text without its retired mark — unchanged when it carries none. */
export function stripLessonRetired(text: string): string {
  return text.replace(RETIRED_TAIL, "").trimEnd();
}

/**
 * Retire lesson record `n` (1-based `- ` line index, the `#domain:n`
 * ref's n): the line stays in the file with ` (retired: <reason>)`
 * appended after its selector suffix, ahead of the provenance trailer.
 * Returns the record's id form `#domain:n`, or null when there is no
 * such line. Retiring twice keeps the first mark — the stored bytes
 * already carry it.
 */
export async function retireLesson(
  plansDir: string,
  domain: string,
  n: number,
  reason: string,
): Promise<string | null> {
  const file = fileFor(plansDir, domain);
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
  const lines = text.split("\n");
  let seen = 0;
  const idx = lines.findIndex((l) => l.startsWith(MARK) && ++seen === n);
  if (idx < 0) return null;
  const why = reason.trim().replace(/[\r\n]+/g, " ");
  if (lessonRetiredOf(lines[idx]) !== undefined) return `#${normalizeDomain(domain)}:${n}`;
  // the mark lands at the end of the body — ahead of the te:rec trailer
  const mark = ` (retired: ${why})`;
  const m = /(\s*<!--\s*te:rec\s+.*?-->\s*)$/.exec(lines[idx]);
  lines[idx] = m
    ? `${lines[idx].slice(0, m.index).trimEnd()}${mark} ${m[1].trim()}`
    : `${lines[idx].trimEnd()}${mark}`;
  await fs.writeFile(file, lines.join("\n"));
  return `#${normalizeDomain(domain)}:${n}`;
}

/**
 * A remember call's selector input (RL3): the {kind, see, scope} a
 * POST /agent/remember body carries, checked against the one selector
 * grammar — unknown axes, bad ids and a malformed see: path refuse
 * with VALIDATION instead of landing a record that reads back wrong.
 */
export function lessonSelectorInput(raw: {
  kind?: unknown;
  see?: unknown;
  scope?: unknown;
}): LessonSelector | undefined {
  let kind: string | undefined;
  if (raw.kind !== undefined) {
    const k = String(raw.kind).trim().toLowerCase();
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(k)) {
      throw new ValidationError(`remember kind '${raw.kind}' is not a record kind`);
    }
    kind = k;
  }
  let see: string | undefined;
  if (raw.see !== undefined) {
    const s = String(raw.see).trim();
    if (!SELECTOR_GLOB.test(s)) {
      throw new ValidationError(`remember see '${raw.see}' is not a detail path`);
    }
    see = s;
  }
  const scope: LessonScope = {};
  if (raw.scope !== undefined) {
    if (typeof raw.scope !== "object" || raw.scope === null || Array.isArray(raw.scope)) {
      throw new ValidationError("remember scope must be an object of axis → ids");
    }
    for (const [axis, value] of Object.entries(raw.scope as Record<string, unknown>)) {
      if (!(LESSON_SCOPE_AXES as readonly string[]).includes(axis)) {
        throw new ValidationError(`remember scope: unknown axis '${axis}'`);
      }
      const ids = (Array.isArray(value) ? value : [value])
        .map((x) => String(x).trim())
        .filter(Boolean);
      const glob = axis === "repos" || axis === "paths";
      const ok = glob ? SELECTOR_GLOB : SELECTOR_ID;
      for (const id of ids) {
        if (!ok.test(id) || /\s/.test(id)) {
          throw new ValidationError(`remember scope.${axis}: bad id '${id}'`);
        }
      }
      if (ids.length) {
        (scope as Record<string, string[]>)[axis] = [...new Set(ids)];
      }
    }
  }
  if (kind === undefined && see === undefined && !LESSON_SCOPE_AXES.some((a) => scope[a]?.length)) {
    return undefined;
  }
  return { ...(kind !== undefined ? { kind } : {}), ...(see !== undefined ? { see } : {}), scope };
}

/* --- rules (TE-0606 / RL2) -------------------------------------------------- */

/** The record kind a rule carries — `kind:rule` inside the ` (for …)` selector. */
export const RULE_KIND = "rule";

/** A rule's version — 1 plus its supersede chain length (a correction bumps it). */
export function lessonRecordVersion(rec: KernelRecord): number {
  const n = rec.fields.corrections;
  return (typeof n === "number" && n > 0 ? n : 0) + 1;
}

/** One live rule record with its `#domain:n` ref parts. */
export interface RuleEntry {
  domain: string;
  n: number;
  rec: KernelRecord;
}

/**
 * Every live rule record across the domain files (the domain-free
 * `_team.md` included) — a record whose kind is `rule`. Pending
 * candidates never appear: only an approved, stored line is a rule.
 */
export async function ruleEntries(plansDir: string): Promise<RuleEntry[]> {
  const out: RuleEntry[] = [];
  let files: string[] = [];
  try {
    files = await fs.readdir(join(plansDir, "lessons"));
  } catch {
    return out;
  }
  for (const f of files.filter((x) => x.endsWith(".md"))) {
    const domain = f.slice(0, -3);
    for (const { n, rec } of await liveLessonEntries(plansDir, domain)) {
      if (rec.fields.kind !== RULE_KIND) continue;
      out.push({ domain, n, rec });
    }
  }
  return out;
}

/**
 * Synchronous twin of ruleEntries (TE-0608 / RL4) — same rows, same
 * order, for callers that cannot await (the verify badge path).
 */
export function ruleEntriesSync(plansDir: string): RuleEntry[] {
  const out: RuleEntry[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(join(plansDir, "lessons"));
  } catch {
    return out;
  }
  for (const f of files.filter((x) => x.endsWith(".md"))) {
    const domain = f.slice(0, -3);
    for (const { n, rec } of liveLessonEntriesSync(plansDir, domain)) {
      if (rec.fields.kind !== RULE_KIND) continue;
      out.push({ domain, n, rec });
    }
  }
  return out;
}

/** The `#domain:n` parts a rule ref carries — `#team:3`, `team:3` both parse. */
export function parseRuleRef(ref: string): { domain: string; n: number } | undefined {
  const m = /^#?([A-Za-z0-9_-]+):(\d+)$/.exec(ref.trim());
  return m ? { domain: m[1], n: Number(m[2]) } : undefined;
}

/** The bare lesson text of a stored line (or live body): prefix, selector suffix and retired mark off. */
export function lessonTextOf(line: string): string {
  const body = stripLessonSelector(
    stripLessonRetired(
      stripTrailer(line)
        .trim()
        .replace(/^[-*]\s*/, ""),
    ),
  );
  return lessonBodyRest(body).trim();
}

/**
 * A stored record body's payload — the text after the `- <date> <session>
 * — ` prefix, trailer off (RL3). A supersede quotes this span: it is what
 * the correction's `of` names and what its `correct` replaces.
 */
export function lessonBodyRest(body: string): string {
  const b = stripLessonRetired(
    stripTrailer(body).trim().replace(/^-\s+/, ""),
  );
  const m = /^(\d{4}-\d{2}-\d{2}|unknown)\s+\S+\s+—\s+/.exec(b);
  return m ? b.slice(m[0].length) : b;
}

/**
 * The compare key a remember duplicate check uses (RL3): selector suffix,
 * retired mark and trailer off, then lowercase with whitespace collapsed.
 * Unlike lessonKey it never drops a ` — ` clause — a proposal's own text
 * may hold one.
 */
export function memoryTextKey(text: string): string {
  return stripLessonSelector(stripLessonRetired(stripTrailer(text)))
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/**
 * The word set a lesson text normalizes to (TE-0774): memoryTextKey's
 * compare key — selector, retired mark and trailer off, lowercased,
 * whitespace collapsed — split on non-alphanumerics. Callers pass the
 * bare lesson text (lessonTextOf / a proposal body), so punctuation
 * never reaches the set.
 */
export function lessonWordSet(text: string): Set<string> {
  return new Set(memoryTextKey(text).split(/[^a-z0-9]+/).filter(Boolean));
}

/**
 * Word-set (Jaccard) similarity of two lesson texts (TE-0774):
 * |A∩B| / |A∪B| over their normalized word sets, 0..1. Two texts that
 * normalize to no words read as equal — the exact-match path owns them.
 */
export function lessonSimilarity(a: string, b: string): number {
  const wa = lessonWordSet(a);
  const wb = lessonWordSet(b);
  if (wa.size === 0 || wb.size === 0) return wa.size === wb.size ? 1 : 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  return shared / (wa.size + wb.size - shared);
}

/**
 * A repeated lesson's sighting record (TE-0430): the accepted line is the
 * first sighting — every later candidate that duplicates it merges into
 * the line instead of queuing (TE-0186) and counts one more here. At
 * `lesson_promote_after` sightings the inbox suggests a guideline draft;
 * `promoted` and `dismissed` keep a settled lesson off that list for good.
 */
export interface LessonSighting {
  domain: string;
  /** duplicates absorbed into the line — its sightings total is repeats + 1 */
  repeats: number;
  /** item refs the repeats were learned on — the guideline's derived_from sources */
  sources: string[];
  /** sessions whose repeats merged in (TE-0774) — absent on older records */
  sessions?: string[];
  at: string;
  /** the guideline slug the promote flow wrote — the lesson never suggests twice */
  promoted?: string;
  /** the human declined the suggestion — it never comes back */
  dismissed?: boolean;
}

const SIGHTINGS_FILE = ".sightings.json";

/** The sightings key — the domain scopes the normalized text (the stored body, scope off). */
function sightingKey(domain: string, text: string): string {
  return `${normalizeDomain(domain)}\n${lessonKey(text)}`;
}

/** The sightings map, key → record. Missing file → empty map. */
export async function readLessonSightings(plansDir: string): Promise<Map<string, LessonSighting>> {
  const out = new Map<string, LessonSighting>();
  try {
    const raw = JSON.parse(await fs.readFile(join(plansDir, "lessons", SIGHTINGS_FILE), "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          out.set(k, v as LessonSighting);
        }
      }
    }
  } catch {
    /* no file or unreadable — an empty map reads the same */
  }
  return out;
}

async function writeLessonSightings(
  plansDir: string,
  map: Map<string, LessonSighting>,
): Promise<void> {
  await fs.mkdir(join(plansDir, "lessons"), { recursive: true });
  await fs.writeFile(
    join(plansDir, "lessons", SIGHTINGS_FILE),
    `${JSON.stringify(Object.fromEntries(map), null, 1)}\n`,
  );
}

/** The sighting record a lesson line's stored body keys, or undefined. */
export async function lessonSighting(
  plansDir: string,
  domain: string,
  text: string,
): Promise<LessonSighting | undefined> {
  return (await readLessonSightings(plansDir)).get(sightingKey(domain, text));
}

/**
 * One more sighting of an accepted lesson (TE-0430): the harvest merge
 * path calls this — the line refreshes as before and the repeat adds to
 * the count the promote suggestion reads. `source` is the item the repeat
 * was learned on. Returns the updated entry.
 */
export async function noteLessonSighting(
  plansDir: string,
  domain: string,
  text: string,
  source: string | undefined,
  at: string,
  session?: string,
): Promise<LessonSighting> {
  const map = await readLessonSightings(plansDir);
  const key = sightingKey(domain, text);
  const cur =
    map.get(key) ?? { domain: normalizeDomain(domain), repeats: 0, sources: [], at };
  cur.repeats += 1;
  cur.at = at;
  const src = source?.trim().toUpperCase();
  if (src && !cur.sources.includes(src)) cur.sources.push(src);
  const sess = session?.trim();
  if (sess && !(cur.sessions ??= []).includes(sess)) cur.sessions.push(sess);
  map.set(key, cur);
  await writeLessonSightings(plansDir, map);
  return cur;
}

/**
 * The promote flow's mark on a sighting (TE-0430): `promoted` carries the
 * written guideline's slug, `dismissed` the human's no — either keeps the
 * lesson off the suggestion list for good.
 */
export async function settleLessonSighting(
  plansDir: string,
  domain: string,
  text: string,
  mark: { promoted?: string; dismissed?: boolean },
): Promise<LessonSighting | undefined> {
  const map = await readLessonSightings(plansDir);
  const cur = map.get(sightingKey(domain, text));
  if (!cur) return undefined;
  if (mark.promoted !== undefined) cur.promoted = mark.promoted;
  if (mark.dismissed !== undefined) cur.dismissed = mark.dismissed;
  await writeLessonSightings(plansDir, map);
  return cur;
}

/** A pending agent lesson waiting for the human's OK (TE-0182). */
export interface PendingLesson {
  n: number;
  domain: string;
  /** the bare text — a remember proposal's selector rides the fields below */
  text: string;
  by: string;
  at: string;
  /** the item the lesson was learned on — the inbox row links to it */
  source?: string;
  /** open = waits on the human's OK (the stored spelling was renamed in
   *  TE-0390 — a pack status shares the old one); expired = the sweep
   *  retired it for want of a repeat (TE-0775) — it stays in the store,
   *  revivable through te memory revive */
  state: "open" | "approved" | "rejected" | "expired";
  /** TE-0607 / RL3: the record kind a remember proposal carries — lesson,
   *  preference, fact or rule; absent on lesson-tool candidates */
  kind?: string;
  /** the optional see: detail path a remember proposal carries */
  see?: string;
  /** the scope axes a remember proposal carries */
  scope?: LessonScope;
  /** the `#domain:n` record a remember proposal updates on approve */
  supersedes?: string;
  /** TE-0774: near-duplicate proposals folded into this one — the repeat count */
  repeats?: number;
  /** sessions whose near-duplicate merged in */
  sessions?: string[];
  /** item refs the merged near-duplicates were learned on (the proposal's own stays in `source`) */
  sources?: string[];
  /** TE-0775: when the sweep expired the proposal — set with expire_reason */
  expired_at?: string;
  /** TE-0775: why the sweep expired it — shown by te memory list --all */
  expire_reason?: string;
  /** TE-0588 / MM6: the review date an imported project memory carries */
  review_by?: string;
}

const PENDING_FILE = ".pending.json";

async function readAllPending(plansDir: string): Promise<PendingLesson[]> {
  try {
    const list = JSON.parse(await fs.readFile(join(plansDir, "lessons", PENDING_FILE), "utf8"));
    if (!Array.isArray(list)) return [];
    // legacy spelling upgrade: anything unsettled reads as open
    return (list as PendingLesson[]).map((p) => ({
      ...p,
      state:
        p.state === "approved" || p.state === "rejected" || p.state === "expired"
          ? p.state
          : "open",
    }));
  } catch {
    return [];
  }
}

async function writeAllPending(plansDir: string, list: PendingLesson[]): Promise<void> {
  await fs.mkdir(join(plansDir, "lessons"), { recursive: true });
  await fs.writeFile(join(plansDir, "lessons", PENDING_FILE), `${JSON.stringify(list, null, 1)}\n`);
}

/** Pending lesson candidates, newest first — the inbox view. */
export async function pendingLessons(plansDir: string): Promise<PendingLesson[]> {
  return (await readAllPending(plansDir)).filter((p) => p.state === "open");
}

/** Add a candidate; returns its n (1-based across all recorded entries). */
export async function recordPendingLesson(
  plansDir: string,
  p: Omit<PendingLesson, "n" | "state">,
): Promise<number> {
  const all = await readAllPending(plansDir);
  const n = all.length ? Math.max(...all.map((x) => x.n)) + 1 : 1;
  all.push({ ...p, n, state: "open" });
  await writeAllPending(plansDir, all);
  return n;
}

/** Mark candidate `n` approved or rejected. Returns it, or null when unsettled/missing. */
export async function settlePendingLesson(
  plansDir: string,
  n: number,
  state: "approved" | "rejected",
): Promise<PendingLesson | null> {
  const all = await readAllPending(plansDir);
  const p = all.find((x) => x.n === n);
  if (!p || p.state !== "open") return null;
  p.state = state;
  await writeAllPending(plansDir, all);
  return p;
}

/** One pending candidate by n, or undefined. */
export async function pendingLesson(plansDir: string, n: number): Promise<PendingLesson | undefined> {
  return (await readAllPending(plansDir)).find((x) => x.n === n && x.state === "open");
}

/** Rewrite an open candidate's text in place (TE-0607 / RL3 `memory edit`). */
export async function updatePendingLessonText(
  plansDir: string,
  n: number,
  text: string,
): Promise<PendingLesson | undefined> {
  const all = await readAllPending(plansDir);
  const p = all.find((x) => x.n === n && x.state === "open");
  if (!p) return undefined;
  p.text = text;
  await writeAllPending(plansDir, all);
  return p;
}

/**
 * TE-0404: the candidate lifecycle in counts — every recorded entry
 * (harvested), the ones the human accepted, the ones dropped. For metrics.
 */
export async function lessonCandidateCounts(
  plansDir: string,
): Promise<{ harvested: number; accepted: number; dropped: number }> {
  const all = await readAllPending(plansDir);
  return {
    harvested: all.length,
    accepted: all.filter((p) => p.state === "approved").length,
    dropped: all.filter((p) => p.state === "rejected").length,
  };
}

/** Refresh one pending candidate's `at` in place (TE-0186). */
export async function touchPendingLesson(plansDir: string, n: number, at: string): Promise<void> {
  const all = await readAllPending(plansDir);
  const p = all.find((x) => x.n === n && x.state === "open");
  if (!p) return;
  p.at = at;
  await writeAllPending(plansDir, all);
}

/**
 * TE-0774: a near-duplicate proposal folds into an open candidate — the
 * repeat count rises, the proposing session and the source item join the
 * record, and `at` refreshes like an exact repeat does. Returns the
 * updated candidate, or undefined when `n` is not open.
 */
export async function mergePendingLessonRepeat(
  plansDir: string,
  n: number,
  by: { session?: string; source?: string },
  at: string,
): Promise<PendingLesson | undefined> {
  const all = await readAllPending(plansDir);
  const p = all.find((x) => x.n === n && x.state === "open");
  if (!p) return undefined;
  p.repeats = (p.repeats ?? 0) + 1;
  p.at = at;
  const sess = by.session?.trim();
  if (sess && !(p.sessions ??= []).includes(sess)) p.sessions.push(sess);
  const src = by.source?.trim().toUpperCase();
  if (src && src !== p.source?.toUpperCase() && !(p.sources ??= []).includes(src)) {
    p.sources.push(src);
  }
  await writeAllPending(plansDir, all);
  return p;
}

/** Every recorded candidate in file order — open, settled and expired (TE-0775 `memory list --all`). */
export async function allPendingLessons(plansDir: string): Promise<PendingLesson[]> {
  return readAllPending(plansDir);
}

/**
 * TE-0775: the sweep marks an open candidate expired — it keeps its
 * stored entry with the reason and the time, leaves every open-only
 * view, and revives through revivePendingLesson. Returns it, or null
 * when `n` is missing or not open.
 */
export async function expirePendingLesson(
  plansDir: string,
  n: number,
  reason: string,
  at: string,
): Promise<PendingLesson | null> {
  const all = await readAllPending(plansDir);
  const p = all.find((x) => x.n === n);
  if (!p || p.state !== "open") return null;
  p.state = "expired";
  p.expired_at = at;
  p.expire_reason = reason;
  await writeAllPending(plansDir, all);
  return p;
}

/**
 * TE-0775: the human revives an expired candidate — it reads open again
 * and its expiry clock restarts (`at` moves to `at`'s argument). `ref`
 * is the bare candidate number or `#domain:n` / `domain:n`. Throws
 * NotFoundError when nothing matches, ValidationError when the match
 * is not expired.
 */
export async function revivePendingLesson(
  plansDir: string,
  ref: string,
  at: string,
): Promise<PendingLesson> {
  const all = await readAllPending(plansDir);
  const r = ref.trim();
  const m = /^(?:#?([A-Za-z0-9_-]+)\s*[:#]\s*)?(\d+)$/.exec(r);
  const n = m ? Number(m[2]) : NaN;
  const domain = m?.[1] !== undefined ? normalizeDomain(m[1]) : undefined;
  const p = Number.isInteger(n)
    ? all.find((x) => x.n === n && (domain === undefined || normalizeDomain(x.domain) === domain))
    : undefined;
  if (!p) throw new NotFoundError(`no pending lesson '${ref}'`);
  if (p.state !== "expired") {
    throw new ValidationError(`pending lesson #${p.n} is ${p.state} — only an expired one revives`);
  }
  p.state = "open";
  p.at = at;
  delete p.expired_at;
  delete p.expire_reason;
  await writeAllPending(plansDir, all);
  return p;
}
