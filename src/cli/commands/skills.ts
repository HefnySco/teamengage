import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  expandTilde,
  loadRegistry,
  resolveWorkspace,
  resolveWorkspaceByName,
  type LoadedWorkspace,
} from "../../core/config/config.js";
import {
  loadPack,
  packSkills,
  resolveWorkspacePackPath,
  workspacePackNames,
} from "../../core/pack/load.js";

/**
 * `te skills [--install|--uninstall|--check] [--dir <path>] [--src <dir>] [--ws <workspace>]`
 * — deploy the repo's `skills/te-*` folders into the known agent skill
 * directories as symlinks.
 *
 * Skills ship in the repo and agents load them from per-agent folders
 * (~/.claude/skills, ~/.config/devin/skills, ~/.codeium/windsurf/skills).
 * They must be LINKED, never copied: a copied SKILL.md goes stale the day
 * the repo moves on and silently teaches agents an outdated protocol.
 * --install links (an existing real dir is moved aside to
 * ~/.teamengage/skill-backups/<ide>/<name>-<date>, never deleted, and any
 * *.te-bak-* / *.bak-* folder already in the live dir is moved there too —
 * IDEs load every subfolder, so a backup inside it runs as a second live
 * skill), --uninstall removes only links that point into this repo, --check
 * reports drift and exits 1 on any.
 * Bare `te skills` prints the same report without changing anything.
 *
 * TE-0520: a pack may ship its own skills under `<pack-dir>/skills`. They
 * stay workspace-scoped: `--ws` links them into the project-level skill
 * dirs under that workspace root, never into the per-agent home dirs.
 * Dispatch and `te run` start agents in the workspace root, so one
 * workspace's pack skills stay invisible to the others.
 *
 * TE-0746: a workspace may also keep its own skills in
 * `<task folder>/skills/<name>/SKILL.md` — a third source of kind
 * `workspace`, installed and drift-checked exactly like the pack skills.
 * `--home` retargets a `--ws` install (pack + workspace skills) into the
 * per-agent home dirs, where agents working in code repos outside the
 * task folder still find them; kernel te-* links stay untouched.
 */

/** agent skill folders managed by default (only ones that exist or whose
 *  parent exists are touched) */
function defaultAgentDirs(home: string): string[] {
  return [
    join(home, ".claude", "skills"),
    join(home, ".config", "devin", "skills"),
    join(home, ".codeium", "windsurf", "skills"),
  ];
}

/** project-level skill dirs the same agents read when their cwd is the workspace root */
export function projectAgentDirs(root: string): string[] {
  return [
    join(root, ".claude", "skills"),
    join(root, ".devin", "skills"),
    join(root, ".windsurf", "skills"),
  ];
}

/** the repo's skills dir, relative to this file (src/… or dist/…) */
export function repoSkillsDir(fromFile?: string): string {
  const here = dirname(fileURLToPath(fromFile ?? import.meta.url));
  for (let d = here; ; d = dirname(d)) {
    const cand = join(d, "skills");
    if (existsSync(join(cand, "te-work", "SKILL.md"))) return cand;
    if (dirname(d) === d) throw new Error("skills/ with te-work not found above " + here);
  }
}

/** repo skill folder names (dirs under skills/, e.g. te-review) */
export function repoSkills(skillsDir: string): string[] {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.startsWith("te-"))
    .map((e) => e.name)
    .sort();
}

export type SkillState =
  | "linked" // symlink → this repo's skill dir
  | "linked-other" // symlink → somewhere else
  | "copy" // real dir/files identical to the repo's
  | "stale" // real dir/files differing from the repo's
  | "broken" // symlink whose target is gone
  | "missing";

function filesEqual(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/** shallow compare: same file set, SKILL.md byte-equal (the file that
 *  teaches the protocol; ancillary files are compared too when present) */
function dirSameAsRepo(dir: string, repoDir: string): boolean {
  try {
    const a = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
    const b = readdirSync(repoDir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
    if (a.join("") !== b.join("")) return false;
    return b.every((f) => filesEqual(join(dir, f), join(repoDir, f)));
  } catch {
    return false;
  }
}

export function skillState(path: string, repoDir: string): SkillState {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) return "missing";
  if (st.isSymbolicLink()) {
    try {
      // realpath both sides: link chains and mount aliases (~/TDisk ->
      // /mnt/…) still count as linked when they land on the repo dir
      return realpathSync(resolve(dirname(path), readlinkSync(path))) === realpathSync(repoDir)
        ? "linked"
        : "linked-other";
    } catch {
      return "broken";
    }
  }
  return dirSameAsRepo(path, repoDir) ? "copy" : "stale";
}

/** one installable skill folder — the kernel copy, a pack-owned copy or a
 *  workspace-owned copy (TE-0746) */
export interface SkillSource {
  skill: string;
  /** the skill folder itself (…/skills/<name>) */
  sourceDir: string;
  kind: "kernel" | "pack" | "workspace";
  pack?: string;
  workspace?: string;
}

function kernelSkillSources(skillsDir: string): SkillSource[] {
  return repoSkills(skillsDir).map((skill) => ({
    skill,
    sourceDir: join(skillsDir, skill),
    kind: "kernel" as const,
  }));
}

/**
 * The valid pack skills a workspace resolves, in workspace.yaml pack order.
 * loadPack owns the naming/collision/SKILL.md refusal, so a bad pack skill
 * fails here with the same error the daemon would print at load.
 */
export function workspacePackSkillSources(ws: LoadedWorkspace): SkillSource[] {
  const out: SkillSource[] = [];
  for (const name of workspacePackNames(ws.plansDir)) {
    const path = resolveWorkspacePackPath(ws.plansDir, name);
    const pack = loadPack(path, name);
    for (const skill of packSkills(path)) {
      out.push({
        skill: skill.name,
        sourceDir: skill.dir,
        kind: "pack",
        pack: pack.name,
        workspace: ws.name,
      });
    }
  }
  return out;
}

/** The workspace's own skill folders: `<task folder>/skills/<name>/` (TE-0746). */
export function workspaceSkillFolders(ws: LoadedWorkspace): { name: string; dir: string }[] {
  const root = join(ws.root, "skills");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => ({ name: e.name, dir: join(root, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The `name:` a SKILL.md frontmatter block declares, when present. */
function skillDeclaredName(skillFile: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(skillFile, "utf8"));
  if (!match) return undefined;
  try {
    const raw = YAML.parse(match[1]) as unknown;
    if (typeof raw !== "object" || raw === null) return undefined;
    const name = (raw as Record<string, unknown>).name;
    return typeof name === "string" && name ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The valid workspace skills a workspace keeps beside its task files.
 * A folder name — or the name its SKILL.md declares — that a kernel
 * skill or one of the workspace's pack skills already uses is refused;
 * the message names both sources so the human can rename the workspace
 * copy. `skillsDir` overrides the kernel source (tests pass the fake
 * repo skills dir).
 */
export function workspaceSkillSources(
  ws: LoadedWorkspace,
  opts: { skillsDir?: string } = {},
): SkillSource[] {
  const taken = new Map<string, string>();
  for (const name of repoSkills(opts.skillsDir ?? repoSkillsDir())) {
    taken.set(name, `kernel skill '${name}'`);
  }
  for (const s of workspacePackSkillSources(ws)) {
    taken.set(s.skill, `pack skill '${s.skill}' (pack '${s.pack}')`);
  }
  const out: SkillSource[] = [];
  for (const folder of workspaceSkillFolders(ws)) {
    const names = [folder.name];
    const declared = skillDeclaredName(join(folder.dir, "SKILL.md"));
    if (declared !== undefined && declared !== folder.name) names.push(declared);
    for (const name of names) {
      const other = taken.get(name);
      if (other !== undefined) {
        throw new Error(
          `workspace skill '${folder.name}' in ${join(ws.root, "skills")} collides with the ${other} — rename one of them`,
        );
      }
    }
    out.push({ skill: folder.name, sourceDir: folder.dir, kind: "workspace", workspace: ws.name });
  }
  return out;
}

interface PackSkillPlan {
  ws: LoadedWorkspace;
  agentDirs: string[];
  sources: SkillSource[];
  /** TE-0746: the plan targets the per-agent home dirs (--home), not the
   *  workspace's project dirs — home dirs follow the kernel installable
   *  rule and never count a missing dir as drift */
  home?: boolean;
}

function packSkillPlan(ws: LoadedWorkspace, homeDirs?: string[], skillsDir?: string): PackSkillPlan {
  return {
    ws,
    agentDirs: homeDirs ?? projectAgentDirs(ws.root),
    sources: [
      ...workspacePackSkillSources(ws),
      ...workspaceSkillSources(ws, skillsDir !== undefined ? { skillsDir } : {}),
    ],
    ...(homeDirs !== undefined ? { home: true } : {}),
  };
}

/** `--ws` names one workspace; read-only reports scan every loadable registered workspace. */
function packSkillPlans(args: string[], home: string | undefined, write: boolean, wsHomeDirs?: string[], skillsDir?: string): PackSkillPlan[] {
  const i = args.indexOf("--ws");
  if (i !== -1) {
    const name = args[i + 1];
    if (!name) throw new Error("--ws needs a workspace name");
    return [packSkillPlan(resolveWorkspaceByName(name, { home }), wsHomeDirs, skillsDir)];
  }
  if (write) return []; // pack installs stay explicit: te skills --install --ws <name>
  const out: PackSkillPlan[] = [];
  for (const entry of Object.values(loadRegistry(home).workspaces)) {
    try {
      out.push(packSkillPlan(resolveWorkspace(expandTilde(entry.root, home), { home }), undefined, skillsDir));
    } catch {
      /* a broken workspace is reported by validate/daemon load, not by the skills report */
    }
  }
  return out;
}

export interface SkillRow {
  agentDir: string;
  skill: string;
  state: SkillState;
  kind?: "kernel" | "pack" | "workspace";
  pack?: string;
  workspace?: string;
  /** TE-0746: the row's agent dir is a per-agent home dir (--home), not a
   *  workspace project dir — drift then follows the kernel rule (a missing
   *  dir means the agent is not installed here) */
  home?: boolean;
}

export function surveySources(agentDirs: string[], sources: SkillSource[], home = false): SkillRow[] {
  const rows: SkillRow[] = [];
  for (const agentDir of agentDirs) {
    for (const source of sources) {
      rows.push({
        agentDir,
        skill: source.skill,
        state: skillState(join(agentDir, source.skill), source.sourceDir),
        kind: source.kind,
        ...(source.pack !== undefined ? { pack: source.pack } : {}),
        ...(source.workspace !== undefined ? { workspace: source.workspace } : {}),
        ...(home ? { home: true } : {}),
      });
    }
  }
  return rows;
}

export function survey(agentDirs: string[], skillsDir: string): SkillRow[] {
  return surveySources(agentDirs, kernelSkillSources(skillsDir));
}

const BAD: SkillState[] = ["copy", "stale", "broken", "linked-other", "missing"];

/** a moved-aside skill or any old backup folder left in a live skills dir */
const BAK_NAME = /^.+\.(?:te-bak|bak)-.+$/;

/**
 * ~/.teamengage/skill-backups/<ide> — moved-aside skills and swept backup
 * folders live here, out of the IDE's live scan (TE-0195). <ide> derives
 * from the skills dir's parent (~/.claude/skills → claude).
 */
function backupRoot(home: string, agentDir: string): string {
  const ide = basename(dirname(agentDir)).replace(/^\.+/, "") || "agent";
  return join(home, ".teamengage", "skill-backups", ide);
}

/** a fresh backup path for `name` under root — never overwrites */
function backupPath(root: string, name: string, stamp: string): string {
  const base = join(root, `${name}-${stamp}`);
  let p = base;
  for (let i = 2; existsSync(p); ++i) p = `${base}.${i}`;
  return p;
}

/** the same folder name under root, suffixed when it already exists */
function freePath(root: string, name: string): string {
  const base = join(root, name);
  let p = base;
  for (let i = 2; existsSync(p); ++i) p = `${base}.${i}`;
  return p;
}

function stamp(): string {
  return new Date().toISOString().slice(0, 10).replaceAll("-", "");
}

/** one agent dir worth installing into: it exists, or its parent does
 *  (so `mkdir -p` lands inside a real agent config dir) */
function installable(agentDir: string): boolean {
  return existsSync(agentDir) || existsSync(dirname(agentDir));
}

/** TE-0195: old *.te-bak-* / *.bak-* folders load as duplicate live
 *  skills — sweep them into the backup root before linking. */
function sweepBackupDirs(agentDir: string, home: string): void {
  const bakRoot = backupRoot(home, agentDir);
  for (const name of readdirSync(agentDir)) {
    if (!BAK_NAME.test(name)) continue;
    if (lstatSync(join(agentDir, name), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    mkdirSync(bakRoot, { recursive: true });
    const dest = freePath(bakRoot, name);
    renameSync(join(agentDir, name), dest);
    process.stdout.write(`moved backup ${join(agentDir, name)} -> ${dest}\n`);
  }
}

/** link each source into agentDir, moving non-link leftovers aside to
 *  the backup root — exported for the shared setup machinery (TE-0736) */
export function installSources(agentDir: string, sources: SkillSource[], home: string, stampStr: string): void {
  for (const source of sources) {
    const path = join(agentDir, source.skill);
    const target = source.sourceDir;
    const state = skillState(path, target);
    if (state === "linked") continue;
    if (state !== "missing") {
      const bakRoot = backupRoot(home, agentDir);
      mkdirSync(bakRoot, { recursive: true });
      const bak = backupPath(bakRoot, source.skill, stampStr);
      renameSync(path, bak);
      process.stdout.write(`moved aside ${path} -> ${bak}\n`);
    }
    symlinkSync(target, path, "dir");
    process.stdout.write(`linked ${path} -> ${target}\n`);
  }
}

/** True when a symlink in agentDir points at a direct child of one source root. */
function linkIntoSourceRoot(path: string, agentDir: string, sourceRoots: string[]): boolean {
  const raw = resolve(agentDir, readlinkSync(path));
  // ours when the link names the source skills dir (even if the skill was
  // since deleted) or lands there through an alias chain
  if (sourceRoots.some((root) => dirname(raw) === resolve(root))) return true;
  try {
    const real = dirname(realpathSync(raw));
    return sourceRoots.some((root) => real === realpathSync(root));
  } catch {
    return false; // target gone and not one of these paths — leave it
  }
}

/**
 * Remove only symlinks that point into one of the managed source roots.
 * `keepTargets` holds resolved link targets another selected
 * integration still needs — those links survive (TE-0736).
 */
export function removeSourceLinks(agentDir: string, sourceRoots: string[], keepTargets?: ReadonlySet<string>): void {
  for (const name of readdirSync(agentDir)) {
    const path = join(agentDir, name);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() !== true) continue;
    if (!linkIntoSourceRoot(path, agentDir, sourceRoots)) continue;
    if (keepTargets !== undefined) {
      const raw = resolve(agentDir, readlinkSync(path));
      let real: string | undefined;
      try {
        real = realpathSync(raw);
      } catch {
        real = undefined;
      }
      // kept when the literal target or its real path is still needed
      if (keepTargets.has(raw) || (real !== undefined && keepTargets.has(real))) {
        process.stdout.write(`kept ${path} — still needed by another integration\n`);
        continue;
      }
    }
    unlinkSync(path); // a symlink — unlink drops the link; rmSync throws EISDIR on dir targets (Node 24)
    process.stdout.write(`removed ${path}\n`);
  }
}

function sourceRoots(sources: SkillSource[]): string[] {
  return [...new Set(sources.map((s) => dirname(s.sourceDir)))];
}

/**
 * Install one workspace's pack skills into its project-level agent dirs.
 * The workspace root always exists, so the project dirs are created even
 * when the agent has no project config yet; the pack source list empty
 * creates nothing at all.
 */
export function installWorkspacePackSkills(ws: LoadedWorkspace, home: string): SkillRow[] {
  const plan = packSkillPlan(ws);
  if (!plan.sources.length) return [];
  const stampStr = stamp();
  for (const agentDir of plan.agentDirs) {
    mkdirSync(agentDir, { recursive: true });
    sweepBackupDirs(agentDir, home);
    installSources(agentDir, plan.sources, home, stampStr);
  }
  return surveySources(plan.agentDirs, plan.sources);
}

function uninstallPlanSkills(plan: PackSkillPlan): void {
  if (!plan.sources.length) return;
  const roots = sourceRoots(plan.sources);
  for (const agentDir of plan.agentDirs) {
    if (!existsSync(agentDir)) continue;
    removeSourceLinks(agentDir, roots);
  }
}

function rowLabel(row: SkillRow): string {
  const state = row.state === "copy" ? "copy (in sync — drifts on update)" : row.state;
  if (row.kind === "pack") return `${row.skill}[pack:${row.pack}]:${state}`;
  if (row.kind === "workspace") return `${row.skill}[ws:${row.workspace}]:${state}`;
  return `${row.skill}:${state}`;
}

function report(rows: SkillRow[], skillsDir: string, agentDirs: string[], creatable = new Set<string>()): string {
  const out: string[] = [`skills source: ${skillsDir}`];
  for (const agentDir of agentDirs) {
    const dirRows = rows.filter((r) => r.agentDir === agentDir);
    if (!existsSync(agentDir)) {
      out.push(
        `${agentDir}  (absent — ${installable(agentDir) || creatable.has(agentDir) ? "would create on --install" : "agent not installed here"})`,
      );
      continue;
    }
    out.push(`${agentDir}  ` + dirRows.map(rowLabel).join("  "));
  }
  return out.join("\n") + "\n";
}

export async function skillsCmd(args: string[], home?: string, srcDir?: string): Promise<number> {
  const hm = home ?? homedir();
  const extra: string[] = [];
  let srcArg: string | undefined;
  for (let i = 0; i < args.length; ++i) {
    if (args[i] === "--dir" && args[i + 1] !== undefined) {
      extra.push(resolve(expandTilde(args[++i], hm)));
    } else if (args[i] === "--src" && args[i + 1] !== undefined) {
      srcArg = resolve(expandTilde(args[++i], hm));
    }
  }
  const install = args.includes("--install");
  const uninstall = args.includes("--uninstall");
  const check = args.includes("--check");
  const toHome = args.includes("--home");
  if (toHome && args.indexOf("--ws") === -1) {
    throw new Error("--home needs --ws <workspace> — it retargets that workspace's pack and workspace skills into the home agent dirs");
  }
  const skillsDir = srcDir ?? srcArg ?? repoSkillsDir();
  const agentDirs = [...defaultAgentDirs(hm), ...extra.filter((d) => !defaultAgentDirs(hm).includes(d))];
  const stampStr = stamp();
  const write = install || uninstall;
  // --home: the --ws plan lands in the home agent dirs (kernel installable
  // rule); kernel te-* links stay untouched
  const wsHomeDirs = toHome ? agentDirs : undefined;
  const packPlans = packSkillPlans(args, hm, write, wsHomeDirs, skillsDir);

  if (install || uninstall) {
    if (!toHome) {
      for (const agentDir of agentDirs) {
        if (install) {
          if (!installable(agentDir)) continue;
          mkdirSync(agentDir, { recursive: true });
          sweepBackupDirs(agentDir, hm);
        }
        if (!existsSync(agentDir)) continue;
        if (uninstall) {
          // remove only links pointing inside this repo's skills dir —
          // covers skills since deleted from the repo; real dirs untouched
          removeSourceLinks(agentDir, [skillsDir]);
          continue;
        }
        installSources(agentDir, kernelSkillSources(skillsDir), hm, stampStr);
      }
    }
    for (const plan of packPlans) {
      if (uninstall) {
        uninstallPlanSkills(plan);
      } else if (!plan.sources.length) {
        process.stdout.write(`workspace '${plan.ws.name}': no pack or workspace skills\n`);
      } else {
        for (const agentDir of plan.agentDirs) {
          // home dirs follow the kernel rule: only dirs that exist or
          // whose parent exists are touched — a missing ~/.foo means the
          // agent is not installed here, not that we create its config
          if (plan.home === true && !installable(agentDir)) continue;
          mkdirSync(agentDir, { recursive: true });
          sweepBackupDirs(agentDir, hm);
          installSources(agentDir, plan.sources, hm, stampStr);
        }
      }
    }
    process.stdout.write(install ? "skills linked — agents read the repo copies from now on\n" : "TeamEngage skill links removed\n");
    return 0;
  }

  const visiblePackPlans = packPlans.filter((plan) => plan.sources.length > 0);
  const packRows = visiblePackPlans.flatMap((plan) => surveySources(plan.agentDirs, plan.sources, plan.home === true));
  const rows = [...survey(agentDirs, skillsDir), ...packRows];
  const projectDirs = new Set(visiblePackPlans.filter((plan) => plan.home !== true).flatMap((plan) => plan.agentDirs));
  const reportDirs = [...agentDirs, ...[...new Set(visiblePackPlans.flatMap((plan) => plan.agentDirs))].filter((d) => !agentDirs.includes(d))];
  process.stdout.write(report(rows, skillsDir, reportDirs, projectDirs));
  // drift only counts where the agent dir exists — a missing dir means
  // that agent isn't installed here, not that a skill is out of date. A
  // project-level pack/workspace dir is different: the workspace root is
  // the agent's cwd, so an absent dir is a missing skill install. The
  // same holds for a --home plan — those rows follow the kernel rule.
  const drift = rows.filter((r) => {
    if (!BAD.includes(r.state)) return false;
    if (r.home !== true && (r.kind === "pack" || r.kind === "workspace")) return true;
    return existsSync(r.agentDir);
  });
  if (check) {
    if (drift.length > 0) {
      process.stdout.write(`drift: ${drift.length} entr${drift.length === 1 ? "y" : "ies"} need 'te skills --install'\n`);
      return 1;
    }
    process.stdout.write("all deployed skills are linked to this repo\n");
    return 0;
  }
  if (drift.length > 0) {
    process.stdout.write("\nrun 'te skills --install' to link them (real dirs are moved aside under ~/.teamengage/skill-backups/, never deleted)\n");
  }
  return 0;
}
