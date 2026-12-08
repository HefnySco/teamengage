import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { printUsage } from "../usage.js";
import { execFileSync, spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { teHome, expandTilde, resolveWorkspaceByName } from "../../core/config/config.js";
import { WorkspaceConfig, WorkspacesRegistry } from "../../core/model/workspace.js";
import { runningDaemon, type DaemonInfo } from "../../daemon/server/server.js";
import { installWorkspacePackSkills } from "./skills.js";

/**
 * `te demo` — copy a demo definition from the tool repo into a throwaway
 * workspace under ~/.teamengage/demos/, make its plans and seed repos git
 * repos, and serve it from a demo-only teamengaged process. That process has
 * its own TEAMENGAGE_HOME and a port other than the real daemon's 4747, so a
 * demo never enters the real workspaces registry and never restarts the real
 * daemon. The demo workspace is always strict: the human approve/accept gates
 * stay visible in the demo.
 */

export interface DaemonConnection {
  port: number;
  token: string;
}

export interface DemoDeps {
  /** test fixture root — production is <repo>/demos */
  sourceRoot?: string;
  runningDaemon?: (home?: string) => Promise<DaemonInfo | null>;
  /** start teamengaged with TEAMENGAGE_HOME=home and TE_PORT=port */
  spawnDaemon?: (home: string, port: number) => void | Promise<void>;
  /** stop the demo instance only — production sends SIGTERM to its pid */
  stopDaemon?: (home: string, info: DaemonInfo) => Promise<void>;
  daemonWorkspaces?: (info: DaemonConnection) => Promise<string[]>;
  sleep?: (ms: number) => Promise<void>;
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const defaultSourceRoot = join(repoRoot, "demos");
const daemonEntry = join(repoRoot, "dist", "daemon", "main.js");

const out = (text: string) => process.stdout.write(text);
const err = (text: string) => process.stderr.write(text);

function usage(): void {
  printUsage("usage: te demo --list | te demo <name> [--reset] [--port n]\n");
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

/** The one filesystem root te demo may write the demo workspace in. */
export function demoDestination(name: string, home?: string): string {
  const base = resolve(teHome(home), "demos");
  const dest = resolve(base, name);
  if (!inside(base, dest)) throw new Error(`demo path '${name}' is outside ${base}`);
  return dest;
}

function demoBase(home?: string): string {
  return resolve(teHome(home), "demos");
}

/** The home override of the demo-only teamengaged process. */
export function demoDaemonHome(name: string, home?: string): string {
  const base = resolve(teHome(home), "demo-homes");
  const dest = resolve(base, name);
  if (!inside(base, dest)) throw new Error(`demo home '${name}' is outside ${base}`);
  return dest;
}

function demoDaemonBase(home?: string): string {
  return resolve(teHome(home), "demo-homes");
}

/**
 * A stable preferred port per demo, away from the live 4747 and the test
 * deployment's 4848. If the port is taken the daemon binds a random free one;
 * daemon.json then carries the real port.
 */
export function demoPort(name: string): number {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return 4949 + (hash % 1000);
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

/** Read the real registry only as a collision check. te demo never writes it. */
function loadRegistryFile(home?: string): ReturnType<typeof WorkspacesRegistry.parse> {
  const path = join(teHome(home), "workspaces.yaml");
  if (!existsSync(path)) return WorkspacesRegistry.parse({});
  try {
    const doc = YAML.parseDocument(readFileSync(path, "utf8"));
    if (doc.errors.length) throw doc.errors[0];
    return WorkspacesRegistry.parse(doc.toJS() ?? {});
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
  if (!res.ok) throw new Error(`demo daemon health returned HTTP ${res.status}`);
  const body = (await res.json()) as { workspaces?: unknown };
  return Array.isArray(body.workspaces) ? body.workspaces.filter((w): w is string => typeof w === "string") : [];
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function ensureOwnedDir(path: string): void {
  mkdirSync(path, { recursive: true });
  if (lstatSync(path).isSymbolicLink()) {
    throw new Error(`${path} is a link — refusing to write outside the demo area`);
  }
}

function demoStateDir(demoHome: string): string {
  const state = teHome(demoHome);
  ensureOwnedDir(state);
  return state;
}

/** The demo instance registry contains this one workspace and nothing else. */
function writeDemoRegistry(demoHome: string, workspaceName: string, root: string): void {
  const state = demoStateDir(demoHome);
  writeFileSync(
    join(state, "workspaces.yaml"),
    YAML.stringify({ workspaces: { [workspaceName]: { root } } }),
  );
}

/** A demo may ship machine.example.yaml; use it as the isolated instance's first machine.yaml. */
function seedDemoMachineConfig(source: string, demoHome: string): void {
  const example = join(source, "machine.example.yaml");
  if (!existsSync(example) || lstatSync(example).isSymbolicLink()) return;
  const state = demoStateDir(demoHome);
  const target = join(state, "machine.yaml");
  try {
    if (lstatSync(target).isSymbolicLink()) rmSync(target, { force: true });
  } catch {
    /* no machine.yaml yet */
  }
  if (!existsSync(target)) copyFileSync(example, target);
}

function defaultSpawnDaemon(home: string, port: number): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TEAMENGAGE_HOME: home,
    TE_PORT: String(port),
    TE_ENV: "demo",
  };
  delete env.TE_SESSION;
  const child = spawn(process.execPath, [daemonEntry], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  child.unref();
}

async function startDemoDaemon(home: string, port: number, deps: DemoDeps): Promise<DaemonInfo> {
  const running = deps.runningDaemon ?? runningDaemon;
  const spawnDaemon = deps.spawnDaemon ?? defaultSpawnDaemon;
  const sleep = deps.sleep ?? defaultSleep;
  const already = await running(home);
  if (already) return already;
  await spawnDaemon(home, port);
  for (let n = 0; n < 60; n++) {
    await sleep(250);
    const info = await running(home);
    if (info) return info;
  }
  throw new Error("the demo daemon did not start");
}

async function defaultStopDaemon(
  home: string,
  info: DaemonInfo,
  running: (home?: string) => Promise<DaemonInfo | null>,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  try {
    process.kill(info.pid, "SIGTERM");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return;
    throw e;
  }
  for (let n = 0; n < 40; n++) {
    await sleep(250);
    if (!(await running(home))) return;
  }
  throw new Error("the demo daemon did not stop");
}

async function stopDemoDaemon(home: string, info: DaemonInfo, deps: DemoDeps): Promise<void> {
  if (deps.stopDaemon) return deps.stopDaemon(home, info);
  return defaultStopDaemon(home, info, deps.runningDaemon ?? runningDaemon, deps.sleep ?? defaultSleep);
}

function teamPage(info: DaemonConnection): string {
  return `http://127.0.0.1:${info.port}/ui?token=${info.token}#/team`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function onlyWorkspace(names: string[], workspaceName: string): boolean {
  return names.length === 1 && names[0] === workspaceName;
}

function workspaceFileLinkProblem(dest: string): string | null {
  if (lstatSync(dest).isSymbolicLink()) return `demo copy '${dest}' is a link`;
  const wsPath = join(dest, "workspace.yaml");
  try {
    if (lstatSync(wsPath).isSymbolicLink()) return `demo workspace.yaml '${wsPath}' is a link`;
  } catch {
    return `demo copy '${dest}' has no workspace.yaml — use --reset to create it again`;
  }
  return null;
}

/**
 * Copy one demo and serve it from its own daemon. Most branches return instead
 * of throwing so the CLI can print a clean refusal; unexpected filesystem/git
 * failures still reach main()'s `te: …` error path.
 */
export async function demoCmd(args: string[], home?: string, deps: DemoDeps = {}): Promise<number> {
  const sourceRoot = deps.sourceRoot ?? defaultSourceRoot;
  const running = deps.runningDaemon ?? runningDaemon;
  if (args.includes("--help") || args.includes("-h")) {
    usage();
    return 0;
  }
  if (args.includes("--list")) {
    for (const name of listDemos(sourceRoot)) {
      let suffix = "";
      if (validDemoName(name)) {
        const info = await running(demoDaemonHome(name, home));
        if (info) suffix = ` — ${teamPage(info)}`;
      }
      out(`${name}${suffix}\n`);
    }
    return 0;
  }

  // --port n / --port=n: preferred port for this demo instance. When the
  // port is taken the daemon still binds a random free one — daemon.json
  // carries the real port either way.
  const rest = [...args];
  let portOverride: number | undefined;
  const portIndex = rest.findIndex((a) => a === "--port" || a.startsWith("--port="));
  if (portIndex !== -1) {
    const flag = rest[portIndex];
    const inline = flag.indexOf("=");
    const value = inline !== -1 ? flag.slice(inline + 1) : rest[portIndex + 1];
    rest.splice(portIndex, inline !== -1 ? 1 : 2);
    const port = Number(value);
    if (!value || !Number.isInteger(port) || port < 1 || port > 65535) {
      err("te demo: --port needs a port number between 1 and 65535\n");
      return 2;
    }
    portOverride = port;
  }

  const positional = rest.filter((a) => !a.startsWith("-"));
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
  let realRegistry: ReturnType<typeof loadRegistryFile>;
  try {
    realRegistry = loadRegistryFile(home);
  } catch (e) {
    err(`te demo: ${(e as Error).message}\n`);
    return 1;
  }
  const existing = realRegistry.workspaces[wsName];
  const existingRoot = existing?.root ? resolve(expandTilde(existing.root, home ?? homedir())) : undefined;
  if (existing && existingRoot !== demoDestination(name, home)) {
    err(`te demo: workspace '${wsName}' is already registered at ${existing.root} — the demo cannot replace it\n`);
    return 1;
  }

  const base = demoBase(home);
  const daemonBase = demoDaemonBase(home);
  let dest: string;
  let demoHome: string;
  try {
    dest = demoDestination(name, home);
    demoHome = demoDaemonHome(name, home);
  } catch (e) {
    err(`te demo: ${(e as Error).message}\n`);
    return 2;
  }

  const reset = args.includes("--reset");
  const copying = reset || !existsSync(dest);
  if (!copying) {
    const problem = workspaceFileLinkProblem(dest);
    if (problem) {
      err(`te demo: ${problem}\n`);
      return 1;
    }
  }

  try {
    ensureOwnedDir(base);
    ensureOwnedDir(daemonBase);
    ensureOwnedDir(demoHome);
  } catch (e) {
    err(`te demo: ${(e as Error).message}\n`);
    return 1;
  }

  // A reset replaces files underneath the instance's store. Stop only the
  // demo instance before the copy; the real daemon is never signalled.
  let info = await running(demoHome);
  if (copying && info) {
    try {
      await stopDemoDaemon(demoHome, info, deps);
    } catch (e) {
      err(`te demo: ${(e as Error).message}\n`);
      return 1;
    }
    info = null;
  }

  let copied = false;
  try {
    if (copying) {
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
    }

    writeDemoRegistry(demoHome, wsName, dest);
    seedDemoMachineConfig(source, demoHome);
    // TE-0520: the demo agent starts in this workspace root, so install the
    // demo pack's skills there — never into the real home's agent dirs.
    installWorkspacePackSkills(resolveWorkspaceByName(wsName, { home: demoHome }), demoHome);
  } catch (e) {
    if (copied) rmSync(dest, { recursive: true, force: true });
    err(`te demo: ${(e as Error).message}\n`);
    return 1;
  }

  const workspacesOf = deps.daemonWorkspaces ?? defaultDaemonWorkspaces;
  const preferredPort = portOverride ?? demoPort(name);
  try {
    if (!info) info = await startDemoDaemon(demoHome, preferredPort, deps);
    let names = await workspacesOf(info);
    if (!onlyWorkspace(names, wsName)) {
      // A dirty demo home from an older run must never grow into a second
      // real daemon. Only this demo instance is restarted.
      await stopDemoDaemon(demoHome, info, deps);
      info = await startDemoDaemon(demoHome, preferredPort, deps);
      names = await workspacesOf(info);
    }
    if (!onlyWorkspace(names, wsName)) {
      err(`te demo: the demo instance does not serve only workspace '${wsName}'\n`);
      return 1;
    }
    const items = countItemFiles(dest);
    out(`demo '${name}' ready at ${dest}\n`);
    out(`workspace '${wsName}' registered in the demo instance — ${items} item${items === 1 ? "" : "s"}\n`);
    out(`demo home: ${demoHome}\n`);
    out(`demo shell: export TEAMENGAGE_HOME=${shellQuote(demoHome)} TE_PORT=${info.port}\n`);
    out(`team page: ${teamPage(info)}\n`);
    return 0;
  } catch (e) {
    err(`te demo: ${(e as Error).message}\n`);
    return 1;
  }
}
