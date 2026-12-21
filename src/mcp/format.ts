import { createHash } from "node:crypto";
import { TeError } from "../core/model/errors.js";
import { metaTitleText } from "../core/model/item.js";
import { READY_STATUS } from "./pack.js";

/**
 * Compact agent-facing output (DESIGN §7, principle 8): IDs and one-liners;
 * detail only on request. Errors are one line `ERROR <code>: message` plus a
 * second `next: <call>` line when the refusal names the call to make.
 * See docs/AGENT-OUTPUT.md.
 */

export interface ToolResult {
  [x: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export const okText = (text: string): ToolResult => ({
  content: [{ type: "text", text }],
});

export const errText = (code: string, message: string, next?: string): ToolResult => ({
  content: [
    { type: "text", text: `ERROR ${code}: ${message}${next ? `\nnext: ${next}` : ""}` },
  ],
  isError: true,
});

export function errFrom(e: unknown): ToolResult {
  if (e instanceof TeError) return errText(e.code, e.message, e.next);
  return errText("INTERNAL", e instanceof Error ? e.message : String(e));
}

/** `GL-0013 in_progress agent "title" [claimed by x]` — the one-line item form. */
export function itemLine(it: {
  meta: { id: string; status: string; title: string; domains?: string[]; tier?: string; attempts?: number };
  claim?: { holder: string; machine: string };
  ready?: boolean;
  blocked?: boolean;
  plan_state?: string;
  plan_progress?: { done: number; total: number };
  rollup_progress?: { done: number; total: number };
  idea_state?: string;
  linked_from?: Record<string, { refs: unknown[] }>;
}): string {
  const flags: string[] = [];
  if (it.meta.tier) flags.push(`tier:${it.meta.tier}`);
  if (it.meta.attempts) flags.push(`attempts:${it.meta.attempts}`);
  if (it.claim) flags.push(`held:${it.claim.holder}`);
  if (it.blocked) flags.push("blocked");
  else if (it.ready) flags.push(READY_STATUS);
  if (it.plan_state) {
    flags.push(
      `plan:${it.plan_state} ${it.plan_progress?.done ?? 0}/${it.plan_progress?.total ?? 0}`,
    );
  }
  // TE-0540 / SV4: the weighted share shows only when it differs from the
  // plain leaf count — an unweighted container already reads plan_progress
  if (
    it.rollup_progress &&
    (it.rollup_progress.done !== it.plan_progress?.done ||
      it.rollup_progress.total !== it.plan_progress?.total)
  ) {
    flags.push(`progress:${it.rollup_progress.done}/${it.rollup_progress.total}`);
  }
  if (it.idea_state) flags.push(`idea_state:${it.idea_state}`);
  const linked = Object.entries(it.linked_from ?? {}).filter(([, g]) => g.refs.length);
  if (linked.length) {
    flags.push(`linked:${linked.map(([id, g]) => `${id}=${g.refs.length}`).join(",")}`);
  }
  const suffix = flags.length ? `  ${flags.join(" ")}` : "";
  const tags = it.meta.domains?.length ? `  ${it.meta.domains.map((d) => `#${d}`).join(" ")}` : "";
  return `${it.meta.id} ${it.meta.status} "${metaTitleText(it.meta)}"${tags}${suffix}`;
}

/** Header the `te mcp` shim sends so the daemon can probe client liveness. */
export const CLIENT_PID_HEADER = "x-te-client-pid";

/** A named block of brief output that may be elided to stay under the line budget (GL-0356). */
export interface BriefBlock {
  name: string;
  /** entry count shown when the block is elided */
  count: number;
  lines: string[];
}

/** The default brief stays under this many lines. */
export const BRIEF_BUDGET = 120;

/**
 * Character budget for the fixture's compressed done-item brief (TE-0436).
 * The meter and its test measure one deterministic digest item; this is not
 * a cap on digest text itself.
 */
export const DONE_DIGEST_BRIEF_CHARS_BUDGET = 390;

/**
 * TE-0405: each ranked context block's fixed share of BRIEF_BUDGET — the
 * block keeps its top lines and folds the rest behind `more=<name>`, the
 * same call a budget-folded block names.
 */
export const BRIEF_BLOCK_LINES = {
  decisions: 14,
  lessons: 12,
  similar: 16,
} as const;

/**
 * Cap a block's lines at its share: over the share keeps the first
 * share-1 lines plus a `… (N more — brief <id> more=<name>)` tail.
 */
export function shareLines(
  lines: string[],
  share: number,
  name: string,
  id: string,
): string[] {
  if (lines.length <= share) return lines;
  return [
    ...lines.slice(0, share - 1),
    `  … (${lines.length - share + 1} more — brief ${id} more=${name})`,
  ];
}

/**
 * One named slice of a brief reply (TE-0356): a repeat brief digests each
 * section and re-prints only the ones that changed.
 * `lines` are what the full brief renders for the section; `digest`
 * covers the canonical content, so a folded section still detects a change.
 */
export interface BriefSection {
  /** digest key — unique in a brief */
  name: string;
  /** the `## ` heading a repeat-brief diff puts over the section, if any */
  heading?: string;
  /** the section's lines as the full brief renders them */
  lines: string[];
  /** hash of the canonical content — compared on a repeat read */
  digest: string;
  /** lines the diff reply prints — defaults to `lines` */
  diffLines?: string[];
}

/** A short hash of a section's canonical lines — compared for equality only. */
export function sectionDigest(lines: string[]): string {
  return createHash("sha1").update(lines.join("\n")).digest("hex").slice(0, 12);
}

/**
 * Append the brief's context blocks under the line budget: a block that
 * does not fit becomes one line — its count and `brief <id> more=<name>`.
 * When the marker lines themselves stop fitting, the folded blocks merge
 * into one line so the brief stays under the budget.
 * `more` names one block to print in full.
 */
export function briefBudget(
  lines: string[],
  blocks: BriefBlock[],
  more: string | undefined,
  id: string,
): string[] {
  const out = [...lines];
  const elided: BriefBlock[] = [];
  for (const b of blocks) {
    if (!b.lines.length) continue;
    if (more === b.name || out.length + b.lines.length < BRIEF_BUDGET) {
      out.push(...b.lines);
    } else {
      elided.push(b);
    }
  }
  // TE-0316: one marker per folded block while the markers fit; past that
  // the rest fold together into one line that names them
  for (let i = 0; i < elided.length; i++) {
    const rest = elided.length - i;
    if (rest > 1 && out.length + rest >= BRIEF_BUDGET) {
      out.push(
        `  (folded: ${elided
          .slice(i)
          .map((b) => `${b.count} ${b.name}`)
          .join(", ")} — brief ${id} more=<name>)`,
      );
      return out;
    }
    const b = elided[i];
    out.push(`  (${b.count} ${b.name} — brief ${id} more=${b.name})`);
  }
  return out;
}

/** ## Summary shows in full up to this many lines (TE-0316). */
export const BRIEF_SUMMARY_LINES = 60;
/** Another body section shows in full up to this many lines (TE-0316). */
export const BRIEF_SECTION_LINES = 12;
/** Lines a folded body section keeps — its tail (TE-0316). */
export const BRIEF_SECTION_TAIL = 5;

/** A `## ` section of a task-file body; `slug` is its `more=<slug>` name. */
export interface BodySection {
  heading: string;
  slug: string;
  /** body lines under the heading — the `## ` line itself is excluded */
  lines: string[];
}

/** The `more=<slug>` form of a section name — lowercase, blanks/underscores to `-`. */
export const sectionSlug = (name: string): string =>
  name.trim().toLowerCase().replace(/[\s_]+/g, "-");

/**
 * Split a task-file body into the part before the first `## ` heading and
 * its `## ` sections. A `## ` line inside a fenced block is content, not a
 * heading.
 */
export function splitBodySections(text: string): {
  head: string[];
  sections: BodySection[];
} {
  const head: string[] = [];
  const sections: BodySection[] = [];
  let cur: BodySection | undefined;
  let fence: string | null = null;
  for (const l of text.split("\n")) {
    const f = /^(```|~~~)/.exec(l.trim());
    if (f) {
      if (fence === null) fence = f[1];
      else if (l.trim().startsWith(fence)) fence = null;
    } else if (!fence) {
      const m = /^##\s+(.+)$/.exec(l);
      if (m) {
        cur = { heading: m[1].trim(), slug: sectionSlug(m[1]), lines: [] };
        sections.push(cur);
        continue;
      }
    }
    (cur ? cur.lines : head).push(l);
  }
  // a section's trailing blank lines are layout, not content — the fold
  // count and the pages skip them
  for (const s of sections) {
    while (s.lines.length && !s.lines[s.lines.length - 1].trim()) s.lines.pop();
  }
  return { head, sections };
}

/** Body sections that never fold — the work order stays readable (TE-0316). */
const BODY_KEEP_FULL = new Set(["acceptance", "simple"]);

/**
 * Fold a task-file body under the brief's body budget (TE-0316): the part
 * before the first `## ` (title, depends, touches) and ## Acceptance /
 * ## Simple always show in full; ## Summary shows up to
 * BRIEF_SUMMARY_LINES then a `more=summary` line; every other section
 * longer than BRIEF_SECTION_LINES folds to its last BRIEF_SECTION_TAIL
 * lines, its line count and `brief <id> more=<slug> page=N`.
 */
export function foldBodySections(text: string, id: string): string[] {
  const { head, sections } = foldBodySectionsSplit(text, id);
  return [...head, ...sections.flatMap((s) => s.rendered)];
}

/**
 * foldBodySections split per `## ` section (TE-0356): the repeat-brief diff
 * digests and re-prints single sections. `rendered` is what the full brief
 * shows (heading plus fold); `canonical` is the raw body lines.
 */
export function foldBodySectionsSplit(
  text: string,
  id: string,
): {
  head: string[];
  sections: { heading: string; slug: string; rendered: string[]; canonical: string[] }[];
} {
  const { head, sections } = splitBodySections(text);
  const out = [];
  for (const s of sections) {
    const rendered = [`## ${s.heading}`];
    const full =
      BODY_KEEP_FULL.has(s.slug) ||
      (s.slug === "summary"
        ? s.lines.length <= BRIEF_SUMMARY_LINES
        : s.lines.length <= BRIEF_SECTION_LINES);
    if (full) {
      rendered.push(...s.lines);
    } else if (s.slug === "summary") {
      rendered.push(
        ...s.lines.slice(0, BRIEF_SUMMARY_LINES),
        `  … (${s.lines.length - BRIEF_SUMMARY_LINES} more lines — brief ${id} more=summary page=N)`,
      );
    } else {
      rendered.push(
        `  (${s.lines.length} lines — brief ${id} more=${s.slug} page=N)`,
        ...s.lines.slice(-BRIEF_SECTION_TAIL),
      );
    }
    out.push({ heading: s.heading, slug: s.slug, rendered, canonical: s.lines });
  }
  return { head, sections: out };
}

/**
 * The same fold for a managed-section body the brief emits inline
 * (evidence, handoff, review, walkthrough): over BRIEF_SECTION_LINES it
 * keeps the last BRIEF_SECTION_TAIL lines plus the `more=<slug>` call.
 */
export function foldRecordBlock(text: string, slug: string, id: string): string[] {
  const lines = text.split("\n");
  if (lines.length <= BRIEF_SECTION_LINES) return lines;
  return [
    `  (${lines.length} lines — brief ${id} more=${slug} page=N)`,
    ...lines.slice(-BRIEF_SECTION_TAIL),
  ];
}

/**
 * TE-0842: rebuild a pack document node's markdown body view — the
 * indexed preamble plus every `## ` section in source order — so the
 * brief folds it with the same rules a task file's body gets. The index
 * stores the parsed pieces; this is a read view, never a rewrite.
 */
export function documentBodyMarkdown(
  preamble: string | undefined,
  sections: { heading: string; body: string }[],
): string {
  const pre = preamble ?? "";
  const head = pre !== "" && !pre.endsWith("\n") ? `${pre}\n` : pre;
  const parts = sections.map(
    (s) =>
      `## ${s.heading}\n${s.body}${s.body !== "" && !s.body.endsWith("\n") ? "\n" : ""}`,
  );
  return head + parts.join("");
}
