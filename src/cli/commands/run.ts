import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { daemonApi, ensureDaemon, ensureDaemonDeps } from "../client.js";
import { printUsage } from "../usage.js";
import {
  expandTilde,
  loadMachineConfig,
  loadRegistry,
  niceCommandAvailable,
  projectEntries,
  resolveWorkspace,
  resourceRoots,
  teHome,
  type LoadedWorkspace,
} from "../../core/config/config.js";
import { RunConfig, parseDuration, runCoderCommands, runReviewerCommands, type WorkspaceRegistryEntry } from "../../core/model/workspace.js";
import type { Actor } from "../../core/model/actor.js";
import { PACK, type Tier } from "../../core/model/item.js";
import { modelFamily } from "../../core/model/model-family.js";
import { Index, type IndexedItem } from "../../core/index/index.js";
import { parseTouches, touchesOverlap, type Touch } from "../../core/index/overlap.js";
import { targetsOverlap } from "../../core/claims/claims.js";
import { KERNEL_PHASES, phaseOf, typeSpec } from "../../core/pack/index.js";
import { SYSTEM_CLOCK } from "../../core/clock/clock.js";
import {
  actorOfCommand,
  agentName,
  batchMembershipsFromBatches,
  commandModel,
  parseDispatchFilter,
  pickNext,
  listDispatchCandidates,
  promptFor,
  REVIEW_MODE,
  type AdmissionContext,
  type DispatchFilter,
  type Mode,
  type Pick,
  type RunItem,
  type RunState,
} from "../../core/dispatch/selector.js";
import { DRAFT_STATUS, READY_STATUS, PROGRESS_STATUS, REVIEW_STATUS, AWAIT_STATUS } from "../pack.js";
import { globToRegExp, resolveSourceSync, SIMPLE_SUFFIX, TRANSCRIPT_SUFFIX } from "../../core/files/source.js";
import { agentCommandPreflight } from "./advise.js";
import { scopeRules } from "./devin-scope.js";
import { BatchBook } from "../../daemon/batch/batches.js";

export {
  agentName,
  parseDispatchFilter,
  pickNext,
  promptFor,
  type DispatchFilter,
  type Mode,
  type Pick,
  type RunItem,
  type RunState,
};

/**
 * `te run` — the foreman. Starts this machine's configured agent CLIs on
 * ready tasks, sends each submission to the reviewer, sends an `issues`
 * review back to a coder for a fix, and stops when only the human can move
 * things forward (questions, accepts, drafts). The agents still do every
 * state change themselves (hello → claim → submit / review) over the
 * daemon's plain-HTTP interface, so claims, target locks and evidence work
 * exactly as when the human starts a session by hand.
 *
 * `te wait` — block until something new needs the human.
 */

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `ws=${encodeURIComponent(w)}` : "";
};

const RUN_HELP = `te run — start agents on ready tasks until only you can move things forward

Configure the agents for this machine in ~/.teamengage/machine.yaml:

  run:
    coder:      # one command, or ordered entries — first is the default
      - command: claude -p "$TE_PROMPT" --model claude-opus-5-6 --permission-mode acceptEdits
        tier: heavy
      - command: devin -p --model swe-2-1-high --permission-mode accept-edits --
        tier: heavy
      - command: devin -p --model swe-2-flash-medium --permission-mode accept-edits --
        tier: standard
    reviewer:   # one command, or an ordered list — first is the default
      - claude -p "$TE_PROMPT" --model claude-sonnet-5-6 --permission-mode acceptEdits --allowedTools Bash Read Edit Write Glob Grep
      - devin -p --model swe-2-1-high --permission-mode accept-edits --
    concurrency: 1      # agents at once
    fix_rounds: 1       # issues review → coder fixes, this many times
    nice: 10            # CPU priority for agents — 0 = normal priority

Each command gets the prompt as its last argument (or wherever it says
"$TE_PROMPT"; $TE_ITEM and $TE_MODE are set too), runs in the task folder,
and logs to ~/.teamengage/runs/<workspace>/. Reviewer entries in the
workspace's dispatch.agents take priority over run.reviewer, here and in
dispatch.

options:
  --max <n>         start at most n new tasks
  --filter <expr>   restrict items (e.g. "SE-01xx:inreview, Plan PL-1032:ready, -SE-0105")
  --watch           keep going when idle (pick up tasks as you approve them)
  --dry-run         check readiness and print what would start; starts no agent,
                    spends no model credit, changes no configuration and does
                    not start the daemon
  --ws <name>       pick a workspace
`;

interface Workspace {
  name: string;
  root: string;
  machine: string;
  autonomy: string;
  max_attempts?: number;
  takeover_grace_after?: string;
  review_models?: { deep?: string; quick?: string; deep_from_tier: Tier };
}

/** One reviewer command in the effective ordered pool. */
interface ReviewerCommand {
  command: string;
  tier?: Tier;
  source: "dispatch" | "run";
}

/** TE-0208: a `te run` command inside dispatch.agents is the legacy loop, not an agent. */
const LEGACY_TE_RUN_RE = /(?:^|\s|\/)(?:te|teamengage)\s+run(?:\s|$)/;

function machineReviewerEntries(cfg: RunConfig): ReviewerCommand[] {
  return runReviewerCommands(cfg).map((command) => ({ command, source: "run" as const }));
}

/**
 * TE-0878: workspace reviewer entries replace the machine.yaml reviewer list,
 * the same priority the daemon dispatcher applies. An unreadable workspace
 * configuration answers no entries here; runSetupCheck reports that problem.
 */
function workspaceReviewerEntries(ws: Workspace, home?: string): ReviewerCommand[] {
  try {
    return (resolveWorkspace(ws.root, { home }).config.dispatch?.agents ?? [])
      .filter((agent) => agent.role === "reviewer" && !LEGACY_TE_RUN_RE.test(agent.command.trim()))
      .map((agent) => ({
        command: agent.command,
        source: "dispatch" as const,
        ...(agent.tier ? { tier: agent.tier } : {}),
      }));
  } catch {
    return [];
  }
}

/** The ordered reviewer pool te run uses: workspace entries first, machine entries only as the fallback. */
function effectiveReviewerEntries(cfg: RunConfig, ws: Workspace, home?: string): ReviewerCommand[] {
  const workspaceEntries = workspaceReviewerEntries(ws, home);
  return workspaceEntries.length ? workspaceEntries : machineReviewerEntries(cfg);
}

/** pickNext still reads cfg.reviewer as the review switch; keep it in step with the effective pool. */
function runConfigWithReviewers(cfg: RunConfig, reviewers: ReviewerCommand[]): RunConfig {
  const commands = reviewers.map((entry) => entry.command);
  return { ...cfg, reviewer: commands[0], reviewer_backups: commands.slice(1) };
}

interface BoardSnapshot {
  items: RunItem[];
  ready: string[];
  live: Set<string>;
}

async function board(
  args: string[],
  home?: string,
): Promise<BoardSnapshot> {
  const q = wsQ(args);
  const items = (await daemonApi("GET", `/api/items${q ? `?${q}` : ""}`, undefined, home)) as Array<
    RunItem & { findings?: unknown }
  >;
  // the API carries the findings array; RunItem wants its count (admission)
  for (const i of items) if (Array.isArray(i.findings)) i.findings = i.findings.length;
  const next = (await daemonApi("GET", `/api/next?limit=500${q ? `&${q}` : ""}`, undefined, home)) as Array<{
    meta: { id: string };
  }>;
  // live session ids feed admit()'s isLive — a claim whose holder session is
  // still up is never resumed or taken over
  const sessions = (await daemonApi("GET", `/api/sessions${q ? `?${q}` : ""}`, undefined, home)) as Array<{
    id: string;
  }>;
  return { items, ready: next.map((n) => n.meta.id), live: new Set(sessions.map((s) => s.id)) };
}

interface LocalWorkspace {
  ws: Workspace;
  loaded?: LoadedWorkspace;
}

/**
 * Select a registered workspace without starting the daemon. The check uses
 * this path only when no daemon already answers; a running daemon remains the
 * authoritative board because it knows live sessions and freshly scanned state.
 */
function selectLocalWorkspace(args: string[], home?: string): LocalWorkspace {
  const registry = loadRegistry(home);
  const entries = projectEntries(registry);
  const wanted = opt(args, "--ws");
  let hit: [string, WorkspaceRegistryEntry] | undefined;
  if (wanted) {
    hit =
      entries.find(([name]) => name === wanted) ??
      entries.find(([name]) => name.toLowerCase() === wanted.toLowerCase());
  } else if (entries.length === 1) {
    hit = entries[0];
  }
  if (!hit) {
    if (!entries.length) throw new Error("no workspace registered on this machine — run te init first");
    const names = entries.map(([name]) => name).sort().join(", ");
    if (wanted) throw new Error(`workspace '${wanted}' is not registered on this machine — registered: ${names}`);
    throw new Error(`${entries.length} workspaces registered (${names}) — add --ws <name> to pick one`);
  }
  const machine = loadMachineConfig(home).name;
  const root = resolve(expandTilde(hit[1].root, home));
  try {
    const loaded = resolveWorkspace(hit[1].root, { home });
    const cfg = loaded.config;
    return {
      loaded,
      ws: {
        name: cfg.name,
        root: loaded.root,
        machine,
        autonomy: cfg.autonomy,
        max_attempts: cfg.max_attempts,
        takeover_grace_after: cfg.takeover_grace_after,
        review_models: cfg.review_models,
      },
    };
  } catch {
    // runSetupCheck reports the broken root/configuration as a setup problem.
    return { ws: { name: hit[0], root, machine, autonomy: "strict" } };
  }
}

function localTouches(ws: LoadedWorkspace, it: IndexedItem): Touch[] {
  let text = "";
  if (ws.config.mode === "overlay") {
    text = it.meta.source ? (resolveSourceSync(ws.root, it.meta.id, it.meta.source)?.text ?? "") : "";
  } else {
    try {
      text = readFileSync(join(ws.plansDir, it.path), "utf8");
    } catch {
      text = "";
    }
  }
  return parseTouches(text);
}

/** TE-0344 touch_overlap hold, recomputed from the committed files only. */
function localTouchHeldIds(idx: Index, ws: LoadedWorkspace): Map<string, { id: string; paths: string[] }> {
  const held = new Map<string, { id: string; paths: string[] }>();
  if (ws.config.touch_overlap === "warn") return held;
  const holders: { id: string; touches: Touch[] }[] = [];
  for (const claim of idx.claims.values()) {
    const it = idx.items.get(claim.item);
    if (!it || phaseOf(idx.packOf(it) ?? PACK, it.meta.status) !== KERNEL_PHASES[2]) continue;
    const touches = localTouches(ws, it);
    if (touches.length) holders.push({ id: claim.item, touches });
  }
  if (!holders.length) return held;
  for (const it of idx.readyItems()) {
    const spec = typeSpec(idx.packOf(it) ?? PACK, it.meta.type);
    if (spec?.container === true || spec?.source === true) continue;
    const mine = localTouches(ws, it);
    if (!mine.length) continue;
    for (const holder of holders) {
      const paths = touchesOverlap(mine, holder.touches);
      if (paths.length) {
        held.set(it.meta.id, { id: holder.id, paths });
        break;
      }
    }
  }
  return held;
}

/**
 * Read the committed item records with no daemon and no write queue. This is
 * deliberately a snapshot: live sessions cannot exist without a daemon, so
 * every recorded holder is dead for admission purposes.
 */
async function readOnlyBoard(ws: LoadedWorkspace): Promise<BoardSnapshot> {
  const idx = await Index.load(ws.plansDir, undefined, undefined, undefined, SYSTEM_CLOCK);
  idx.setReviewUnblocks(ws.config.review_unblocks);
  idx.maxAttempts = ws.config.max_attempts;
  idx.staleAfterMs = parseDuration(ws.config.stale_after);
  const held = localTouchHeldIds(idx, ws);
  const batchMemberships = batchMembershipsFromBatches(new BatchBook(ws.plansDir, SYSTEM_CLOCK).list());
  const items = [...idx.items.values()].map((it) => {
    const batch_membership = batchMemberships.get(it.meta.id.toUpperCase());
    const row = {
      ...it.meta,
      ...(batch_membership ? { batch_membership } : {}),
      claim: it.claim ? { ...it.claim, dead: true } : it.claim,
      blocked: it.blocked,
      paused: it.paused,
      paused_by: it.paused_by,
      paused_status: it.paused_status,
      ready: it.ready,
      turn: it.turn,
      ...(held.has(it.meta.id) ? { touch_held_by: held.get(it.meta.id) } : {}),
    } as RunItem & { findings?: unknown };
    if (Array.isArray(row.findings)) row.findings = row.findings.length;
    return row;
  });
  const claimedTargets = [...idx.claims.values()]
    .filter((claim) => !claim.conflicted)
    .flatMap((claim) => claim.targets);
  const roots = resourceRoots(ws);
  const ready = idx
    .readyItems()
    .filter((it) => {
      const spec = typeSpec(idx.packOf(it) ?? PACK, it.meta.type);
      return spec?.container !== true && spec?.source !== true;
    })
    .filter((it) => !targetsOverlap(it.meta.targets ?? [], claimedTargets, roots).overlap)
    .filter((it) => !held.has(it.meta.id))
    .map((it) => it.meta.id);
  return { items, ready, live: new Set() };
}

function lastLine(file: string): string {
  try {
    const lines = readFileSync(file, "utf8").trim().split("\n");
    return (lines[lines.length - 1] ?? "").slice(0, 200);
  } catch {
    return "";
  }
}

const stamp = () => new Date().toTimeString().slice(0, 8);

function loadRunConfig(home?: string): RunConfig {
  const m = loadMachineConfig(home);
  return RunConfig.parse(m.run ?? {});
}

export interface RunSetupCheck {
  problems: string[];
  notes: string[];
  /** the root exists and its workspace configuration loads */
  workspaceValid: boolean;
  /** markdown task documents in the workspace root, with simple companions merged */
  taskFiles?: number;
}

/**
 * Count the markdown documents a first import would treat as task sources.
 * Instruction and readme files never make a workspace non-empty; simple
 * companions merge with their main file, as the importer groups them.
 */
export function markdownTaskFileCount(root: string, ignore: string[] = []): number {
  const ignored = ignore.map((glob) => {
    try {
      return globToRegExp(glob);
    } catch {
      return undefined;
    }
  });
  const keys = new Set<string>();
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".")) walk(path);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue;
      if (TRANSCRIPT_SUFFIX.test(entry.name)) continue;
      const rel = relative(root, path).split(sep).join("/");
      if (ignored.some((rx) => rx?.test(rel))) continue;
      const lower = entry.name.toLowerCase();
      if (lower === "agents.md" || lower === "claude.md" || lower === "readme.md") continue;
      keys.add(rel.replace(SIMPLE_SUFFIX, "").replace(/\.md$/i, ""));
    }
  };
  try {
    walk(root);
  } catch {
    /* the caller reports the missing root */
  }
  return keys.size;
}

/** Read-only Devin scope check — reports drift, never writes config.local.json. */
export function devinScopeProblems(ws: { name: string; root: string }, home?: string): string[] {
  const file = join(ws.root, ".devin", "config.local.json");
  let expected: ReturnType<typeof scopeRules>;
  try {
    expected = scopeRules(resolveWorkspace(ws.root, { home }), home);
  } catch (e) {
    return [
      `the workspace files under ${ws.root} cannot be read — fix the workspace before starting an agent (${(e as Error).message})`,
    ];
  }
  const remedy = `run 'te devin-scope --install --ws ${ws.name}'`;
  if (!existsSync(file)) return [`Devin write scope is not installed — ${remedy}`];
  let current: { permissions?: { allow?: unknown[]; deny?: unknown[] } };
  try {
    current = JSON.parse(readFileSync(file, "utf8")) as typeof current;
  } catch (e) {
    return [`Devin write scope ${file} is not valid JSON — ${remedy} (${(e as Error).message})`];
  }
  const allow = (current.permissions?.allow ?? []).filter((x): x is string => typeof x === "string");
  const deny = (current.permissions?.deny ?? []).filter((x): x is string => typeof x === "string");
  const missingAllow = expected.allow.filter((rule) => !allow.includes(rule));
  const missingDeny = expected.deny.filter((rule) => !deny.includes(rule));
  const stale = (expected.superseded ?? []).filter((rule) => allow.includes(rule));
  if (!missingAllow.length && !missingDeny.length && !stale.length) return [];
  const parts = [
    missingAllow.length ? `${missingAllow.length} allow rule(s) missing` : "",
    missingDeny.length ? `${missingDeny.length} deny rule(s) missing` : "",
    stale.length ? `stale rule(s): ${stale.join(", ")}` : "",
  ].filter(Boolean);
  return [`Devin write scope is incomplete (${parts.join("; ")}) — ${remedy}`];
}

/**
 * TEO-0005: the ordered actor pool `te run` admits from, with the command
 * behind every actor. The dispatcher builds the same actor shape from the
 * same ordered entries, so one item picks the same coder in both paths.
 */
export function runCommandActors(
  cfg: RunConfig,
  machine: string,
  actorCommands = new WeakMap<object, string>(),
  reviewerEntries = machineReviewerEntries(cfg),
): { actors: Actor[]; actorCommands: WeakMap<object, string> } {
  const coderActors = runCoderCommands(cfg).map((entry) => {
    const actor = actorOfCommand(entry.command, {
      machine,
      role: "coder",
      ...(entry.tier ? { tier: entry.tier } : {}),
    });
    actorCommands.set(actor, entry.command);
    return actor;
  });
  const reviewerActors = reviewerEntries.map((entry) => {
    const actor = actorOfCommand(entry.command, {
      machine,
      role: "reviewer",
      ...(entry.tier ? { tier: entry.tier } : {}),
    });
    actorCommands.set(actor, entry.command);
    return actor;
  });
  const actors = [...coderActors, ...reviewerActors];
  if (cfg.exclude_domains?.length) {
    for (const actor of actors) actor.exclude_domains = cfg.exclude_domains;
  }
  return { actors, actorCommands };
}

/**
 * The local first-run check. It inspects machine.yaml, PATH, skill links and
 * the generated Devin scope. It never starts an agent and never writes setup.
 */
export function runSetupCheck(cfg: RunConfig, ws: Workspace, home = homedir()): RunSetupCheck {
  const problems: string[] = [];
  const notes: string[] = [];
  let taskFiles: number | undefined;
  let workspaceValid = false;
  if (!existsSync(ws.root)) {
    problems.push(
      `workspace root ${ws.root} does not exist — restore the task folder or correct the workspace root in ~/.teamengage/workspaces.yaml`,
    );
  } else {
    let ignore: string[] = [];
    try {
      ignore = resolveWorkspace(ws.root, { home }).config.ignore;
      workspaceValid = true;
    } catch (e) {
      problems.push(
        `workspace configuration under ${ws.root} cannot be loaded — fix .teamengage/workspace.yaml or run 'te validate --ws ${ws.name}' (${(e as Error).message})`,
      );
    }
    taskFiles = markdownTaskFileCount(ws.root, ignore);
  }
  const coderCommands = runCoderCommands(cfg);
  if (!coderCommands.length) {
    problems.push("coder is not configured — set run.coder in ~/.teamengage/machine.yaml");
  } else {
    for (const entry of coderCommands) {
      problems.push(...agentCommandPreflight(entry.command, "coder", home));
    }
  }
  const reviewerEntries = effectiveReviewerEntries(cfg, ws, home);
  const reviewerCommands = reviewerEntries.map((entry) => entry.command);
  if (!reviewerCommands.length) {
    notes.push("reviewer is not configured — submissions wait for manual review");
  } else {
    for (const entry of reviewerEntries) {
      const gaps = agentCommandPreflight(entry.command, "reviewer", home);
      problems.push(
        ...(entry.source === "dispatch"
          ? gaps.map((gap) =>
              gap.replace(
                "fix run.reviewer in ~/.teamengage/machine.yaml",
                "fix the reviewer command in workspace.yaml dispatch.agents",
              ),
            )
          : gaps),
      );
    }
  }
  const coderModel = cfg.coder ? commandModel(cfg.coder) : undefined;
  const reviewerModels = reviewerCommands.map((command) => commandModel(command));
  if (
    cfg.coder &&
    reviewerCommands.length &&
    coderModel &&
    reviewerModels.every((model) => model !== undefined) &&
    reviewerModels.every((model) => modelFamily(coderModel) === modelFamily(model!))
  ) {
    const reviewerModel = reviewerModels[0]!;
    problems.push(
      reviewerCommands.length === 1
        ? `reviewer model '${reviewerModel}' is in the same model family as coder model '${coderModel}' — set run.reviewer to a different model family; the daemon refuses same-family reviews`
        : `every reviewer model is in the same model family as coder model '${coderModel}' — keep at least one run.reviewer entry in a different model family; the daemon refuses same-family reviews`,
    );
  }
  if (reviewerCommands.length && ws.review_models) {
    const allowed = [ws.review_models.deep, ws.review_models.quick].filter((model): model is string =>
      Boolean(model),
    );
    reviewerCommands.forEach((command, index) => {
      const model = commandModel(command);
      if (!model) {
        problems.push(
          "the reviewer command declares no model but workspace review_models is set — add --model to run.reviewer",
        );
      } else if (allowed.length && !allowed.includes(model)) {
        const prefix = reviewerCommands.length > 1 ? `reviewer ${index + 1} ` : "reviewer ";
        problems.push(
          `${prefix}model '${model}' is not one of workspace review_models (${allowed.join(", ")}) — fix run.reviewer or review_models`,
        );
      }
    });
  }
  const usesDevin = [...coderCommands.map((entry) => entry.command), ...reviewerCommands].some(
    (cmd) => agentName(cmd) === "devin",
  );
  if (usesDevin && workspaceValid) problems.push(...devinScopeProblems(ws, home));
  return { problems, notes, workspaceValid, ...(taskFiles !== undefined ? { taskFiles } : {}) };
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

function printDryRunReadiness(opts: {
  cfg: RunConfig;
  ws: Workspace;
  items: RunItem[];
  ready: string[];
  filter?: DispatchFilter;
  filterExpr: string;
  admission: AdmissionContext;
  actorCommands?: WeakMap<object, string>;
  logDir: string;
  maxTasks: number;
  home?: string;
  offline?: boolean;
}): number {
  const { cfg, ws, items, ready, filter, filterExpr, admission, logDir, maxTasks } = opts;
  const setup = runSetupCheck(cfg, ws, opts.home);
  const coderCommands = runCoderCommands(cfg);
  const coder = coderCommands.length
    ? coderCommands
        .map(
          (entry) =>
            `${agentName(entry.command)} (model ${commandModel(entry.command) ?? "undeclared"}${entry.tier ? ` · tier ${entry.tier}` : ""})`,
        )
        .join(" → ")
    : "not configured";
  const reviewerCommands = runReviewerCommands(cfg);
  const reviewer = reviewerCommands.length
    ? `${reviewerCommands
        .map((command) => `${agentName(command)} (model ${commandModel(command) ?? "undeclared"})`)
        .join(" → ")} — automatic review`
    : "you — manual review";
  const lines = [
    `readiness for ${ws.name} on ${ws.machine}`,
    `workspace: ${ws.name} · task folder ${ws.root}`,
    `coder: ${coder}`,
    `reviewer: ${reviewer}`,
    "scope: local and read-only — no agent starts, no model credit is spent, no configuration changes",
  ];
  if (opts.offline) {
    lines.push("note: no daemon was running; stored files were read directly");
  }
  lines.push("note: sync freshness is not checked");
  if (filterExpr.trim()) lines.push(`filter: ${filterExpr}`);
  if (!items.length && setup.taskFiles !== undefined) {
    lines.push(
      setup.taskFiles === 0
        ? "task folder: empty — no markdown task files"
        : `task folder: ${setup.taskFiles} markdown task file(s) wait for import`,
    );
  }
  lines.push(setup.problems.length ? "setup: not ready" : "setup: ready");
  for (const problem of setup.problems) lines.push(`  problem: ${problem}`);
  for (const note of setup.notes) lines.push(`  note: ${note}`);

  const state: RunState = { running: new Map(), fixes: new Map(), tried: new Set(), started: 0 };
  const picks: Pick[] = [];
  for (;;) {
    const nextPick = pickNext(cfg, state, items, ready, ws.machine, maxTasks, undefined, filter, admission);
    if (!nextPick) break;
    picks.push(nextPick);
    state.running.set(nextPick.id, nextPick.mode);
    if (nextPick.mode === "work") state.started++;
  }
  const first = picks[0];
  if (first) {
    for (const pick of picks) {
      const pickRow = items.find((i) => i.id === pick.id);
      const pickRole = pick.mode === REVIEW_MODE ? "reviewer" : "coder";
      const fallbackCommand = pickRole === "reviewer" ? runReviewerCommands(cfg)[0] : coderCommands[0]?.command;
      const pickCommand = (pick.actor ? opts.actorCommands?.get(pick.actor) : undefined) ?? fallbackCommand;
      const pickAgent = pick.actor?.session ?? (pickCommand ? agentName(pickCommand) : "—");
      lines.push(`would ${pick.mode} ${pick.id} "${pickRow?.title ?? pick.id}" with ${pickAgent}`);
    }
    const row = items.find((i) => i.id === first.id);
    const role = first.mode === REVIEW_MODE ? "reviewer" : "coder";
    const fallbackCommand = role === "reviewer" ? runReviewerCommands(cfg)[0] : coderCommands[0]?.command;
    const command = (first.actor ? opts.actorCommands?.get(first.actor) : undefined) ?? fallbackCommand;
    const agent = first.actor?.session ?? (command ? agentName(command) : "—");
    lines.push(`first runnable: ${first.id} "${row?.title ?? first.id}"`);
    lines.push(`  mode: ${first.mode} · role: ${role} · agent: ${agent}`);
    lines.push(`  inputs: TE_ITEM=${first.id}, TE_MODE=${first.mode}, TE_ROLE=${role}, TE_WS=${ws.name}; the prompt goes in TE_PROMPT`);
    lines.push(`  paths: working directory ${ws.root}; run log directory ${logDir}`);
    const targets = (row as RunItem & { targets?: string[] } | undefined)?.targets ?? [];
    if (targets.length) lines.push(`  target locks: ${targets.join(", ")}`);
    else lines.push("  target locks: none declared");
    if (setup.problems.length) lines.push("next: fix the setup problem(s) above, then run this check again");
    else lines.push(`next: te run${filterExpr.trim() ? ` --filter ${shellQuote(filterExpr)}` : ""}${ws.name ? ` --ws ${shellQuote(ws.name)}` : ""}`);
  } else if (!items.length) {
    const importCommand = `te import ${shellQuote(ws.root)} --ws ${shellQuote(ws.name)}`;
    if (!setup.workspaceValid) {
      lines.push("candidate: none — the workspace has no usable task records");
      lines.push("next: repair the workspace root problem above, then run this check again");
    } else if (setup.taskFiles !== undefined && setup.taskFiles > 0) {
      lines.push(
        `candidate: none — the workspace has no task records, but ${setup.taskFiles} markdown task file(s) wait for import`,
      );
      lines.push(
        `next: run ${importCommand} and inspect the preview; when it is correct, run the same command with --apply and approve the real ID it prints`,
      );
    } else if (setup.taskFiles === 0) {
      const starter = join(ws.root, "TASK-001-introduce-the-project.md");
      lines.push("candidate: none — the workspace has no task records and the task folder is empty");
      lines.push(
        `next: create ${starter} with one paragraph that names the project, the first result and the test; then run ${importCommand}, inspect the preview, apply it with --apply and approve the real ID it prints`,
      );
    } else {
      lines.push("candidate: none — the workspace has no task records");
      lines.push("next: repair the workspace root problem above, then run this check again");
    }
  } else {
    lines.push("candidate: none — no item is both matched and admitted");
    const candidates = listDispatchCandidates(
      cfg,
      state,
      items,
      ready,
      ws.machine,
      undefined,
      filter,
      admission,
    );
    if (candidates.length) {
      lines.push("nearest matches:");
      for (const candidate of candidates.slice(0, 5)) {
        const reasons = candidate.admission?.ok
          ? candidate.admission.reasons.join("; ")
          : (candidate.admission?.reasons ?? ["not admitted"]).join("; ");
        lines.push(`  ${candidate.id} [${candidate.mode}] — ${reasons}`);
      }
    } else if (!ready.length) {
      const drafts = items.filter((i) => i.status === DRAFT_STATUS);
      const questions = items.filter((i) => i.question);
      if (drafts.length) lines.push(`next: approve a real draft first — te approve ${drafts[0].id}`);
      else if (questions.length) lines.push(`next: answer the open question first — te answer ${questions[0].id} "…"`);
      else lines.push("next: no ready task waits in the queue; inspect te status");
    } else {
      lines.push("next: adjust --filter or inspect the item states with te status");
    }
  }
  lines.push("limit: this check does not prove the agent can sign in, write code or run tests");
  process.stdout.write(`${lines.join("\n")}\n`);
  return setup.problems.length ? 1 : 0;
}

export async function runCmd(args: string[], home?: string): Promise<number> {
  if (flag(args, "--help") || flag(args, "-h")) {
    printUsage(RUN_HELP);
    return 0;
  }
  const cfg = loadRunConfig(home);
  const coderCommands = runCoderCommands(cfg);
  const actorCommands = new WeakMap<object, string>();
  const dry = flag(args, "--dry-run");
  const watch = flag(args, "--watch");
  // TE-0571: agents yield CPU — run.nice (default 10, 0 = off); no `nice` = off
  const niceAvailable = niceCommandAvailable();
  const nice = cfg.nice > 0 && niceAvailable ? cfg.nice : 0;
  if (cfg.nice > 0 && !niceAvailable) {
    process.stderr.write("te run: 'nice' is not available on this platform — agents start at normal priority\n");
  }
  const maxTasks = opt(args, "--max") ? Number(opt(args, "--max")) : Infinity;
  const filterExpr = opt(args, "--filter") ?? "";
  let filter: DispatchFilter | undefined;
  try {
    // a blank --filter means no restriction here: `te run` is the human's
    // deliberate terminal loop, so undefined (match-all) — unlike the
    // daemon dispatcher, where a blank filter must admit nothing
    filter = filterExpr.trim() ? parseDispatchFilter(filterExpr) : undefined;
  } catch (e) {
    process.stderr.write(`te run: ${(e as Error).message}\n`);
    return 2;
  }
  let ws: Workspace;
  let base = "";
  let offlineSnapshot: BoardSnapshot | undefined;
  const runningBefore = dry ? await ensureDaemonDeps.runningDaemon(home) : undefined;
  const offline = dry && !runningBefore;
  if (offline) {
    try {
      const local = selectLocalWorkspace(args, home);
      ws = local.ws;
      if (local.loaded) offlineSnapshot = await readOnlyBoard(local.loaded);
    } catch (e) {
      process.stderr.write(
        `te run --dry-run: ${(e as Error).message}\n` +
          "next: pass --ws with a registered workspace, or run te init for a new task folder\n",
      );
      return 1;
    }
  } else {
    const { port } = await ensureDaemon(home);
    base = `http://127.0.0.1:${port}`;
    try {
      ws = (await daemonApi("GET", `/api/workspace?${wsQ(args)}`, undefined, home)) as Workspace;
    } catch (e) {
      if (!dry) throw e;
      process.stderr.write(
        `te run --dry-run: ${(e as Error).message}\n` +
          "next: pass --ws with a registered workspace, or run te init for a new task folder\n",
      );
      return 1;
    }
    // The agents skip hello, so its sync check happens here before live work.
    // A readiness check never fetches: even a fetch writes refs in the plans repo.
    if (!dry) {
      const hand = (await daemonApi("GET", `/api/handoff?${wsQ(args)}`, undefined, home)) as {
        behind: number;
        upstream?: string;
      };
      if (hand.behind > 0) {
        process.stderr.write(`te run: plans are ${hand.behind} commit(s) behind ${hand.upstream} — run te sync first\n`);
        return 1;
      }
    }
  }
  const reviewerEntries = effectiveReviewerEntries(cfg, ws, home);
  const reviewerCommands = reviewerEntries.map((entry) => entry.command);
  const effectiveCfg = runConfigWithReviewers(cfg, reviewerEntries);
  if (!coderCommands.length && !reviewerCommands.length && !dry) {
    process.stderr.write("te run: no agents configured for this machine or workspace\n\n");
    printUsage(RUN_HELP);
    return 2;
  }
  const logDir = join(teHome(home), "runs", ws.name);
  // A dry run only names the directory it would use. Create it when work starts.
  if (!dry) mkdirSync(logDir, { recursive: true });

  const st: RunState = { running: new Map(), fixes: new Map(), tried: new Set(), started: 0 };
  const children = new Set<ChildProcess>();
  const say = (s: string) => process.stdout.write(`${stamp()} ${s}\n`);
  let stopping = false;
  if (!dry) {
    process.on("SIGINT", () => {
      if (stopping) process.exit(130);
      stopping = true;
      say(`stopping — waiting for ${children.size} agent(s) to finish (Ctrl-C again to kill them)`);
      if (!children.size) process.exit(130);
    });
    say(`te run on ${ws.machine} · ${ws.name} · coder: ${coderCommands.length ? coderCommands.map((entry) => agentName(entry.command)).join(" → ") : "—"} · reviewer: ${reviewerCommands.length ? reviewerCommands.map(agentName).join(" → ") : "you"}`);
  }

  const done: Array<Pick & { code: number | null; log: string }> = [];
  /** session ids this run minted — resume admits only these (TE-0228) */
  const minted = new Set<string>();
  /** cuts the idle poll short when an agent exits */
  let wake: (() => void) | undefined;
  /** Open the agent's session for it, so it ends when the agent's process does. */
  // label: this run works ONE item — hello adopts only that item's dead
  // claim (resume), never the machine's other dead claims of the agent name
  const hello = async (
    agent: string,
    item: string,
    adopt: boolean,
    role: "coder" | "reviewer",
    model?: string,
  ): Promise<{ token: string; resume: string[]; sessionId?: string }> => {
    const res = await fetch(`${base}/agent/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent,
        role,
        label: item,
        adopt,
        ...(model ? { model } : {}),
        ...(opt(args, "--ws") ? { workspace: opt(args, "--ws") } : {}),
      }),
    });
    const text = await res.text();
    const token = /^token (\S+)/m.exec(text)?.[1];
    if (!res.ok || !token) throw new Error(`hello failed: ${text.split("\n")[0]}`);
    const resume = /^resume: (.+)$/m.exec(text)?.[1].split(/,\s*/) ?? [];
    const sessionId = /^session (\S+)/m.exec(text)?.[1];
    if (sessionId) minted.add(sessionId);
    return { token, resume, sessionId };
  };
  const bye = (token: string) =>
    fetch(`${base}/agent/bye`, { method: "POST", headers: { "x-te-session": token } }).catch(() => {});
  /** TE-0228: report the spawned child's pid so the session's liveness follows it. */
  const attachPid = (token: string, pid: number) =>
    fetch(`${base}/agent/pid`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-te-session": token },
      body: JSON.stringify({ pid }),
    }).catch(() => {});

  const start = async (p: Pick, items: RunItem[]) => {
    const role: "coder" | "reviewer" = p.mode === REVIEW_MODE ? "reviewer" : "coder";
    const fallback = role === "reviewer" ? reviewerCommands[0] : coderCommands[0]?.command;
    const cmd = (p.actor ? actorCommands.get(p.actor) : undefined) ?? fallback!;
    const name = agentName(cmd);
    const title = items.find((i) => i.id === p.id)?.title ?? "";
    if (dry) {
      say(`would ${p.mode} ${p.id} "${title}" with ${name}`);
      st.running.set(p.id, p.mode); // shows the first wave, up to concurrency
      if (p.mode === "work") st.started++;
      return;
    }
    const s = await hello(
      p.mode === REVIEW_MODE ? `${name}-review` : name,
      p.id,
      p.mode === "resume",
      role,
      commandModel(cmd),
    );
    if (p.mode === "resume" && !s.resume.includes(p.id)) {
      // its holder is still live (an interactive session of the same name?) — not ours to resume
      await bye(s.token);
      st.tried.add(p.id);
      return;
    }
    const prompt = promptFor(p.mode, p.id, name, base, s.token);
    const log = join(logDir, `${p.id}-${p.mode}-${Date.now()}.log`);
    const out = createWriteStream(log);
    const inner = cmd.includes("TE_PROMPT") ? cmd : `${cmd} "$TE_PROMPT"`;
    // TE-0571: run.nice lowers the agent's CPU priority — 0 or no `nice` = off.
    // The nested bash keeps compound commands working, as in the dispatcher's
    // buildSpawnScript; the inner bash expands $TE_PROMPT from the env.
    const script =
      nice > 0 ? `nice -n ${nice} bash -c '${inner.replace(/'/g, `'\\''`)}'` : inner;
    const child = spawn("bash", ["-c", script], {
      cwd: ws.root,
      env: {
        ...process.env,
        TE_PROMPT: prompt,
        TE_ITEM: p.id,
        TE_MODE: p.mode,
        TE_SESSION: s.token,
        TE_ROLE: role,
        TE_WS: ws.name,
        TE_URL: base,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    if (child.pid) void attachPid(s.token, child.pid);
    children.add(child);
    st.running.set(p.id, p.mode);
    if (p.mode === "work") {
      st.started++;
      st.pendingClaim = p.id;
    }
    if (p.mode === "fix") st.fixes.set(p.id, (st.fixes.get(p.id) ?? 0) + 1);
    say(`▶ ${p.mode} ${p.id} "${title}" — ${name}`);
    child.on("exit", (code) => {
      // the session ends with the process: its claims become rebindable,
      // and an issues review on them releases instead of stranding
      void bye(s.token).then(() => {
        children.delete(child);
        st.running.delete(p.id);
        if (st.pendingClaim === p.id) st.pendingClaim = undefined;
        done.push({ ...p, code, log });
        wake?.();
      });
    });
  };

  for (;;) {
    const snapshot = offline
      ? (offlineSnapshot ?? { items: [], ready: [], live: new Set<string>() })
      : await board(args, home);
    const { items, ready, live } = snapshot;
    const byId = new Map(items.map((i) => [i.id, i]));
    // a started coder has claimed (or moved the item on) — the next may start
    if (st.pendingClaim && byId.get(st.pendingClaim)?.claim) st.pendingClaim = undefined;
    for (const d of done.splice(0)) {
      const now = byId.get(d.id);
      const line = lastLine(d.log);
      say(`■ ${d.mode} ${d.id} → ${now?.status ?? "?"}${now?.ai_review && d.mode === REVIEW_MODE ? ` (${now.ai_review.verdict})` : ""}${d.code ? ` · exit ${d.code}, log ${d.log}` : ""}${line ? ` · ${line}` : ""}`);
      if (d.mode !== REVIEW_MODE && (now?.status === READY_STATUS || now?.status === PROGRESS_STATUS)) st.tried.add(d.id);
    }
    // TE-0228 → TE-0386: the same admission gates the dispatcher enforces,
    // rebuilt per tick so attempts, blocks, liveness and minted sessions
    // stay fresh. Each configured command is an Actor — admission reads it,
    // never the command string
    const { actors } = runCommandActors(effectiveCfg, ws.machine, actorCommands, reviewerEntries);
    const admission: AdmissionContext = {
      machine: ws.machine,
      actors,
      clock: SYSTEM_CLOCK,
      maxAttempts: ws.max_attempts ?? 5,
      fixRounds: effectiveCfg.fix_rounds,
      fixes: st.fixes,
      mintedSessions: minted,
      isLive: (id) => live.has(id),
      takeoverGraceMs: parseDuration(ws.takeover_grace_after ?? "15m"),
      reviewModels: ws.review_models,
    };
    if (dry) {
      return printDryRunReadiness({
        cfg: effectiveCfg,
        ws,
        items,
        ready,
        filter,
        filterExpr,
        admission,
        actorCommands,
        logDir,
        maxTasks,
        home,
        offline,
      });
    }
    let p: Pick | undefined;
    while (!stopping && (p = pickNext(effectiveCfg, st, items, ready, ws.machine, maxTasks, undefined, filter, admission))) {
      await start(p, items);
      if (p.mode === "work") break; // let it claim before choosing the next (target locks)
    }
    if (!st.running.size && !watch) break;
    if (stopping && !st.running.size) break;
    await new Promise<void>((r) => {
      const t = setTimeout(r, 5_000);
      wake = () => {
        clearTimeout(t);
        r();
      };
    });
    wake = undefined;
  }

  // what's left is the human's
  const { items } = await board(args, home);
  const needs = items.filter((i) => i.status === AWAIT_STATUS || i.status === REVIEW_STATUS || i.status === DRAFT_STATUS);
  if (!needs.length) {
    say("nothing needs you — board is clear");
    return 0;
  }
  say("needs you:");
  for (const i of needs) {
    const why =
      i.status === AWAIT_STATUS
        ? `question: ${i.question?.text ?? ""}  → te answer ${i.id} "…"`
        : i.status === DRAFT_STATUS
          ? "draft  → te approve"
          : i.ai_review?.verdict === "ok"
            ? i.ai_review.needs_human
              ? `review ok — the reviewer asks for your call  → te accept / te reject`
              : `review ok${ws.autonomy === "solo" ? " (auto-accepts soon)" : ""}  → te accept`
            : i.ai_review?.verdict === "issues"
              ? `review issues: ${i.ai_review.summary ?? ""}  → decide: te accept / te reject`
              : "submitted  → te accept / te reject";
    process.stdout.write(`  ${i.id} "${i.title}" — ${why}\n`);
  }
  return 0;
}

// ---- te wait ---------------------------------------------------------------

interface Inbox {
  drafts: string[];
  questions: Array<{ id: string; question?: { text: string } }>;
  reviews: string[];
  claims: Array<{ item: string }>;
  drop_flags: Array<{ id: string }>;
}

/** Inbox → stable "kind:id" keys with a human line each. */
export function inboxEntries(i: Inbox): Map<string, string> {
  const m = new Map<string, string>();
  for (const q of i.questions) m.set(`q:${q.id}`, `${q.id} asks: ${q.question?.text ?? ""}`);
  for (const id of i.reviews) m.set(`r:${id}`, `${id} submitted for review`);
  for (const c of i.claims) m.set(`c:${c.item}`, `${c.item} has a claim conflict`);
  for (const d of i.drop_flags) m.set(`f:${d.id}`, `${d.id} flagged for drop`);
  for (const id of i.drafts) m.set(`d:${id}`, `${id} draft waits for approve`);
  return m;
}

/**
 * `te wait [--any] [--notify] [--timeout 2h]` — block until something new
 * lands in the human's inbox (or, with --any, until it is non-empty), print
 * it, exit 0. Exit 1 on timeout. Use: `te wait --notify && te status`.
 */
export async function waitCmd(args: string[], home?: string): Promise<number> {
  const timeout = opt(args, "--timeout");
  const { parseDuration } = await import("../../core/model/workspace.js");
  const deadline = timeout ? Date.now() + parseDuration(timeout) : Infinity;
  const read = async () => inboxEntries((await daemonApi("GET", `/api/inbox?${wsQ(args)}`, undefined, home)) as Inbox);
  const seen = flag(args, "--any") ? new Map<string, string>() : await read();
  for (;;) {
    const now = await read();
    const fresh = [...now].filter(([k]) => !seen.has(k));
    if (fresh.length) {
      for (const [, line] of fresh) process.stdout.write(`${line}\n`);
      if (flag(args, "--notify")) {
        spawn("notify-send", ["TeamEngage", fresh.map(([, l]) => l).join("\n")], { stdio: "ignore", detached: true, windowsHide: true })
          .on("error", () => {})
          .unref();
      }
      return 0;
    }
    // something cleared — forget it, so it counts as new if it comes back
    for (const k of [...seen.keys()]) if (!now.has(k)) seen.delete(k);
    if (Date.now() > deadline) return 1;
    await new Promise((r) => setTimeout(r, 5_000));
  }
}
