import YAML from "yaml";
import { ParseError, ConflictMarkersError } from "../model/errors.js";
import { ItemMeta, Check, type Artifact, type Section } from "../model/index.js";
import { normalizeDomains } from "../domains/domains.js";
import { z, type ZodTypeAny } from "zod";

export interface ParsedFile<T> {
  meta: T;
  /** Body text before the first `## ` heading (usually just a blank line). */
  preamble: string;
  sections: Section[];
  /**
   * SC-11 / TE-0345: the `version` values a union-merged frontmatter
   * carried, in file order — set only when duplicate keys were resolved
   * (unionTolerant callers). The index flags the file `unioned_record`
   * until a normalising write rewrites it.
   */
  unionedVersions?: number[];
  /** Originals captured at parse time for stable round-trips. */
  raw: { text: string; frontmatter: string; body: string; meta: T; eol: "\n" | "\r\n" };
}

/** Known-meta key order for canonical re-emission; extras keep insertion order. */
const META_KEY_ORDER = [
  "id",
  "type",
  "title",
  "status",
  "project",
  "domains",
  "targets",
  "depends_on",
  "parent",
  "relates",
  "found_by",
  "priority",
  "version",
  "created",
  "updated",
  "legacy_id",
  "imported_from",
  "source",
  "simple_source",
  "unblocks_on",
  "archived",
  "archived_at",
  "star_color",
  "starred_at",
  "question",
  "ai_review",
];

const CONFLICT_RE = /^(<{7}|={7}|>{7})( |$)/m;

function splitSections(body: string): { preamble: string; sections: Section[] } {
  const lines = body.split(/(?<=^|\n)(?=## )/);
  let preamble = "";
  const sections: Section[] = [];
  for (const chunk of lines) {
    if (chunk.startsWith("## ")) {
      const nl = chunk.indexOf("\n");
      const heading = (nl === -1 ? chunk.slice(3) : chunk.slice(3, nl)).trimEnd();
      const bodyText = nl === -1 ? "" : chunk.slice(nl + 1);
      sections.push({ heading, body: bodyText });
    } else {
      preamble = chunk;
    }
  }
  return { preamble, sections };
}

/** Options for parseMarkdown. */
export interface ParseOptions {
  /**
   * SC-11 / TE-0345: tolerate the duplicate top-level keys a union merge
   * leaves in an item record — keep the values of the side holding the
   * highest `version`. Item files only; other records stay strict.
   */
  unionTolerant?: boolean;
}

/**
 * Frontmatter of a union-merged item record. merge=union keeps the changed
 * lines of both postimages — a key the two machines changed lands twice,
 * ours first then theirs, the same order inside every conflicted hunk. The
 * occurrence position holding the highest `version` therefore picks the
 * record the whole file resolves to; a key changed on one side only
 * appears once and is kept untouched. When `version` itself is not
 * duplicated the positions cannot be told apart and the last occurrence
 * wins — the usual YAML duplicate-key rule.
 * Returns the deduplicated meta plus the `version` values seen in file
 * order so the caller can flag the file for repair.
 */
function unionedFrontmatterMeta(
  frontmatter: string,
  path?: string,
): { raw: unknown; unionedVersions?: number[] } {
  const doc = YAML.parseDocument(frontmatter, { uniqueKeys: false });
  const fatal = doc.errors.filter((e) => e.code !== "DUPLICATE_KEY");
  if (fatal.length) {
    throw new ParseError(`frontmatter does not validate: ${fatal[0].message}`, path);
  }
  const map = doc.contents;
  if (!map || !YAML.isMap(map)) return { raw: doc.toJS() ?? {} };
  // the pair indices of each top-level key, in file order
  const groups = new Map<string, number[]>();
  map.items.forEach((pair, i) => {
    const key = pair.key;
    const name =
      key === null || key === undefined ? "" : String(YAML.isScalar(key) ? key.value : key);
    const g = groups.get(name) ?? [];
    g.push(i);
    groups.set(name, g);
  });
  if (![...groups.values()].some((g) => g.length > 1)) return { raw: doc.toJS() ?? {} };
  const versions = (groups.get("version") ?? []).map((i) => {
    const v = map.items[i].value;
    return YAML.isScalar(v) ? Number(v.value) : NaN;
  });
  // the winning occurrence position: the one holding the highest version —
  // -1 means "no duplicated version to judge by" → last occurrence wins
  let win = -1;
  if (versions.length > 1) {
    let best = -Infinity;
    versions.forEach((v, pos) => {
      if (v > best) {
        best = v;
        win = pos;
      }
    });
  }
  const keep = new Set<number>();
  for (const g of groups.values()) {
    keep.add(g[win >= 0 ? Math.min(win, g.length - 1) : g.length - 1]);
  }
  map.items = map.items.filter((_, i) => keep.has(i));
  return { raw: doc.toJS() ?? {}, unionedVersions: versions };
}

/**
 * Parse `<frontmatter yaml>\n<body markdown>` into {meta, preamble, sections}.
 * Files containing git conflict markers throw ConflictMarkersError — they are
 * never parsed and therefore never rewritten (DESIGN §6.2, §6.5).
 */
export function parseMarkdown<S extends ZodTypeAny>(
  text: string,
  schema: S,
  path?: string,
  opts?: ParseOptions,
): ParsedFile<z.output<S>> {
  if (CONFLICT_RE.test(text)) throw new ConflictMarkersError(path);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const m = /^---\r?\n/.exec(text);
  if (!m) throw new ParseError("missing frontmatter (expected leading '---')", path);
  const rest = text.slice(m[0].length);
  const end = /^---[ \t]*\r?\n/m.exec(rest) ?? /^---[ \t]*$/m.exec(rest);
  if (!end) throw new ParseError("unterminated frontmatter", path);
  const frontmatter = rest.slice(0, end.index);
  const body = rest.slice(end.index + end[0].length);
  let meta: z.output<S>;
  let unionedVersions: number[] | undefined;
  try {
    let rawMeta: unknown;
    if (opts?.unionTolerant) {
      const r = unionedFrontmatterMeta(frontmatter, path);
      rawMeta = r.raw;
      unionedVersions = r.unionedVersions;
    } else {
      rawMeta = YAML.parse(frontmatter) ?? {};
    }
    meta = schema.parse(rawMeta);
  } catch (e) {
    if (e instanceof ParseError) throw e;
    throw new ParseError(
      `frontmatter does not validate: ${e instanceof Error ? e.message : String(e)}`,
      path,
    );
  }
  const { preamble, sections } = splitSections(body);
  return {
    meta,
    preamble,
    sections,
    unionedVersions,
    raw: { text, frontmatter, body, meta: structuredClone(meta), eol },
  };
}

export interface ParsedItemFile extends ParsedFile<ItemMeta> {
  /** `## Artifacts` lines parsed into entries (see parseArtifacts). */
  artifacts: Artifact[];
  /** `## Checks` entries parsed at index time (GL-0348; overlay items carry [] — their checks live in the task file). */
  checks: Check[];
}

/**
 * A document node's frontmatter (TE-0325 / K-e): an open record — the
 * pack's field set is the vocabulary, the kernel keeps every key it
 * stores. Item/decision files keep their own stricter schemas.
 */
export const DocMeta = z.record(z.unknown());
export type DocMeta = z.infer<typeof DocMeta>;

/**
 * Parse a document file a pack type's `files:` glob names (TE-0325 / K-e)
 * — frontmatter for the fields, the body for the sections. The same
 * frontmatter/conflict-marker rules item files follow apply here; a file
 * that fails them throws and lands in the index's invalidFiles as a
 * finding, never a load refusal.
 */
export const parseDocFile = (text: string, path?: string): ParsedFile<DocMeta> =>
  parseMarkdown(text, DocMeta, path);

const ARTIFACT_LINE = /^-\s+(\S+)\s+[—–]\s+(.+?)\s*$/;

/**
 * Parse the `## Artifacts` list — one file per line:
 * `- <path under .artifacts/> — <caption> [#domain ...] [!sensitive]`.
 * Trailing #tags are the artifact's own domains; `!sensitive` marks private
 * content. A line with no #tag inherits `itemDomains` (the item's domains).
 * Lines that do not match the format are skipped.
 */
export function parseArtifacts(body: string | undefined, itemDomains: string[] = []): Artifact[] {
  const out: Artifact[] = [];
  if (!body) return out;
  for (const raw of body.split(/\r?\n/)) {
    const m = ARTIFACT_LINE.exec(raw.trim());
    if (!m) continue;
    const tokens = m[2].split(/\s+/);
    const own: string[] = [];
    let sensitive = false;
    let t: string | undefined;
    while ((t = tokens.pop()) !== undefined) {
      if (t === "!sensitive") sensitive = true;
      else if (/^#\S+$/.test(t)) own.unshift(t);
      else {
        tokens.push(t);
        break;
      }
    }
    out.push({
      path: m[1],
      caption: tokens.join(" "),
      domains: own.length ? normalizeDomains(own) : [...itemDomains],
      sensitive,
    });
  }
  return out;
}

export const parseItemFile = (text: string, path?: string): ParsedItemFile => {
  const doc = parseMarkdown(text, ItemMeta, path, { unionTolerant: true });
  return {
    ...doc,
    artifacts: parseArtifacts(getSection(doc, "artifacts"), doc.meta.domains),
    checks: parseChecks(getSection(doc, "checks"), path),
  };
};

/**
 * Parse a `## Checks` body (GL-0348): a YAML list of {name, repo, run,
 * timeout, expect_exit}. Absent or empty → []. A section that is present
 * but not a valid list throws — the file is machine-managed, so a bad
 * hand-edit must be loud (invalid file → `te validate`), not silent.
 */
export function parseChecks(body: string | undefined, path?: string): Check[] {
  if (!body || !body.trim()) return [];
  let raw: unknown;
  try {
    raw = YAML.parse(body);
  } catch (e) {
    throw new ParseError(
      `## Checks does not parse as a YAML list: ${e instanceof Error ? e.message : String(e)}`,
      path,
    );
  }
  if (raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new ParseError("## Checks must be a YAML list of checks", path);
  }
  return raw.map((entry, i) => {
    const parsed = Check.safeParse(entry);
    if (!parsed.success) {
      throw new ParseError(
        `## Checks entry ${i + 1}: ${parsed.error.issues.map((x) => `${x.path.join(".") || "entry"} ${x.message}`).join("; ")}`,
        path,
      );
    }
    return parsed.data;
  });
}

/** Render a `## Checks` body from checks (inverse of parseChecks). */
export function renderChecks(checks: Check[]): string {
  if (!checks.length) return "";
  return `${YAML.stringify(checks).trimEnd()}\n`;
}

function orderedMeta(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const put = (k: string) => {
    const v = meta[k];
    if (v === undefined) return;
    if (Array.isArray(v) && v.length === 0) return; // drop schema-default empties
    out[k] = v;
  };
  for (const k of META_KEY_ORDER) if (k in meta) put(k);
  for (const k of Object.keys(meta)) if (!(k in out)) put(k);
  return out;
}

/** Canonical frontmatter emission: fixed key order, flow-style arrays. */
export function emitFrontmatter(meta: object): string {
  const doc = new YAML.Document(orderedMeta(meta as Record<string, unknown>));
  const map = doc.contents;
  if (map && YAML.isMap(map)) {
    for (const pair of map.items) {
      if (pair.value && YAML.isSeq(pair.value)) pair.value.flow = true;
    }
  }
  return `---\n${doc.toString({ flowCollectionPadding: false })}---\n`;
}

function joinBody(preamble: string, sections: Section[]): string {
  return preamble + sections.map((s) => `## ${s.heading}\n${s.body}`).join("");
}

/**
 * Serialize back to text. Untouched files emit the original bytes
 * (byte-identical round-trip, minimal git diffs). Changed meta is re-emitted
 * canonically; changed sections keep their verbatim content; original EOL
 * style is preserved.
 */
export function serializeMarkdown<T>(doc: ParsedFile<T>): string {
  const body = joinBody(doc.preamble, doc.sections);
  const metaChanged = JSON.stringify(doc.meta) !== JSON.stringify(doc.raw.meta);
  const bodyChanged = body !== doc.raw.body;
  if (!metaChanged && !bodyChanged) return doc.raw.text;
  const fm = metaChanged ? emitFrontmatter(doc.meta as object) : `---\n${doc.raw.frontmatter}---\n`;
  let out = fm + (bodyChanged ? body : doc.raw.body);
  if (doc.raw.eol === "\r\n") out = out.replace(/(?<!\r)\n/g, "\r\n");
  return out;
}

/**
 * The record's canonical text with unique frontmatter keys — the
 * normalisation a union-merged file needs (TE-0345). Same output a store
 * write emits after a meta change: canonical frontmatter, verbatim body,
 * original EOL style. A file with conflict markers never reaches here —
 * its parse throws first.
 */
export function normalizedItemText(doc: ParsedItemFile): string {
  let out = emitFrontmatter(doc.meta) + doc.raw.body;
  if (doc.raw.eol === "\r\n") out = out.replace(/(?<!\r)\n/g, "\r\n");
  return out;
}

export function getSection<T>(doc: ParsedFile<T>, heading: string): string | undefined {
  return doc.sections.find((s) => s.heading.toLowerCase() === heading.toLowerCase())?.body;
}

export function setSection<T>(doc: ParsedFile<T>, heading: string, body: string): void {
  const s = doc.sections.find((x) => x.heading.toLowerCase() === heading.toLowerCase());
  if (s) s.body = body;
  else doc.sections.push({ heading, body });
}

/** Append text at the end of a section (creates it if missing). */
export function appendToSection<T>(doc: ParsedFile<T>, heading: string, text: string): void {
  const s = doc.sections.find((x) => x.heading.toLowerCase() === heading.toLowerCase());
  if (!s) {
    doc.sections.push({ heading, body: text.endsWith("\n") ? text : text + "\n" });
    return;
  }
  if (!s.body.endsWith("\n") && s.body.length > 0) s.body += "\n";
  s.body += text.endsWith("\n") ? text : text + "\n";
}

/** Append a line at the end of `## Log` (creates the section if missing). */
export function appendLog<T>(doc: ParsedFile<T>, line: string): void {
  const s = doc.sections.find((x) => x.heading.toLowerCase() === "log");
  if (!s) {
    doc.sections.push({ heading: "Log", body: `${line}\n` });
    return;
  }
  if (!s.body.endsWith("\n") && s.body.length > 0) s.body += "\n";
  s.body += `${line}\n`;
}
