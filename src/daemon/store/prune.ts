import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import type { LoadedWorkspace } from "../../core/config/config.js";
import type { ItemPrunePlan } from "../../core/files/prune.js";
import { git, isRepo } from "../../resources/git/git.js";
import { writeFileAtomic } from "./atomic.js";

/**
 * Apply one prune run (TE-0434): all item/archive/verify writes first, then
 * one pathspec-limited commit in the plans repo. The command is a human-run
 * maintenance write, so the workspace `commit: false` preference does not
 * split the run — DESIGN §17 requires one prune run, one plans commit.
 */
export async function applyPrunePlans(
  ws: LoadedWorkspace,
  plans: ItemPrunePlan[],
): Promise<{ committed: boolean; paths: string[] }> {
  const paths: string[] = [];
  for (const plan of plans) {
    await writeFileAtomic(join(ws.plansDir, plan.itemPath), plan.itemText);
    paths.push(plan.itemPath);
    await mkdir(dirname(join(ws.plansDir, plan.archivePath)), { recursive: true });
    await writeFileAtomic(join(ws.plansDir, plan.archivePath), plan.archiveText);
    paths.push(plan.archivePath);
    if (plan.verifyPath && plan.verifyText !== undefined) {
      await writeFileAtomic(join(ws.plansDir, plan.verifyPath), plan.verifyText);
      paths.push(plan.verifyPath);
    }
  }
  if (!paths.length || !(await isRepo(ws.plansDir))) return { committed: false, paths };

  // Overlay plans live in <root>/.teamengage, while git reports pathspecs
  // from the repository root. Resolve once and commit with root-relative paths.
  const repoRoot = (await git(ws.plansDir, ["rev-parse", "--show-toplevel"])).trim();
  const rel = [...new Set(paths.map((p) => relative(repoRoot, join(ws.plansDir, p))))];
  const onDisk = rel.filter((p) => existsSync(join(repoRoot, p)));
  if (!onDisk.length) return { committed: false, paths };
  await git(repoRoot, ["add", "--", ...onDisk]);
  const staged = new Set(
    (await git(repoRoot, ["diff", "--cached", "--name-only"])).split("\n").filter(Boolean),
  );
  const ours = rel.filter((p) => staged.has(p));
  if (!ours.length) return { committed: false, paths };
  const label =
    plans.length <= 3 ? plans.map((p) => p.id).join(", ") : `${plans.length} items`;
  await git(repoRoot, ["commit", "-m", `te: prune ${label}`, "--", ...ours]);
  return { committed: true, paths };
}
