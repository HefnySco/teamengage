import { join } from "node:path";
import { PACK } from "../model/item.js";
import { recordStream, recordStreamOfSection, type Pack } from "../pack/load.js";
import type { PackRecord } from "../pack/schema.js";
import type { Section } from "../model/item.js";
import type { DecisionDoc } from "../model/decision.js";
import { ValidationError } from "../model/errors.js";
import {
  DIGEST_BODY_CAP,
  DIGEST_FIELDS,
  DIGEST_OUTCOME_CAP,
  DIGEST_SECTION,
  DIGEST_STREAM,
  HARVEST_SECTION,
  HARVEST_STREAM,
  Record as KernelRecord,
  type DigestFields,
  type NewRecord,
  type RecordActor,
  type RecordBasis,
  type RecordBasisKind,
} from "../model/record.js";

/**
 * The kernel record codec (TE-0387 / K4): the one write path and the one
 * read path for a node's append-only record streams. A stored record
 * keeps its current layout — a `- ` line in a `## ` section, a
 * `- <date> <session> — ` lesson line, a decisions/*.md file — and
 * carries its provenance (`at`, `actor`, `basis`) in a
 * `<!-- te:rec <at> <session> <machine> <kind>:<ref> -->` trailer on its
 * first line, or, for a frontmatter record like a decision, in the
 * frontmatter keys (`created`, `decided_by`, `machine`, `item`).
 *
 * A record written before the contract has no trailer: the read path
 * parses what the line still shows (the `- <at> <actor>` prefix on log
 * and review lines) and answers `unknown` for the rest — never a refusal
 * (SC-18).
 */

/** The provenance trailer's id — a line carrying it is a post-contract record. */
const TE_REC_MARK = "te:rec";
const TRAILER_RE = /\s*<!--\s*te:rec\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*-->\s*$/;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?$/;

/** The kernel's folder-move stream (TE-0526): append-only filing facts on the item. */
export const MOVE_STREAM = "move";
/** The body section folder moves store in. */
export const MOVE_SECTION = "Moves";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

interface Provenance {
  at?: string;
  session?: string;
  machine?: string;
  basis?: { kind: RecordBasisKind | "unknown"; ref?: string };
}

/** Trailer data off a stored line, or undefined — a pre-contract line has none. */
export function trailerOf(line: string): Provenance | undefined {
  const m = TRAILER_RE.exec(line.trimEnd());
  if (!m) return undefined;
  const [, at, session, machine, basis] = m;
  const bm = /^(\w+):(.+)$/.exec(basis);
  return {
    at: at === "-" ? undefined : at,
    session: session === "-" ? undefined : session,
    machine: machine === "-" ? undefined : machine,
    basis: bm ? { kind: bm[1] as RecordBasisKind, ref: bm[2] } : { kind: "unknown" },
  };
}

/** The stored line without its provenance trailer (unchanged when there is none). */
export function stripTrailer(line: string): string {
  return line.replace(TRAILER_RE, "");
}

/** The trailer text for a record's provenance. */
export function recordTrailer(p: {
  at: string;
  actor: RecordActor;
  basis: RecordBasis;
}): string {
  const basis = p.basis.kind === "unknown" || !p.basis.ref ? "-" : `${p.basis.kind}:${p.basis.ref}`;
  const session = p.actor.session === "unknown" ? "-" : p.actor.session;
  const machine = p.actor.machine === "unknown" ? "-" : p.actor.machine;
  return ` <!-- ${TE_REC_MARK} ${p.at === "unknown" ? "-" : p.at} ${session} ${machine} ${basis} -->`;
}

/** The machine a session id embeds (`agent@machine#hex`); bare ids carry none. */
export function sessionMachine(session: string): string | undefined {
  const m = /^[^@#\s]+@([^#\s]+)/.exec(session);
  return m?.[1];
}

/**
 * The pack a record stream's spec resolves from (TE-0452): the node's own
 * pack first — a node of a second pack carries the streams its pack
 * declares — then the bound pack as fallback, so a kernel stream the
 * node's pack does not declare still resolves on its node.
 */
function packOfStream(id: string, pack?: Pack): Pack {
  return pack !== undefined && recordStream(pack, id) !== undefined ? pack : PACK;
}

/**
 * The digest stream's kernel declaration (TE-0435). It lives beside the
 * Record contract because a compressed memory means the same thing on every
 * node; a pack may still declare its own `digest` stream, and that pack
 * declaration wins.
 */
export const DIGEST_RECORD_SPEC: PackRecord = {
  id: DIGEST_STREAM,
  storage: { kind: "section", section: DIGEST_SECTION },
  fields: [...DIGEST_FIELDS],
  note: "the finished item's compressed memory — outcome, decisions, files, traps and proof",
};

/**
 * The harvest stream's kernel declaration (TE-0486): the prune flow's
 * harvest answer — `none` or the lesson ref — recorded on the item before a
 * digest may be written. A pack may still declare its own `harvest` stream,
 * and that pack declaration wins.
 */
export const HARVEST_RECORD_SPEC: PackRecord = {
  id: HARVEST_STREAM,
  storage: { kind: "section", section: HARVEST_SECTION },
  fields: ["answer"],
  note: "the prune harvest decision — 'none' or the lesson ref — a digest is refused without it",
};

/**
 * The folder-move stream's kernel declaration (TE-0526). A pack may
 * declare its own `move` stream, and that pack declaration wins — the
 * same kernel fallback rule digest and harvest use.
 */
export const MOVE_RECORD_SPEC: PackRecord = {
  id: MOVE_STREAM,
  storage: { kind: "section", section: MOVE_SECTION },
  fields: ["set", "folder"],
  correctable: false,
  note: "folder filing moves — append-only; the latest record wins",
};

/** The kernel-declared stream specs a heading or id resolves when no pack declares them. */
const KERNEL_RECORD_SPECS: Record<string, PackRecord> = {
  [DIGEST_STREAM]: DIGEST_RECORD_SPEC,
  [HARVEST_STREAM]: HARVEST_RECORD_SPEC,
  [MOVE_STREAM]: MOVE_RECORD_SPEC,
};

/** The declared record stream a `## ` heading stores — undefined for a non-stream section. */
export function streamOfSection(heading: string, pack?: Pack) {
  if (pack !== undefined) {
    const own = recordStreamOfSection(pack, heading);
    if (own !== undefined) return own;
  }
  return recordStreamOfSection(PACK, heading) ??
    Object.values(KERNEL_RECORD_SPECS).find(
      (s) => s.storage?.kind === "section" && s.storage.section?.toLowerCase() === heading.trim().toLowerCase(),
    );
}

/** The declared spec of a record stream id — undefined for an undeclared id. */
export function streamSpec(id: string, pack?: Pack) {
  if (pack !== undefined) {
    const own = recordStream(pack, id);
    if (own !== undefined) return own;
  }
  return recordStream(PACK, id) ?? KERNEL_RECORD_SPECS[id];
}

/**
 * Resolve a file-backed record stream path from its pack declaration.
 * `{name}` placeholders copy from `values`; a missing value is a usage
 * error because a half-written path would scatter records.
 */
export function recordStreamFilePath(
  root: string,
  streamId: string,
  values: Record<string, string>,
  pack?: Pack,
): string {
  const spec = streamSpec(streamId, pack);
  const template = spec?.storage?.kind === "file" ? spec.storage.path : undefined;
  if (template === undefined) throw new ValidationError(`record stream '${streamId}' declares no file storage`);
  const rel = template.replaceAll(/\{([a-zA-Z0-9_]+)\}/g, (_m, name: string) => {
    const value = values[name];
    if (value === undefined || value === "") {
      throw new ValidationError(`record stream '${streamId}' path needs a '${name}' value`);
    }
    return value;
  });
  return join(root, rel);
}

const DIGEST_SEPARATORS = [
  " · decisions: ",
  " · files: ",
  " · traps: ",
  " · proof: ",
] as const;
const DIGEST_LINE_RE =
  /^outcome: (.*?) · decisions: (.*?) · files: (.*?) · traps: (.*?) · proof: (.*)$/;

/**
 * The canonical one-line digest body and its warnings. Missing fields,
 * embedded newlines and a field that carries another field's separator are
 * validation faults. The caps are warnings only: a long but complete digest
 * is more useful than a refused one (TE-0433).
 */
export function digestCanonical(input: DigestFields): { line: string; warnings: string[] } {
  const values = {} as DigestFields;
  for (const field of DIGEST_FIELDS) {
    const value = (input[field] ?? "").trim();
    if (!value) throw new ValidationError(`digest needs a non-empty ${field}`);
    if (/[\r\n]/.test(value)) throw new ValidationError(`digest ${field} is one line — remove the newline`);
    for (const sep of DIGEST_SEPARATORS) {
      if (value.includes(sep)) {
        throw new ValidationError(`digest ${field} must not contain the literal '${sep.trim()}' key start`);
      }
    }
    values[field] = value;
  }
  const line =
    `outcome: ${values.outcome} · decisions: ${values.decisions} · files: ${values.files}` +
    ` · traps: ${values.traps} · proof: ${values.proof}`;
  const warnings: string[] = [];
  if (values.outcome.length > DIGEST_OUTCOME_CAP) {
    warnings.push(`digest outcome is ${values.outcome.length} chars (cap ${DIGEST_OUTCOME_CAP})`);
  }
  if (line.length > DIGEST_BODY_CAP) {
    warnings.push(`digest body is ${line.length} chars (cap ${DIGEST_BODY_CAP})`);
  }
  return { line, warnings };
}

/** The five fields a stored digest line carries — undefined for any other text. */
export function digestFieldsOf(text: string): DigestFields | undefined {
  const first = stripTrailer(text.split("\n")[0]).trim().replace(/^-\s+/, "");
  const m = DIGEST_LINE_RE.exec(first);
  if (!m) return undefined;
  return {
    outcome: m[1].trim(),
    decisions: m[2].trim(),
    files: m[3].trim(),
    traps: m[4].trim(),
    proof: m[5].trim(),
  };
}

/** The canonical digest text of a record — bullet and trailer removed. */
export function digestCanonicalOf(text: string): string | undefined {
  const fields = digestFieldsOf(text);
  return fields
    ? `outcome: ${fields.outcome} · decisions: ${fields.decisions} · files: ${fields.files} · traps: ${fields.traps} · proof: ${fields.proof}`
    : undefined;
}


/** A parsed folder move (TE-0526). `set: "none"` means the item is unfiled; `folder: undefined` is the set root. */
export interface FolderMove {
  set: string;
  folder?: string;
  reason?: string;
}

/** The canonical visible text of one move record (without its record trailer). */
export function moveRecordText(at: string, session: string, move: FolderMove): string {
  const folder = move.folder ?? "root";
  const reason = move.reason?.trim() ? ` — ${move.reason.trim().replace(/[\r\n]+/g, " ")}` : "";
  return `- ${at} ${session} move set=${move.set} folder=${folder}${reason}`;
}

/** Parse the visible text of one move record — undefined for any other record body. */
export function folderMoveOf(body: string): FolderMove | undefined {
  const first = stripTrailer(body.split("\n")[0]).trim();
  const m = /^-\s+\S+\s+\S+\s+move\s+set=(\S+)\s+folder=(\S+)(?:\s+—\s+(.*))?$/.exec(first);
  if (!m) return undefined;
  return {
    set: m[1],
    ...(m[2] === "root" ? {} : { folder: m[2] }),
    ...(m[3]?.trim() ? { reason: m[3].trim() } : {}),
  };
}

/**
 * The latest parseable move record in a node's sections. Union merge can
 * interleave two machines' lines, so file order never decides: the newest
 * timestamp wins, with the body text as a deterministic tie-break.
 */
export function latestFolderMove(
  sections: Section[],
  node?: string,
  pack?: Pack,
): { record: KernelRecord; move: FolderMove } | undefined {
  const spec = streamSpec(MOVE_STREAM, pack);
  const heading = spec?.storage?.kind === "section" ? spec.storage.section : MOVE_SECTION;
  const body = sections.find((s) => s.heading.trim().toLowerCase() === heading!.toLowerCase())?.body;
  if (body === undefined) return undefined;
  const out: { record: KernelRecord; move: FolderMove }[] = [];
  for (const record of readRecords(MOVE_STREAM, body, node, pack)) {
    const move = folderMoveOf(record.body);
    if (move) out.push({ record, move });
  }
  out.sort((a, b) => {
    const at = Date.parse(a.record.at);
    const bt = Date.parse(b.record.at);
    if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return bt - at;
    if (Number.isFinite(at) !== Number.isFinite(bt)) return Number.isFinite(at) ? -1 : 1;
    return b.record.body.localeCompare(a.record.body);
  });
  return out[0];
}

/**
 * A correction record (TE-0388 / K4): the same stored shape on every
 * stream — `supersedes "<old>" → <correct> — <reason> (<who>, <when>)`.
 * A section stream stores it as a `- ` line, a line-file stream (lesson)
 * under its `- <date> <session> — ` prefix, a file-per-key record
 * (decision) under a `## Corrections` section. The record it names stays
 * stored; the read path marks it superseded and reports its live value.
 */
export function correctionBody(
  of: string,
  correct: string,
  reason: string | undefined,
  who: string,
  now: string,
): string {
  return `supersedes "${of}" → ${correct}${reason?.trim() ? ` — ${reason.trim()}` : ""} (${who}, ${now.slice(0, 16).replace("T", " ")})`;
}

const SUPERSEDE_RE = /supersedes\s+"(.+?)"\s*→\s*(.+?)\s*$/;
/** the ` (<who>, <when>)` provenance tail a stored correction carries */
const CORRECTION_TAIL_RE = /\s*\([^,()]+,\s*[^()]*\)\s*$/;

export interface Correction {
  /** the quoted text the correction names */
  of: string;
  /** the corrected value — the record's live text after the correction */
  correct: string;
  reason?: string;
}

/**
 * The correction a record's first line carries — undefined for a plain
 * record. The reason is the LAST ` — `-separated clause: a correct value
 * may itself hold dashes, so the clause split happens at the last dash.
 */
export function correctionOf(body: string): Correction | undefined {
  const m = SUPERSEDE_RE.exec(body.split("\n")[0]);
  if (!m) return undefined;
  const rest = m[2].replace(CORRECTION_TAIL_RE, "");
  const dash = rest.lastIndexOf(" — ");
  const correct = (dash < 0 ? rest : rest.slice(0, dash)).trim();
  const reason = dash < 0 ? undefined : rest.slice(dash + 3).trim();
  return { of: m[1], correct, ...(reason ? { reason } : {}) };
}

/**
 * Append a correction line under a doc-file record's `## Corrections`
 * section (created at the end of file when missing) — the file-per-key
 * shape of a supersede (a decision). Returns the file's new text.
 */
export function appendCorrectionToDoc(text: string, line: string): string {
  const lines = text.split("\n");
  const hIdx = lines.findIndex((l) => /^##\s+corrections\b/i.test(l));
  if (hIdx < 0) {
    const base = text.endsWith("\n") ? text : text + "\n";
    return `${base}\n## Corrections\n${line}\n`;
  }
  let end = lines.length;
  for (let i = hIdx + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  let ins = end;
  while (ins > hIdx + 1 && lines[ins - 1].trim() === "") ins--;
  lines.splice(ins, 0, line);
  return lines.join("\n");
}

/**
 * Mark supersede chains on a parsed record list (TE-0388 / K4): a record
 * whose body carries the text a later correction quotes loads
 * `fields.superseded`, `fields.of` (the quoted text), `fields.live` (the
 * corrected value after the whole chain), `fields.corrections` (the chain
 * length) and `fields.superseded_by` (its corrector's id). The correction
 * record itself loads `fields.correction`, `of`, `correct`, `reason` and
 * `supersedes_id` when its quote matched a stored record. The stored text
 * never changes — the mark is derived on read.
 */
function markCorrections(out: KernelRecord[]): void {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const byId = new Map(out.map((r) => [r.id, r]));
  for (const [i, c] of out.entries()) {
    const co = correctionOf(c.body);
    if (!co) continue;
    c.fields.correction = true;
    c.fields.of = co.of;
    c.fields.correct = co.correct;
    if (co.reason) c.fields.reason = co.reason;
    const target = out
      .slice(0, i)
      .reverse()
      .find((r) => norm(r.body).includes(norm(co.of)));
    if (!target) continue;
    c.fields.supersedes_id = target.id;
    target.fields.superseded = true;
    target.fields.superseded_by = c.id;
  }
  const liveOf = (r: KernelRecord, depth = 0): string => {
    if (depth > 9) return r.body;
    if (r.fields.superseded !== true) return correctionOf(r.body)?.correct ?? r.body;
    const c = byId.get(String(r.fields.superseded_by));
    if (!c) return r.body;
    return liveOf(c, depth + 1);
  };
  for (const r of out) {
    if (r.fields.superseded !== true) continue;
    const c = byId.get(String(r.fields.superseded_by));
    if (c) r.fields.of = correctionOf(c.body)?.of;
    r.fields.live = liveOf(r);
    let n = 0;
    for (let cur = r; cur.fields.superseded === true && n < 10; n++) {
      const next = byId.get(String(cur.fields.superseded_by));
      if (!next) break;
      cur = next;
    }
    r.fields.corrections = n;
  }
}

/**
 * A record's live body (TE-0388 / K4): the stored text with the superseded
 * part replaced by its corrected value. A record no correction names is
 * returned as stored.
 */
export function liveBody(rec: KernelRecord): string {
  if (rec.fields.superseded !== true) return rec.body;
  const of = typeof rec.fields.of === "string" ? rec.fields.of : "";
  const live = typeof rec.fields.live === "string" ? rec.fields.live : "";
  if (of && live && rec.body.includes(of)) return rec.body.replace(of, () => live);
  return live || rec.body;
}

/**
 * The records a reader should show (TE-0388 / K4): every record except a
 * correction that named a stored record — those fold into their target's
 * live value. An unmatched correction stays visible on its own.
 */
export function liveRecords(streamId: string, text: string, node?: string, pack?: Pack): KernelRecord[] {
  return readRecords(streamId, text, node, pack).filter(
    (r) => !(r.fields.correction === true && r.fields.supersedes_id !== undefined),
  );
}

/** The ` (N corrections)` mark a superseded record shows — "" for a live one. */
export function correctionsMark(rec: KernelRecord): string {
  const n = typeof rec.fields.corrections === "number" ? rec.fields.corrections : 0;
  return n ? ` (${n} correction${n === 1 ? "" : "s"})` : "";
}

/**
 * The title a decision shows (TE-0388 / K4): its stored title, or the
 * corrected value when a `## Corrections` record superseded it.
 */
export function liveDecisionTitle(d: DecisionDoc): string {
  let title = d.meta.title;
  for (const correction of correctionsOfDecision(d)) {
    // splice each fix into the title; a quote that is not in the title leaves it as stored
    if (correction.of && title.includes(correction.of)) {
      title = title.replace(correction.of, () => correction.correct);
    }
  }
  return title;
}

/** The stream whose records carry a review verdict — the pack `fields` list names it. */
const verdictStream = (p: Pack) =>
  (p.records ?? []).find((r) => r.fields?.includes("verdict") && r.fields?.includes("findings"))?.id;

/** The stream whose records carry a weighed option — the pack `fields` list names it. */
const thoughtStream = (p: Pack) =>
  (p.records ?? []).find((r) => r.fields?.includes("option") && r.fields?.includes("reason"))?.id;

/** The stream whose records carry a check result — the pack `fields` list names it. */
const checkStream = (p: Pack) =>
  (p.records ?? []).find((r) => r.fields?.includes("check") && r.fields?.includes("commits"));

interface DocLike {
  sections: Section[];
}

/** Append text at the end of a named `## ` section (creates it if missing). */
function appendSectionText(doc: DocLike, heading: string, text: string): void {
  const s = doc.sections.find((x) => x.heading.toLowerCase() === heading.toLowerCase());
  const add = text.endsWith("\n") ? text : text + "\n";
  if (!s) {
    doc.sections.push({ heading, body: add });
    return;
  }
  if (!s.body.endsWith("\n") && s.body.length > 0) s.body += "\n";
  s.body += add;
}

/** The provenance a stored line's visible prefix still carries (`- <at> <actor> …`). */
function prefixOf(line: string): Provenance {
  const bullet = /^-?\s*#*\s*-?\s*/.exec(line)?.[0] ?? "";
  const rest = line.slice(bullet.length);
  const m = /^(\S+)\s+(\S+)\s*/.exec(rest);
  if (!m) return {};
  if (ISO_TS.test(m[1]) || DATE.test(m[1])) {
    return { at: m[1], session: m[2], machine: sessionMachine(m[2]) };
  }
  return {};
}

/**
 * The context a write hands the append path — the node the record is
 * written on, the write time, the writing actor and the record's basis.
 * A section-stream record's basis defaults to the node itself (a log
 * line, a verdict and an evidence line all come from their item).
 * `pack` is the node's own pack (TE-0452): the stream spec resolves on
 * it first, the bound pack as fallback.
 */
export interface RecordCtx {
  node?: string;
  at?: string;
  actor?: { session: string; machine: string };
  basis?: { kind: RecordBasisKind; ref?: string };
  pack?: Pack;
}

/**
 * The one kernel append for section-stream records (SC-19): a log line, a
 * review verdict, an evidence line or a handoff block lands in its
 * declared `## ` section with a `te:rec` trailer on each record-start
 * line (`- ` or `### `). The stored text keeps the caller's layout;
 * provenance already in the text (the `- <at> <actor>` prefix) is kept,
 * the ctx fills the rest. A write that opens with a continuation line
 * (a review's `  findings:` block) is part of the record above it and is
 * stamped nowhere.
 */
export function appendRecord(
  doc: DocLike,
  streamId: string,
  storedText: string,
  ctx: RecordCtx = {},
): void {
  const spec = streamSpec(streamId, ctx.pack);
  const heading = spec?.storage?.kind === "section" ? spec.storage.section! : streamId;
  const lines = storedText.split("\n");
  // stamp every record the write starts — a write that packs several
  // records (a submit's evidence lines) marks each; a continuation write
  // (a review's `  findings:` or `  answered:` block) carries no record
  // start and is never stamped — its lines belong to the record above and
  // a trailer there would sit inside that record's body where the read
  // path could only show it raw
  for (const [i, line] of lines.entries()) {
    if (!recordStart(line)) continue;
    const t = trailerOf(line);
    // stamp only real provenance — a caller with no ctx writes the line as
    // it is, and the read path still loads it with basis unknown (SC-18);
    // a fabricated `- - - -` trailer would only be noise
    const hasProv =
      t !== undefined ||
      ctx.at !== undefined ||
      ctx.actor !== undefined ||
      ctx.basis !== undefined ||
      ctx.node !== undefined;
    if (!hasProv) continue;
    const p = { ...prefixOf(stripTrailer(line)), ...t };
    const at = ctx.at ?? p.at ?? "unknown";
    const session = ctx.actor?.session ?? p.session ?? "unknown";
    const machine = ctx.actor?.machine ?? p.machine ?? sessionMachine(session) ?? "unknown";
    const basis: RecordBasis =
      ctx.basis ?? p.basis ?? (ctx.node ? { kind: "item", ref: ctx.node } : { kind: "unknown" });
    lines[i] =
      stripTrailer(line).trimEnd() +
      recordTrailer({ at, actor: { session, machine }, basis });
  }
  appendSectionText(doc, heading, lines.join("\n"));
}

/**
 * The one kernel append for a line-file stream (SC-19): a lesson is a
 * `- <date> <session> — <body>` line with the same trailer. Returns the
 * file's new content.
 */
export function appendRecordFile(
  streamId: string,
  stored: string,
  rec: NewRecord,
): string {
  const line = renderRecordLine(streamId, rec);
  const base = stored.endsWith("\n") || stored === "" ? stored : stored + "\n";
  return base + line + "\n";
}

/** The stored line of one record — the stream's current layout plus the trailer. */
export function renderRecordLine(streamId: string, rec: NewRecord): string {
  const basis: RecordBasis = rec.basis ?? { kind: "unknown" };
  const trailer = recordTrailer({ at: rec.at, actor: rec.actor as RecordActor, basis });
  if (streamId === "lesson") {
    return `- ${rec.at.slice(0, 10)} ${rec.actor.session} — ${rec.body.trim().replace(/\s*\n\s*/g, " ")}${trailer}`;
  }
  // the `- <at> <actor> <body>` section layout (log, review, evidence
  // callers pass already-prefixed text through appendRecord; a direct
  // render gets the canonical one)
  return `- ${rec.at} ${rec.actor.session} ${rec.body.trimEnd()}${trailer}`;
}

/** The frontmatter keys a file-record stores its provenance under (a decision's). */
export function provenanceFields(rec: NewRecord): { [k: string]: unknown } {
  return {
    decided_by: rec.actor.session,
    machine: rec.actor.machine,
    created: rec.at.slice(0, 10),
    ...(rec.node ? { item: rec.node } : {}),
  };
}

function correctionsOfDecision(d: DecisionDoc): Correction[] {
  return (d.sections.find((s) => /^corrections$/i.test(s.heading))?.body ?? "")
    .split("\n")
    .map((l) => correctionOf(stripTrailer(l)))
    .filter((c): c is Correction => c !== undefined);
}

/** A decision's typed record (SC-20): provenance reads off its frontmatter. */
export function recordOfDecision(d: DecisionDoc): KernelRecord {
  const meta = d.meta as DecisionDoc["meta"] & { machine?: string; question?: string; options?: string[] };
  // TE-0388: the supersede records under `## Corrections` mark the
  // decision superseded and carry its live value
  const corrections = correctionsOfDecision(d);
  const first = corrections[0];
  const last = corrections.at(-1);
  return KernelRecord.parse({
    id: meta.id,
    stream: "decision",
    node: meta.item,
    at: meta.created ?? "unknown",
    actor: { session: meta.decided_by ?? "unknown", machine: meta.machine ?? "unknown" },
    basis: { kind: "item", ref: meta.item },
    body: [meta.title, ...d.sections.map((s) => s.body.trim())].filter(Boolean).join("\n"),
    fields: {
      title: meta.title,
      ...(meta.question ? { question: meta.question } : {}),
      ...(meta.processed ? { processed: meta.processed } : {}),
      ...(corrections.length
        ? {
            superseded: true,
            of: first!.of,
            live: last!.correct,
            corrections: corrections.length,
          }
        : {}),
    },
  });
}

/** Does a line start a new record block in a section stream? */
function recordStart(line: string): boolean {
  return /^-\s/.test(line) || /^###\s/.test(line);
}

/**
 * The housekeeping pointer prune leaves in a stream (TE-0434). It names the
 * archive part but is not itself a stream record — it takes no position, so
 * `log:2` keeps meaning the second real log record after a prune.
 */
export function isArchivePointerLine(line: string): boolean {
  return /^-\s+\S+\s+daemon\s+archived\s+.+\s+—\s+archive\/items\/\S+#\S+/.test(
    stripTrailer(line).trimEnd(),
  );
}

/**
 * The one kernel read (SC-20): a section or line-file stream's stored
 * text back into typed records. One record per top-level `- ` or `### `
 * line; indented and plain continuation lines belong to the record above
 * them. Provenance comes from the trailer first, then the line's own
 * `- <at> <actor>` prefix — a record with neither loads `unknown`.
 */
export function readRecords(streamId: string, text: string, node?: string, pack?: Pack): KernelRecord[] {
  // TE-0452: the stream's own pack vocabulary — the node's pack when it
  // declares the stream, the bound pack otherwise
  const streamPack = packOfStream(streamId, pack);
  const verdictId = verdictStream(streamPack);
  const thoughtId = thoughtStream(streamPack);
  const checkSpec = checkStream(streamPack);
  const passedWord = checkSpec?.fields?.find((f) => f !== "check" && f !== "commits");
  const blocks: string[][] = [];
  for (const line of text.split("\n")) {
    if (recordStart(line)) blocks.push([line]);
    else if (blocks.length && line.trim() !== "") blocks[blocks.length - 1].push(line);
  }
  const out: KernelRecord[] = [];
  let position = 0;
  for (const block of blocks) {
    // archive pointers are housekeeping, not records — they take no position
    if (isArchivePointerLine(block[0])) continue;
    position += 1;
    const i = position - 1;
    const t = trailerOf(block[0]);
    const first = stripTrailer(block[0]);
    const p = { ...prefixOf(first), ...t };
    // trailers are stripped on every line, not only the record's first —
    // a stray trailer on a continuation line (a write stamped before the
    // record-start rule) never reaches the record's body or the views
    const body = [first, ...block.slice(1).map((l) => stripTrailer(l))].join("\n").trimEnd();
    if (!body) continue;
    const session = p.session ?? "unknown";
    const fields: { [k: string]: unknown } = {};
    // a review's verdict is the word after `- <at> <actor>`
    if (streamId === verdictId) {
      const v = /^-\s+\S+\s+\S+\s+(\S+)/.exec(first)?.[1];
      if (v && /^(ok|issues|vet)\b/.test(v)) fields.verdict = v;
    }
    // an evidence `verified:` line names its check and result
    if (streamId === checkSpec?.id) {
      const v = /^-\s+verified:\s+(\S+)\s+—\s+(\w+)/.exec(first);
      if (v && passedWord) {
        fields.check = v[1];
        fields[passedWord] = v[2] === passedWord;
      }
      const c = /^-\s+commit\s+(\S+)@([0-9a-f]{7,40})/.exec(first);
      if (c) fields.commits = [c[2]];
    }
    // a thought line names its verdict, the option and the reason
    if (streamId === thoughtId) {
      const v = /^-\s+\S+\s+\S+\s+(rejected|chosen):\s*(.+?)\s+—\s+(.+)$/.exec(first);
      if (v) {
        fields.verdict = v[1];
        fields.option = v[2];
        fields.reason = v[3];
      }
    }
    out.push(
      KernelRecord.parse({
        id: `${streamId}:${i + 1}`,
        stream: streamId,
        ...(node ? { node } : {}),
        at: p.at ?? "unknown",
        actor: {
          session,
          machine: p.machine ?? sessionMachine(session) ?? "unknown",
        },
        basis: p.basis ?? { kind: "unknown" },
        body,
        fields,
      }),
    );
  }
  markCorrections(out);
  return out;
}

/**
 * A node's typed records across the section streams it carries (SC-20):
 * the read brief, search and history share. `sections` is the node's
 * parsed `## ` list; only streams the pack declares as section storage
 * are read.
 */
export function sectionRecords(sections: Section[], node?: string, pack?: Pack): KernelRecord[] {
  const out: KernelRecord[] = [];
  for (const s of sections) {
    const stream = streamOfSection(s.heading, pack);
    if (!stream) continue;
    out.push(...readRecords(stream.id, s.body, node, pack));
  }
  return out;
}

/**
 * The `by …` / `on …` / `of …` fragments a record's stored provenance
 * adds beyond what its own line shows (SC-20). `showsActor` says the
 * line already names its writer (a `- <iso> <who>` or
 * `### <iso> <who>` prefix): then a machine the session id does not
 * spell still adds `on <machine>`, and a known basis adds `of <ref>`.
 */
export function provenanceParts(rec: KernelRecord, showsActor: boolean): string[] {
  const parts: string[] = [];
  if (rec.actor.session !== "unknown") {
    if (!showsActor) {
      parts.push(
        `by ${rec.actor.session}${rec.actor.machine !== "unknown" && !rec.actor.session.includes("@") ? `@${rec.actor.machine}` : ""}`,
      );
    } else if (rec.actor.machine !== "unknown" && !rec.actor.session.includes("@")) {
      parts.push(`on ${rec.actor.machine}`);
    }
  }
  if (rec.basis.kind !== "unknown" && rec.basis.ref) {
    parts.push(`of ${rec.basis.ref}`);
  }
  return parts;
}

/**
 * A stored stream's readable form for brief (SC-20): each record's own
 * text — the trailer never shown — plus a ` (by <session> … of <ref>)`
 * suffix when the stored provenance says more than the line does. A run
 * of records sharing one provenance (a single multi-record write) shows
 * the suffix on the first — a bare line reads as "same as above".
 */
export function recordView(streamId: string, text: string, node?: string, pack?: Pack): string {
  const out: string[] = [];
  let prevProv: string | undefined;
  for (const rec of liveRecords(streamId, text, node, pack)) {
    const body = liveBody(rec);
    // a `- <iso> <who>` / `### <iso> <who>` line already shows its actor
    const showsActor = /^-?\s*#{0,3}\s*\d{4}-\d{2}-\d{2}/.test(body);
    const prov = provenanceParts(rec, showsActor);
    const corr =
      typeof rec.fields.corrections === "number" && rec.fields.corrections > 0
        ? `${rec.fields.corrections} correction${rec.fields.corrections === 1 ? "" : "s"}`
        : undefined;
    const key = `${rec.actor.session}|${rec.actor.machine}|${rec.basis.kind}:${rec.basis.ref ?? ""}`;
    const sameProv = key === prevProv;
    prevProv = key;
    const parts = sameProv ? [] : prov;
    if (corr !== undefined) parts.push(corr);
    const suffix = parts.length ? ` (${parts.join(", ")})` : "";
    const lines = body.split("\n");
    lines[0] += suffix;
    out.push(lines.join("\n"));
  }
  return out.join("\n");
}
