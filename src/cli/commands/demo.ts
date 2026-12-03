import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { teHome, expandTilde } from "../../core/config/config.js";
import { WorkspaceConfig, WorkspacesRegistry } from "../../core/model/workspace.js";
import { readDaemonInfo, runningDaemon, type DaemonInfo } from "../../daemon/server/server.js";
import { ensureDaemon } from "../client.js";
import { restartCmd } from "./restart.js";

/**
 * `te demo` — copy a demo definition from the tool repo into a throwaway
 * workspace under ~/.teamengage/demos/, make its plans and seed repos git
 * repos, register it, and print the team-page link. The demo workspace is
 * always strict: the human approve/accept gates stay visible in the demo.
 */

export interface DaemonConnection {
  port: number;
  token: string;
}

export interface DemoDeps {
  /** test fixture root — production is <repo>/demos */
  sourceRoot?: string;
  runningDaemon?: (home?: string) => Promise<DaemonInfo | null>;
  ensureDaemon?: (home?: string) => Promise<DaemonConnection>;
  restartDaemon?: (home?: string) => Promise<DaemonConnection>;
  daemonWorkspaces?: (info: DaemonConnection) => Promise<string[]>;
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const defaultSourceRoot = join(repoRoot, "demos");

const out = (text: string) => process.stdout.write(text);
const err = (text: string) => process.stderr.write(text);

function usage(): void {
  out("usage: te demo --list | te demo <name> [--reset]\n");
}

/** Immediate demo folders that carry a workspace.yaml, sorted for stable output. */
export function listDemos(sourceRoot = defaultSourceRoot): string[] {
  if (!existsSync(sourceRoot)) return [];
  return readdirSync(sourceRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(sourceRoot, d.name, "workspace.yaml")))
    .map((d) => d.name)
    .sort();
}

function validDemoName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(name);
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** The one filesystem root te demo may write in. */
export function demoDestination(name: string, home?: string): string {
  const base = resolve(teHome(home), "demos");
  const dest = resolve(base, name);
  if (!inside(base, dest)) throw new Error(`demo path '${name}' is outside ${base}`);
  return dest;
}

function demoBase(home?: string): string {
  return resolve(teHome(home), "demos");
}

function readWorkspaceYaml(path: string): { raw: Record<string, unknown>; config: ReturnType<typeof WorkspaceConfig.parse> } {
  let parsed: unknown;
  try {
    parsed = YAML.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`demo workspace.yaml is unreadable: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("demo workspace.yaml must be a mapping");
  }
  const raw = parsed as Record<string, unknown>;
  try {
    return { raw, config: WorkspaceConfig.parse(raw) };
  } catch (e) {
    throw new Error(`demo workspace.yaml is invalid: ${(e as Error).message}`);
  }
}

function loadRegistryFile(home?: string): {
  path: string;
  registry: ReturnType<typeof WorkspacesRegistry.parse>;
  doc: ReturnType<typeof YAML.parseDocument>;
} {
  const path = join(teHome(home), "workspaces.yaml");
  if (!existsSync(path)) {
    return { path, registry: WorkspacesRegistry.parse({}), doc: YAML.parseDocument("") };
  }
  try {
    const doc = YAML.parseDocument(readFileSync(path, "utf8"));
    if (doc.errors.length) throw doc.errors[0];
    return { path, registry: WorkspacesRegistry.parse(doc.toJS() ?? {}), doc };
  } catch (e) {
    throw new Error(`workspaces registry is unreadable: ${(e as Error).message}`);
  }
}

function git(dir: string, args: string[]): void {
  execFileSync("git", args, { cwd: dir, stdio: "pipe", windowsHide: true });
}

/** Initialise one repo when it has no .git of its own; harmless when it already is one. */
function initGitRepo(dir: string, message: string): void {
  if (existsSync(join(dir, ".git"))) return;
  git(dir, ["init", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.email=teamengage@local", "-c", "user.name=teamengage", "commit", "--allow-empty", "-m", message]);
}

/** Relative git resources inside the copied demo — the seed repo a demo ships. */
function seedRepoDirs(config: ReturnType<typeof WorkspaceConfig.parse>, dest: string): string[] {
  const dirs: string[] = [];
  for (const res of Object.values(config.resources ?? {})) {
    if (res.kind !== "git" || !("path" in res) || !res.path) continue;
    if (isAbsolute(res.path) || res.path === "~" || res.path.startsWith("~/")) continue;
    const abs = resolve(dest, res.path);
    if (!inside(dest, abs) && abs !== dest) continue; // never write outside the demo copy
    if (!existsSync(abs) || !lstatSync(abs).isDirectory()) continue;
    // lstat checks only the last component — a symlinked parent can still
    // lead outside the copy, so compare real paths before git touches it
    const realDest = realpathSync(dest);
    const realAbs = realpathSync(abs);
    if (!inside(realDest, realAbs) && realAbs !== realDest) continue;
    dirs.push(abs);
  }
  return [...new Set(dirs)];
}

function countItemFiles(dest: string): number {
  const root = join(dest, "items");
  if (!existsSync(root)) return 0;
  let count = 0;
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, d.name);
      if (d.isDirectory()) walk(p);
      else if (d.isFile() && d.name.endsWith(".md")) count++;
    }
  };
  walk(root);
  return count;
}

async function defaultDaemonWorkspaces(info: DaemonConnection): Promise<string[]> {
  const res = await fetch(`http://127.0.0.1:${info.port}/health`, {
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`daemon health returned HTTP ${res.status}`);
  const body = (await res.json()) as { workspaces?: unknown };
  return Array.isArray(body.workspaces) ? body.workspaces.filter((w): w is string => typeof w === "string") : [];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until the soft restart's replacement answers with a different pid. */
async function waitForRestartedDaemon(before: DaemonInfo, home?: string): Promise<DaemonConnection> {
  for (let n = 0; n < 60; n++) {
    const info = readDaemonInfo(home);
    if (info) {
      try {
        const res = await fetch(`http://127.0.0.1:${info.port}/health`, { signal: AbortSignal.timeout(1000) });
        const body = (await res.json()) as { pid?: unknown };
        if (res.ok && typeof body.pid === "number" && body.pid !== before.pid) {
          return { port: info.port, token: info.token };
        }
      } catch {
        /* the old process is down and the new one is still binding */
      }
    }
    await sleep(250);
  }
  throw new Error("the daemon restart did not finish");
}

async function defaultRestartDaemon(home?: string): Promise<DaemonConnection> {
  // TE-0410's soft restart keeps agent processes alive when the daemon runs
  // under the teamengaged unit. It answers 409 everywhere else; there te
  // restart is the fallback (a non-systemd daemon's children survive it and
  // are re-attached at boot).
  const before = await runningDaemon(home);
  if (before) {
    let softAccepted = false;
    try {
      const res = await fetch(`http://127.0.0.1:${before.port}/api/daemon/restart`, {
        method: "POST",
        headers: { authorization: `Bearer ${before.token}`, "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(3000),
      });
      softAccepted = res.ok;
    } catch {
      /* fall back to the CLI restart below */
    }
    // once the soft restart is accepted a hard restart must not race it —
    // wait for the replacement and report a timeout as the failure it is
    if (softAccepted) return waitForRestartedDaemon(before, home);
  }
  const code = await restartCmd([], home);
  if (code !== 0) throw new Error("the daemon restart failed");
  return ensureDaemon(home);
}

/**
 * Copy one demo and register it. Most branches return instead of throwing so
 * the CLI can print a clean refusal; unexpected filesystem/git failures still
 * reach main()'s `te: …` error path.
 */
export async function demoCmd(args: string[], home?: string, deps: DemoDeps = {}): Promise<number> {
  const sourceRoot = deps.sourceRoot ?? defaultSourceRoot;
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    return 0;
  }
  if (args.includes("--list")) {
    for (const name of listDemos(sourceRoot)) out(`${name}\n`);
    return 0;
  }

  const positional = args.filter((a) => !a.startsWith("-"));
  if (positional.length !== 1) {
    usage();
    return 2;
  }
  // global case rule: convert, never complain about case
  const name = positional[0].toLowerCase();
  if (!validDemoName(name)) {
    err(`te demo: bad demo name '${positional[0]}'\n`);
    return 2;
  }

  const source = resolve(sourceRoot, name);
  if (!inside(resolve(sourceRoot), source) || !existsSync(join(source, "workspace.yaml"))) {
    err(`te demo: demo '${name}' not found — te demo --list prints the demos\n`);
    return 1;
  }
  const sourceWsPath = join(source, "workspace.yaml");
  if (lstatSync(source).isSymbolicLink() || lstatSync(sourceWsPath).isSymbolicLink()) {
    err(`te demo: demo '${name}' is a link — refusing to write outside ~/.teamengage/demos\n`);
    return 1;
  }

  let ws: ReturnType<typeof readWorkspaceYaml>;
  try {
    ws = readWorkspaceYaml(join(source, "workspace.yaml"));
  } catch (e) {
    err(`te demo: ${(e as Error).message}\n`);
    return 1;
  }
  const wsName = ws.config.name;
  const base = demoBase(home);
  let dest: string;
  try {
    dest = demoDestination(name, home);
  } catch (e) {
    err(`te demo: ${(e as Error).message}\n`);
    return 2;
  }

  let registryFile: ReturnType<typeof loadRegistryFile>;
  try {
    registryFile = loadRegistryFile(home);
  } catch (e) {
    err(`te demo: ${(e as Error).message}\n`);
    return 1;
  }
  const { path: registryPath, registry } = registryFile;
  const existing = registry.workspaces[wsName];
  const existingRoot = existing?.root ? resolve(expandTilde(existing.root, home ?? homedir())) : undefined;
  if (existing && existingRoot !== dest) {
    err(`te demo: workspace '${wsName}' is already registered at ${existing.root} — the demo cannot replace it\n`);
    return 1;
  }

  const reset = args.includes("--reset");
  if (existsSync(dest) && !reset) {
    err(`te demo: '${name}' already exists at ${dest} — use --reset to start it again\n`);
    return 1;
  }

  mkdirSync(base, { recursive: true });
  if (lstatSync(base).isSymbolicLink()) {
    err(`te demo: ${base} is a link — refusing to write outside ~/.teamengage/demos\n`);
    return 1;
  }

  let copied = false;
  try {
    if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
    cpSync(source, dest, { recursive: true, dereference: false, verbatimSymlinks: true });
    copied = true;

    // strict is a command guarantee, not a demo author's option: the human
    // approve/accept gates are the point of the demo
    const copiedWsPath = join(dest, "workspace.yaml");
    if (lstatSync(dest).isSymbolicLink() || lstatSync(copiedWsPath).isSymbolicLink()) {
      throw new Error(`demo '${name}' copied as a link — refusing to write outside ~/.teamengage/demos`);
    }
    const copiedRaw = readWorkspaceYaml(copiedWsPath).raw;
    copiedRaw.autonomy = "strict";
    writeFileSync(copiedWsPath, YAML.stringify(copiedRaw));
    const copiedConfig = WorkspaceConfig.parse(copiedRaw);

    // seed repos first — the plans repo may then record them as gitlinks,
    // while each seed remains a real repo a claim can worktree
    for (const dir of seedRepoDirs(copiedConfig, dest)) {
      if (dir !== dest) initGitRepo(dir, `te demo: seed ${name}`);
    }
    initGitRepo(dest, `te demo: start ${name}`);

    if (!registryFile.doc.has("workspaces")) registryFile.doc.set("workspaces", {});
    registryFile.doc.setIn(["workspaces", wsName], { ...(existing ?? {}), root: dest });
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, registryFile.doc.toString());
  } catch (e) {
    if (copied) rmSync(dest, { recursive: true, force: true });
    err(`te demo: ${(e as Error).message}\n`);
    return 1;
  }

  const running = deps.runningDaemon ?? runningDaemon;
  const ensure = deps.ensureDaemon ?? ensureDaemon;
  const restart = deps.restartDaemon ?? defaultRestartDaemon;
  const workspacesOf = deps.daemonWorkspaces ?? defaultDaemonWorkspaces;
  try {
    const current = await running(home);
    const hadDaemon = Boolean(current);
    let info = current ?? (await ensure(home));
    let names = await workspacesOf(info);
    // a reset replaces files underneath a live store — even though the name is
    // already in /health, that daemon still holds the old folder open
    if (!names.includes(wsName) || (reset && hadDaemon)) {
      out(`restarting the daemon to load workspace '${wsName}'\n`);
      info = await restart(home);
      names = await workspacesOf(info);
    }
    if (!names.includes(wsName)) {
      err(`te demo: the daemon did not load workspace '${wsName}'\n`);
      return 1;
    }
    const items = countItemFiles(dest);
    out(`demo '${name}' ready at ${dest}\n`);
    out(`workspace '${wsName}' registered — ${items} item${items === 1 ? "" : "s"}\n`);
    out(`team page: http://127.0.0.1:${info.port}/ui?token=${info.token}#/team\n`);
    return 0;
  } catch (e) {
    err(`te demo: ${(e as Error).message}\n`);
    return 1;
  }
}
