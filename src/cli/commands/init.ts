import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import YAML from "yaml";
import {
  teHome,
  MACHINE_RUN_TEMPLATE,
  expandTilde,
  loadRegistry,
  loadWorkspaceConfig,
  prefixUseLabel,
  registeredPrefixUses,
  superglobalEntries,
  workspacePrefixUses,
} from "../../core/config/config.js";
import { ensureGitattributes } from "../../core/files/gitattributes.js";
import { isRepo, git } from "../../resources/git/git.js";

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
    await git(plansDir, ["-c", "user.email=teamengage@local", "-c", "user.name=teamengage", "commit", "-m", "te: init workspace"]);
  }
  const remote = flag("--remote");
  if (superglobal && remote) {
    const remotes = await git(plansDir, ["remote"]).then((t) => t.split("\n").map((r) => r.trim()).filter(Boolean)).catch(() => [] as string[]);
    if (!remotes.includes("origin")) await git(plansDir, ["remote", "add", "origin", remote]);
  }

  // machine.yaml on first run
  const home2 = teHome(home);
  mkdirSync(home2, { recursive: true });
  const machinePath = join(home2, "machine.yaml");
  if (!existsSync(machinePath)) writeFileSync(machinePath, `name: ${hostname()}\n${MACHINE_RUN_TEMPLATE}`);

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
