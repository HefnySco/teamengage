import { PACK } from "../model/item.js";
import { recordStream, recordStreamOfSection } from "../pack/load.js";
import type { Section } from "../model/item.js";
import type { DecisionDoc } from "../model/decision.js";
import {
  Record as KernelRecord,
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

/** The declared record stream a `## ` heading stores — undefined for a non-stream section. */
export function streamOfSection(heading: string) {
  return recordStreamOfSection(PACK, heading);
}

/** The declared spec of a record stream id — undefined for an undeclared id. */
export function streamSpec(id: string) {
  return recordStream(PACK, id);
}

/** The stream whose records carry a verdict — the pack `fields` list names it. */
const VERDICT_STREAM = (PACK.records ?? []).find((r) => r.fields?.includes("verdict"))?.id;

/**
 * The evidence stream's result word — the field that is neither the
 * check name nor the commit list (`verified: <check> — <word>` spells
 * the field's own name).
 */
const PASSED_WORD = (PACK.records ?? [])
  .find((r) => r.fields?.includes("check") && r.fields?.includes("commits"))
  ?.fields?.find((f) => f !== "check" && f !== "commits");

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
 */
export interface RecordCtx {
  node?: string;
  at?: string;
  actor?: { session: string; machine: string };
  basis?: { kind: RecordBasisKind; ref?: string };
}

/**
 * The one kernel append for section-stream records (SC-19): a log line, a
 * review verdict, an evidence line or a handoff block lands in its
 * declared `## ` section with a `te:rec` trailer on its first line. The
 * stored text keeps the caller's layout; provenance already in the text
 * (the `- <at> <actor>` prefix) is kept, the ctx fills the rest.
 */
export function appendRecord(
  doc: DocLike,
  streamId: string,
  storedText: string,
  ctx: RecordCtx = {},
): void {
  const spec = streamSpec(streamId);
  const heading = spec?.storage?.kind === "section" ? spec.storage.section! : streamId;
  const lines = storedText.split("\n");
  const t = trailerOf(lines[0]);
  // stamp only real provenance — a caller with no ctx writes the line as
  // it is, and the read path still loads it with basis unknown (SC-18);
  // a fabricated `- - - -` trailer would only be noise
  const hasProv =
    t !== undefined ||
    ctx.at !== undefined ||
    ctx.actor !== undefined ||
    ctx.basis !== undefined ||
    ctx.node !== undefined;
  if (hasProv) {
    const p = { ...prefixOf(stripTrailer(lines[0])), ...t };
    const at = ctx.at ?? p.at ?? "unknown";
    const session = ctx.actor?.session ?? p.session ?? "unknown";
    const machine = ctx.actor?.machine ?? p.machine ?? sessionMachine(session) ?? "unknown";
    const basis: RecordBasis =
      ctx.basis ?? p.basis ?? (ctx.node ? { kind: "item", ref: ctx.node } : { kind: "unknown" });
    lines[0] =
      stripTrailer(lines[0]).trimEnd() +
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

/** A decision's typed record (SC-20): provenance reads off its frontmatter. */
export function recordOfDecision(d: DecisionDoc): KernelRecord {
  const meta = d.meta as DecisionDoc["meta"] & { machine?: string; question?: string; options?: string[] };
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
    },
  });
}

/** Does a line start a new record block in a section stream? */
function recordStart(line: string): boolean {
  return /^-\s/.test(line) || /^###\s/.test(line);
}

/**
 * The one kernel read (SC-20): a section or line-file stream's stored
 * text back into typed records. One record per top-level `- ` or `### `
 * line; indented and plain continuation lines belong to the record above
 * them. Provenance comes from the trailer first, then the line's own
 * `- <at> <actor>` prefix — a record with neither loads `unknown`.
 */
export function readRecords(streamId: string, text: string, node?: string): KernelRecord[] {
  const blocks: string[][] = [];
  for (const line of text.split("\n")) {
    if (recordStart(line)) blocks.push([line]);
    else if (blocks.length && line.trim() !== "") blocks[blocks.length - 1].push(line);
  }
  const out: KernelRecord[] = [];
  for (const [i, block] of blocks.entries()) {
    const t = trailerOf(block[0]);
    const first = stripTrailer(block[0]);
    const p = { ...prefixOf(first), ...t };
    const body = [first, ...block.slice(1)].join("\n").trimEnd();
    if (!body) continue;
    const session = p.session ?? "unknown";
    const fields: { [k: string]: unknown } = {};
    // a review's verdict is the word after `- <at> <actor>`
    if (streamId === VERDICT_STREAM) {
      const v = /^-\s+\S+\s+\S+\s+(\S+)/.exec(first)?.[1];
      if (v && /^(ok|issues|vet)\b/.test(v)) fields.verdict = v;
    }
    // an evidence `verified:` line names its check and result
    if (streamId === "evidence") {
      const v = /^-\s+verified:\s+(\S+)\s+—\s+(\w+)/.exec(first);
      if (v && PASSED_WORD) {
        fields.check = v[1];
        fields[PASSED_WORD] = v[2] === PASSED_WORD;
      }
      const c = /^-\s+commit\s+(\S+)@([0-9a-f]{7,40})/.exec(first);
      if (c) fields.commits = [c[2]];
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
  return out;
}

/**
 * A node's typed records across the section streams it carries (SC-20):
 * the read brief, search and history share. `sections` is the node's
 * parsed `## ` list; only streams the pack declares as section storage
 * are read.
 */
export function sectionRecords(sections: Section[], node?: string): KernelRecord[] {
  const out: KernelRecord[] = [];
  for (const s of sections) {
    const stream = streamOfSection(s.heading);
    if (!stream) continue;
    out.push(...readRecords(stream.id, s.body, node));
  }
  return out;
}

/**
 * A stored stream's readable form for brief (SC-20): each record's own
 * text — the trailer never shown — plus a ` (by <session> … of <ref>)`
 * suffix when the stored provenance says more than the line does.
 */
export function recordView(streamId: string, text: string, node?: string): string {
  const out: string[] = [];
  for (const rec of readRecords(streamId, text, node)) {
    const parts: string[] = [];
    // a `- <iso> <who>` / `### <iso> <who>` line already shows its actor
    const showsActor = /^-?\s*#{0,3}\s*\d{4}-\d{2}-\d{2}/.test(rec.body);
    if (rec.actor.session !== "unknown" && !showsActor) {
      parts.push(`by ${rec.actor.session}${rec.actor.machine !== "unknown" && !rec.actor.session.includes("@") ? `@${rec.actor.machine}` : ""}`);
    }
    if (rec.basis.kind !== "unknown" && rec.basis.ref) {
      parts.push(`of ${rec.basis.ref}`);
    }
    const suffix = parts.length ? ` (${parts.join(", ")})` : "";
    const lines = rec.body.split("\n");
    lines[0] += suffix;
    out.push(lines.join("\n"));
  }
  return out.join("\n");
}
