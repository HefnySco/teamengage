import { resolve } from "node:path";
import { daemonApi } from "../client.js";
import { expandTilde } from "../../core/config/config.js";
import type { WorktreeCleanReport, WorktreeRow, RemovalInspection, RemovalResult } from "../../daemon/effects/worktree-clean.js";

/**
 * `te worktrees` (TE-0889): clean scans the linked worktrees of the
 * workspace's git repositories and, with --apply, removes the safe ones —
 * clean tree, merged HEAD, finished item, no claim, no process inside, not
 * locked, older than the grace time, no ignored file outside build output.
 * remove <path> is the human's override for one kept worktree: it shows what
 * the removal loses and asks before it writes.
 */

type DaemonApi = typeof daemonApi;

const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const flag = (args: string[], n: string) => args.includes(n);
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `?ws=${encodeURIComponent(w)}` : "";
};
const VALUE_FLAGS = new Set(["--ws", "--grace"]);
const positional = (args: string[]) => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (VALUE_FLAGS.has(args[i])) i++;
    else if (args[i].startsWith("--")) continue;
    else out.push(args[i]);
  }
  return out;
};

export function formatSize(bytes?: number): string {
  if (bytes === undefined) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** One line per linked worktree: keep/remove, the size, the path and the reason. */
export function formatWorktreeRows(rows: WorktreeRow[]): string[] {
  const width = Math.max(4, ...rows.map((r) => formatSize(r.size_bytes).length));
  return rows.map((r) => {
    const size = formatSize(r.size_bytes).padStart(width);
    const mark = r.decision === "remove" ? "remove" : "keep  ";
    const state = r.removed ? " — removed" : "";
    return `${mark}  ${size}  ${r.path} — ${r.reason}${state}`;
  });
}

function printReport(report: WorktreeCleanReport): void {
  for (const line of formatWorktreeRows(report.rows)) process.stdout.write(`${line}\n`);
  for (const err of report.errors) process.stderr.write(`error: ${err}\n`);
  if (report.rows.length === 0) process.stdout.write("no linked worktrees\n");
  process.stdout.write(
    report.apply
      ? `removed ${report.removed}, kept ${report.kept}\n`
      : `dry run — nothing changed (${report.rows.filter((r) => r.decision === "remove").length} would be removed)\n`,
  );
}

function printLoss(inspection: RemovalInspection): void {
  const loss = inspection.loss;
  const lines: string[] = [];
  lines.push(`${inspection.path}`);
  lines.push(
    `repo ${inspection.repo} · branch ${inspection.branch ?? "detached"} · head ${inspection.head.slice(0, 12)}` +
      `${inspection.item ? ` · item ${inspection.item}` : ""} · size ${formatSize(inspection.size_bytes)}`,
  );
  const list = (label: string, entries: string[]) => {
    if (entries.length === 0) return;
    lines.push(`${label}:`);
    for (const e of entries.slice(0, 12)) lines.push(`  ${e}`);
    if (entries.length > 12) lines.push(`  … and ${entries.length - 12} more`);
  };
  list("changed files, not committed", loss.changed);
  list("untracked files", loss.untracked);
  list("ignored files outside build output", loss.ignored_unsafe);
  list("commits not in the base", loss.commits);
  if (
    loss.changed.length === 0 &&
    loss.untracked.length === 0 &&
    loss.ignored_unsafe.length === 0 &&
    loss.commits.length === 0
  ) {
    lines.push("nothing uncommitted — the removal loses only the checkout");
  }
  if (inspection.branch && loss.commits.length === 0) {
    lines.push("the branch is inside the base — it is deleted with git branch -d");
  } else if (inspection.branch) {
    lines.push("the branch stays — git branch -d refuses an unmerged branch");
  }
  for (const line of lines) process.stdout.write(`${line}\n`);
}

async function cleanCmd(args: string[], home: string | undefined, api: DaemonApi): Promise<number> {
  const apply = flag(args, "--apply");
  const grace = opt(args, "--grace");
  const report = (await api(
    "POST",
    `/api/worktrees/clean${wsQ(args)}`,
    { apply, ...(grace ? { grace } : {}) },
    home,
  )) as WorktreeCleanReport;
  if (flag(args, "--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }
  printReport(report);
  return 0;
}

async function removeCmd(args: string[], home: string | undefined, api: DaemonApi): Promise<number> {
  const target = positional(args)[0];
  if (!target) {
    process.stderr.write("usage: te worktrees remove <path> [--yes] [--ws <name>] [--json]\n");
    return 2;
  }
  const abs = resolve(expandTilde(target));
  const yes = flag(args, "--yes");
  const json = flag(args, "--json");

  if (!yes) {
    // first pass: what the removal loses, then the confirmation question
    const preview = (await api(
      "POST",
      `/api/worktrees/remove${wsQ(args)}`,
      { path: abs, confirm: false },
      home,
    )) as RemovalResult;
    if (json) {
      process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
      process.stderr.write("confirmation required — inspect the loss, then re-run with --yes\n");
      return 1;
    }
    printLoss(preview.inspection);
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const answer = await rl.question(`remove ${abs}? [y/N] `);
    rl.close();
    if (!/^y/i.test(answer.trim())) return 1;
  }

  const result = (await api(
    "POST",
    `/api/worktrees/remove${wsQ(args)}`,
    { path: abs, confirm: true },
    home,
  )) as RemovalResult;
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(
    `removed ${result.inspection.path}${result.branch_deleted ? " — branch deleted" : ""}\n`,
  );
  return 0;
}

export async function worktreesCmd(
  args: string[],
  home?: string,
  api: DaemonApi = daemonApi,
): Promise<number> {
  const sub = args[0];
  if (sub === "clean") return cleanCmd(args.slice(1), home, api);
  if (sub === "remove") return removeCmd(args.slice(1), home, api);
  process.stderr.write(
    "usage: te worktrees clean [--apply] [--grace 24h] [--json] [--ws <name>]\n" +
      "       te worktrees remove <path> [--yes] [--ws <name>] [--json]\n",
  );
  return 2;
}
