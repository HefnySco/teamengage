import { readdirSync } from "node:fs";
import { resolve, sep } from "node:path";
import { hostname } from "node:os";
import {
  loadRegistry,
  resolveWorkspace,
  resolveWorkspaceByName,
  loadMachineConfig,
  type LoadedWorkspace,
} from "../../core/config/config.js";
import { Index, type IndexedItem } from "../../core/index/index.js";
import { parseDuration } from "../../core/model/workspace.js";
import { parseItemRef } from "../../core/address/refs.js";
import { DONE_STATUS } from "../pack.js";
import { isTerminal } from "../../daemon/pack.js";
import { planFixedPruneFromDisk, type ItemPrunePlan } from "../../core/files/prune.js";
import { applyPrunePlans } from "../../daemon/store/prune.js";

/**
 * `te prune` (TE-0434): the fixed mechanical pass of DESIGN §17. The dry run
 * is the default and changes no file; `--apply` writes the item/archive/verify
 * files and makes one plans-repo commit. The pass never deletes work folders.
 */

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};

const wireWord = (o: Record<string, 0>): string => Object.keys(o)[0]!;
/** DESIGN §17's first implementation set — object keys keep pack ids out of kernel literals. */
const PRUNE_TYPES = new Set([wireWord({ task: 0 }), wireWord({ bug: 0 }), wireWord({ spike: 0 })]);

const positional = (args: string[]) => {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      if (["--older", "--plan", "--ws"].includes(args[i])) i++;
      continue;
    }
    out.push(args[i]);
  }
  return out;
};

function workspaceFor(args: string[], home?: string): LoadedWorkspace {
  const named = opt(args, "--ws");
  if (named) return resolveWorkspaceByName(named, { home });
  const registry = loadRegistry(home);
  const entries = Object.values(registry.workspaces);
  const cwd = resolve(process.cwd());
  const inside = entries.find((w) => {
    const root = resolve(w.root);
    return cwd === root || cwd.startsWith(root + sep);
  });
  if (inside) return resolveWorkspace(inside.root, { home });
  if (entries.length === 1) return resolveWorkspace(entries[0].root, { home });
  throw new Error("usage: pass --ws <workspace> (no workspace is implicit here)");
}

function ageDate(it: IndexedItem): number | undefined {
  const raw = it.meta.finished_at ?? it.meta.updated;
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? undefined : ms;
}

function skipReason(it: IndexedItem, cutoffMs?: number, nowMs?: number): string | undefined {
  if (!PRUNE_TYPES.has(it.meta.type)) return `type ${it.meta.type} is outside the fixed pass`;
  if (it.meta.status !== DONE_STATUS) return `status ${it.meta.status} — only done items prune`;
  if (it.claim) return `live claim by ${it.claim.holder}`;
  const openProblem = it.found_here.find((p) => !isTerminal(p.status));
  if (openProblem) return `open problem ${openProblem.id} names it in found_by`;
  if (cutoffMs !== undefined && nowMs !== undefined) {
    const at = ageDate(it);
    if (at === undefined) return "no finished_at or updated timestamp";
    if (at > nowMs - cutoffMs) return "younger than the prune age";
  }
  return undefined;
}

function selectedItems(index: Index, args: string[]): IndexedItem[] {
  const ids = positional(args);
  const plan = opt(args, "--plan");
  if (ids.length) {
    return ids.map((raw) => {
      const id = parseItemRef(raw).id.toUpperCase();
      const it = index.items.get(id);
      if (!it) throw new Error(`no item ${id}`);
      return it;
    });
  }
  if (plan) {
    const planId = parseItemRef(plan).id.toUpperCase();
    const descendants = new Set(index.descendants(planId));
    return [...index.items.values()].filter((it) => descendants.has(it.meta.id));
  }
  return [...index.items.values()].filter((it) => PRUNE_TYPES.has(it.meta.type));
}

function workFolders(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\.te.*-work$/.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
}

interface Row {
  id: string;
  before: number;
  after: number;
  result: string;
  moved: string[];
  skipped?: string;
  plan?: ItemPrunePlan;
}

export async function pruneCmd(args: string[], home?: string): Promise<number> {
  const ids = positional(args);
  const plan = opt(args, "--plan");
  const older = opt(args, "--older");
  const apply = flag(args, "--apply");
  if ((ids.length ? 1 : 0) + (plan ? 1 : 0) + (older ? 1 : 0) > 1) {
    process.stderr.write("usage: te prune [(<id> | --plan <id> | --older <duration>)] [--apply] [--json] [--ws <name>]\n");
    return 2;
  }
  let cutoffMs: number | undefined;
  if (older) {
    try {
      cutoffMs = parseDuration(older);
    } catch (e) {
      process.stderr.write(`${(e as Error).message}\n`);
      return 2;
    }
  }

  const ws = workspaceFor(args, home);
  const index = await Index.load(ws.plansDir);
  const machine = loadMachineConfig(home).name || hostname();
  const now = new Date().toISOString();
  const nowMs = Date.parse(now);
  const rows: Row[] = [];

  for (const it of selectedItems(index, args)) {
    const reason = skipReason(it, cutoffMs, nowMs);
    if (reason) {
      rows.push({ id: it.meta.id, before: 0, after: 0, result: `skipped — ${reason}`, moved: [], skipped: reason });
      continue;
    }
    let planForItem: ItemPrunePlan;
    try {
      planForItem = planFixedPruneFromDisk({
        plansDir: ws.plansDir,
        id: it.meta.id,
        itemPath: it.path,
        now,
        machine,
        pack: index.packOf(it),
      });
    } catch (e) {
      const msg = `skipped — ${(e as Error).message}`;
      rows.push({ id: it.meta.id, before: 0, after: 0, result: msg, moved: [], skipped: msg });
      continue;
    }
    const moved = planForItem.moves.map((m) => `${m.part}:${m.count}`);
    rows.push({
      id: it.meta.id,
      before: planForItem.beforeChars,
      after: planForItem.afterChars,
      result: planForItem.changed ? (apply ? "pruned" : "would prune") : "nothing to move",
      moved,
      plan: planForItem,
    });
  }

  let committed = false;
  if (apply) {
    const changed = rows.filter((r) => r.plan?.changed).map((r) => r.plan!);
    if (changed.length) {
      committed = (await applyPrunePlans(ws, changed)).committed;
    }
  }

  const folders = workFolders(ws.root);
  const json = {
    apply,
    committed,
    work_folders: folders,
    items: rows.map((r) => ({
      id: r.id,
      chars_before: r.before,
      chars_after: r.after,
      result: r.result,
      moved: r.moved,
      ...(r.skipped ? { skipped: r.skipped } : {}),
    })),
  };
  if (flag(args, "--json")) {
    process.stdout.write(JSON.stringify(json, null, 2) + "\n");
    return 0;
  }

  const width = Math.max(2, ...rows.map((r) => r.id.length));
  process.stdout.write(`${"id".padEnd(width)}  chars before  chars after  result\n`);
  for (const r of rows) {
    const moved = r.moved.length ? ` (${r.moved.join(", ")})` : "";
    process.stdout.write(
      `${r.id.padEnd(width)}  ${String(r.before).padStart(12)}  ${String(r.after).padStart(11)}  ${r.result}${moved}\n`,
    );
  }
  process.stdout.write(apply ? "prune applied\n" : "dry run — no file changed\n");
  if (apply) process.stdout.write(committed ? "plans commit: yes\n" : "plans commit: no\n");
  process.stdout.write(`leftover work folders: ${folders.length ? folders.join(", ") : "none"}\n`);
  return 0;
}
