import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import {
  parseItemFile,
  parseDocFile,
  serializeMarkdown,
  type ParsedFile,
} from "./markdown.js";
import {
  isArchivePointerLine,
  recordTrailer,
  streamOfSection,
  stripTrailer,
} from "./records.js";
import type { Section } from "../model/item.js";
import { VerifyFile, type VerifyResult } from "../model/item.js";
import type { Pack } from "../pack/load.js";

/**
 * TE-0434 / DESIGN §17: the fixed mechanical prune pass. The pass is a pure
 * transformation over the item file, its verify sidecar and the archive file:
 * routine/duplicate log records, review rounds superseded by the last submit,
 * and raw verify output move to `.teamengage/archive/items/<PREFIX>/<ID>.md`.
 * Nothing is compressed and nothing is deleted.
 */

export interface RecordBlock {
  lines: string[];
  text: string;
  pointer: boolean;
}

/** Split a section into record blocks; blank lines between records are structural. */
export function splitRecordBlocks(body: string): RecordBlock[] {
  const blocks: string[][] = [];
  for (const line of body.split("\n")) {
    if (/^-\s/.test(line) || /^###\s/.test(line)) blocks.push([line]);
    else if (blocks.length && line.trim() !== "") blocks[blocks.length - 1].push(line);
  }
  return blocks.map((lines) => ({
    lines,
    text: lines.join("\n"),
    pointer: isArchivePointerLine(lines[0]),
  }));
}

/** `<plans>/archive/items/<PREFIX>/<ID>.md` — DESIGN §17's archive path. */
export function archiveRelPath(id: string): string {
  const prefix = id.split("-")[0];
  return `archive/items/${prefix}/${id}.md`;
}

export function archiveAbsPath(plansDir: string, id: string): string {
  return join(plansDir, archiveRelPath(id));
}

interface ArchiveDoc {
  createdAt: string;
  positions: Record<string, number[]>;
  sections: Section[];
}

function numberArray(x: unknown): number[] {
  return Array.isArray(x) ? x.filter((n): n is number => typeof n === "number") : [];
}

export function parseArchive(text: string): ArchiveDoc {
  const doc = parseDocFile(text);
  const rawPositions = (doc.meta.positions ?? {}) as Record<string, unknown>;
  const positions: Record<string, number[]> = {};
  for (const [k, v] of Object.entries(rawPositions)) positions[k] = numberArray(v);
  return {
    createdAt: typeof doc.meta.created_at === "string" ? doc.meta.created_at : "",
    positions,
    sections: doc.sections,
  };
}

const archiveCache = new Map<string, { mtimeMs: number; text: string; doc: ArchiveDoc }>();

/** Read one archive lazily; readers share the mtime cache for a query run. */
export function readArchive(plansDir: string, id: string): { path: string; text: string; doc: ArchiveDoc } | undefined {
  const path = archiveAbsPath(plansDir, id);
  let mtimeMs = 0;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
  const cached = archiveCache.get(path);
  if (cached?.mtimeMs === mtimeMs) return { path, text: cached.text, doc: cached.doc };
  const text = readFileSync(path, "utf8");
  const doc = parseArchive(text);
  archiveCache.set(path, { mtimeMs, text, doc });
  return { path, text, doc };
}

function renderArchive(id: string, doc: ArchiveDoc): string {
  const meta = { archive_of: id, created_at: doc.createdAt, positions: doc.positions };
  const yamlDoc = new YAML.Document(meta);
  const map = yamlDoc.contents;
  if (map && YAML.isMap(map)) {
    for (const pair of map.items) {
      if (pair.value && YAML.isSeq(pair.value)) pair.value.flow = true;
      if (pair.key === "positions" && pair.value && YAML.isMap(pair.value)) {
        for (const inner of pair.value.items) {
          if (inner.value && YAML.isSeq(inner.value)) inner.value.flow = true;
        }
      }
    }
  }
  const head = `---\n${yamlDoc.toString({ flowCollectionPadding: false })}---\n\n# Archive ${id}\n\n`;
  return head + doc.sections.map((s) => `## ${s.heading}\n\n${s.body.trimEnd()}\n\n`).join("");
}

function streamRecords(body: string): RecordBlock[] {
  return splitRecordBlocks(body).filter((b) => !b.pointer);
}

/**
 * Rebuild one stream in original position order: archived records occupy the
 * positions the archive frontmatter records, live records fill the gaps in
 * their stored order, and records written after the prune append at the end.
 * Pointer lines are housekeeping and never enter the stream.
 */
export function mergeArchivedStream(liveBody: string, archiveBody: string, positions: number[]): string {
  const live = streamRecords(liveBody);
  const archived = streamRecords(archiveBody);
  if (!positions.length || !archived.length) return live.map((b) => b.text).join("\n") + (live.length ? "\n" : "");
  const maxPosition = Math.max(...positions);
  const slots: (RecordBlock | undefined)[] = Array.from({ length: maxPosition });
  const sorted = positions
    .map((position, i) => ({ position, block: archived[i] }))
    .filter((x) => x.block !== undefined)
    .sort((a, b) => a.position - b.position);
  for (const x of sorted) slots[x.position - 1] = x.block;
  const oldLiveCount = Math.max(0, maxPosition - sorted.length);
  const oldLive = live.slice(0, oldLiveCount);
  const postPrune = live.slice(oldLiveCount);
  let liveIndex = 0;
  for (let i = 0; i < slots.length && liveIndex < oldLive.length; i++) {
    if (slots[i] === undefined) slots[i] = oldLive[liveIndex++];
  }
  const ordered = [...slots.filter((b): b is RecordBlock => b !== undefined), ...postPrune];
  return ordered.map((b) => b.text).join("\n") + (ordered.length ? "\n" : "");
}

/** True when any section carries a prune archive pointer. */
export function hasArchivePointer(sections: Section[]): boolean {
  return sections.some((s) => splitRecordBlocks(s.body).some((b) => b.pointer));
}

/**
 * The item sections as readers must see them after prune: archived records
 * merged back at their stored positions, pointer lines hidden. Sections with
 * no archive return unchanged.
 */
export function sectionsWithArchive(plansDir: string, id: string, sections: Section[], pack?: Pack): Section[] {
  if (!hasArchivePointer(sections)) return sections;
  const archive = readArchive(plansDir, id);
  if (!archive) return sections;
  return sections.map((s) => {
    const stream = streamOfSection(s.heading, pack)?.id;
    if (!stream) return s;
    const positions = archive.doc.positions[stream] ?? [];
    if (!positions.length) return s;
    const archived = archive.doc.sections.find(
      (x) => x.heading.toLowerCase() === s.heading.toLowerCase(),
    );
    if (!archived) return s;
    return { ...s, body: mergeArchivedStream(s.body, archived.body, positions) };
  });
}

/** A copy helper for indexed items without introducing a dependency on the index type. */
export function itemSectionsWithArchive<T extends { sections: Section[] }>(
  plansDir: string,
  id: string,
  item: T,
  pack?: Pack,
): T {
  return { ...item, sections: sectionsWithArchive(plansDir, id, item.sections, pack) };
}

const wireWord = (o: Record<string, 0>): string => Object.keys(o)[0]!;

function firstTimestamp(text: string): string | undefined {
  return /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)/.exec(text)?.[1];
}

function visibleText(block: RecordBlock): string {
  return block.lines.map((l) => stripTrailer(l)).join("\n").trimEnd();
}

function payloadOf(block: RecordBlock): string {
  const first = stripTrailer(block.lines[0]);
  const m = /^-\s+\S+\s+\S+\s+(.*)$/.exec(first);
  return (m?.[1] ?? first.replace(/^-\s+/, "")).trim();
}

function routineLogReason(block: RecordBlock): string | undefined {
  const payload = payloadOf(block);
  if (/^edited the file(?:\s|$)/.test(payload)) return "routine human-edit line";
  if (/^(?:starred|unstarred)\b/.test(payload)) return "routine star flip";
  if (/^(?:archived|unarchived)\b/.test(payload)) {
    return "routine archive bookkeeping";
  }
  return undefined;
}

function temporaryPathOnly(block: RecordBlock): boolean {
  // Continuation lines belong to the record's payload too — a useful note
  // under a path first-line keeps the whole record live.
  const wholePayload = [payloadOf(block), ...block.lines.slice(1).map((l) => stripTrailer(l).trim())]
    .filter(Boolean)
    .join(" ");
  const payload = wholePayload.replace(/[(),;]+/g, " ").trim();
  const tokens = payload.split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const tempPath = (raw: string) => {
    const token = raw.replace(/^[()[\]{}.,;:]+|[()[\]{}.,;:]+$/g, "");
    return (
      token.length > 0 &&
      (/^\/(?:tmp|var\/tmp)(?:\/|$)/.test(token) || /(?:^|\/)\.te[^\s/]*-work(?:\/|$)/.test(token))
    );
  };
  return tokens.every(tempPath);
}

function assignPositions(count: number, archivedPositions: number[]): number[] {
  const archived = new Set(archivedPositions);
  const maxPosition = archivedPositions.length ? Math.max(...archivedPositions) : 0;
  const gaps: number[] = [];
  for (let p = 1; p <= maxPosition; p++) if (!archived.has(p)) gaps.push(p);
  const out: number[] = [];
  let next = maxPosition + 1;
  for (let i = 0; i < count; i++) {
    if (i < gaps.length) out.push(gaps[i]);
    else out.push(next++);
  }
  return out;
}

function appendRecordLine(body: string, line: string): string {
  const base = body.endsWith("\n") || body === "" ? body : `${body}\n`;
  return `${base}${line}\n`;
}

function sectionIndex(sections: Section[], heading: string): number {
  return sections.findIndex((s) => s.heading.toLowerCase() === heading.toLowerCase());
}

function upsertPointer(
  sections: Section[],
  heading: string,
  line: string,
): Section[] {
  const out = sections.map((s) => ({ ...s }));
  const idx = sectionIndex(out, heading);
  if (idx >= 0) out[idx].body = appendRecordLine(out[idx].body, line);
  else out.push({ heading, body: `${line}\n` });
  return out;
}

interface MoveEntry {
  position: number;
  block: RecordBlock;
}

interface StreamMove {
  heading: string;
  stream: string;
  entries: MoveEntry[];
  keptBody: string;
}

function plannedSectionMove(input: {
  section: Section;
  stream: string;
  archivedPositions: number[];
  movable: (blocks: RecordBlock[]) => Set<number>;
}): StreamMove | undefined {
  const all = splitRecordBlocks(input.section.body);
  const records = all.filter((b) => !b.pointer);
  const positions = assignPositions(records.length, input.archivedPositions);
  const movable = input.movable(records);
  if (!movable.size) return undefined;
  const recIndex = new Map<RecordBlock, number>();
  records.forEach((b, i) => recIndex.set(b, i));
  const entries: MoveEntry[] = [];
  for (const i of [...movable].sort((a, b) => a - b)) {
    entries.push({ position: positions[i], block: records[i] });
  }
  const kept = all.filter((b) => {
    if (b.pointer) return true;
    const i = recIndex.get(b)!;
    return !movable.has(i);
  });
  return {
    heading: input.section.heading,
    stream: input.stream,
    entries,
    keptBody: kept.map((b) => b.text).join("\n") + (kept.length ? "\n" : ""),
  };
}

function movableLogRecords(blocks: RecordBlock[]): Set<number> {
  const movable = new Set<number>();
  const copies = new Map<string, number[]>();
  blocks.forEach((block, i) => {
    const key = visibleText(block);
    copies.set(key, [...(copies.get(key) ?? []), i]);
    if (routineLogReason(block) || temporaryPathOnly(block)) movable.add(i);
  });
  for (const indexes of copies.values()) {
    if (indexes.length < 2) continue;
    // the newest copy of an exact repeat stays live — earlier copies move
    for (const i of indexes.slice(0, -1)) movable.add(i);
  }
  return movable;
}

function movableReviewRecords(blocks: RecordBlock[], logBlocks: RecordBlock[]): Set<number> {
  const submissions = logBlocks
    .map((b) => ({ at: firstTimestamp(stripTrailer(b.lines[0])), text: visibleText(b) }))
    .filter((x) => x.at && /\b(?:re)?submitted for review\b/.test(x.text))
    .map((x) => Date.parse(x.at!));
  if (!submissions.length) return new Set();
  const finalSubmit = Math.max(...submissions);
  const movable = new Set<number>();
  blocks.forEach((block, i) => {
    const at = firstTimestamp(stripTrailer(block.lines[0]));
    if (at && Date.parse(at) < finalSubmit) movable.add(i);
  });
  return movable;
}

function verifyArchiveRecord(result: VerifyResult): string {
  const passedWord = wireWord({ passed: 0 });
  const verdict = result.passed ? passedWord : `not ${passedWord}`;
  const commit = result.commit ? ` @${result.commit}` : "";
  const sha = result.output_sha256 ? `\n  output_sha256: ${result.output_sha256}` : "";
  const output = (result.output_tail ?? "").split("\n").map((l) => `    ${l}`).join("\n");
  return `- ${result.at} ${result.actor ?? "unknown"} verified: ${result.check} — ${verdict} (exit ${result.exit_code})${commit}${sha}\n  output:\n${output}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface PruneMoveSummary {
  part: string;
  count: number;
  chars: number;
  positions: number[];
}

export interface ItemPrunePlan {
  id: string;
  itemPath: string;
  archivePath: string;
  verifyPath?: string;
  beforeChars: number;
  afterChars: number;
  changed: boolean;
  moves: PruneMoveSummary[];
  itemText: string;
  archiveText: string;
  verifyText?: string;
}

/** The pure fixed-pass transformation for one already-eligible item. */
export function planFixedPrune(input: {
  id: string;
  itemPath: string;
  itemText: string;
  verifyPath?: string;
  verifyText?: string;
  archivePath: string;
  archiveText?: string;
  now: string;
  machine: string;
  pack?: Pack;
}): ItemPrunePlan {
  const doc = parseItemFile(input.itemText, input.itemPath);
  const archive = input.archiveText !== undefined ? parseArchive(input.archiveText) : undefined;
  const positions = archive?.positions ?? {};
  const moves: StreamMove[] = [];
  const logSection = doc.sections.find((s) => streamOfSection(s.heading, input.pack)?.id === "log");
  const logStream = logSection ? streamOfSection(logSection.heading, input.pack)?.id : undefined;
  const reviewSection = doc.sections.find(
    (s) => streamOfSection(s.heading, input.pack)?.fields?.includes("verdict") === true,
  );
  const reviewStream = reviewSection ? streamOfSection(reviewSection.heading, input.pack)?.id : undefined;
  const logBlocks = logSection ? streamRecords(logSection.body) : [];

  if (logSection && logStream) {
    const move = plannedSectionMove({
      section: logSection,
      stream: logStream,
      archivedPositions: positions[logStream] ?? [],
      movable: movableLogRecords,
    });
    if (move) moves.push(move);
  }
  if (reviewSection && reviewStream) {
    const move = plannedSectionMove({
      section: reviewSection,
      stream: reviewStream,
      archivedPositions: positions[reviewStream] ?? [],
      movable: (blocks) => movableReviewRecords(blocks, logBlocks),
    });
    if (move) moves.push(move);
  }

  let verifyResults: VerifyResult[] | undefined;
  const verifyMoves: { index: number; result: VerifyResult; chars: number }[] = [];
  if (input.verifyText !== undefined) {
    try {
      const verify = VerifyFile.parse(YAML.parse(input.verifyText));
      verifyResults = verify.results.map((r, index) => {
        if (!r.output_tail) return r;
        verifyMoves.push({ index, result: r, chars: r.output_tail.length });
        const { output_tail: _outputTail, ...rest } = r;
        return { ...rest, output_sha256: r.output_sha256 ?? sha256(r.output_tail) };
      });
    } catch {
      verifyResults = undefined;
    }
  }

  const changed = moves.length > 0 || verifyMoves.length > 0;
  const beforeChars = input.itemText.length + (input.verifyText?.length ?? 0);
  if (!changed) {
    return {
      id: input.id,
      itemPath: input.itemPath,
      archivePath: input.archivePath,
      ...(input.verifyPath ? { verifyPath: input.verifyPath } : {}),
      beforeChars,
      afterChars: beforeChars,
      changed: false,
      moves: [],
      itemText: input.itemText,
      archiveText: input.archiveText ?? "",
      ...(input.verifyText !== undefined ? { verifyText: input.verifyText } : {}),
    };
  }

  const archiveRel = archiveRelPath(input.id);
  const actor = { session: "daemon", machine: input.machine };
  const basis = { kind: "item" as const, ref: input.id };
  let sections = doc.sections.map((s) => {
    const move = moves.find((m) => m.heading === s.heading);
    return move ? { ...s, body: move.keptBody } : { ...s };
  });
  for (const move of moves) {
    const line = `- ${input.now} daemon archived ${move.stream} records — ${archiveRel}#${move.stream}${recordTrailer({ at: input.now, actor, basis })}`;
    sections = upsertPointer(sections, move.heading, line);
  }
  if (verifyMoves.length) {
    const line = `- ${input.now} daemon archived verify output — ${archiveRel}#verify-output${recordTrailer({ at: input.now, actor, basis })}`;
    sections = upsertPointer(sections, "Evidence", line);
  }

  doc.sections = sections;
  doc.meta.updated = input.now;
  doc.meta.version = (doc.meta.version ?? 0) + 1;
  const itemText = serializeMarkdown(doc as ParsedFile<typeof doc.meta>);

  // Merge the moved records into the archive in original-position order.
  const archiveDoc: ArchiveDoc = archive
    ? {
        createdAt: archive.createdAt || input.now,
        positions: Object.fromEntries(Object.entries(archive.positions).map(([k, v]) => [k, [...v]])),
        sections: archive.sections.map((s) => ({ ...s })),
      }
    : { createdAt: input.now, positions: {}, sections: [] };

  const mergeSection = (heading: string, stream: string, entries: MoveEntry[]) => {
    const idx = sectionIndex(archiveDoc.sections, heading);
    const existingBlocks = idx >= 0 ? streamRecords(archiveDoc.sections[idx].body) : [];
    const existingPositions = archiveDoc.positions[stream] ?? [];
    const combined = [
      ...existingPositions.map((position, i) => ({ position, block: existingBlocks[i] })).filter((x) => x.block),
      ...entries,
    ].sort((a, b) => a.position - b.position);
    archiveDoc.positions[stream] = combined.map((x) => x.position);
    const body = combined.map((x) => x.block.text).join("\n") + "\n";
    if (idx >= 0) archiveDoc.sections[idx].body = body;
    else archiveDoc.sections.push({ heading, body });
  };

  for (const move of moves) mergeSection(move.heading, move.stream, move.entries);
  const verifyEntries: MoveEntry[] = [];
  if (verifyMoves.length && verifyResults) {
    const existingVerifyPositions = archiveDoc.positions.verify ?? [];
    const nextPositions = assignPositions(verifyMoves.length, existingVerifyPositions);
    verifyMoves.forEach((m, i) => {
      verifyEntries.push({
        position: nextPositions[i],
        block: { lines: verifyArchiveRecord(m.result).split("\n"), text: verifyArchiveRecord(m.result), pointer: false },
      });
    });
    mergeSection("Verify output", "verify", verifyEntries);
  }
  const archiveText = renderArchive(input.id, archiveDoc);
  const verifyText = verifyResults ? YAML.stringify({ item: input.id, results: verifyResults }) : input.verifyText;

  const summaries: PruneMoveSummary[] = moves.map((m) => ({
    part: m.stream,
    count: m.entries.length,
    chars: m.entries.reduce((n, x) => n + x.block.text.length, 0),
    positions: m.entries.map((x) => x.position),
  }));
  if (verifyMoves.length) {
    summaries.push({
      part: "verify output",
      count: verifyMoves.length,
      chars: verifyMoves.reduce((n, x) => n + x.chars, 0),
      positions: verifyEntries.map((x) => x.position),
    });
  }

  return {
    id: input.id,
    itemPath: input.itemPath,
    archivePath: input.archivePath,
    ...(input.verifyPath ? { verifyPath: input.verifyPath } : {}),
    beforeChars,
    afterChars: itemText.length + (verifyText?.length ?? 0),
    changed: true,
    moves: summaries,
    itemText,
    archiveText,
    ...(verifyText !== undefined ? { verifyText } : {}),
  };
}

/** Read the live files and build the pure plan for one item. */
export function planFixedPruneFromDisk(input: {
  plansDir: string;
  id: string;
  itemPath: string;
  now: string;
  machine: string;
  pack?: Pack;
}): ItemPrunePlan {
  const itemText = readFileSync(join(input.plansDir, input.itemPath), "utf8");
  const verifyPath = `verify/${input.id}.yaml`;
  const verifyAbs = join(input.plansDir, verifyPath);
  const verifyText = existsSync(verifyAbs) ? readFileSync(verifyAbs, "utf8") : undefined;
  const archivePath = archiveRelPath(input.id);
  const archiveAbs = join(input.plansDir, archivePath);
  const archiveText = existsSync(archiveAbs) ? readFileSync(archiveAbs, "utf8") : undefined;
  return planFixedPrune({
    id: input.id,
    itemPath: input.itemPath,
    itemText,
    verifyPath,
    verifyText,
    archivePath,
    archiveText,
    now: input.now,
    machine: input.machine,
    pack: input.pack,
  });
}

/** The archived searchable sections for a pruned item, merged into live order. */
export function searchableSectionsWithArchive(plansDir: string, id: string, sections: Section[]): Section[] {
  return sectionsWithArchive(plansDir, id, sections);
}
