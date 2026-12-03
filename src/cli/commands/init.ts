import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import YAML from "yaml";
import {
  teHome,
  MACHINE_RUN_TEMPLATE,
  loadWorkspaceConfig,
  prefixUseLabel,
  registeredPrefixUses,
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
  const root = resolve(flag("--root") ?? process.cwd());
  const plansDir = resolve(root, flag("--plans") ?? ".teamengage");
  const name = flag("--name") ?? basename(root);
  const prefix = (flag("--prefix") ?? name.slice(0, 2)).toUpperCase();
  const overlay = args.includes("--overlay");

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
      YAML.stringify({
        name,
        prefix,
        plans: relative(root, plansDir) || ".",
        sync: "manual",
        // one developer: an ok review auto-accepts after auto_accept_after
        // unless you act first; `strict` makes every accept yours
        autonomy: "solo",
        ...(overlay ? { mode: "overlay", commit: false } : {}),
        stale_after: "24h",
        projects: {},
        links: {},
        resources: overlay ? {} : { self: { kind: "git", path: "." } },
        repos: flag("--repos") ? flag("--repos")!.split(",") : [],
      }),
    );
  }

  const ignore = join(plansDir, ".gitignore");
  if (!existsSync(ignore)) writeFileSync(ignore, "*.tmp\nworktrees/\n");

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
  (reg.workspaces as Record<string, { root: string }>)[name] = { root };
  writeFileSync(regPath, YAML.stringify(reg));

  process.stdout.write(`workspace '${name}' initialized at ${plansDir} (prefix ${prefix})\n`);
  return 0;
}
