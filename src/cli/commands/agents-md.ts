import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expandTilde, loadRegistry } from "../../core/config/config.js";
import { readDaemonInfo } from "../../daemon/server/server.js";
import {
  agentsMdGlobalText,
  agentsMdStatus,
  agentsMdText,
  type AgentsMdStatus,
} from "../../core/files/template.js";

/**
 * `te agents-md --global` and `te agents-md --check` (TE-0354): the global
 * pointer for an IDE's rule files, and the check that finds stale or full
 * copies of the protocol text in the rule files the tool knows. Both are
 * read-only — `--check` reports and never writes.
 */

/** Registered workspace roots the IDE rule files point at (`--ws` narrows it). */
function taskRoots(home: string | undefined, ws?: string): string[] {
  const reg = loadRegistry(home);
  return Object.entries(reg.workspaces)
    .filter(([name]) => !ws || name === ws)
    .map(([, w]) => expandTilde(w.root, home));
}

/**
 * The rule files the tool knows: each task folder's AGENTS.md and CLAUDE.md,
 * then the IDEs' global rule files.
 */
export function agentsMdRuleFiles(osHome: string, roots: string[]): string[] {
  const files: string[] = [];
  for (const root of roots) {
    files.push(join(root, "AGENTS.md"), join(root, "CLAUDE.md"));
  }
  files.push(
    join(osHome, ".claude", "CLAUDE.md"),
    join(osHome, ".codeium", "windsurf", "memories", "global_rules.md"),
  );
  // Devin keeps its rules in ~/.config/devin — config.json plus any *.md
  const devin = join(osHome, ".config", "devin");
  if (existsSync(devin)) {
    for (const name of readdirSync(devin)) {
      const p = join(devin, name);
      if (name === "config.json" || name.endsWith(".md")) files.push(p);
    }
  }
  return files;
}

export interface AgentsMdFinding {
  path: string;
  status: Exclude<AgentsMdStatus, "none" | "current">;
  /** the fix that puts the current text back — a command, or where to edit */
  fix: string;
}

/**
 * How the human puts the current text back — a task-folder AGENTS.md is
 * generated, so it regenerates whole; any other file can hold lines that
 * are not the protocol (an imports list, other rules), so the fix names
 * the block to replace and keeps the rest.
 */
function agentsMdFix(path: string, roots: string[]): string {
  const root = roots.find((r) => dirname(path) === r);
  if (root && basename(path) === "AGENTS.md") {
    return `te agents-md > ${path}`;
  }
  if (root && basename(path) === "CLAUDE.md") {
    return `edit ${path} — replace the protocol block with the one line '@AGENTS.md', keep the file's other lines`;
  }
  return `edit ${path} — replace the protocol block with the 'te agents-md --global' pointer, keep the file's other lines`;
}

/** Every known rule file whose content is a stale or a full protocol copy. */
export function checkAgentsMdFiles(
  osHome: string,
  roots: string[],
  expected?: string,
): AgentsMdFinding[] {
  const out: AgentsMdFinding[] = [];
  for (const p of agentsMdRuleFiles(osHome, roots)) {
    if (!existsSync(p)) continue;
    const status = agentsMdStatus(readFileSync(p, "utf8"), expected);
    if (status === "none" || status === "current") continue;
    out.push({ path: p, status, fix: agentsMdFix(p, roots) });
  }
  return out;
}

/** The text `te agents-md` prints on this machine — null while no daemon has ever run. */
function expectedAgentsMdText(home?: string): string | undefined {
  const info = readDaemonInfo(home);
  return info ? agentsMdText(`http://127.0.0.1:${info.port}`) : undefined;
}

function wsFlag(args: string[]): string | undefined {
  const i = args.indexOf("--ws");
  return i >= 0 ? args[i + 1] : undefined;
}

/** `te agents-md --global [--ws <name>]` — one pointer block per registered task folder. */
export function agentsMdGlobalCmd(args: string[], home?: string): number {
  const roots = taskRoots(home, wsFlag(args));
  if (!roots.length) {
    process.stderr.write("no workspace registered — te init first\n");
    return 2;
  }
  process.stdout.write(roots.map((r) => agentsMdGlobalText(r)).join("\n"));
  return 0;
}

/** `te agents-md --check [--ws <name>]` — report stale and full copies; change nothing. */
export function agentsMdCheckCmd(args: string[], home?: string): number {
  const osHome = home ?? homedir();
  const findings = checkAgentsMdFiles(
    osHome,
    taskRoots(home, wsFlag(args)),
    expectedAgentsMdText(home),
  );
  if (!findings.length) {
    process.stdout.write("no stale protocol copies\n");
    return 0;
  }
  for (const f of findings) {
    const what =
      f.status === "full-copy"
        ? "holds a full copy of the protocol text"
        : "holds a stale copy of the protocol text";
    process.stdout.write(`${f.path}: ${what} — replace with: ${f.fix}\n`);
  }
  return 1;
}
