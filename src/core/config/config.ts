import { readFileSync, existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, hostname } from "node:os";
import { join, resolve, isAbsolute, basename, dirname, sep } from "node:path";
import YAML from "yaml";
import {
  MachineConfig,
  WorkspacesRegistry,
  WorkspaceConfig,
  type ResourceConfig,
  type WorkspaceRegistryEntry,
} from "../model/workspace.js";
import { NotFoundError, ValidationError, ParseError } from "../model/errors.js";

export interface LoadedResource {
  name: string;
  config: ResourceConfig;
  /** Absolute local path for git/folder resources; remote path for ssh. */
  path?: string;
}

export interface LoadedWorkspace {
  name: string;
  /** Workspace root (absolute). */
  root: string;
  /** Plans repo dir (absolute). */
  plansDir: string;
  config: WorkspaceConfig;
  resources: Map<string, LoadedResource>;
  /** prefix → project name (workspace-level prefix maps to null). */
  prefixToProject: Map<string, string | null>;
  /** TE-0669: this workspace is the machine's one superglobal entry. */
  superGlobal?: boolean;
}

export function teHome(home?: string): string {
  return join(home ?? homedir(), ".teamengage");
}

export function expandTilde(p: string, home?: string): string {
  if (p === "~" || p.startsWith("~/")) return join(home ?? homedir(), p.slice(1));
  return p;
}

/**
 * Registered workspace names compare case-insensitively (TE-0862): a caller's
 * case is converted for the comparison while the stored spelling is kept for
 * output. This is the same convert-don't-refuse rule item ids already follow.
 */
export function sameWorkspaceName(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function loadYamlFile<T>(path: string, schema: { parse(x: unknown): T }): T {
  if (!existsSync(path)) throw new NotFoundError(`config not found: ${path}`);
  let data: unknown;
  try {
    data = YAML.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ParseError(`bad YAML in ${path}: ${(e as Error).message}`, path);
  }
  try {
    return schema.parse(data ?? {});
  } catch (e) {
    throw new ValidationError(`invalid ${path}: ${(e as Error).message}`);
  }
}

/** Commented `te run` block for a new machine.yaml — uncomment the agents you have. */
export const MACHINE_RUN_TEMPLATE = `# te run: the agent CLIs this machine starts on ready tasks
# run:
#   coder:      # one command, or ordered entries with optional tier: first is the default, the rest are backups
#     - command: claude -p "$TE_PROMPT" --model claude-opus-5-6 --permission-mode acceptEdits
#       tier: heavy
#     - command: devin -p --model swe-2-1-high --permission-mode accept-edits --
#       tier: heavy
#     - command: devin -p --model swe-2-flash-medium --permission-mode accept-edits --
#       tier: standard
#   reviewer:   # one command, or an ordered list: first is the default, the rest are backups
#     - claude -p "$TE_PROMPT" --model claude-sonnet-5-6 --permission-mode acceptEdits --allowedTools Bash Read Edit Write Glob Grep
#     - devin -p --model swe-2-1-high --permission-mode accept-edits --
#   advisor: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits   # te advise --run: writes the daily advice (TE-0364)
#   steward: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits --allowedTools Bash Read Glob Grep   # dispatch wakes it at decision points under an active mandate (TE-0594)
#   skill_author: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits   # writes each workspace opener skill's purpose/triggers (TE-0825)
#   skill_author_interval: 30m   # minimum gap between automatic author runs
#   coder_resume_command: devin -r {conversation} -p --permission-mode dangerous --   # urgent mail: stop the agent, resume it with the message (TE-0289)
#   reviewer_resume_command: claude -r {conversation} -p --permission-mode acceptEdits
#   concurrency: 1
#   fix_rounds: 1
#   nice: 10               # TE-0571: CPU priority for agent processes — 0 = off
`;

/** `~/.teamengage/machine.yaml`; defaults to the OS hostname. */
export function loadMachineConfig(home?: string): MachineConfig {
  const path = join(teHome(home), "machine.yaml");
  if (!existsSync(path)) return MachineConfig.parse({ name: hostname() });
  return loadYamlFile(path, MachineConfig);
}

/**
 * TE-0571: does this machine have `nice`? POSIX yes; a Windows git-bash
 * usually does not. Probed once per process through the same `bash -c`
 * the spawns use, so the answer matches what the spawn script will find.
 */
let niceProbe: boolean | undefined;
export function niceCommandAvailable(): boolean {
  if (niceProbe === undefined) {
    niceProbe =
      process.platform !== "win32" &&
      spawnSync("bash", ["-c", "command -v nice >/dev/null"], { stdio: "ignore" }).status === 0;
  }
  return niceProbe;
}

/** `~/.teamengage/workspaces.yaml` — the per-machine registry. */
export function loadRegistry(home?: string): WorkspacesRegistry {
  const path = join(teHome(home), "workspaces.yaml");
  if (!existsSync(path)) return WorkspacesRegistry.parse({});
  return loadYamlFile(path, WorkspacesRegistry);
}

/** TE-0669 / G2: the project workspaces — every registry entry that is not the superglobal one. */
export function projectEntries(registry: WorkspacesRegistry): [string, WorkspaceRegistryEntry][] {
  return Object.entries(registry.workspaces).filter(([, entry]) => entry.superglobal !== true);
}

/** Every registry entry marked `superglobal: true` (there must be at most one). */
export function superglobalEntries(registry: WorkspacesRegistry): [string, WorkspaceRegistryEntry][] {
  return Object.entries(registry.workspaces).filter(([, entry]) => entry.superglobal === true);
}

/** The machine's one superglobal entry — undefined when none is registered. */
export function superglobalEntry(
  registry: WorkspacesRegistry,
): [string, WorkspaceRegistryEntry] | undefined {
  const entries = superglobalEntries(registry);
  if (entries.length > 1) {
    const names = entries.map(([name]) => name).sort().join(", ");
    throw new ValidationError(`two superglobal workspaces registered (${names}) — keep one`);
  }
  return entries[0];
}

/** `<plans>/workspace.yaml`. */
export function loadWorkspaceConfig(plansDir: string): WorkspaceConfig {
  return loadYamlFile(join(plansDir, "workspace.yaml"), WorkspaceConfig);
}

/** One ID prefix a workspace can mint — its workspace prefix or one project's prefix. */
export interface WorkspacePrefixUse {
  prefix: string;
  workspace: string;
  project: string | null;
  root: string;
}

export interface PrefixCollision {
  prefix: string;
  uses: WorkspacePrefixUse[];
}

/** Every prefix one workspace can mint. */
export function workspacePrefixUses(
  workspace: string,
  config: WorkspaceConfig,
  root: string,
): WorkspacePrefixUse[] {
  return [
    { prefix: config.prefix, workspace, project: null, root },
    ...Object.entries(config.projects).map(([project, pc]) => ({
      prefix: pc.prefix,
      workspace,
      project,
      root,
    })),
  ];
}

/** Human-readable owner of a prefix use. */
export function prefixUseLabel(use: WorkspacePrefixUse): string {
  return `workspace '${use.workspace}'${use.project ? ` project '${use.project}'` : ""}`;
}

/**
 * The prefixes every loadable registered workspace can mint. A missing or
 * broken registered workspace cannot answer its prefixes; it does not block
 * a new init, and the daemon names its load error on its own.
 */
export function registeredPrefixUses(home?: string): WorkspacePrefixUse[] {
  const out: WorkspacePrefixUse[] = [];
  const registry = loadRegistry(home);
  // TE-0669: prefix clashes count the superglobal workspace too — its SGL
  // prefix must not collide with a project prefix at te init.
  const entries = [...projectEntries(registry), ...superglobalEntries(registry)];
  for (const [workspace, entry] of entries) {
    try {
      const root = resolve(expandTilde(entry.root, home));
      out.push(...workspacePrefixUses(workspace, loadWorkspaceConfig(findPlansDir(root)), root));
    } catch {
      /* a broken workspace is a daemon load finding, not an init blocker */
    }
  }
  return out;
}

/** Prefixes used by more than one registered workspace. */
export function machinePrefixCollisions(uses: WorkspacePrefixUse[]): PrefixCollision[] {
  const byPrefix = new Map<string, WorkspacePrefixUse[]>();
  for (const use of uses) byPrefix.set(use.prefix, [...(byPrefix.get(use.prefix) ?? []), use]);
  return [...byPrefix.entries()]
    .filter(([, group]) => new Set(group.map((use) => use.workspace)).size > 1)
    .map(([prefix, group]) => ({ prefix, uses: group }));
}

/**
 * Load + resolve a workspace: expand `~`, resolve resource paths against the
 * root, apply per-machine registry overrides, verify unique prefixes.
 */
export function resolveWorkspace(
  root: string,
  opts: { home?: string; registryPath?: string } = {},
): LoadedWorkspace {
  const absRoot = resolve(expandTilde(root, opts.home));
  const registry = loadRegistry(opts.home);
  // TE-0669: overrides apply to the superglobal entry too — search every
  // registry entry, project or superglobal, for this root.
  const entry = [...projectEntries(registry), ...superglobalEntries(registry)]
    .map(([, e]) => e)
    .find((w) => resolve(expandTilde(w.root, opts.home)) === absRoot);
  const plansDir = findPlansDir(absRoot);
  const config = loadWorkspaceConfig(plansDir);
  if (config.mode === "overlay" && plansDir === absRoot) {
    // overlay tracks task files in the root — the tracking state must stay apart
    throw new ValidationError(`overlay workspace ${absRoot}: keep the plans in .teamengage/, not at the root`);
  }

  const prefixToProject = new Map<string, string | null>([[config.prefix, null]]);
  for (const [proj, pc] of Object.entries(config.projects)) {
    if (prefixToProject.has(pc.prefix)) {
      throw new ValidationError(
        `duplicate prefix '${pc.prefix}' (project '${proj}' vs '${prefixToProject.get(pc.prefix) ?? "workspace"}')`,
      );
    }
    prefixToProject.set(pc.prefix, proj);
  }

  const resources = new Map<string, LoadedResource>();
  for (const [name, res] of Object.entries(config.resources)) {
    const override = entry?.overrides?.[name];
    const rawPath =
      override?.path ??
      ("path" in res ? res.path : undefined) ??
      undefined;
    let path: string | undefined;
    if (res.kind === "ssh") {
      path = rawPath; // remote path — never resolved locally
    } else if (rawPath !== undefined) {
      const expanded = expandTilde(rawPath, opts.home);
      path = isAbsolute(expanded) ? expanded : resolve(absRoot, expanded);
    }
    resources.set(name, { name, config: res, path });
  }

  return {
    name: config.name,
    root: absRoot,
    plansDir,
    config,
    resources,
    prefixToProject,
    superGlobal: entry?.superglobal === true,
  };
}

/**
 * Repo name → local checkout dir: git resources, the workspace root's own
 * basename, then every directory a `repos:` entry names — a path maps its
 * basename, a `dir/*` glob maps each directory under it (DE-0244). One
 * resolver shared by the daemon and `te verify` so a Checks `repo:` name
 * resolves the same way everywhere.
 */
export function resolveRepoDirs(ws: LoadedWorkspace, home?: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const [n, r] of ws.resources) {
    if (r.config.kind === "git" && r.path) map.set(n, r.path);
  }
  map.set(basename(ws.root), ws.root);
  for (const pat of ws.config.repos ?? []) {
    const abs = resolve(ws.root, expandTilde(pat, home));
    try {
      if (abs.endsWith(`${sep}*`) || abs.endsWith("*")) {
        for (const d of readdirSync(dirname(abs), { withFileTypes: true })) {
          if (d.isDirectory() && !map.has(d.name)) map.set(d.name, join(dirname(abs), d.name));
        }
      } else if (existsSync(abs) && !map.has(basename(abs))) map.set(basename(abs), abs);
    } catch {
      /* a repos glob whose parent is missing */
    }
  }
  return map;
}

/**
 * One repo name through resolveRepoDirs. A `databus/client`-style name is
 * a dir inside one of the glob parents, counted only when it is a repo.
 */
export function resolveRepoDir(
  ws: LoadedWorkspace,
  name: string,
  dirs?: Map<string, string>,
  home?: string,
): string | undefined {
  const map = dirs ?? resolveRepoDirs(ws, home);
  const direct = map.get(name);
  if (direct || !name.includes("/")) return direct;
  for (const dir of map.values()) {
    const candidate = join(dir, "..", name);
    if (existsSync(join(candidate, ".git"))) return resolve(candidate);
  }
  return undefined;
}

/**
 * Resource name → path root for target-overlap comparisons (CR-0008):
 * local path for git/folder resources, remote path for ssh.
 */
export function resourceRoots(ws: LoadedWorkspace): Record<string, string> {
  const roots: Record<string, string> = {};
  for (const [name, r] of ws.resources) {
    if (r.config.kind === "ssh") roots[name] = r.config.path;
    else if (r.path) roots[name] = r.path;
  }
  return roots;
}

/**
 * Locate the plans repo under a workspace root: `.teamengage/` when present;
 * the root itself when `workspace.yaml` sits there (a repo that holds only
 * plans); otherwise the single immediate child directory containing it.
 */
export function findPlansDir(absRoot: string): string {
  const def = join(absRoot, ".teamengage");
  if (existsSync(join(def, "workspace.yaml"))) return def;
  if (existsSync(join(absRoot, "workspace.yaml"))) return absRoot;
  for (const d of readdirSync(absRoot, { withFileTypes: true })) {
    if (d.isDirectory() && existsSync(join(absRoot, d.name, "workspace.yaml"))) {
      return join(absRoot, d.name);
    }
  }
  throw new NotFoundError(`no plans repo with workspace.yaml under ${absRoot}`);
}

/** Resolve `name` in the registry to a LoadedWorkspace. */
export function resolveWorkspaceByName(name: string, opts: { home?: string } = {}): LoadedWorkspace {
  const registry = loadRegistry(opts.home);
  let entry: WorkspaceRegistryEntry | undefined = registry.workspaces[name];
  // TE-0669: names are lowercase — `SuperGlobal` names the superglobal entry.
  if (!entry) {
    const hit = superglobalEntries(registry).find(
      ([key]) => key.toLowerCase() === name.toLowerCase(),
    );
    entry = hit?.[1];
  }
  if (!entry) throw new NotFoundError(`workspace '${name}' is not registered on this machine`);
  return resolveWorkspace(entry.root, opts);
}
