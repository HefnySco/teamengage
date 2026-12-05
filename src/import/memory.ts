import YAML from "yaml";
import { parseDuration } from "../core/model/workspace.js";
import type { ImportSource } from "./import.js";

/**
 * Agent memory-file importer (TE-0588 / MM6). Reads memory files in the
 * Claude Code format — markdown with a frontmatter `name`, `description`
 * and `metadata.type` of user|feedback|project|reference — and plans the
 * team-memory proposals they become. Pure planning like import.ts: the
 * CLI prints the plan on a dry run and queues the proposals on --apply.
 *
 * Kind map: feedback → preference (how the human wants the team to work);
 * user and reference → fact; project → fact — facts carry a review_by
 * date through the MM5 memory_review_after rule, and a project memory
 * gets its review_by stamped on the proposal so the human sees it.
 * The body becomes the text, cut to 300 characters; the source file is
 * named on the proposal.
 */

/** The most text a memory proposal carries — the same cap remember enforces. */
export const MEMORY_TEXT_MAX = 300;

export interface MemoryProposal {
  /** path of the source file, relative to the import root */
  file: string;
  /** the frontmatter name, when the file declares one */
  name?: string;
  /** the record kind the proposal queues as — preference or fact */
  kind: "preference" | "fact";
  /** the memory text — the body, whitespace-collapsed, cut to 300 chars */
  text: string;
  /** project memories get a review_by date — ISO day the human should re-confirm by */
  reviewBy?: string;
}

export interface MemorySkip {
  file: string;
  reason: string;
}

export interface MemoryImportPlan {
  proposals: MemoryProposal[];
  skipped: MemorySkip[];
}

const MEMORY_TYPES: Record<string, "preference" | "fact"> = {
  feedback: "preference",
  user: "fact",
  reference: "fact",
  project: "fact",
};

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/**
 * One memory file → a proposal, or a skip reason. The frontmatter must
 * parse as a mapping and carry metadata.type in the known set; anything
 * else is skipped with a line that names the file.
 */
export function parseMemoryFile(
  src: ImportSource,
  opts: { reviewAfterMs?: number; now?: Date } = {},
): MemoryProposal | MemorySkip {
  const m = FRONTMATTER.exec(src.content);
  if (!m) return { file: src.path, reason: "no frontmatter" };
  let meta: unknown;
  try {
    meta = YAML.parse(m[1]);
  } catch (e) {
    return { file: src.path, reason: `frontmatter does not parse — ${(e as Error).message}` };
  }
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) {
    return { file: src.path, reason: "frontmatter is not a mapping" };
  }
  const fm = meta as Record<string, unknown>;
  const md = (fm.metadata ?? {}) as Record<string, unknown>;
  const type = typeof md.type === "string" ? md.type.trim().toLowerCase() : "";
  const kind = MEMORY_TYPES[type];
  if (!kind) {
    return {
      file: src.path,
      reason: `metadata.type '${type || "(missing)"}' — one of user, feedback, project, reference`,
    };
  }
  const text = m[2].replace(/\s*\n\s*/g, " ").trim().slice(0, MEMORY_TEXT_MAX);
  if (!text) return { file: src.path, reason: "empty body" };
  const name = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : undefined;
  // a project memory describes the project as it is now — it gets a review
  // date (now + the workspace's memory_review_after) so the human
  // re-confirms it instead of trusting it forever
  const reviewBy =
    type === "project" && opts.reviewAfterMs
      ? new Date((opts.now ?? new Date()).getTime() + opts.reviewAfterMs)
          .toISOString()
          .slice(0, 10)
      : undefined;
  return {
    file: src.path,
    ...(name !== undefined ? { name } : {}),
    kind,
    text,
    ...(reviewBy !== undefined ? { reviewBy } : {}),
  };
}

/**
 * A workspace's memory_review_after as ms — the same reading the daemon's
 * MM5 review check uses: 0 disables it, an absent or unparsable value
 * defaults to 60d.
 */
export function memoryReviewAfterMsOf(raw: unknown): number {
  if (raw === 0 || raw === "0") return 0;
  try {
    const ms = parseDuration(String(raw ?? "60d"));
    return ms > 0 ? ms : 0;
  } catch {
    return 60 * 86_400_000;
  }
}

/** Every file → proposals and skips, in scan order. */
export function planMemoryImport(
  files: ImportSource[],
  opts: { reviewAfterMs?: number; now?: Date } = {},
): MemoryImportPlan {
  const proposals: MemoryProposal[] = [];
  const skipped: MemorySkip[] = [];
  for (const f of files) {
    const r = parseMemoryFile(f, opts);
    if ("reason" in r) skipped.push(r);
    else proposals.push(r);
  }
  return { proposals, skipped };
}
