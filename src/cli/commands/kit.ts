import { statSync } from "node:fs";
import { resolve } from "node:path";
import {
  loadRegistry,
  resolveWorkspace,
  sameWorkspaceName,
  type LoadedWorkspace,
} from "../../core/config/config.js";
import { exportContributorKit } from "../../core/kit/export.js";
import { scanLeakGate } from "../../core/kit/leak-gate.js";
import { mergeContributorKit } from "../../core/kit/update.js";
import { loadMachineConfig } from "../../core/config/config.js";
import { PlansStore } from "../../daemon/store/store.js";
import type { ContributorKitSeed } from "../../core/kit/import.js";

const KIT_USAGE =
  "usage: te kit check <dir> [--workspace <dir>]\n" +
  "       te kit export --ws <workspace> --out <dir>\n" +
  "       te kit update --ws <workspace>\n";

/**
 * `te kit` — Contributor Kit commands. They are local: no daemon start and
 * no network call. `check` scans a folder; `export` writes the public copy
 * of a registered workspace into a new folder.
 */
export async function kitCmd(args: string[], home?: string): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "check") return kitCheckCmd(rest, home);
  if (sub === "export") return kitExportCmd(rest, home);
  if (sub === "update") return kitUpdateCmd(rest, home);
  process.stderr.write(KIT_USAGE);
  return 2;
}

function kitCheckCmd(args: string[], home?: string): number {
  const usage = KIT_USAGE;
  const positional: string[] = [];
  let workspace: string | undefined;
  let workspaceFlag = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--workspace") {
      if (workspaceFlag) {
        process.stderr.write(usage);
        return 2;
      }
      workspaceFlag = true;
      workspace = args[index + 1];
      index++;
    } else if (args[index].startsWith("--")) {
      process.stderr.write(`te kit check: unknown option: ${args[index]}\n`);
      process.stderr.write(usage);
      return 2;
    } else {
      positional.push(args[index]);
    }
  }
  const dir = positional[0];
  if (!dir || positional.length !== 1 || (workspaceFlag && !workspace)) {
    process.stderr.write(usage);
    return 2;
  }
  const abs = resolve(dir);
  try {
    if (!statSync(abs).isDirectory()) throw new Error("not a folder");
  } catch {
    process.stderr.write(`te kit check: not a folder: ${dir}\n`);
    return 2;
  }
  const workspaceAbs = workspace ? resolve(workspace) : undefined;
  if (workspaceAbs) {
    try {
      if (!statSync(workspaceAbs).isDirectory()) throw new Error("not a folder");
    } catch {
      process.stderr.write(`te kit check: not a folder: ${workspace}\n`);
      return 2;
    }
  }
  try {
    const hits = scanLeakGate(abs, {
      workspaceDir: workspaceAbs,
      ...(home === undefined ? {} : { home }),
    });
    for (const hit of hits) {
      process.stdout.write(`${hit.file}:${hit.line}:${hit.rule}\n`);
    }
    if (hits.length) return 1;
    process.stdout.write(`${dir}: clean\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`te kit check: ${(error as Error).message}\n`);
    return 2;
  }
}

function workspaceForExport(name: string, home?: string): LoadedWorkspace {
  const registry = loadRegistry(home);
  const hit = Object.entries(registry.workspaces).find(([workspace]) =>
    sameWorkspaceName(workspace, name),
  );
  if (!hit) throw new Error(`workspace '${name}' is not registered on this machine`);
  return resolveWorkspace(hit[1].root, home === undefined ? {} : { home });
}

function kitExportCmd(args: string[], home?: string): number {
  const usage = KIT_USAGE;
  let workspaceName: string | undefined;
  let outDir: string | undefined;
  let workspaceFlag = false;
  let outFlag = false;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--ws" || args[index] === "--out") {
      const isWorkspace = args[index] === "--ws";
      if ((isWorkspace && workspaceFlag) || (!isWorkspace && outFlag)) {
        process.stderr.write(usage);
        return 2;
      }
      const value = args[index + 1];
      if (value === undefined || value.startsWith("--")) {
        process.stderr.write(usage);
        return 2;
      }
      if (isWorkspace) {
        workspaceFlag = true;
        workspaceName = value;
      } else {
        outFlag = true;
        outDir = value;
      }
      index++;
    } else if (args[index].startsWith("--")) {
      process.stderr.write(`te kit export: unknown option: ${args[index]}\n`);
      process.stderr.write(usage);
      return 2;
    } else {
      positional.push(args[index]);
    }
  }
  if (!workspaceName || !outDir || positional.length) {
    process.stderr.write(usage);
    return 2;
  }

  try {
    const workspace = workspaceForExport(workspaceName, home);
    const result = exportContributorKit(workspace, outDir, home === undefined ? {} : { home });
    for (const hit of result.hits) {
      process.stdout.write(`${hit.file}:${hit.line}:${hit.rule}\n`);
    }
    if (result.hits.length) {
      process.stderr.write("te kit export: leak gate hit — output is incomplete\n");
      return 1;
    }
    const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
    process.stdout.write(
      `${outDir}: exported — ${plural(result.apps.length, "app", "apps")}, ` +
        `${plural(result.skills.length, "skill", "skills")}, ` +
        `${plural(result.seedItems.length, "seed item", "seed items")}\n`,
    );
    return 0;
  } catch (error) {
    process.stderr.write(`te kit export: ${(error as Error).message}\n`);
    return 2;
  }
}

/**
 * Propose the kit seeds a merge collected as drafts — the same
 * PlansStore.createItems write the import uses, kept local to the kit
 * commands because the store lives in the daemon layer.
 */
async function proposeKitSeeds(
  root: string,
  home: string | undefined,
  seeds: ContributorKitSeed[],
): Promise<{ ids: string[] }> {
  if (!seeds.length) return { ids: [] };
  const ws = resolveWorkspace(root, home === undefined ? {} : { home });
  const machine = loadMachineConfig(home).name;
  const store = new PlansStore(ws, machine);
  await store.init();
  const actor = { kind: "human" as const, session: "human", machine };
  return store.createItems(
    seeds.map((seed) => ({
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

/**
 * `te kit update --ws <workspace>` — pull a newer Contributor Kit version
 * into an imported workspace. Local like every kit command: the source the
 * workspace remembers is cloned or copied once, never a push. New seeds
 * become drafts through the same store write the import uses.
 */
async function kitUpdateCmd(args: string[], home?: string): Promise<number> {
  const usage = KIT_USAGE;
  let workspaceName: string | undefined;
  let workspaceFlag = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--ws") {
      const value = args[index + 1];
      if (workspaceFlag || value === undefined || value.startsWith("--")) {
        process.stderr.write(usage);
        return 2;
      }
      workspaceFlag = true;
      workspaceName = value;
      index++;
    } else {
      process.stderr.write(`te kit update: unknown option: ${args[index]}\n`);
      process.stderr.write(usage);
      return 2;
    }
  }
  if (!workspaceName) {
    process.stderr.write(usage);
    return 2;
  }
  let workspace: LoadedWorkspace;
  try {
    workspace = workspaceForExport(workspaceName, home);
  } catch (error) {
    process.stderr.write(`te kit update: ${(error as Error).message}\n`);
    return 1;
  }
  let outcome;
  try {
    outcome = mergeContributorKit(workspace.root);
  } catch (error) {
    process.stderr.write(`te kit update: ${(error as Error).message}\n`);
    return 1;
  }
  if (outcome.state === "up_to_date") {
    process.stdout.write(`up to date — kit_version ${outcome.recorded_version}\n`);
    return 0;
  }
  if (outcome.state === "older") {
    process.stderr.write(
      `te kit update: the source carries kit_version ${outcome.source_version}, the workspace already has ${outcome.recorded_version} — nothing changed\n`,
    );
    return 1;
  }

  const created = outcome.new_seeds.length
    ? await proposeKitSeeds(workspace.root, home, outcome.new_seeds)
    : { ids: [] };

  process.stdout.write(
    `updated workspace '${workspace.name}' to kit_version ${outcome.source_version} (was ${outcome.recorded_version})\n`,
  );
  if (outcome.added_apps.length) process.stdout.write(`new App cards: ${outcome.added_apps.join(", ")}\n`);
  if (outcome.updated_apps.length) process.stdout.write(`updated App cards: ${outcome.updated_apps.join(", ")}\n`);
  if (outcome.updated_skills.length) process.stdout.write(`updated skills: ${outcome.updated_skills.join(", ")}\n`);
  if (outcome.updated_lessons.length) process.stdout.write(`updated lessons: ${outcome.updated_lessons.join(", ")}\n`);
  if (created.ids.length) process.stdout.write(`proposed ${created.ids.length} new seed drafts: ${created.ids.join(", ")}\n`);
  return 0;
}
