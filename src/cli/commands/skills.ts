import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import {
  agentHomeSkillDirs,
  backupStamp,
  installSources,
  installable,
  isWorkspaceSkillType,
  removeSkillLink,
  removeSourceLinks,
  skillState,
  sourceRoots,
  sweepBackupDirs,
  type SkillSource,
  type SkillState,
} from "../../core/skills/links.js";
import {
  generatedOpenerSources,
  generatedSkillsRoot,
  linkOpenerInto,
  registeredOpenerTargets,
  setOpenerHeld,
  syncAllGeneratedOpeners,
} from "../../core/skills/generated.js";
import { loadOpenerAuthor } from "../../core/skills/author.js";
import { ensureDaemon } from "../client.js";

export {
  installSources,
  removeSourceLinks,
  skillState,
  type SkillSource,
  type SkillState,
} from "../../core/skills/links.js";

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
 *
 * TE-0824: each registered workspace also gets a generated opener skill
 * (`~/.teamengage/generated/skills/te-<workspace>/`) — rendered by the
 * daemon on start and on document changes, re-rendered by --install.
 * `--hold <name>` / `--activate <name>` is the human-only switch: a held
 * skill keeps its file but loses its agent links until re-activated.
 *
 * TE-0825: `--author <workspace>` asks the daemon to start an opener-skill
 * author run now (run.skill_author in machine.yaml); the report lists each
 * generated skill's last run time and result from the workspace's
 * opener-skill.yaml ledger.
 */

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

/** The `name:`/`status:` a SKILL.md frontmatter block declares, when present. */
function skillFrontmatter(skillFile: string): { name?: string; status?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(skillFile, "utf8"));
  if (!match) return {};
  try {
    const raw = YAML.parse(match[1]) as unknown;
    if (typeof raw !== "object" || raw === null) return {};
    const rec = raw as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
    return { name: str(rec.name), status: str(rec.status) };
  } catch {
    return {};
  }
}

/**
 * TE-0818: the statuses a workspace skill may hold to count as linked —
 * the terminal statuses of every loaded pack type whose `files:` glob
 * keeps workspace skills (the same rule the daemon's lifecycle sync
 * reads). Undefined when no loaded pack declares such a type: the
 * workspace skills then carry no lifecycle and link as before.
 */
function workspaceSkillTerminals(ws: LoadedWorkspace): Set<string> | undefined {
  let terminals: Set<string> | undefined;
  for (const name of workspacePackNames(ws.plansDir)) {
    const pack = loadPack(resolveWorkspacePackPath(ws.plansDir, name), name);
    for (const t of pack.types) {
      if (!isWorkspaceSkillType(pack, t.id)) continue;
      terminals ??= new Set<string>();
      for (const s of pack.terminal) terminals.add(s);
    }
  }
  return terminals;
}

/**
 * The valid workspace skills a workspace keeps beside its task files.
 * A folder name — or the name its SKILL.md declares — that a kernel
 * skill or one of the workspace's pack skills already uses is refused;
 * the message names both sources so the human can rename the workspace
 * copy. `skillsDir` overrides the kernel source (tests pass the fake
 * repo skills dir).
 *
 * TE-0818: a workspace skill whose loaded packs give it a lifecycle is
 * linked only while its status is one of the type's terminal statuses —
 * the same rule the daemon applies when the human moves the skill; an
 * absent status line reads as the type's initial state, never active.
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
  const terminals = workspaceSkillTerminals(ws);
  const out: SkillSource[] = [];
  for (const folder of workspaceSkillFolders(ws)) {
    const fm = skillFrontmatter(join(folder.dir, "SKILL.md"));
    const names = [folder.name];
    if (fm.name !== undefined && fm.name !== folder.name) names.push(fm.name);
    for (const name of names) {
      const other = taken.get(name);
      if (other !== undefined) {
        throw new Error(
          `workspace skill '${folder.name}' in ${join(ws.root, "skills")} collides with the ${other} — rename one of them`,
        );
      }
    }
    const status = fm.status?.trim().toLowerCase();
    const active = terminals === undefined ? undefined : status !== undefined && terminals.has(status);
    out.push({
      skill: folder.name,
      sourceDir: folder.dir,
      kind: "workspace",
      workspace: ws.name,
      ...(active !== undefined ? { active } : {}),
    });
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
  kind?: "kernel" | "pack" | "workspace" | "generated";
  pack?: string;
  workspace?: string;
  /** TE-0746: the row's agent dir is a per-agent home dir (--home), not a
   *  workspace project dir — drift then follows the kernel rule (a missing
   *  dir means the agent is not installed here) */
  home?: boolean;
  /** TE-0818: the workspace skill's lifecycle state is not the type's
   *  active one — a link that still points at it counts as drift */
  active?: boolean;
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
        ...(source.active !== undefined ? { active: source.active } : {}),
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

/**
 * Install one workspace's pack skills into its project-level agent dirs.
 * The workspace root always exists, so the project dirs are created even
 * when the agent has no project config yet; the pack source list empty
 * creates nothing at all. TE-0818: a workspace skill that is not active
 * gets only its own link removed — a real folder or a foreign link with
 * the same name stays and is named on stdout.
 */
export function installWorkspacePackSkills(ws: LoadedWorkspace, home: string): SkillRow[] {
  const plan = packSkillPlan(ws);
  if (!plan.sources.length) return [];
  const stampStr = backupStamp();
  for (const agentDir of plan.agentDirs) {
    mkdirSync(agentDir, { recursive: true });
    sweepBackupDirs(agentDir, home);
    installPlanSources(plan, agentDir, home, stampStr);
  }
  return surveySources(plan.agentDirs, plan.sources);
}

/** TE-0818: active sources link (a non-link occupant moves aside); an
 *  inactive workspace skill loses only the link that points at its own
 *  folder — never a real dir or a link elsewhere. */
function installPlanSources(plan: PackSkillPlan, agentDir: string, home: string, stampStr: string): void {
  const active = plan.sources.filter((s) => s.active !== false);
  const inactive = plan.sources.filter((s) => s.active === false);
  if (active.length) installSources(agentDir, active, home, stampStr);
  if (!inactive.length || !existsSync(agentDir)) return;
  for (const s of inactive) {
    const r = removeSkillLink(agentDir, s.skill, s.sourceDir);
    if (r === "removed") process.stdout.write(`removed ${join(agentDir, s.skill)} — the skill is not active\n`);
    else if (r === "occupied") process.stdout.write(`kept ${join(agentDir, s.skill)} — not a link to ${s.sourceDir}\n`);
  }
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
  const suffix = row.active === false ? " (not active)" : "";
  if (row.kind === "pack") return `${row.skill}[pack:${row.pack}]:${state}${suffix}`;
  if (row.kind === "workspace") return `${row.skill}[ws:${row.workspace}]:${state}${suffix}`;
  if (row.kind === "generated") return `${row.skill}[gen:${row.workspace ?? "?"}]:${state}${suffix}`;
  return `${row.skill}:${state}${suffix}`;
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

/**
 * TE-0825: `te skills --author <workspace>` — mint a session, ask the
 * daemon's dispatcher to start an opener-author run, print the answer and
 * the ledger's last run line. The daemon owns the spawn and the interval
 * rules; this call only asks.
 */
async function authorRunCmd(wsName: string, home: string): Promise<number> {
  const ws = resolveWorkspaceByName(wsName, { home });
  const { port } = await ensureDaemon(home);
  const base = `http://127.0.0.1:${port}`;
  const hello = await fetch(`${base}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: "te-cli", label: "opener-author", adopt: false, workspace: ws.name }),
  });
  const helloText = await hello.text();
  const token = /^token (\S+)/m.exec(helloText)?.[1];
  if (!hello.ok || !token) {
    process.stderr.write(`te skills --author: hello failed: ${helloText.split("\n")[0]}\n`);
    return 1;
  }
  try {
    const res = await fetch(`${base}/agent/opener-run`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-te-session": token },
      body: JSON.stringify({ workspace: ws.name }),
    });
    process.stdout.write(await res.text());
    if (!res.ok) return 1;
  } finally {
    await fetch(`${base}/agent/bye`, {
      method: "POST",
      headers: { "x-te-session": token },
    }).catch(() => {});
  }
  const last = loadOpenerAuthor(ws.plansDir).last_run;
  if (last) {
    process.stdout.write(
      `last run: ${last.at} — ${last.result}${last.detail ? ` (${last.detail})` : ""}\n`,
    );
  }
  return 0;
}

/**
 * TE-0825: one report line per generated skill — the last author run's
 * time and result from the workspace's opener-skill.yaml ledger.
 */
function openerAuthorLines(home: string): string[] {
  const out: string[] = [];
  for (const s of generatedOpenerSources(home)) {
    if (!s.workspace) continue;
    try {
      const ws = resolveWorkspaceByName(s.workspace, { home });
      const last = loadOpenerAuthor(ws.plansDir).last_run;
      out.push(
        `  ${s.skill} (${s.workspace}): ${
          last ? `last run ${last.at} — ${last.result}${last.detail ? ` (${last.detail})` : ""}` : "never run"
        }`,
      );
    } catch {
      /* an unresolvable workspace is reported by validate, not here */
    }
  }
  return out;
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
  // TE-0824: the human's hold switch for a generated workspace skill —
  // agents have no call that writes the hold state
  const holdIdx = args.indexOf("--hold");
  const activateIdx = args.indexOf("--activate");
  if (holdIdx !== -1 || activateIdx !== -1) {
    const idx = holdIdx !== -1 ? holdIdx : activateIdx;
    const skill = args[idx + 1];
    if (skill === undefined || skill.startsWith("--")) {
      process.stderr.write(`te skills: ${holdIdx !== -1 ? "--hold" : "--activate"} needs a generated skill name\n`);
      return 1;
    }
    const res = await setOpenerHeld(hm, skill, holdIdx !== -1);
    for (const note of res.notes) process.stdout.write(`${note}\n`);
    return res.ok ? 0 : 1;
  }
  // TE-0825: the human's manual opener-author run — the daemon owns the
  // spawn; this call only asks and prints the ledger line
  const authorIdx = args.indexOf("--author");
  if (authorIdx !== -1) {
    const wsName = args[authorIdx + 1];
    if (wsName === undefined || wsName.startsWith("--")) {
      process.stderr.write("te skills: --author needs a workspace name\n");
      return 1;
    }
    return authorRunCmd(wsName, hm);
  }
  const skillsDir = srcDir ?? srcArg ?? repoSkillsDir();
  const homeDirs = agentHomeSkillDirs(hm);
  const agentDirs = [...homeDirs, ...extra.filter((d) => !homeDirs.includes(d))];
  const stampStr = backupStamp();
  const write = install || uninstall;
  // --home: the --ws plan lands in the home agent dirs (kernel installable
  // rule); kernel te-* links stay untouched
  const wsHomeDirs = toHome ? agentDirs : undefined;
  const packPlans = packSkillPlans(args, hm, write, wsHomeDirs, skillsDir);

  if (install || uninstall) {
    if (uninstall) {
      // TE-0824: GC only — a generated folder whose workspace left the
      // registry loses its folder and links; nothing is rendered or linked
      const targets = registeredOpenerTargets(hm);
      const synced = await syncAllGeneratedOpeners({
        home: hm,
        workspaces: [],
        registeredNames: targets.registeredNames,
      });
      for (const note of synced.notes) process.stdout.write(`${note}\n`);
    }
    if (install) {
      // TE-0824: render every registered workspace's opener skill and link
      // it into the agent dirs — the daemon does the same on start and on
      // document changes; this is the explicit catch-up. A held skill
      // keeps its file but gets no link back.
      const targets = registeredOpenerTargets(hm);
      const synced = await syncAllGeneratedOpeners({
        home: hm,
        workspaces: targets.workspaces,
        registeredNames: targets.registeredNames,
      });
      for (const note of synced.notes) process.stdout.write(`${note}\n`);
      for (const agentDir of agentDirs) {
        if (!installable(agentDir)) continue;
        mkdirSync(agentDir, { recursive: true });
        for (const s of generatedOpenerSources(hm)) {
          if (s.active === false) {
            const r = removeSkillLink(agentDir, s.skill, s.sourceDir);
            if (r === "removed") process.stdout.write(`removed ${join(agentDir, s.skill)} — the skill is not active\n`);
            else if (r === "occupied") process.stdout.write(`kept ${join(agentDir, s.skill)} — not a link to ${s.sourceDir}\n`);
          } else {
            for (const note of linkOpenerInto(agentDir, s.skill, s.sourceDir)) process.stdout.write(`${note}\n`);
          }
        }
      }
    }
    if (!toHome) {
      for (const agentDir of agentDirs) {
        if (install) {
          if (!installable(agentDir)) continue;
          mkdirSync(agentDir, { recursive: true });
          sweepBackupDirs(agentDir, hm);
        }
        if (!existsSync(agentDir)) continue;
        if (uninstall) {
          // remove only links pointing inside this repo's skills dir or the
          // generated opener dir — covers skills since deleted; real dirs
          // and foreign links untouched
          removeSourceLinks(agentDir, [skillsDir, generatedSkillsRoot(hm)]);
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
          installPlanSources(plan, agentDir, hm, stampStr);
        }
      }
    }
    process.stdout.write(install ? "skills linked — agents read the repo copies from now on\n" : "TeamEngage skill links removed\n");
    return 0;
  }

  const visiblePackPlans = packPlans.filter((plan) => plan.sources.length > 0);
  const packRows = visiblePackPlans.flatMap((plan) => surveySources(plan.agentDirs, plan.sources, plan.home === true));
  // TE-0824: the generated workspace opener skills — home-dir installs, so
  // they follow the kernel drift rule (a missing agent dir is not drift)
  const genRows = surveySources(agentDirs, generatedOpenerSources(hm), true);
  const rows = [...survey(agentDirs, skillsDir), ...packRows, ...genRows];
  const projectDirs = new Set(visiblePackPlans.filter((plan) => plan.home !== true).flatMap((plan) => plan.agentDirs));
  const reportDirs = [...agentDirs, ...[...new Set(visiblePackPlans.flatMap((plan) => plan.agentDirs))].filter((d) => !agentDirs.includes(d))];
  process.stdout.write(report(rows, skillsDir, reportDirs, projectDirs));
  const authorLines = openerAuthorLines(hm);
  if (authorLines.length) process.stdout.write(`opener skill authors:\n${authorLines.join("\n")}\n`);
  // drift only counts where the agent dir exists — a missing dir means
  // that agent isn't installed here, not that a skill is out of date. A
  // project-level pack/workspace dir is different: the workspace root is
  // the agent's cwd, so an absent dir is a missing skill install. The
  // same holds for a --home plan — those rows follow the kernel rule.
  const drift = rows.filter((r) => {
    // TE-0818: a workspace skill that left the active state keeps no link;
    // only a link still pointing at it counts as drift — other states at
    // that name are the human's and --install leaves them alone.
    if (r.active === false) {
      if (r.state !== "linked") return false;
      if (r.home !== true && r.kind === "workspace") return true;
      return existsSync(r.agentDir);
    }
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
