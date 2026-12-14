import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { covers, type Touch } from "../index/overlap.js";

/**
 * GF3: pure helpers for the graphify impact hints. `graphify affected`
 * answers "what does a change here reach" — these helpers turn Touches
 * entries and commit diffs into seeds, and filter the graph's answer down
 * to the files a task's scope does not name. Everything here is a hint:
 * nothing refuses, and with no graph the callers never reach it.
 */

/** Repo-relative, posix, no leading ./ — the form graphify prints and Touches use. */
export function normGraphPath(p: string, repoDir?: string): string {
  let s = p.trim().replace(/\\/g, "/");
  if (repoDir) {
    const root = repoDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (s.startsWith(root + "/")) s = s.slice(root.length + 1);
  }
  while (s.startsWith("./")) s = s.slice(2);
  return s;
}

const GLOB_MAGIC = /[*?[\]{}!+@()]/;

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` crosses directories optionally; bare `**` crosses all
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}

/** Directories a touches walk never descends into — build output and deps. */
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".next",
  ".turbo",
  "graphify-out",
]);

const WALK_FILE_CAP = 20_000;

async function walkFiles(dir: string, base: string, out: string[]): Promise<void> {
  if (out.length >= WALK_FILE_CAP) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= WALK_FILE_CAP) return;
    const abs = join(dir, e.name);
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) await walkFiles(abs, rel, out);
    } else if (e.isFile()) {
      out.push(rel);
    }
  }
}

/**
 * Expand one Touches path to concrete repo-relative files `affected` can
 * seed on, capped at `cap`. A glob walks only its literal prefix directory;
 * a bare directory path means everything under it. Missing paths yield [].
 */
export async function expandTouchSeeds(
  repoDir: string,
  touchPath: string,
  cap = 25,
): Promise<string[]> {
  const rel = normGraphPath(touchPath, repoDir).replace(/\/+$/, "");
  if (!rel) return [];
  const magicAt = rel.search(GLOB_MAGIC);
  const isGlob = magicAt >= 0;
  // literal directory prefix: everything up to the last "/" before the magic
  const literal = isGlob ? rel.slice(0, magicAt) : rel;
  const slash = literal.lastIndexOf("/");
  const walkBase = isGlob ? literal.slice(0, slash) : "";
  const baseAbs = walkBase ? join(repoDir, walkBase) : repoDir;

  const candidates: string[] = [];
  if (!isGlob) {
    const abs = join(repoDir, rel);
    try {
      const st = await stat(abs);
      if (st.isDirectory()) {
        await walkFiles(abs, rel, candidates);
      } else if (st.isFile()) {
        candidates.push(rel);
      }
    } catch {
      return [];
    }
  } else {
    await walkFiles(baseAbs, walkBase, candidates);
  }

  if (!isGlob) return candidates.slice(0, cap);
  const re = globToRegExp(rel);
  // a glob like `src/**` should also match the dir prefix itself is not a
  // file — only files match anyway
  return candidates.filter((f) => re.test(f)).slice(0, cap);
}

// ---- submit side: symbols a commit diff changes -------------------------

/** Keyword-led definitions: `function f`, `class C`, `def f`, `const x =`, … */
const DEF_RE =
  /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|struct|namespace|def|fn|func|const|let|var)\s+([A-Za-z_$][\w$]*)/;

/** Control keywords that look like `name(...) {` but declare nothing. */
const NOT_SYMBOL = new Set([
  "if", "for", "while", "switch", "catch", "return", "new", "else", "do",
  "try", "finally", "case", "typeof", "delete", "void", "throw", "yield",
  "await", "func", "def", "function", "class", "interface", "struct",
  "enum", "describe", "it", "test", "expect", "beforeEach", "afterEach",
]);

/**
 * Method/property definitions: `foo(x) {`, `public bar(): void {`,
 * `async baz<T>(a: A): R {`. Requires the line to open a body — a call
 * ends with `;` or `)`, never `{`.
 */
const METHOD_RE =
  /^\s*(?:(?:public|private|protected|internal|static|async|override|abstract|final|virtual|extern|sealed|readonly|open|export|default)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^;]*\)\s*(?::\s*[^;{]+)?\s*\{\s*$/;

const SYMBOL_CAP_PER_FILE = 12;

function symbolOf(line: string): string | undefined {
  const def = DEF_RE.exec(line);
  if (def) return def[1];
  const m = METHOD_RE.exec(line);
  if (m && !NOT_SYMBOL.has(m[1])) return m[1];
  return undefined;
}

/**
 * Parse a unified diff (`git diff-tree -p` output) into changed file →
 * declared symbol names. `+++ b/x` names the new path, `--- a/x` the old —
 * a deleted file keeps its old path. Only +/- lines feed the symbol scan.
 */
export function changedFileSymbols(patch: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let file: string | undefined;
  let oldFile: string | undefined;
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim();
      file = p === "/dev/null" ? oldFile : p.replace(/^[ab]\//, "");
      if (file && !out.has(file)) out.set(file, []);
      continue;
    }
    if (raw.startsWith("--- ")) {
      const p = raw.slice(4).trim();
      oldFile = p === "/dev/null" ? undefined : p.replace(/^a\//, "");
      if (file === undefined) {
        file = oldFile;
        if (file && !out.has(file)) out.set(file, []);
      }
      continue;
    }
    if (!file || raw.startsWith("+++") || raw.startsWith("---")) continue;
    const sign = raw[0];
    if (sign !== "+" && sign !== "-") continue;
    const sym = symbolOf(raw.slice(1));
    if (!sym) continue;
    const list = out.get(file) ?? [];
    if (list.length < SYMBOL_CAP_PER_FILE && !list.includes(sym)) list.push(sym);
    out.set(file, list);
  }
  return out;
}

/**
 * Impacted files the item's scope does not name. `impacted` are
 * repo-relative paths the graph returned; `allowed` are the item's
 * Touches plus declared extra_touches (`repo:path` entries of the same
 * repo only count). Returns deduped `repo:file` strings, sorted.
 */
export function impactedOutsideScope(
  impacted: string[],
  repo: string,
  allowed: Touch[],
  repoDir?: string,
): string[] {
  const out = new Set<string>();
  const scoped = allowed
    .filter((t) => t.repo === repo)
    .map((t) => normGraphPath(t.path, repoDir));
  for (const raw of impacted) {
    const f = normGraphPath(raw, repoDir);
    if (!f) continue;
    if (scoped.some((t) => covers(t, f))) continue;
    out.add(`${repo}:${f}`);
  }
  return [...out].sort();
}
