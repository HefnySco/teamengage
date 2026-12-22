import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import YAML from "yaml";
import { ParseError } from "../model/errors.js";
import { parsePackDocFile } from "./markdown.js";
import { globToRegExp } from "./source.js";
import { initialStatusOf, type Pack } from "../pack/index.js";
import type { Section } from "../model/index.js";

/** Shared document-node parsing (TE-0325 / K-e, TE-0474 / K9-1). */

export interface DocumentNodeData {
  meta: Record<string, unknown>;
  /** the document fields before derived id/type/status/default plumbing */
  source: Record<string, unknown>;
  storedFields: Set<string>;
  preamble: string;
  sections: Section[];
  /** the derived file-byte hash, present whether or not the document parses */
  sha256?: string;
}

/** Lowercase kebab conversion for document node ids — input is converted, never refused. */
export function documentKebab(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The node id a document file carries when its metadata omits the id: the
 * basename minus the glob's file suffix (`apps/de_comm.app.md` → `de_comm`).
 */
export function documentFileId(fileName: string, glob: string): string {
  const suffix = basename(glob).replace(/^[*?]+/, "");
  if (suffix && fileName.endsWith(suffix)) return fileName.slice(0, -suffix.length);
  return fileName.replace(/\.md$/i, "");
}

/** The directory a document glob is walked from — its literal leading path. */
export function documentGlobDir(taskFolder: string, glob: string): string {
  const lit = glob.slice(0, glob.search(/[*?]/) === -1 ? glob.length : glob.search(/[*?]/));
  const cut = lit.lastIndexOf("/");
  return join(taskFolder, cut === -1 ? "." : lit.slice(0, cut));
}

/**
 * Parse document text into node fields using the type's declared document
 * form. The parse derives never-written fields (`id`, `type`, `status`,
 * `sha256`) but does not change the source text.
 */
export function documentNodeFromText(
  text: string,
  file: string,
  pack: Pack,
  type: Pack["types"][number],
): DocumentNodeData {
  const doc = parsePackDocFile(text, file, type.document?.form ?? "markdown");
  // TE-0817: the status line's value is case-insensitive — convert it,
  // never refuse it (a SKILL.md may say `status: Done`)
  if (typeof doc.meta.status === "string") {
    doc.meta.status = doc.meta.status.trim().toLowerCase();
  }
  const source = { ...doc.meta } as Record<string, unknown>;
  const meta = { ...doc.meta } as Record<string, unknown>;
  const storedFields = new Set(Object.keys(meta));
  if ((meta.id === undefined || meta.id === null) && type.document?.id !== undefined) {
    meta.id = meta[type.document.id];
  }
  if (meta.id === undefined || meta.id === null)
    meta.id = documentFileId(basename(file), type.files!);
  if (typeof meta.id === "string" && type.document?.id_case === "kebab")
    meta.id = documentKebab(meta.id);
  if (typeof meta.id !== "string" || !meta.id) throw new Error("document node has no usable 'id'");
  let sha256: string | undefined;
  if (type.document?.sha256 !== undefined) {
    sha256 = createHash("sha256").update(text).digest("hex");
    meta[type.document.sha256] = sha256;
  }
  meta.type = type.id;
  meta.status ??= initialStatusOf(pack, type.id);
  for (const [field, spec] of Object.entries(pack.fields)) {
    if (meta[field] === undefined && spec.default !== undefined)
      meta[field] = structuredClone(spec.default);
  }
  meta.depends_on ??= [];
  meta.relates ??= [];
  meta.targets ??= [];
  meta.domains ??= [];
  return { meta, source, storedFields, preamble: doc.preamble, sections: doc.sections, sha256 };
}

export interface FrontmatterEdit<T> {
  /** the edited file text, or the original text when the metadata did not change */
  text: string;
  /** true when the edit changed the frontmatter value */
  changed: boolean;
  /** the callback's return value */
  value: T;
}

const stableYamlValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(stableYamlValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = stableYamlValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
};

const stableYaml = (value: unknown): string => JSON.stringify(stableYamlValue(value)) ?? "";

const leadingSpaces = (line: string): number => line.length - line.trimStart().length;

/**
 * Infer the frontmatter's list layout from its first block sequence. YAML
 * stores no layout fact in the semantic document, so the writer chooses the
 * nearest compact style instead of forcing the library default on every file.
 */
function frontmatterYamlLayout(frontmatter: string): { indent: number; indentSeq: boolean } {
  const lines = frontmatter.split(/\r?\n/);
  let indentWidth = 2;
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const spaces = leadingSpaces(line);
    if (spaces > 0) {
      indentWidth = spaces;
      break;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const key = /^(\s*)[^\s#-][^:]*:[ \t]*(?:#.*)?$/.exec(line);
    if (!key) continue;
    const keyIndent = key[1].length;
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (!next.trim() || next.trimStart().startsWith("#")) continue;
      const nextIndent = leadingSpaces(next);
      if (/^-(?:\s|$)/.test(next.trimStart())) {
        const indented = nextIndent > keyIndent;
        return {
          indent: indented ? Math.max(1, nextIndent - keyIndent) : indentWidth,
          indentSeq: indented,
        };
      }
      break;
    }
  }
  return { indent: indentWidth, indentSeq: true };
}

/**
 * Edit the frontmatter of a markdown document through the yaml AST. The
 * markdown body is copied byte for byte, comments survive the edit, and a
 * semantically unchanged edit returns the original bytes. Only the yaml
 * frontmatter is serialized again when the edit changes its value.
 */
export function editDocumentFrontmatter<T>(
  text: string,
  edit: (document: YAML.Document) => T,
  path?: string,
): FrontmatterEdit<T> {
  const open = /^---\r?\n/.exec(text);
  if (!open) throw new ParseError("missing frontmatter (expected leading '---')", path);
  const rest = text.slice(open[0].length);
  const close = /^---[ \t]*\r?\n/m.exec(rest) ?? /^---[ \t]*$/m.exec(rest);
  if (!close) throw new ParseError("unterminated frontmatter", path);
  const frontmatter = rest.slice(0, close.index);
  const body = rest.slice(close.index + close[0].length);
  const document = YAML.parseDocument(frontmatter);
  if (document.errors.length) {
    throw new ParseError(`frontmatter does not parse: ${document.errors[0].message}`, path);
  }
  if (!YAML.isMap(document.contents)) throw new ParseError("frontmatter root must be a mapping", path);
  let before: string;
  try {
    before = stableYaml(document.toJS() ?? {});
  } catch (e) {
    throw new ParseError(`frontmatter cannot be inspected: ${(e as Error).message}`, path);
  }
  const value = edit(document);
  let after: string;
  try {
    after = stableYaml(document.toJS() ?? {});
  } catch (e) {
    throw new ParseError(`frontmatter cannot be inspected: ${(e as Error).message}`, path);
  }
  if (before === after) return { text, changed: false, value };
  const layout = frontmatterYamlLayout(frontmatter);
  let yamlText = document.toString({
    flowCollectionPadding: false,
    indent: layout.indent,
    indentSeq: layout.indentSeq,
    lineWidth: 0,
  });
  if (!yamlText.endsWith("\n")) yamlText += "\n";
  if (text.includes("\r\n")) yamlText = yamlText.replace(/\n/g, "\r\n");
  return { text: open[0] + yamlText + close[0] + body, changed: true, value };
}

export interface ScannedDocument {
  /** task-folder-relative path with forward slashes */
  file: string;
  absPath: string;
  /** the id the file name implies — available even when parsing fails */
  fileId: string;
  node?: DocumentNodeData;
  sha256?: string;
  error?: string;
}

function collectSync(dir: string, taskFolder: string, re: RegExp, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collectSync(path, taskFolder, re, out);
    else if (entry.isFile() && re.test(relative(taskFolder, path).split(sep).join("/")))
      out.push(path);
  }
}

/** Synchronously scan every file a type's document glob names. Missing roots mean no documents. */
export function scanDocumentFiles(
  taskFolder: string,
  pack: Pack,
  type: Pack["types"][number],
): ScannedDocument[] {
  if (type.files === undefined) return [];
  const root = documentGlobDir(taskFolder, type.files);
  if (!existsSync(root)) return [];
  const re = globToRegExp(type.files);
  const files: string[] = [];
  collectSync(root, taskFolder, re, files);
  files.sort();
  return files.map((absPath) => {
    const file = relative(taskFolder, absPath).split(sep).join("/");
    const fileId = documentFileId(basename(absPath), type.files!);
    try {
      const text = readFileSync(absPath, "utf8");
      const node = documentNodeFromText(text, absPath, pack, type);
      return { file, absPath, fileId, node, sha256: node.sha256 };
    } catch (e) {
      let sha256: string | undefined;
      if (type.document?.sha256 !== undefined) {
        try {
          sha256 = createHash("sha256").update(readFileSync(absPath, "utf8")).digest("hex");
        } catch {
          /* unreadable files keep no hash */
        }
      }
      return { file, absPath, fileId, sha256, error: (e as Error).message.split("\n")[0] };
    }
  });
}
