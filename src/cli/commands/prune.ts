import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  loadRegistry,
  resolveWorkspace,
  resolveWorkspaceByName,
  loadMachineConfig,
  teHome,
  type LoadedWorkspace,
} from "../../core/config/config.js";
import { Index, type IndexedItem } from "../../core/index/index.js";
import { parseDuration, RunConfig } from "../../core/model/workspace.js";
import { parseItemRef } from "../../core/address/refs.js";
import { DONE_STATUS } from "../pack.js";
import { isTerminal } from "../../daemon/pack.js";
import { planFixedPruneFromDisk, type ItemPrunePlan } from "../../core/files/prune.js";
import { applyPrunePlans } from "../../daemon/store/prune.js";
import { parseItemFile } from "../../core/files/markdown.js";
import {
  digestCanonicalOf,
  liveBody,
  liveRecords,
} from "../../core/files/records.js";
import { DIGEST_SECTION, DIGEST_STREAM, HARVEST_SECTION, HARVEST_STREAM } from "../../core/model/record.js";
import { daemonApi, ensureDaemon } from "../client.js";
import { agentName } from "../../core/dispatch/selector.js";
import { agentCommandPreflight } from "./advise.js";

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

interface Selection {
  ws: LoadedWorkspace;
  index: Index;
  cutoffMs?: number;
  machine: string;
  now: string;
  nowMs: number;
  items: IndexedItem[];
}

async function selectionFor(args: string[], home?: string): Promise<Selection> {
  const older = opt(args, "--older");
  let cutoffMs: number | undefined;
  if (older) cutoffMs = parseDuration(older);
  const ws = workspaceFor(args, home);
  const index = await Index.load(ws.plansDir);
  const machine = loadMachineConfig(home).name || hostname();
  const now = new Date().toISOString();
  const nowMs = Date.parse(now);
  return {
    ws,
    index,
    ...(cutoffMs !== undefined ? { cutoffMs } : {}),
    machine,
    now,
    nowMs,
    items: selectedItems(index, args),
  };
}

function rawChars(plansDir: string, it: IndexedItem): number {
  let total = readFileSync(join(plansDir, it.path), "utf8").length;
  const verify = join(plansDir, "verify", `${it.meta.id}.yaml`);
  if (existsSync(verify)) total += readFileSync(verify, "utf8").length;
  return total;
}

function digestStored(plansDir: string, it: IndexedItem, pack?: Parameters<typeof liveRecords>[3]): boolean {
  const doc = parseItemFile(readFileSync(join(plansDir, it.path), "utf8"), it.path);
  const section =
    doc.sections.find((s) => s.heading.toLowerCase() === DIGEST_SECTION.toLowerCase())?.body ?? "";
  return liveRecords(DIGEST_STREAM, section, it.meta.id, pack).some(
    (r) => digestCanonicalOf(liveBody(r)) !== undefined,
  );
}

/** True when the item carries a harvest record — the prune-flow answer the digest gate needs. */
function harvestAnswered(plansDir: string, it: IndexedItem, pack?: Parameters<typeof liveRecords>[3]): boolean {
  const doc = parseItemFile(readFileSync(join(plansDir, it.path), "utf8"), it.path);
  const section =
    doc.sections.find((s) => s.heading.toLowerCase() === HARVEST_SECTION.toLowerCase())?.body ?? "";
  return liveRecords(HARVEST_STREAM, section, it.meta.id, pack).length > 0;
}

export function prunerPreflight(cfg: RunConfig, home: string): string[] {
  if (!cfg.pruner) {
    return [
      "1. set run.pruner in ~/.teamengage/machine.yaml — the agent CLI that writes prune digests, e.g.\n\n" +
        '     run:\n       pruner: claude -p "$TE_PROMPT" --model sonnet\n\n' +
        "   the pruner's model must differ from the model that submitted an item — a same-model digest is refused\n" +
        "2. run 'te skills --install' so the pruner's agent finds the te-prune skill",
    ];
  }
  return agentCommandPreflight(cfg.pruner, "pruner", home);
}

export function prunerPrompt(base: string, token: string, ids: string[]): string {
  const list = ids.join(" ");
  return (
    `Use the te-prune skill to prune finished items. ` +
    `You are already registered — do NOT call hello; send the header "X-TE-Session: ${token}" on every call. ` +
    `The items are, in order: ${list}. ` +
    `For each item, read its brief and record, then answer the harvest question before any digest call. ` +
    `A reusable answer goes through the lesson call with the item as source. ` +
    `Then record the answer: POST /agent/harvest/<id> {"answer":"lesson:<ref>"} or {"answer":"none"} — the digest call refuses an item with no harvest record. ` +
    `Only after that, store the digest with outcome, decisions, files, traps and proof. Keep each field short. ` +
    `If one digest call fails, record the failure and continue with the next item. ` +
    `Never edit .teamengage/ files or te: lines, never run the fixed prune pass yourself, never git push. ` +
    `The TeamEngage daemon is at ${base}/agent (plain HTTP).\n` +
    `Final reply: exactly one line — "prune digests written: <n>".`
  );
}

async function startPrunerAgent(
  args: string[],
  home: string | undefined,
  cfg: RunConfig,
  ids: string[],
): Promise<{ code: number; log: string; error?: string }> {
  const command = cfg.pruner;
  if (!command || !ids.length) return { code: 0, log: "" };
  const { port } = await ensureDaemon(home);
  const base = `http://127.0.0.1:${port}`;
  const wsQ = opt(args, "--ws");
  const ws = (await daemonApi(
    "GET",
    `/api/workspace${wsQ ? `?ws=${encodeURIComponent(wsQ)}` : ""}`,
    undefined,
    home,
  )) as { name: string; root: string; machine: string };
  const name = `${agentName(command)}-prune`;
  const res = await fetch(`${base}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      agent: name,
      label: "prune",
      adopt: false,
      workspace: ws.name,
      ...(/(?:^|\s)--?model(?:=|\s+)(\S+)/.exec(command)?.[1]
        ? { model: /(?:^|\s)--?model(?:=|\s+)(\S+)/.exec(command)![1] }
        : {}),
    }),
  });
  const text = await res.text();
  const token = /^token (\S+)/m.exec(text)?.[1];
  if (!res.ok || !token) {
    return { code: 1, log: "", error: `hello failed: ${text.split("\n")[0]}` };
  }
  const bye = () =>
    fetch(`${base}/agent/bye`, { method: "POST", headers: { "x-te-session": token } }).catch(
      () => {},
    );
  const logDir = join(teHome(home), "runs", ws.name);
  mkdirSync(logDir, { recursive: true });
  const log = join(logDir, `prune-${Date.now()}.log`);
  const out = createWriteStream(log);
  const script = command.includes("TE_PROMPT") ? command : `${command} "$TE_PROMPT"`;
  console.log(`▶ prune on ${ws.machine} · ${ws.name} — ${name} (log ${log})`);
  const code = await new Promise<number>((resolveExit) => {
    const child = spawn("bash", ["-c", script], {
      cwd: ws.root,
      env: {
        ...process.env,
        TE_PROMPT: prunerPrompt(base, token, ids),
        TE_SESSION: token,
        TE_WS: ws.name,
        TE_DAEMON: base,
        TE_ITEMS: ids.join(" "),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    child.on("exit", (c) => resolveExit(c ?? 1));
    process.on("SIGINT", () => child.kill("SIGINT"));
  });
  await bye();
  return { code, log };
}

function printRows(rows: Row[], totals = false): void {
  const width = Math.max(2, ...rows.map((r) => r.id.length), totals ? 5 : 2);
  process.stdout.write(`${"id".padEnd(width)}  chars before  chars after  result\n`);
  for (const r of rows) {
    const moved = r.moved.length ? ` (${r.moved.join(", ")})` : "";
    process.stdout.write(
      `${r.id.padEnd(width)}  ${String(r.before).padStart(12)}  ${String(r.after).padStart(11)}  ${r.result}${moved}\n`,
    );
  }
  if (totals) {
    const before = rows.reduce((n, r) => n + r.before, 0);
    const after = rows.reduce((n, r) => n + r.after, 0);
    process.stdout.write(
      `${"total".padEnd(width)}  ${String(before).padStart(12)}  ${String(after).padStart(11)}  total chars before and after\n`,
    );
  }
}

async function runPrune(args: string[], home: string | undefined, selection: Selection): Promise<number> {
  const cfg = RunConfig.parse(loadMachineConfig(home).run ?? {});
  const gaps = prunerPreflight(cfg, home ?? homedir());
  if (!cfg.pruner || gaps.length) {
    process.stderr.write(
      `te prune --run: setup needed before the first run\n\n${gaps.map((g) => `  ${g}`).join("\n")}\n`,
    );
    return 1;
  }

  const rows: Row[] = [];
  const eligible: { it: IndexedItem; row: Row; hadDigest: boolean }[] = [];
  for (const it of selection.items) {
    const before = rawChars(selection.ws.plansDir, it);
    const reason = skipReason(it, selection.cutoffMs, selection.nowMs);
    if (reason) {
      rows.push({
        id: it.meta.id,
        before,
        after: before,
        result: `skipped — ${reason}`,
        moved: [],
        skipped: reason,
      });
      continue;
    }
    const row: Row = {
      id: it.meta.id,
      before,
      after: before,
      result: "waiting for digest",
      moved: [],
    };
    rows.push(row);
    eligible.push({
      it,
      row,
      hadDigest: digestStored(selection.ws.plansDir, it, selection.index.packOf(it)),
    });
  }

  const agent = await startPrunerAgent(args, home, cfg, eligible.map((x) => x.it.meta.id));
  if (agent.error) {
    process.stderr.write(`te prune --run: ${agent.error}\n`);
    return 1;
  }
  if (agent.code !== 0) {
    process.stderr.write(`te prune --run: pruner exited ${agent.code} — log ${agent.log}\n`);
  }

  for (const { it, row, hadDigest } of eligible) {
    if (!digestStored(selection.ws.plansDir, it, selection.index.packOf(it))) {
      row.result = "digest missing — full record kept";
      continue;
    }
    // an item pruned on a digest an earlier run wrote, whose agent never
    // recorded a harvest answer — surface the skipped step (TE-0486)
    const skippedHarvest =
      hadDigest && !harvestAnswered(selection.ws.plansDir, it, selection.index.packOf(it));
    try {
      const planForItem = planFixedPruneFromDisk({
        plansDir: selection.ws.plansDir,
        id: it.meta.id,
        itemPath: it.path,
        now: selection.now,
        machine: selection.machine,
        pack: selection.index.packOf(it),
      });
      row.after = planForItem.afterChars;
      row.moved = planForItem.moves.map((m) => `${m.part}:${m.count}`);
      row.result =
        (planForItem.changed ? "digested + pruned" : "digested — nothing to move") +
        (skippedHarvest ? " — prior digest, harvest skipped" : "");
      row.plan = planForItem;
    } catch (e) {
      row.result = `digest stored — prune skipped: ${(e as Error).message}`;
    }
  }

  const changed = rows.filter((r) => r.plan?.changed).map((r) => r.plan!);
  const committed = changed.length ? (await applyPrunePlans(selection.ws, changed)).committed : false;
  const folders = workFolders(selection.ws.root);
  if (flag(args, "--json")) {
    process.stdout.write(
      JSON.stringify(
        {
          run: true,
          committed,
          agent_exit: agent.code,
          work_folders: folders,
          items: rows.map((r) => ({
            id: r.id,
            chars_before: r.before,
            chars_after: r.after,
            result: r.result,
            moved: r.moved,
            ...(r.skipped ? { skipped: r.skipped } : {}),
          })),
        },
        null,
        2,
      ) + "\n",
    );
    return agent.code;
  }
  printRows(rows, true);
  process.stdout.write("prune run applied\n");
  process.stdout.write(committed ? "plans commit: yes\n" : "plans commit: no\n");
  process.stdout.write(`leftover work folders: ${folders.length ? folders.join(", ") : "none"}\n`);
  return agent.code;
}

export async function pruneCmd(args: string[], home?: string): Promise<number> {
  const ids = positional(args);
  const plan = opt(args, "--plan");
  const older = opt(args, "--older");
  const apply = flag(args, "--apply");
  const run = flag(args, "--run");
  if ((ids.length ? 1 : 0) + (plan ? 1 : 0) + (older ? 1 : 0) > 1 || (apply && run)) {
    process.stderr.write("usage: te prune [(<id> | --plan <id> | --older <duration>)] [--apply | --run] [--json] [--ws <name>]\n");
    return 2;
  }
  let selection: Selection;
  try {
    selection = await selectionFor(args, home);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  if (run) return runPrune(args, home, selection);

  const rows: Row[] = [];
  for (const it of selection.items) {
    const reason = skipReason(it, selection.cutoffMs, selection.nowMs);
    if (reason) {
      rows.push({ id: it.meta.id, before: 0, after: 0, result: `skipped — ${reason}`, moved: [], skipped: reason });
      continue;
    }
    let planForItem: ItemPrunePlan;
    try {
      planForItem = planFixedPruneFromDisk({
        plansDir: selection.ws.plansDir,
        id: it.meta.id,
        itemPath: it.path,
        now: selection.now,
        machine: selection.machine,
        pack: selection.index.packOf(it),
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
      committed = (await applyPrunePlans(selection.ws, changed)).committed;
    }
  }

  const folders = workFolders(selection.ws.root);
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

  printRows(rows);
  process.stdout.write(apply ? "prune applied\n" : "dry run — no file changed\n");
  if (apply) process.stdout.write(committed ? "plans commit: yes\n" : "plans commit: no\n");
  process.stdout.write(`leftover work folders: ${folders.length ? folders.join(", ") : "none"}\n`);
  return 0;
}
