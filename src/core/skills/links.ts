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
import { basename, dirname, join, resolve } from "node:path";
import { typeSpec, type Pack } from "../pack/load.js";

/**
 * TE-0818: the agent skill-folder link machinery, shared by `te skills`
 * (the explicit install/check/uninstall) and the daemon (the lifecycle
 * sync a workspace skill's status change fires). Links are made, never
 * copied: a copied SKILL.md goes stale the day the source moves on.
 */

/** agent skill folders managed by default (only ones that exist or whose
 *  parent exists are touched) */
export function agentHomeSkillDirs(home: string): string[] {
  return [
    join(home, ".claude", "skills"),
    join(home, ".config", "devin", "skills"),
    join(home, ".codeium", "windsurf", "skills"),
  ];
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
  kind: "kernel" | "pack" | "workspace" | "generated";
  pack?: string;
  workspace?: string;
  /** TE-0818: the workspace skill's lifecycle state is not the type's
   *  active one — installs skip it and --check counts its link as drift.
   *  Undefined means no lifecycle rule applies (kernel, pack, or a
   *  workspace whose packs declare no skill type). */
  active?: boolean;
}

/** one agent dir worth installing into: it exists, or its parent does
 *  (so `mkdir -p` lands inside a real agent config dir) */
export function installable(agentDir: string): boolean {
  return existsSync(agentDir) || existsSync(dirname(agentDir));
}

/** ~/.teamengage/skill-backups/<ide> — moved-aside skills and swept backup
 *  folders live here, out of the IDE's live scan (TE-0195). <ide> derives
 *  from the skills dir's parent (~/.claude/skills → claude). */
function backupRoot(home: string, agentDir: string): string {
  const ide = basename(dirname(agentDir)).replace(/^\.+/, "") || "agent";
  return join(home, ".teamengage", "skill-backups", ide);
}

/** a fresh backup path for `name` under root — never overwrites */
function backupPath(root: string, name: string, stampStr: string): string {
  const base = join(root, `${name}-${stampStr}`);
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

/** the date stamp backup folder names carry (YYYYMMDD) */
export function backupStamp(): string {
  return new Date().toISOString().slice(0, 10).replaceAll("-", "");
}

/** TE-0195: old *.te-bak-* / *.bak-* folders load as duplicate live
 *  skills — sweep them into the backup root before linking. */
export function sweepBackupDirs(agentDir: string, home: string): void {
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

const BAK_NAME = /^.+\.(?:te-bak|bak)-.+$/;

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

export function sourceRoots(sources: SkillSource[]): string[] {
  return [...new Set(sources.map((s) => dirname(s.sourceDir)))];
}

/**
 * TE-0818: remove only the link named `name` when it resolves to
 * `sourceDir` — the lifecycle unlink. A real folder or a link that
 * points somewhere else keeps its place; the caller reports it.
 */
export function removeSkillLink(agentDir: string, name: string, sourceDir: string): "removed" | "occupied" | "absent" {
  const path = join(agentDir, name);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return "absent";
  if (skillState(path, sourceDir) !== "linked") return "occupied";
  unlinkSync(path);
  return "removed";
}

/**
 * TE-0818: the daemon's half of the link rule — after a workspace skill's
 * status change, each existing agent home dir gets the link (active) or
 * loses only the link that points at this skill folder (not active). A
 * real folder or a foreign link with the same name is never moved; each
 * noteworthy outcome comes back as a note for the action's reply. Link
 * errors are notes too — the state change they follow is already
 * committed and must not be undone.
 */
export function syncWorkspaceSkillLinks(opts: {
  home: string;
  name: string;
  sourceDir: string;
  active: boolean;
}): string[] {
  const notes: string[] = [];
  for (const agentDir of agentHomeSkillDirs(opts.home)) {
    const path = join(agentDir, opts.name);
    try {
      if (opts.active) {
        // the kernel install rule: link where the agent is installed —
        // the skills dir exists or its parent does; a missing agent gets
        // no folder created for it
        if (!installable(agentDir)) continue;
        mkdirSync(agentDir, { recursive: true });
        const state = skillState(path, opts.sourceDir);
        if (state === "linked") continue;
        if (state === "missing") {
          symlinkSync(opts.sourceDir, path, "dir");
          notes.push(`linked ${path} -> ${opts.sourceDir}`);
        } else {
          notes.push(`kept ${path} — not a link to ${opts.sourceDir}`);
        }
      } else {
        if (!existsSync(agentDir)) continue;
        const r = removeSkillLink(agentDir, opts.name, opts.sourceDir);
        if (r === "removed") notes.push(`removed ${path}`);
        else if (r === "occupied") notes.push(`kept ${path} — not a link to ${opts.sourceDir}`);
      }
    } catch (e) {
      notes.push(`error ${path}: ${(e as Error).message}`);
    }
  }
  return notes;
}

/**
 * TE-0818: a pack document type whose `files:` glob keeps workspace
 * skills — the same rule workspaceSkillNames applies. The daemon's
 * lifecycle sync and `te skills` share it so both agree on what a
 * workspace skill is.
 */
export function isWorkspaceSkillType(pack: Pack, typeId: string): boolean {
  const files = typeSpec(pack, typeId)?.files;
  return files !== undefined && files.startsWith("skills/") && files.endsWith("SKILL.md");
}

/**
 * TE-0818: the agent-dir link a workspace-skill document maps to — the
 * SKILL.md's folder name and path, the same names `te skills` links.
 * Undefined when the node's type is not a workspace-skill document type
 * in this pack.
 */
export function skillLinkTarget(
  pack: Pack | undefined,
  typeId: string,
  file: string,
): { name: string; sourceDir: string } | undefined {
  if (pack === undefined || !isWorkspaceSkillType(pack, typeId)) return undefined;
  return { name: basename(dirname(file)), sourceDir: dirname(file) };
}
