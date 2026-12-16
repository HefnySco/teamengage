import { readdir, readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import YAML from "yaml";
import { PACK } from "../model/index.js";

/**
 * Overlay-mode task files (DESIGN §9): the human's own Markdown files, tagged
 * with a single `te: <ID>` frontmatter key so an item survives renames and
 * moves on any machine. Everything else in the file is the human's — this
 * module only ever adds or rewrites that one key.
 */

/** Plain-English companion of a task file: `X.simple.md` or `X-simplified.md`. */
export const SIMPLE_SUFFIX = /(?:\.simple|-simplified)\.md$/i;

/** Raw chat transcript kept next to its discussion file: `DISC-NN-<slug>.transcript.md`. */
export const TRANSCRIPT_SUFFIX = /\.transcript\.md$/i;

const LEADING_FM = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Leading frontmatter, only when it is a YAML map (a leading `---` rule is not). */
function leadingFrontmatter(text: string): { block: string; yaml: string; map: Record<string, unknown> } | undefined {
  const m = LEADING_FM.exec(text);
  if (!m) return undefined;
  try {
    const map: unknown = YAML.parse(m[1]);
    if (map && typeof map === "object" && !Array.isArray(map)) {
      return { block: m[0], yaml: m[1], map: map as Record<string, unknown> };
    }
  } catch {
    /* not frontmatter */
  }
  return undefined;
}

/** The `te:` id a task file is tagged with, if any. */
export function readTeTag(text: string): string | undefined {
  const v = leadingFrontmatter(text)?.map.te;
  return typeof v === "string" ? v : undefined;
}

/** File text without its leading frontmatter. */
export function stripFrontmatter(text: string): string {
  const fm = leadingFrontmatter(text);
  return fm ? text.slice(fm.block.length) : text;
}

/**
 * Tag a task file with `te: <id>`. Existing frontmatter keeps every other key
 * and line verbatim; a file without one gets a two-line block. Returns the
 * text unchanged when already tagged with `id`.
 */
export function withTeTag(text: string, id: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const fm = leadingFrontmatter(text);
  if (!fm) return `---${eol}te: ${id}${eol}---${eol}${text}`;
  if (fm.map.te === id) return text;
  const lines = fm.yaml.split(/\r?\n/);
  const at = lines.findIndex((l) => /^te:/.test(l));
  if (at === -1) lines.unshift(`te: ${id}`);
  else lines[at] = `te: ${id}`;
  return `---${eol}${lines.join(eol)}${eol}---${eol}${text.slice(fm.block.length)}`;
}

/**
 * Remove the `te: <id>` line (delete: the file becomes plain Markdown
 * again). Other frontmatter keys stay; a block left empty is removed.
 * Unchanged when the file isn't tagged with `id`.
 */
export function withoutTeTag(text: string, id: string): string {
  const fm = leadingFrontmatter(text);
  if (!fm || fm.map.te !== id) return text;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = fm.yaml.split(/\r?\n/).filter((l) => !/^te:/.test(l));
  const body = text.slice(fm.block.length);
  return lines.some((l) => l.trim()) ? `---${eol}${lines.join(eol)}${eol}---${eol}${body}` : body;
}

/**
 * Append a block to the file's `## Notes` section (the last one, outside
 * code fences): at the end of that section, before the next `## ` heading.
 * No such section → one is added at the end of the file. Purely additive.
 */
export function appendNote(text: string, block: string): string {
  return appendSection(text, "Notes", block);
}

/** Append a block to the last `## <heading>` section (added at the end if missing). */
export function appendSection(text: string, heading: string, block: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let notesAt = -1;
  const headings: number[] = [];
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (/^##\s/.test(l)) headings.push(i);
    if (new RegExp(`^##\\s+${heading}\\s*$`, "i").test(l)) notesAt = i;
  });
  const add = block.replace(/\s+$/, "").split(/\r?\n/);
  if (notesAt === -1) {
    return [text.replace(/\s+$/, ""), "", `## ${heading}`, "", ...add, ""].join(eol);
  }
  const next = headings.find((h) => h > notesAt) ?? lines.length;
  // end of the section's content, ignoring its trailing blank lines
  let end = next;
  while (end - 1 > notesAt && lines[end - 1].trim() === "") end--;
  const after = lines.slice(next);
  return [...lines.slice(0, end), "", ...add, ...(after.length ? ["", ...after] : [""])].join(eol);
}

/** First `# ` heading line outside frontmatter/code fences → `title`. */
export function setTitleLine(text: string, title: string): string {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let fmEnd = 0;
  const fm = LEADING_FM.exec(text);
  if (fm) fmEnd = text.slice(0, fm[0].length).split(/\r?\n/).length - 1;
  for (let i = fmEnd; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) inFence = !inFence;
    if (inFence) continue;
    if (/^#\s/.test(lines[i])) {
      lines[i] = `# ${title}`;
      return lines.join(text.includes("\r\n") ? "\r\n" : "\n");
    }
  }
  return text;
}

/**
 * Replace the task file's `**Depends on:**` line (outside code fences).
 * No such line → inserted after the `# ` title, else at the top.
 */
export function setDependsLine(text: string, dependsOn: string[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const line = `**Depends on:** ${dependsOn.length ? dependsOn.join(", ") : "nothing"}`;
  let inFence = false;
  let at = -1;
  let title = -1;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (at === -1 && /^\*\*Depends on:\*\*/i.test(l)) at = i;
    if (title === -1 && /^#\s/.test(l)) title = i;
  });
  if (at !== -1) lines[at] = line;
  else if (title !== -1) lines.splice(title + 1, 0, "", line);
  else lines.unshift(line, "");
  return lines.join(eol);
}

/**
 * Set or clear the task file's `**Parent:**` line (outside code fences).
 * `undefined` removes it; otherwise it is replaced, or inserted after
 * `**Depends on:**` (else after the `# ` title, else at the top).
 */
export function setParentLine(text: string, parent: string | undefined): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const line = `**Parent:** ${parent ?? ""}`;
  let inFence = false;
  let at = -1;
  let afterDeps = -1;
  let title = -1;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (at === -1 && /^\*\*Parent:\*\*/i.test(l)) at = i;
    if (/^\*\*Depends on:\*\*/i.test(l)) afterDeps = i;
    if (title === -1 && /^#\s/.test(l)) title = i;
  });
  if (at !== -1) {
    if (parent === undefined) lines.splice(at, 1);
    else lines[at] = line;
  } else if (parent !== undefined) {
    if (afterDeps !== -1) lines.splice(afterDeps + 1, 0, line);
    else if (title !== -1) lines.splice(title + 1, 0, "", line);
    else lines.unshift(line, "");
  }
  return lines.join(eol);
}

/**
 * Set or clear the task file's `**Feature:**` line (outside code fences) —
 * the plan→feature edge an epic carries. `undefined` removes it; otherwise
 * it is replaced, or inserted after `**Parent:**` / `**Depends on:**`
 * (else after the `# ` title, else at the top).
 */
export function setFeatureLine(text: string, feature: string | undefined): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const line = `**Feature:** ${feature ?? ""}`;
  let inFence = false;
  let at = -1;
  let after = -1;
  let title = -1;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (at === -1 && /^\*\*Feature:\*\*/i.test(l)) at = i;
    if (/^\*\*(Depends on|Parent):\*\*/i.test(l)) after = i;
    if (title === -1 && /^#\s/.test(l)) title = i;
  });
  if (at !== -1) {
    if (feature === undefined) lines.splice(at, 1);
    else lines[at] = line;
  } else if (feature !== undefined) {
    if (after !== -1) lines.splice(after + 1, 0, line);
    else if (title !== -1) lines.splice(title + 1, 0, "", line);
    else lines.unshift(line, "");
  }
  return lines.join(eol);
}

/**
 * Set or clear the task file's `**Relates:**` line (outside code fences).
 * `[]` removes it; otherwise it is replaced, or inserted after
 * `**Parent:**` / `**Depends on:**` (else after the `# ` title, else at the top).
 */
export function setRelatesLine(text: string, relates: string[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const line = `**Relates:** ${relates.join(", ")}`;
  let inFence = false;
  let at = -1;
  let after = -1;
  let title = -1;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (at === -1 && /^\*\*Relates:\*\*/i.test(l)) at = i;
    if (/^\*\*(Depends on|Parent|Feature):\*\*/i.test(l)) after = i;
    if (title === -1 && /^#\s/.test(l)) title = i;
  });
  if (at !== -1) {
    if (relates.length === 0) lines.splice(at, 1);
    else lines[at] = line;
  } else if (relates.length) {
    if (after !== -1) lines.splice(after + 1, 0, line);
    else if (title !== -1) lines.splice(title + 1, 0, "", line);
    else lines.unshift(line, "");
  }
  return lines.join(eol);
}

/**
 * Set or clear the task file's `**Found by:**` line (outside code fences).
 * Same rules as setRelatesLine; inserted after `**Relates:**` when present.
 */
export function setFoundByLine(text: string, foundBy: string[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const line = `**Found by:** ${foundBy.join(", ")}`;
  let inFence = false;
  let at = -1;
  let after = -1;
  let title = -1;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (at === -1 && /^\*\*Found by:\*\*/i.test(l)) at = i;
    if (/^\*\*(Depends on|Parent|Feature|Relates):\*\*/i.test(l)) after = i;
    if (title === -1 && /^#\s/.test(l)) title = i;
  });
  if (at !== -1) {
    if (foundBy.length === 0) lines.splice(at, 1);
    else lines[at] = line;
  } else if (foundBy.length) {
    if (after !== -1) lines.splice(after + 1, 0, line);
    else if (title !== -1) lines.splice(title + 1, 0, "", line);
    else lines.unshift(line, "");
  }
  return lines.join(eol);
}

/**
 * Headings the item/task files manage — draft edits may not rewrite
 * these. The kernel-owned headings plus every record-stream id the pack
 * declares (`## Review`, `## Handoff`, `## Log`, …) — the stream names
 * are pack data, so the set is derived, not spelled.
 */
export const PROTECTED_SECTIONS = new Set([
  "artifacts",
  "notes",
  "evidence",
  "walkthrough",
  "history",
  ...(PACK.records ?? []).map((r) => r.id),
]);

/**
 * Replace the body of the last `## <heading>` section (outside code fences);
 * no such section → appended at the end (same shape appendSection produces).
 */
export function replaceSection(text: string, heading: string, body: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let at = -1;
  const headings: number[] = [];
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (/^##\s/.test(l)) headings.push(i);
    if (new RegExp(`^##\\s+${heading}\\s*$`, "i").test(l)) at = i;
  });
  const content = body.replace(/\s+$/, "").split(/\r?\n/);
  if (at === -1) {
    return [text.replace(/\s+$/, ""), "", `## ${heading}`, "", ...content, ""].join(eol);
  }
  const next = headings.find((h) => h > at) ?? lines.length;
  return [...lines.slice(0, at + 1), "", ...content, "", ...lines.slice(next)].join(eol);
}

/**
 * Replace the task file's `**Touches:**` line (outside code fences). No such
 * line → inserted after `**Depends on:**` / `**Parent:**`, else after the
 * `# ` title, else at the top.
 */
export function setTouches(text: string, touches: string[]): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const line = `**Touches:** ${touches.length ? touches.join("; ") : "TBD"}`;
  let inFence = false;
  let at = -1;
  let after = -1;
  let title = -1;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (at === -1 && /^\*\*Touches:\*\*/i.test(l)) at = i;
    if (/^\*\*(Depends on|Parent|Feature|Relates|Found by):\*\*/i.test(l)) after = i;
    if (title === -1 && /^#\s/.test(l)) title = i;
  });
  if (at !== -1) lines[at] = line;
  else if (after !== -1) lines.splice(after + 1, 0, line);
  else if (title !== -1) lines.splice(title + 1, 0, "", line);
  else lines.unshift(line, "");
  return lines.join(eol);
}

/** The body of the last `## <heading>` section (outside code fences), or undefined. */
export function sectionBody(text: string, heading: string): string | undefined {
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let at = -1;
  const headings: number[] = [];
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (/^##\s/.test(l)) headings.push(i);
    if (new RegExp(`^##\\s+${heading}\\s*$`, "i").test(l)) at = i;
  });
  if (at === -1) return undefined;
  const end = headings.find((h) => h > at) ?? lines.length;
  return lines.slice(at + 1, end).join("\n");
}

/**
 * Remove the lines matching `pred` from the last `## <heading>` section
 * (outside code fences). Returns the new text, or undefined when no line
 * matched. A section left empty keeps its heading.
 */
export function removeSectionLines(
  text: string,
  heading: string,
  pred: (line: string) => boolean,
): string | undefined {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let at = -1;
  const headings: number[] = [];
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (/^##\s/.test(l)) headings.push(i);
    if (new RegExp(`^##\\s+${heading}\\s*$`, "i").test(l)) at = i;
  });
  if (at === -1) return undefined;
  const next = headings.find((h) => h > at) ?? lines.length;
  let end = next;
  while (end - 1 > at && lines[end - 1].trim() === "") end--;
  const body = lines.slice(at + 1, end);
  const kept = body.filter((l) => !pred(l));
  if (kept.length === body.length) return undefined;
  const after = lines.slice(next);
  const out = [
    ...lines.slice(0, at + 1),
    ...(kept.length ? ["", ...kept] : []),
    ...(after.length ? ["", ...after] : [""]),
  ];
  return out.join(eol);
}

/** Remove a whole `## <heading>` section (heading included). No such section → text unchanged. */
export function removeSection(text: string, heading: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let at = -1;
  const headings: number[] = [];
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (/^##\s/.test(l)) headings.push(i);
    if (new RegExp(`^##\\s+${heading}\\s*$`, "i").test(l)) at = i;
  });
  if (at === -1) return text;
  const next = headings.find((h) => h > at) ?? lines.length;
  const out = [...lines.slice(0, at), ...lines.slice(next)];
  return out.join(eol);
}

/** Header of a daemon-written note block: `**YYYY-MM-DD HH:MM · who**`. */
const NOTE_HEADER = /^\*\*(\d{4}-\d\d-\d\d \d\d:\d\d) · (\S+)\*\*\s*$/;

/**
 * Remove one daemon-written note block — its `**ts · who**` header through
 * the line before the next header or the section end — from the file's
 * `## Notes` section (the same block `appendNote` wrote). `body`, when
 * given, disambiguates two notes by the same author in the same minute.
 * Returns the new text, or `undefined` when there is no such block.
 */
export function removeNote(text: string, note: { ts: string; who: string; body?: string }): string | undefined {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  // the last ## Notes outside fences, and where it ends (same scan as appendNote)
  let inFence = false;
  let notesAt = -1;
  const headings: number[] = [];
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) return;
    if (/^##\s/.test(l)) headings.push(i);
    if (/^##\s+notes\s*$/i.test(l)) notesAt = i;
  });
  if (notesAt === -1) return undefined;
  const end = headings.find((h) => h > notesAt) ?? lines.length;
  // note headers inside the section (a body may hold a fence with lookalikes)
  const heads: number[] = [];
  inFence = false;
  lines.forEach((l, i) => {
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence || i <= notesAt || i >= end) return;
    if (NOTE_HEADER.test(l.trim())) heads.push(i);
  });
  const cand = heads.filter((h) => {
    const m = NOTE_HEADER.exec(lines[h].trim())!;
    return m[1] === note.ts && m[2] === note.who;
  });
  if (!cand.length) return undefined;
  let h = cand[0];
  if (cand.length > 1) {
    if (note.body === undefined) return undefined;
    const want = note.body.trim();
    const hit = cand.find((c) =>
      lines.slice(c + 1, heads.find((x) => x > c) ?? end).join("\n").trim() === want,
    );
    if (hit === undefined) return undefined;
    h = hit;
  }
  // drop [h, next header | section end); the blank line before h stays as the separator
  const blockEnd = heads.find((x) => x > h) ?? end;
  const kept = [...lines.slice(0, h), ...lines.slice(blockEnd)];
  const end2 = end - (blockEnd - h);
  // tidy: collapse blank runs inside the section, single blank before what follows
  const sec: string[] = [];
  for (const l of kept.slice(notesAt + 1, end2)) {
    if (l.trim() === "" && sec.length && sec[sec.length - 1].trim() === "") continue;
    sec.push(l);
  }
  while (sec.length && sec[sec.length - 1].trim() === "") sec.pop();
  const tail = kept.slice(end2);
  const tailHasContent = tail.some((l) => l.trim() !== "");
  const out = [
    ...kept.slice(0, notesAt + 1),
    ...sec,
    ...(tailHasContent ? ["", ...tail] : tail.slice(-1)),
  ].join(eol);
  return text.endsWith("\n") && !out.endsWith(eol) ? out + eol : out;
}

/** Workspace-relative path with `/` separators — the same on every machine. */
export function toSourcePath(root: string, abs: string): string {
  return relative(root, abs).split(sep).join("/");
}

export interface ResolvedSource {
  /** workspace-relative path where the file was found */
  path: string;
  text: string;
  /** true when the file is no longer at the recorded `source` path */
  moved: boolean;
}

/**
 * Find an item's task file: the recorded path when it still carries this id
 * (or no tag at all), else any `.md` under the root tagged `te: <id>` — a
 * main file is preferred over a simple companion (`.simple.md` /
 * `-simplified.md`). Dot-dirs (the plans
 * dir, .git) are never searched.
 */
export async function resolveSource(
  root: string,
  id: string,
  recorded: string | undefined,
  opts: { simple?: boolean } = {},
): Promise<ResolvedSource | undefined> {
  if (recorded) {
    const abs = join(root, recorded);
    if (existsSync(abs)) {
      const text = await readFile(abs, "utf8");
      const tag = readTeTag(text);
      if (tag === undefined || tag === id) return { path: recorded, text, moved: false };
    }
  }
  const hits: ResolvedSource[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.toLowerCase().endsWith(".md")) {
        const text = await readFile(p, "utf8");
        if (readTeTag(text) === id) hits.push({ path: toSourcePath(root, p), text, moved: true });
      }
    }
  };
  if (existsSync(root)) await walk(root);
  const isSimple = (h: ResolvedSource) => SIMPLE_SUFFIX.test(h.path);
  return hits.find((h) => isSimple(h) === Boolean(opts.simple)) ?? (opts.simple ? undefined : hits[0]);
}

/**
 * The sync sibling of resolveSource's first step — the recorded path
 * only. A file that moved shows nothing; callers that need the
 * moved-file walk use the async resolveSource (TE-0344).
 */
export function resolveSourceSync(
  root: string,
  id: string,
  recorded: string | undefined,
): ResolvedSource | undefined {
  if (!recorded) return undefined;
  const abs = join(root, recorded);
  if (!existsSync(abs)) return undefined;
  const text = readFileSync(abs, "utf8");
  const tag = readTeTag(text);
  if (tag !== undefined && tag !== id) return undefined;
  return { path: recorded, text, moved: false };
}

/** `*` (no `/`), `**` (any depth) and `?` glob → anchored RegExp. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      // `**/` matches zero or more directories
      re += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** First `# ` heading outside frontmatter and code fences — the task title. */
export function taskFileTitle(text: string): string | undefined {
  const body = stripFrontmatter(text);
  let inFence = false;
  for (const l of body.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(l)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#\s+(.+?)\s*$/.exec(l);
    if (m) return m[1];
  }
  return undefined;
}

export interface TaskTreeScan {
  /** te id → workspace-relative paths of files tagged with it */
  tagged: Map<string, string[]>;
  /** `.md` files without a `te:` tag (ignore globs applied) */
  untracked: string[];
  /** workspace-relative path → `# ` title, for every tagged task file */
  titles?: Map<string, string>;
}

/**
 * TE-0812: folders that never hold task files — dependency trees, and the
 * code checkouts agents park in <task folder>/worktrees/. The scan and the
 * overlay watcher both skip them, so a worktree cannot eat the user's
 * inotify watches or list its README files as untracked tasks.
 */
export function isForeignTaskDir(root: string, parent: string, name: string): boolean {
  return name === "node_modules" || (name === "worktrees" && parent === root);
}

/** Every `.md` under the root (dot-dirs skipped), split into tagged / untagged. */
export async function scanTaskTree(root: string, ignore: string[] = []): Promise<TaskTreeScan> {
  const ig = ignore.map(globToRegExp);
  const tagged = new Map<string, string[]>();
  const titles = new Map<string, string>();
  const untracked: string[] = [];
  // TE-0757: collect the candidate paths during the walk, then read them
  // all at once — awaited one file at a time this scan was a ~12 s start-up
  // step on a 4k-file task tree. Results still process in walk order.
  const files: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) {
        // TE-0746: <task folder>/skills/ holds workspace skills — never task files
        if (d === root && e.name === "skills") continue;
        if (isForeignTaskDir(root, d, e.name)) continue;
        await walk(p);
      } else if (e.name.toLowerCase().endsWith(".md")) {
        // machines/*.machine.md (+ *.machine.trans.md), envs/*.env.md and
        // the playbook note files ops/*.notes.md (GL-0297) are ops
        // documents (DESIGN §14.6), not task files — never tagged, never
        // "untracked". apps/*.app.md are apps-pack documents (TE-0329) and
        // rules/*.rule.md the general-rule documents (TE-0431) — indexed
        // by their pack when it is loaded, never task files.
        if (/\.(machine|env|app|rule)\.md$/i.test(e.name) || /\.machine\.trans\.md$/i.test(e.name)) continue;
        // DISC-NN-<slug>.transcript.md — a discussion's raw transcript,
        // part of the item, never a task file of its own
        if (TRANSCRIPT_SUFFIX.test(e.name)) continue;
        const rel = toSourcePath(root, p);
        if (/^ops\/[^/]+\.notes\.md$/i.test(rel)) continue;
        // repos/<repo>.context.md — per-repo context cards (GL-0355),
        // tool-managed, not task files
        if (/^repos\//i.test(rel)) continue;
        files.push(p);
      }
    }
  };
  if (existsSync(root)) await walk(root);
  const texts = await Promise.all(files.map((f) => readFile(f, "utf8")));
  for (let i = 0; i < files.length; i++) {
    const rel = toSourcePath(root, files[i]);
    const text = texts[i];
    const tag = readTeTag(text);
    if (tag) {
      tagged.set(tag, [...(tagged.get(tag) ?? []), rel]);
      const t = taskFileTitle(text);
      if (t !== undefined) titles.set(rel, t);
    } else if (!ig.some((r) => r.test(rel))) untracked.push(rel);
  }
  untracked.sort();
  return { tagged, untracked, titles };
}

export interface OverlayFinding {
  kind: "untracked_task_file" | "missing_source" | "duplicate_tag" | "unknown_tag" | "title_mismatch";
  severity: "error" | "warning" | "info";
  item?: string;
  path?: string;
  message: string;
}

export interface SourceMove {
  id: string;
  source?: string;
  simple_source?: string;
}

/**
 * Compare a task-tree scan with the items' recorded sources: files that
 * moved (→ new `source`), files that vanished, one id tagged on two files
 * (a copied task file), tags of unknown ids, and untracked task files.
 * Pure — the caller applies the moves.
 */
export function overlayReport(
  scan: TaskTreeScan,
  items: Array<{ id: string; title?: string; source?: string; simple_source?: string }>,
): { moves: SourceMove[]; findings: OverlayFinding[] } {
  const moves: SourceMove[] = [];
  const findings: OverlayFinding[] = [];
  const known = new Set(items.map((i) => i.id));
  const untracked = new Set(scan.untracked);
  const isSimple = (p: string) => SIMPLE_SUFFIX.test(p);

  for (const it of items) {
    if (!it.source) continue;
    const paths = scan.tagged.get(it.id) ?? [];
    const move: SourceMove = { id: it.id };
    const slots: Array<["source" | "simple_source", string | undefined, string[]]> = [
      ["source", it.source, paths.filter((p) => !isSimple(p))],
      ["simple_source", it.simple_source, paths.filter(isSimple)],
    ];
    // a source that is itself a simple companion (no main file) lives in `source`
    if (isSimple(it.source)) {
      slots[0][2] = paths.filter(isSimple);
      slots.pop();
    }
    for (const [key, recorded, found] of slots) {
      if (!recorded) continue;
      if (found.includes(recorded)) {
        if (found.length > 1) {
          findings.push({
            kind: "duplicate_tag",
            severity: "error",
            item: it.id,
            path: found.filter((p) => p !== recorded).join(", "),
            message: `te: ${it.id} also tagged on ${found.filter((p) => p !== recorded).join(", ")} — copied task file? give the copy its own id (remove the te: line)`,
          });
        }
        continue;
      }
      // the tag wins: a new untagged file at the old path is a different task
      if (found.length === 1) move[key] = found[0];
      else if (found.length === 0 && untracked.has(recorded)) {
        // the recorded file still exists, untagged: still tracked by path
        untracked.delete(recorded);
      } else if (found.length > 1) {
        findings.push({
          kind: "duplicate_tag",
          severity: "error",
          item: it.id,
          path: found.join(", "),
          message: `${it.id} moved, but te: ${it.id} is on ${found.length} files: ${found.join(", ")}`,
        });
      } else {
        findings.push({
          kind: "missing_source",
          severity: key === "source" ? "warning" : "info",
          item: it.id,
          path: recorded,
          message: `${it.id} task file ${recorded} is gone (deleted, or not pulled yet)`,
        });
      }
    }
    // a plain-English companion added later (by hand or by an agent) and
    // tagged with this id: adopt it as the item's simple_source
    if (!it.simple_source && !isSimple(it.source)) {
      const simples = paths.filter(isSimple);
      if (simples.length === 1) move.simple_source = simples[0];
      else if (simples.length > 1) {
        findings.push({
          kind: "duplicate_tag",
          severity: "warning",
          item: it.id,
          path: simples.join(", "),
          message: `${it.id} has ${simples.length} simple companions tagged te: ${it.id}: ${simples.join(", ")} — keep one`,
        });
      }
    }
    if (move.source !== undefined || move.simple_source !== undefined) moves.push(move);
    // the record's title and the task file's `# ` heading must agree — a
    // sync that landed a different item's file under this id shows here
    if (it.title !== undefined && it.source && !isSimple(it.source)) {
      const current = move.source ?? it.source;
      const fileTitle = scan.titles?.get(current) ??
        (scan.tagged.get(it.id) ?? []).filter((p) => !isSimple(p)).map((p) => scan.titles?.get(p)).find((t) => t !== undefined);
      if (fileTitle !== undefined && fileTitle.trim() !== it.title.trim()) {
        findings.push({
          kind: "title_mismatch",
          severity: "warning",
          item: it.id,
          path: it.source,
          message: `${it.id} record title '${it.title}' differs from ${it.source} title '${fileTitle}' — one of them came from another machine's item`,
        });
      }
    }
  }

  for (const [id, paths] of scan.tagged) {
    if (known.has(id)) continue;
    for (const p of paths) {
      findings.push({
        kind: "unknown_tag",
        severity: "warning",
        path: p,
        message: `${p} is tagged te: ${id}, which is not in this workspace — pull the plans first?`,
      });
    }
  }
  for (const p of untracked) {
    findings.push({
      kind: "untracked_task_file",
      severity: "info",
      path: p,
      message: `untracked task file ${p} — te import it, or add it to ignore`,
    });
  }
  return { moves, findings };
}
