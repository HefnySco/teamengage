import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const execFileP = promisify(execFile);

/**
 * The graphify adapter (GF2): the one place te talks to the `graphify` CLI.
 * Later GF tasks run lookups through `graphifyLookup`; `te sync` refreshes
 * graphs through `graphifyUpdate`. Both are silent no-ops when graphify is
 * not on PATH or the repo has no built graph — te never builds a first
 * graph, because a first build can run an LLM.
 */

/** `<repo>/graphify-out/graph.json` — the file every graphify command reads. */
export function graphJsonPath(repo: string): string {
  return join(repo, "graphify-out", "graph.json");
}

/** True when the repo holds a built graph — the only state te asks about. */
export function hasGraph(repo: string): boolean {
  return existsSync(graphJsonPath(repo));
}

/**
 * The graphify binary on PATH — the first executable `graphify` found, or
 * undefined. `env` is injectable so tests can aim PATH at a fake bin dir.
 */
export async function findGraphify(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "graphify");
    try {
      if ((await stat(candidate)).isFile()) {
        await access(candidate, constants.X_OK);
        return candidate;
      }
    } catch {
      /* keep looking */
    }
  }
  return undefined;
}

/** One `file:line` hit parsed out of graphify's terse output. */
export interface GraphifyRow {
  /** the path as graphify printed it — usually repo-relative */
  file: string;
  /** 1-based line when the output carried one */
  line?: number;
  /** the trimmed output line the location was found in */
  text: string;
}

// `file:line` and graphify affected's `file:L12` via-location. The file part
// must hold a path separator or a dot so prose like "error: 3" never parses.
const LOC_RE = /(\S*[./\\]\S*):L?(\d+)(?=[\s,:]|$)/;

/**
 * Parse graphify's file:line output into rows — one per line, first
 * location wins, exact duplicates dropped. Prose lines ("not found:",
 * "rg agrees", headers) produce no rows.
 */
export function parseGraphifyRows(output: string): GraphifyRow[] {
  const rows: GraphifyRow[] = [];
  const seen = new Set<string>();
  for (const raw of output.split("\n")) {
    const text = raw.trim();
    if (!text) continue;
    const m = LOC_RE.exec(text);
    if (!m) continue;
    const key = `${m[1]}:${m[2]}:${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ file: m[1], line: Number(m[2]), text });
  }
  return rows;
}

export interface GraphifyRunOpts {
  /** environment for the child — merged over process.env; tests inject PATH */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface GraphifyLookupResult {
  /** false → no graphify binary or no graph.json; rows empty, no error */
  available: boolean;
  rows: GraphifyRow[];
  /** process exit code when the command ran */
  code?: number;
  /** one-line reason when the command ran and failed (timeout included) */
  error?: string;
}

function runError(e: unknown): { code?: number; error: string } {
  const err = e as {
    code?: number | string;
    killed?: boolean;
    stderr?: string;
    stdout?: string;
    message?: string;
  };
  const line = (s?: string) => s?.split("\n").map((l) => l.trim()).find(Boolean);
  return {
    code: typeof err.code === "number" ? err.code : undefined,
    error: err.killed
      ? "timed out"
      : (line(err.stderr) ?? line(err.stdout) ?? String(err.message ?? e).split("\n")[0]),
  };
}

/**
 * Run a graphify lookup against a repo's graph — `args` are the subcommand
 * and its operands, e.g. `["def", "Foo"]`, `["callers", "bar", "--depth", "2"]`,
 * `["affected", "src/x.ts"]`. `--graph <repo>/graphify-out/graph.json` is
 * appended so the repo need not be the cwd. Returns parsed file:line rows;
 * empty with `available: false` when graphify or the graph is absent.
 */
export async function graphifyLookup(
  repo: string,
  args: string[],
  opts: GraphifyRunOpts = {},
): Promise<GraphifyLookupResult> {
  const bin = await findGraphify(opts.env);
  if (!bin || !hasGraph(repo)) return { available: false, rows: [] };
  try {
    const { stdout } = await execFileP(bin, [...args, "--graph", graphJsonPath(repo)], {
      cwd: repo,
      timeout: opts.timeoutMs ?? 30_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...opts.env },
      windowsHide: true,
    });
    return { available: true, rows: parseGraphifyRows(stdout) };
  } catch (e) {
    const err = e as { stdout?: string };
    return { available: true, rows: parseGraphifyRows(String(err.stdout ?? "")), ...runError(e) };
  }
}

export interface GraphifyUpdateResult {
  /** false → no graphify binary or no graph.json — the caller prints nothing */
  ran: boolean;
  ok?: boolean;
  /** one-line failure reason when the update ran and failed */
  error?: string;
}

/**
 * `graphify update <repo>` — the AST-only refresh `te sync` runs after a
 * pull. Runs only when the repo already has graphify-out/graph.json, so a
 * first (possibly LLM-backed) build never starts from here.
 */
export async function graphifyUpdate(
  repo: string,
  opts: GraphifyRunOpts = {},
): Promise<GraphifyUpdateResult> {
  const bin = await findGraphify(opts.env);
  if (!bin || !hasGraph(repo)) return { ran: false };
  try {
    await execFileP(bin, ["update", repo], {
      cwd: repo,
      timeout: opts.timeoutMs ?? 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, ...opts.env },
      windowsHide: true,
    });
    return { ran: true, ok: true };
  } catch (e) {
    return { ran: true, ok: false, ...runError(e) };
  }
}
