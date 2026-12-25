import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { homedir, hostname } from "node:os";
import YAML from "yaml";
import {
  teHome,
  MACHINE_RUN_TEMPLATE,
  expandTilde,
  loadMachineConfig,
  loadRegistry,
  loadWorkspaceConfig,
  prefixUseLabel,
  registeredPrefixUses,
  resolveWorkspace,
  resolveWorkspaceByName,
  sameWorkspaceName,
  superglobalEntries,
  workspacePrefixUses,
} from "../../core/config/config.js";
import { ensureGitattributes } from "../../core/files/gitattributes.js";
import { isRepo, git } from "../../resources/git/git.js";
import {
  activateKitSkills,
  kitWorkspaceName,
  loadContributorKit,
  type ContributorKitData,
} from "../../core/kit/import.js";
import { PlansStore } from "../../daemon/store/store.js";
import { installWorkspacePackSkills } from "./skills.js";

function initFlag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function missingFlagValue(args: string[], name: string): boolean {
  const value = initFlag(args, name);
  return args.includes(name) && (value === undefined || value.startsWith("--"));
}

function copyKitContents(source: string, root: string): void {
  mkdirSync(root, { recursive: true });
  for (const entry of readdirSync(source)) {
    cpSync(join(source, entry), join(root, entry), {
      recursive: true,
      dereference: false,
      verbatimSymlinks: true,
    });
  }
}

function writeKitWorkspaceConfig(plansDir: string, kit: ContributorKitData): void {
  const file = join(plansDir, "workspace.yaml");
  const raw = (YAML.parse(readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>;
  const currentIgnore = Array.isArray(raw.ignore)
    ? raw.ignore.filter((entry): entry is string => typeof entry === "string")
    : [];
  raw.packs = ["teamengage", "apps"];
  raw.domains = kit.domains;
  raw.ignore = [...new Set([...currentIgnore, "AGENTS.md", "README.md", "seeds/**", "lessons/**"])];
  raw.kit = {
    source: kit.source,
    kit_version: kit.manifest.kit_version,
    format_version: kit.manifest.format_version,
    title: kit.manifest.title,
  };
  writeFileSync(file, YAML.stringify(raw));
}

/** Public lesson files become the workspace's live domain lesson files. */
function installKitLessons(plansDir: string, kit: ContributorKitData): void {
  for (const lesson of kit.manifest.lessons) {
    const target = join(plansDir, lesson);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(kit.dir, lesson), target);
  }
}

async function proposeKitSeeds(
  root: string,
  home: string | undefined,
  kit: ContributorKitData,
): Promise<{ ids: string[] }> {
  if (!kit.seeds.length) return { ids: [] };
  const workspace = resolveWorkspace(root, { home });
  const machine = loadMachineConfig(home).name;
  const store = new PlansStore(workspace, machine);
  await store.init();
  const actor = { kind: "human" as const, session: "human", machine };
  return store.createItems(
    kit.seeds.map((seed) => ({
      type: "task",
      title: seed.title,
      summary: seed.summary,
      acceptance: seed.acceptance,
      touches: seed.touches,
      // format_version 1 exports only good-first items as seeds; the seed
      // file itself carries no domain field
      domains: ["good-first"],
    })),
    actor,
  );
}

function forgetWorkspaceRegistration(name: string, home?: string): void {
  const registryPath = join(teHome(home), "workspaces.yaml");
  if (!existsSync(registryPath)) return;
  const registry = (YAML.parse(readFileSync(registryPath, "utf8")) ?? {}) as {
    workspaces?: Record<string, unknown>;
  };
  if (!registry.workspaces) return;
  for (const key of Object.keys(registry.workspaces)) {
    if (sameWorkspaceName(key, name)) delete registry.workspaces[key];
  }
  writeFileSync(registryPath, YAML.stringify(registry));
}

function restoreEmptyRoot(root: string, preexisted: boolean): void {
  rmSync(root, { recursive: true, force: true });
  if (preexisted) mkdirSync(root, { recursive: true });
}

/**
 * `te init --from <git-url|dir>` — materialize a Contributor Kit, validate
 * it before the target root exists, then build an overlay workspace over the
 * copied kit. Seed proposal uses the same PlansStore.createItems write that
 * the daemon's propose route uses, so a running daemon need not reload the
 * just-registered workspace before the files exist.
 */
async function initFromCmd(args: string[], home?: string): Promise<number> {
  const sourceArgument = initFlag(args, "--from");
  if (!sourceArgument || sourceArgument.startsWith("--")) {
    process.stderr.write(
      "usage: te init --from <git-url|dir> [--name <workspace>] [--root <dir>] [--prefix <P>] [--repos <a,b>]\n",
    );
    return 2;
  }
  for (const name of ["--name", "--root", "--prefix", "--repos"]) {
    if (missingFlagValue(args, name)) {
      process.stderr.write(`te init --from: ${name} needs a value\n`);
      return 2;
    }
  }
  if (args.some((arg) => arg.toLowerCase() === "--superglobal")) {
    process.stderr.write("te init --from: --superglobal cannot import a Contributor Kit\n");
    return 2;
  }
  for (const incompatible of ["--plans", "--remote"]) {
    if (args.includes(incompatible)) {
      process.stderr.write(`te init --from: ${incompatible} is not valid for a kit import\n`);
      return 2;
    }
  }

  let kit: ContributorKitData;
  try {
    kit = loadContributorKit(expandTilde(sourceArgument, home));
  } catch (error) {
    process.stderr.write(`te init --from: ${(error as Error).message}\n`);
    return 1;
  }

  try {
    let name: string;
    try {
      name = kitWorkspaceName(initFlag(args, "--name") ?? kit.manifest.title);
    } catch (error) {
      process.stderr.write(`te init --from: ${(error as Error).message}\n`);
      return 2;
    }
    const root = resolve(expandTilde(initFlag(args, "--root") ?? join(process.cwd(), name), home));
    const duplicate = Object.keys(loadRegistry(home).workspaces).find((existing) =>
      sameWorkspaceName(existing, name),
    );
    if (duplicate) {
      process.stderr.write(
        `te init --from: workspace '${duplicate}' is already registered — choose another --name\n`,
      );
      return 1;
    }
    const rootPreexisted = existsSync(root);
    if (rootPreexisted) {
      if (!statSync(root).isDirectory() || readdirSync(root).length > 0) {
        process.stderr.write(`te init --from: target folder ${root} is not empty\n`);
        return 2;
      }
    }

    let copied = false;
    let registered = false;
    let reported = false;
    try {
      copied = true;
      copyKitContents(kit.dir, root);
      const initArgs = ["--root", root, "--overlay", "--name", name];
      const prefix = initFlag(args, "--prefix");
      if (prefix !== undefined) initArgs.push("--prefix", prefix);
      const repos = initFlag(args, "--repos");
      if (repos !== undefined) initArgs.push("--repos", repos);
      const code = await initCmd(initArgs, home);
      if (code !== 0) {
        reported = true;
        throw new Error("workspace initialization failed");
      }
      registered = true;

      const plansDir = join(root, ".teamengage");
      writeKitWorkspaceConfig(plansDir, kit);
      installKitLessons(plansDir, kit);
      // the first opener render ran before the apps pack and App cards were
      // named in workspace.yaml; render it again from the kit configuration
      const { syncGeneratedOpener } = await import("../../core/skills/generated.js");
      await syncGeneratedOpener({ home, name, root, plansDir });

      const created = await proposeKitSeeds(root, home, kit);
      activateKitSkills(root, kit);
      const rows = installWorkspacePackSkills(
        resolveWorkspaceByName(name, { home }),
        home ?? homedir(),
      );
      const skills = [
        ...new Set(
          rows
            .filter((row) => row.kind === "workspace" && row.state === "linked")
            .map((row) => row.skill),
        ),
      ];

      process.stdout.write(
        `imported Contributor Kit '${kit.manifest.title}' as workspace '${name}'\n`,
      );
      if (created.ids.length) {
        process.stdout.write(
          `proposed ${created.ids.length} seed task${created.ids.length === 1 ? "" : "s"} as drafts: ${created.ids.join(", ")}\n`,
        );
      } else {
        process.stdout.write("the kit has no seed tasks\n");
      }
      if (skills.length) process.stdout.write(`kit skills installed: ${skills.join(", ")}\n`);
      process.stdout.write(`next steps:\n  te ui\n  te run --ws ${name}\n`);
      return 0;
    } catch (error) {
      if (registered) forgetWorkspaceRegistration(name, home);
      if (copied) restoreEmptyRoot(root, rootPreexisted);
      if (!reported) process.stderr.write(`te init --from: ${(error as Error).message}\n`);
      return 1;
    }
  } finally {
    kit.cleanup();
  }
}

/**
 * `te init [--plans <path>] [--name <n>] [--prefix <P>] [--overlay]` — create
 * a workspace: plans dir + workspace.yaml + git init + .gitignore, register it
 * in `~/.teamengage/workspaces.yaml`, create `machine.yaml` when missing.
 *
 * `--overlay` tracks an existing Markdown task folder in place (the root):
 * `mode: overlay`, `commit: false`, and no `git init` — the folder's own repo
 * carries the plans dir and the human commits it.
 */
export async function initCmd(args: string[], home?: string): Promise<number> {
  if (args.includes("--from")) return initFromCmd(args, home);
  const flag = (n: string) => {
    const i = args.indexOf(n);
    return i === -1 ? undefined : args[i + 1];
  };
  // TE-0669: names are lowercase — `--superGlobal` is `--superglobal`.
  const superglobal = args.some((a) => a.toLowerCase() === "--superglobal");
  const root = resolve(
    expandTilde(
      flag("--root") ?? (superglobal ? join(teHome(home), "superglobal") : process.cwd()),
      home,
    ),
  );
  const plansDir = superglobal ? root : resolve(root, flag("--plans") ?? ".teamengage");
  const name = superglobal ? "superglobal" : (flag("--name") ?? basename(root));
  const prefix = superglobal ? "SGL" : (flag("--prefix") ?? name.slice(0, 2)).toUpperCase();
  const overlay = !superglobal && args.includes("--overlay");

  // one superglobal workspace only — a second `superglobal: true` is refused
  // here the same way the daemon refuses it at load.
  const registryNow = loadRegistry(home);
  if (superglobal) {
    if (superglobalEntries(registryNow).length > 0) {
      process.stderr.write("te init: a superglobal workspace is already registered\n");
      return 1;
    }
    const taken = registryNow.workspaces[name];
    if (taken && taken.superglobal !== true) {
      process.stderr.write(`te init: workspace '${name}' is already registered\n`);
      return 1;
    }
  }
  const projectMachineMerge = !superglobal && superglobalEntries(registryNow).length > 0;

  const wsYaml = join(plansDir, "workspace.yaml");
  const candidateUses = existsSync(wsYaml)
    ? workspacePrefixUses(name, loadWorkspaceConfig(plansDir), root)
    : [{ prefix, workspace: name, project: null, root }];
  const registeredUses = registeredPrefixUses(home).filter(
    (use) => use.workspace !== name && use.root !== root,
  );
  for (const candidate of candidateUses) {
    const collision = registeredUses.find((use) => use.prefix === candidate.prefix);
    if (collision) {
      process.stderr.write(
        `te init: prefix '${candidate.prefix}' is already used by ${prefixUseLabel(collision)} — choose another prefix\n`,
      );
      return 1;
    }
  }

  mkdirSync(join(plansDir, "items"), { recursive: true });
  mkdirSync(join(plansDir, "claims"), { recursive: true });
  mkdirSync(join(plansDir, "decisions"), { recursive: true });
  mkdirSync(join(plansDir, "events"), { recursive: true });

  if (!existsSync(wsYaml)) {
    writeFileSync(
      wsYaml,
      YAML.stringify(
        superglobal
          ? {
              name,
              prefix,
              // the root is the plans dir and the git repo — workspace.yaml,
              // machines/ and the plans streams sync together at the root
              plans: ".",
              sync: "manual",
              mode: "standard",
              packs: ["ops"],
              stale_after: "24h",
              projects: {},
              links: {},
              resources: {},
            }
          : {
              name,
              prefix,
              plans: relative(root, plansDir) || ".",
              sync: "manual",
              // one developer: an ok review auto-accepts after auto_accept_after
              // unless you act first; `strict` makes every accept yours
              autonomy: "solo",
              ...(overlay ? { mode: "overlay", commit: false } : {}),
              // TE-0669: a project born beside the superglobal workspace merges
              // machine facts from it instead of minting full machine files.
              ...(projectMachineMerge ? { machine_merge: true } : {}),
              stale_after: "24h",
              projects: {},
              links: {},
              resources: overlay ? {} : { self: { kind: "git", path: "." } },
              repos: flag("--repos") ? flag("--repos")!.split(",") : [],
            },
      ),
    );
  }

  const ignore = join(plansDir, ".gitignore");
  if (!existsSync(ignore)) {
    writeFileSync(ignore, `*.tmp\nworktrees/\n${superglobal ? "*.local\n" : ""}`);
  } else if (superglobal) {
    // machine .local overrides are per-computer — they must never sync
    const lines = readFileSync(ignore, "utf8").split("\n");
    if (!lines.some((l) => l.trim() === "*.local")) {
      writeFileSync(ignore, `${lines.join("\n").replace(/\n*$/, "\n")}*.local\n`);
    }
  }

  const freshRepo = !overlay && !(await isRepo(plansDir));
  if (freshRepo) {
    execFileSync("git", ["init", "-b", "main"], { cwd: plansDir, windowsHide: true });
  }

  // SC-11: merge=union on the synced streams lives in .gitattributes at the
  // plans git repo root — the task folder in overlay layout, the plans dir
  // itself in standard layout. A bare overlay folder has no repo yet: the
  // task folder root is the root it will get.
  const repoRoot = await git(plansDir, ["rev-parse", "--show-toplevel"])
    .then((t) => t.trim())
    .catch(() => (overlay ? root : plansDir));
  ensureGitattributes(repoRoot);

  if (freshRepo) {
    await git(plansDir, ["add", "-A"]);
    await git(plansDir, [
      "-c",
      "user.email=teamengage@local",
      "-c",
      "user.name=teamengage",
      "commit",
      "-m",
      "te: init workspace",
    ]);
  }
  const remote = flag("--remote");
  if (superglobal && remote) {
    const remotes = await git(plansDir, ["remote"])
      .then((t) =>
        t
          .split("\n")
          .map((r) => r.trim())
          .filter(Boolean),
      )
      .catch(() => [] as string[]);
    if (!remotes.includes("origin")) await git(plansDir, ["remote", "add", "origin", remote]);
  }

  // machine.yaml on first run
  const home2 = teHome(home);
  mkdirSync(home2, { recursive: true });
  const machinePath = join(home2, "machine.yaml");
  if (!existsSync(machinePath))
    writeFileSync(machinePath, `name: ${hostname()}\n${MACHINE_RUN_TEMPLATE}`);

  // register in workspaces.yaml
  const regPath = join(home2, "workspaces.yaml");
  const reg = existsSync(regPath)
    ? (YAML.parse(readFileSync(regPath, "utf8")) ?? {})
    : { workspaces: {} };
  reg.workspaces ??= {};
  (reg.workspaces as Record<string, { root: string; superglobal?: boolean }>)[name] = superglobal
    ? { root, superglobal: true }
    : { root };
  writeFileSync(regPath, YAML.stringify(reg));

  // TE-0824: the workspace's opener skill — a real SKILL.md under
  // ~/.teamengage/generated/skills/ that lists its live Apps. A failure
  // here never fails the init; the daemon's start sync is the backstop.
  try {
    const { syncGeneratedOpener } = await import("../../core/skills/generated.js");
    const opener = await syncGeneratedOpener({ home, name, root, plansDir });
    for (const note of opener.notes) process.stdout.write(`${note}\n`);
  } catch (e) {
    process.stderr.write(`te init: generated opener skill skipped: ${(e as Error).message}\n`);
  }

  process.stdout.write(
    `workspace '${name}' initialized at ${plansDir} (prefix ${prefix})${superglobal ? " — superglobal" : ""}\n`,
  );
  return 0;
}
