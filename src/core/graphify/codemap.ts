import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/**
 * GF4 — the brief's code map. Reads a repo's `graphify-out/graph.json`
 * (the GF2 adapter's file) directly: one cached parse per graph per
 * daemon, then symbols / callers / tests are derived from the nodes and
 * `calls` links — no graphify CLI call per brief. With no graph.json the
 * caller gets `undefined` and the brief stays byte-identical.
 */

/** `<repo>/graphify-out/graph.json` — same convention as the GF2 adapter. */
function graphJsonPath(repo: string): string {
  return join(repo, "graphify-out", "graph.json");
}

interface GraphNode {
  id: string;
  label?: string;
  source_file?: string;
  source_location?: string;
  _callable?: boolean;
  metadata?: { type_path?: string };
}

interface GraphLink {
  source: string;
  target: string;
  relation?: string;
  source_file?: string;
  source_location?: string;
}

interface CodeGraph {
  nodes?: GraphNode[];
  links?: GraphLink[];
}

/** One symbol in a touched file. */
export interface CodeMapSymbol {
  file: string;
  line?: number;
  name: string;
  /** distinct call sites into the symbol — the "main" ranking signal */
  callers: number;
}

/** One call into a mapped symbol from a file the task does not touch. */
export interface CodeMapCaller {
  file: string;
  line?: number;
  symbol: string;
}

/** What one graphed repo contributes to the brief's code map block. */
export interface CodeMap {
  /** the repo name the Touches entry used */
  repo: string;
  symbols: CodeMapSymbol[];
  callers: CodeMapCaller[];
  /** test files with a call edge into a mapped symbol */
  tests: string[];
}

// computed-list ceilings — the default brief shows a share of each, the
// more=codemap list stays bounded so a huge graph cannot flood a reply
const MAX_SYMBOLS = 40;
const MAX_CALLERS = 100;
const MAX_TESTS = 60;
// relations that mean "this file calls that symbol"
const CALL_RELATIONS = new Set(["calls", "indirect_call"]);

const graphCache = new Map<string, { mtimeMs: number; size: number; graph: CodeGraph }>();

/** Parse `L12` / `L12-L20` style locations down to a line number. */
function lineOf(loc: string | undefined): number | undefined {
  const m = /^L(\d+)/.exec(loc ?? "");
  return m ? Number(m[1]) : undefined;
}

/**
 * The repo's graph.json, parsed once per (path, mtime, size). Undefined
 * when the file is absent or unreadable — the codemap is then skipped.
 */
async function loadCodeGraph(repoDir: string): Promise<CodeGraph | undefined> {
  const path = graphJsonPath(repoDir);
  let st;
  try {
    st = await stat(path);
  } catch {
    return undefined;
  }
  const hit = graphCache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.graph;
  try {
    const graph = JSON.parse(await readFile(path, "utf8")) as CodeGraph;
    graphCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, graph });
    return graph;
  } catch {
    return undefined;
  }
}

/**
 * Does a Touches path cover a graph source_file? Exact match, a `*`
 * glob's literal prefix, or a plain directory prefix (`src` covers
 * `src/x.ts`). Paths are repo-relative; `\` normalizes to `/`.
 */
export function touchCoversFile(touchPath: string, file: string): boolean {
  const t = touchPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const f = file.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!t || t === "TBD") return false;
  if (t === f) return true;
  const star = t.indexOf("*");
  if (star >= 0) {
    const prefix = t.slice(0, star).replace(/\/+$/, "");
    return f === prefix || f.startsWith(`${prefix}/`);
  }
  return f.startsWith(`${t}/`);
}

/** Test-file shapes graphify's `tests` lookup reports. */
export function isTestFile(path: string): boolean {
  const f = path.replace(/\\/g, "/");
  const base = f.slice(f.lastIndexOf("/") + 1);
  if (/^(test|tests|__tests__|__test__)$/.test(f.split("/").at(-2) ?? "")) return true;
  return (
    /\.(test|spec)\.[A-Za-z0-9]+$/.test(base) ||
    /(_test|_spec)\.[A-Za-z0-9]+$/.test(base) ||
    /^test_[^/]+\.[A-Za-z0-9]+$/.test(base)
  );
}

/** A node that names a symbol, not the file itself: a real line, callable or typed. */
function isSymbolNode(n: GraphNode): boolean {
  const line = lineOf(n.source_location);
  return (line !== undefined && line > 1) || n._callable === true || n.metadata?.type_path !== undefined;
}

/**
 * The code map for one repo: the main symbols in the files the task's
 * Touches cover, the callers of those symbols that live outside Touches,
 * and the test files that call them. `touchPaths` are the repo-relative
 * paths of that repo's Touches entries. Undefined when the repo has no
 * graph or no touched file holds a symbol.
 */
export async function buildCodeMap(
  repo: string,
  repoDir: string,
  touchPaths: string[],
): Promise<CodeMap | undefined> {
  const graph = await loadCodeGraph(repoDir);
  const nodes = graph?.nodes;
  const links = graph?.links;
  if (!nodes?.length || !links?.length || !touchPaths.length) return undefined;

  const touchedFiles = new Set(
    nodes
      .map((n) => n.source_file)
      .filter((f): f is string => typeof f === "string" && f !== "" && touchPaths.some((t) => touchCoversFile(t, f))),
  );
  if (!touchedFiles.size) return undefined;

  // in-degree over call links — "main" = most called, ties by file order
  const inDegree = new Map<string, number>();
  for (const l of links) {
    if (!CALL_RELATIONS.has(l.relation ?? "")) continue;
    inDegree.set(l.target, (inDegree.get(l.target) ?? 0) + 1);
  }

  const picked = nodes
    .filter((n) => n.source_file && touchedFiles.has(n.source_file) && isSymbolNode(n))
    .map((n) => ({
      node: n,
      symbol: {
        file: n.source_file!,
        line: lineOf(n.source_location),
        name: n.label ?? n.id,
        callers: inDegree.get(n.id) ?? 0,
      } satisfies CodeMapSymbol,
    }))
    .sort(
      (a, b) =>
        b.symbol.callers - a.symbol.callers ||
        a.symbol.file.localeCompare(b.symbol.file) ||
        (a.symbol.line ?? 0) - (b.symbol.line ?? 0) ||
        a.symbol.name.localeCompare(b.symbol.name),
    )
    .slice(0, MAX_SYMBOLS);
  if (!picked.length) return undefined;
  const symbols = picked.map((p) => p.symbol);
  const symbolIds = new Set(picked.map((p) => p.node.id));
  const symbolName = new Map(picked.map((p) => [p.node.id, p.symbol.name]));

  const seenCallers = new Set<string>();
  const callers: CodeMapCaller[] = [];
  const tests = new Set<string>();
  for (const l of links) {
    if (!CALL_RELATIONS.has(l.relation ?? "") || !symbolIds.has(l.target)) continue;
    const callerFile = l.source_file;
    if (!callerFile) continue;
    if (isTestFile(callerFile)) tests.add(callerFile);
    if (touchedFiles.has(callerFile) || touchPaths.some((t) => touchCoversFile(t, callerFile))) continue;
    const key = `${callerFile}:${lineOf(l.source_location)}:${symbolName.get(l.target)}`;
    if (seenCallers.has(key)) continue;
    seenCallers.add(key);
    callers.push({ file: callerFile, line: lineOf(l.source_location), symbol: symbolName.get(l.target)! });
  }
  callers.sort(
    (a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0) || a.symbol.localeCompare(b.symbol),
  );
  return {
    repo,
    symbols,
    callers: callers.slice(0, MAX_CALLERS),
    tests: [...tests].sort().slice(0, MAX_TESTS),
  };
}

// ---- rendering: the brief's `codemap` block ----

/** Entries one default section line carries before it counts as folded. */
const SECTION_ENTRIES = 6;

const fmtLoc = (file: string, line?: number) => (line ? `${file}:${line}` : file);

/**
 * The block's lines. `full` (brief <id> more=codemap) prints every
 * computed entry, one per line; the default caps each section at
 * SECTION_ENTRIES inline entries and names the more= call once.
 */
export function codeMapLines(map: CodeMap, id: string, full = false): string[] {
  const out: string[] = [`code map ${map.repo} (graphify):`];
  const hidden =
    map.symbols.length + map.callers.length + map.tests.length -
    Math.min(map.symbols.length, SECTION_ENTRIES) -
    Math.min(map.callers.length, SECTION_ENTRIES) -
    Math.min(map.tests.length, SECTION_ENTRIES);
  if (full) {
    out.push("  symbols:");
    for (const s of map.symbols) out.push(`    ${fmtLoc(s.file, s.line)} ${s.name}`);
    if (map.callers.length) {
      out.push("  callers outside touches:");
      for (const c of map.callers) out.push(`    ${fmtLoc(c.file, c.line)} calls ${c.symbol}`);
    }
    if (map.tests.length) {
      out.push("  tests:");
      for (const t of map.tests) out.push(`    ${t}`);
    }
    return out;
  }
  const section = (label: string, entries: string[]): string | undefined => {
    if (!entries.length) return undefined;
    const shown = entries.slice(0, SECTION_ENTRIES);
    const rest = entries.length - shown.length;
    return `  ${label}: ${shown.join(", ")}${rest ? ` … (+${rest})` : ""}`;
  };
  const sym = section(
    "symbols",
    map.symbols.map((s) => `${fmtLoc(s.file, s.line)} ${s.name}`),
  );
  const callers = section(
    "callers outside touches",
    map.callers.map((c) => `${fmtLoc(c.file, c.line)}→${c.symbol}`),
  );
  const tests = section("tests", map.tests);
  for (const l of [sym, callers, tests]) if (l) out.push(l);
  if (hidden > 0) out.push(`  … (${hidden} more — brief ${id} more=codemap)`);
  return out;
}
