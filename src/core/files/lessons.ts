import { promises as fs } from "node:fs";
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
import { NotFoundError } from "../model/errors.js";
import type { Record as KernelRecord, RecordBasisKind } from "../model/record.js";

/**
 * Shared lessons per domain (GL-0322). One markdown list per domain at
 * `<plansDir>/lessons/<domain>.md`; the daemon appends `- <date> <session>
 * — <text>` lines. Agents write them (lesson), `brief` reads the newest
 * few, and the human deletes single lines on the domains page. Plain
 * files — no index, no events, nothing to sync but the plans git itself.
 */

const MARK = "- ";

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
    return readRecords("lesson", await fs.readFile(fileFor(plansDir, domain), "utf8"));
  } catch {
    return [];
  }
}

/**
 * The domain's live lesson records with their line number (TE-0406):
 * `n` is the 1-based `- ` line index — the same `n` updateLesson,
 * removeLesson and the `drop:<line>` argument take, so a `#domain:n`
 * reference resolves on it. A matched correction folds into its target
 * and keeps no `n` of its own; an unmatched one keeps its own line.
 */
export async function liveLessonEntries(
  plansDir: string,
  domain: string,
): Promise<{ n: number; rec: KernelRecord }[]> {
  return readRecords("lesson", await storedLessons(plansDir, domain))
    .map((rec, i) => ({ n: i + 1, rec }))
    .filter(({ rec }) => !(rec.fields.correction === true && rec.fields.supersedes_id !== undefined));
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
    liveBody(rec).replace(/^-\s+/, "") +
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
 * kernel append path with its actor and basis on the trailer.
 */
export async function appendLesson(
  plansDir: string,
  domain: string,
  session: string,
  text: string,
  now: string,
  prov: LessonProvenance = {},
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
    body: text,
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
  // keep the lesson text after the last " — " (the date + session prefix)
  const lessonText = body.includes(" — ") ? body.slice(body.lastIndexOf(" — ") + 3) : body;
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
  const body = stripLessonScope(stripTrailer(line).trim().replace(/^[-*]\s*/, ""));
  const text = body.includes(" — ") ? body.slice(body.lastIndexOf(" — ") + 3) : body;
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * A lesson's optional scope (TE-0428): app ids and machine ids the lesson
 * is bound to. The scope lands inside the lesson text as a
 * ` (for apps:a,b; machines:m)` suffix — the file, the record trailer and
 * the pending queue carry no new shape; unscoped lessons read as before.
 */
export interface LessonScope {
  apps?: string[];
  machines?: string[];
}

/**
 * Parse a text's ` (for apps:…; machines:…)` scope — the first ` (for …)`
 * group whose every `;` segment is a `kind:csv` list of bare ids. A
 * ` (for …)` that is plain prose (a lesson literally saying "for example")
 * does not qualify and stays text.
 */
export function parseLessonScope(text: string): LessonScope | undefined {
  return lessonScopeMatch(text)?.scope;
}

/** The first ` (for …)` span that parses as a scope. */
function lessonScopeMatch(
  text: string,
): { index: number; length: number; scope: LessonScope } | undefined {
  for (const m of text.matchAll(/\s*\(for\s+([^()]*)\)/g)) {
    const scope: LessonScope = {};
    let ok = true;
    for (const seg of m[1].split(";")) {
      const kv = /^(apps|machines)\s*:\s*(.+)$/i.exec(seg.trim());
      const ids = kv?.[2]
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      if (!kv || !ids?.length || ids.some((x) => !/^[a-zA-Z0-9_.-]+$/.test(x))) {
        ok = false;
        break;
      }
      scope[kv[1].toLowerCase() as "apps" | "machines"] = ids;
    }
    if (ok && (scope.apps?.length || scope.machines?.length)) {
      return { index: m.index, length: m[0].length, scope };
    }
  }
  return undefined;
}

/** The text without its scope suffix — unchanged when it carries none. */
export function stripLessonScope(text: string): string {
  const m = lessonScopeMatch(text);
  if (!m) return text;
  return (text.slice(0, m.index) + text.slice(m.index + m.length)).trimEnd();
}

/** ` (for apps:a,b; machines:m)` — "" on an empty scope. */
export function lessonScopeSuffix(scope: LessonScope | undefined): string {
  const parts: string[] = [];
  if (scope?.apps?.length) parts.push(`apps:${scope.apps.join(",")}`);
  if (scope?.machines?.length) parts.push(`machines:${scope.machines.join(",")}`);
  return parts.length ? ` (for ${parts.join("; ")})` : "";
}

/** The lesson text with its scope suffix applied — a suffix already there is replaced. */
export function appendLessonScope(text: string, scope: LessonScope | undefined): string {
  return stripLessonScope(text) + lessonScopeSuffix(scope);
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
      const scope = parseLessonScope(liveBody(rec));
      if (scope) out.push({ domain, n, rec, scope });
    }
  }
  return out;
}

/** The bare lesson text of a stored line (or live body): `- <date> <session> — ` prefix off. */
export function lessonTextOf(line: string): string {
  const body = stripTrailer(line).trim().replace(/^[-*]\s*/, "");
  return body.includes(" — ") ? body.slice(body.lastIndexOf(" — ") + 3).trim() : body;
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
  /** item refs the lesson was learned on, first sighting first — the guideline's derived_from sources */
  sources: string[];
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

function addSightingSource(cur: LessonSighting, source: string | undefined): void {
  const src = source?.trim().toUpperCase();
  if (src && !cur.sources.includes(src)) cur.sources.push(src);
}

/**
 * The first sighting of an accepted lesson (TE-0430): the human's approve
 * calls this so `lesson_promote_after: 1` can suggest at once and so the
 * lesson's own source item joins the repeats' sources. A pre-existing
 * record (a lesson accepted before the counter landed) gains only the
 * source it does not know yet.
 */
export async function ensureLessonSighting(
  plansDir: string,
  domain: string,
  text: string,
  source: string | undefined,
  at: string,
): Promise<LessonSighting> {
  const map = await readLessonSightings(plansDir);
  const key = sightingKey(domain, text);
  const cur =
    map.get(key) ?? { domain: normalizeDomain(domain), repeats: 0, sources: [], at };
  addSightingSource(cur, source);
  map.set(key, cur);
  await writeLessonSightings(plansDir, map);
  return cur;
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
): Promise<LessonSighting> {
  const map = await readLessonSightings(plansDir);
  const key = sightingKey(domain, text);
  const cur =
    map.get(key) ?? { domain: normalizeDomain(domain), repeats: 0, sources: [], at };
  cur.repeats += 1;
  cur.at = at;
  addSightingSource(cur, source);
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
  text: string;
  by: string;
  at: string;
  /** the item the lesson was learned on — the inbox row links to it */
  source?: string;
  /** open = waits on the human's OK (the stored spelling was renamed in
   *  TE-0390 — a pack status shares the old one) */
  state: "open" | "approved" | "rejected";
}

const PENDING_FILE = ".pending.json";

async function readAllPending(plansDir: string): Promise<PendingLesson[]> {
  try {
    const list = JSON.parse(await fs.readFile(join(plansDir, "lessons", PENDING_FILE), "utf8"));
    if (!Array.isArray(list)) return [];
    // legacy spelling upgrade: anything unsettled reads as open
    return (list as PendingLesson[]).map((p) => ({
      ...p,
      state: p.state === "approved" || p.state === "rejected" ? p.state : "open",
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
