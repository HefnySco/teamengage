import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import {
  appendFileSync,
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  type WriteStream,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { pidAlive, type SessionRegistry } from "../sessions/sessions.js";
import type { Clock } from "../../core/clock/clock.js";
import { readDaemonInfo } from "../server/server.js";
import { writeFileAtomicSync } from "../store/atomic.js";
import type { Session } from "../../core/model/session.js";
import { agentTokens } from "../../agent/http.js";
import type { Message } from "../store/mail.js";
import type { WorkspaceRuntime } from "../server/context.js";
import {
  defaultDispatchConcurrency,
  effectiveDispatchMaxIssues,
  WorkspaceOps,
} from "../api/ops.js";
import { loadMachineConfig, niceCommandAvailable, resolveRepoDir, resolveRepoDirs } from "../../core/config/config.js";
import { compareIds, parseItemRef, parseTargetRef } from "../../core/address/refs.js";
import { ForbiddenError, NotFoundError, ValidationError } from "../../core/model/errors.js";
import { RunConfig, parseDuration, runCoderCommands, runReviewerCommands, type DispatchAgent } from "../../core/model/workspace.js";
import type { ReviewerSelection, Tier } from "../../core/model/item.js";
import type { IndexedItem } from "../../core/index/index.js";
import {
  actorDomainRefusal,
  actorOfCommand,
  admit,
  agentName,
  commandModel,
  dispatchFilterNeedsAppScope,
  listDispatchCandidates,
  matchesDispatchFilter,
  REVIEW_MODE,
  parseDispatchFilter,
  pickNext,
  promptFor,
  reviewerModelAllowed,
  type AdmissionContext,
  type DispatchFilter,
  type MatchedCandidate,
  type Mode,
  type Pick,
  type RunItem,
  type RunState,
} from "../../core/dispatch/selector.js";
import {
  reviewerConflicts as collectReviewerConflicts,
  type ReviewerConflict,
} from "../../core/dispatch/reviewer-conflicts.js";
import { AUTO_ITEM_BLOCK, isAutomaticItemBlock } from "../../core/dispatch/item-block.js";
import type { Actor } from "../../core/model/actor.js";
import { selectionMatchesCommandActor } from "../../core/model/reviewer-selection.js";
import { MandateState, type Mandate } from "../../core/mandate/mandate.js";
import {
  BATCH_STATE_CLOSED,
  type Batch,
  type BatchCloseReason,
  type BatchMember,
} from "../../core/batch/batch.js";
import {
  BATCH_NIGHT_SCOPE,
  batchNightMachineWaits,
  batchNightPowers,
  batchNightSavedOf,
  batchNightScopeWithExclusions,
  type BatchNightSaved,
} from "../batch/night.js";
import { EventLog } from "../../core/events/log.js";
import {
  AWAIT_STATUS,
  DONE_STATUS,
  DRAFT_STATUS,
  HOLD_STATUS,
  PROGRESS_STATUS,
  READY_STATUS,
  REVIEW_STATUS,
  STOPPED_TEXT,
  isSourceType,
  isTerminal,
} from "../pack.js";
import { itemOfWorkBranch, repoForResource, worktreePath } from "../effects/effects.js";
import { git, isDirty, isRepo } from "../../resources/git/git.js";
import { OpenerAuthorRunner } from "./opener-author.js";

export interface RunningDispatch {
  id: string;
  mode: Mode;
  role: "coder" | "reviewer";
  pid: number;
  started_at: string;
  /** TE-0229: a dispatch-<id>-*.log exists under <home>/runs/<ws>/ */
  has_log?: boolean;
  /** TE-0229: the log's last non-empty line, capped at 160 chars */
  last_line?: string;
  /** TE-0289: the agent CLI conversation id — what resume_command's {conversation} fills */
  conversation?: string;
  /** TE-0473: the newest output/cpu/io sign the dispatcher saw from this child */
  last_life_sign_at?: string;
  /** TE-0473: age of that sign at this status read, in milliseconds */
  last_life_sign_age_ms?: number;
  /** TE-0473: no output/cpu/io activity past the dispatcher's stuck threshold */
  possibly_stuck?: boolean;
  /** TE-0484: the run was started by `push --now` — one deliberate run over the cap */
  now?: boolean;
  /** TE-0003: the session the dispatcher opened for this run — the floor seats the card on it */
  session_id?: string;
}

/** TE-0590: one running agent's block in the dispatch report. */
export interface DispatchReportAgent {
  id: string;
  title: string;
  mode: Mode;
  role: "coder" | "reviewer";
  agent?: string;
  model?: string;
  pid: number;
  started_at: string;
  elapsed_ms: number;
  /** newest of the dispatcher life sign, the claim's last_seen and the log mtime */
  last_activity_at?: string;
  last_activity_age_ms?: number;
  last_line?: string;
  files_changed: Array<{ resource: string; branch?: string; files: string[] }>;
  last_check: {
    check: string;
    passed: boolean;
    at: string;
    commit: string;
    actor?: string;
  } | null;
  attempts: number;
  max_attempts: number;
  stuck: boolean;
  stuck_reasons: string[];
  now?: boolean;
}

/** TE-0590: one item dispatch would start next — the pickNext answer. */
export interface DispatchReportNext {
  id: string;
  mode: Mode;
  title: string;
  agent?: string;
  model?: string;
  reasons?: string[];
}

/** TE-0590: an item that waits on the human. The draft kind spells itself
 *  through DRAFT_STATUS — the kernel guard bans the pack literal here. */
export interface DispatchReportWait {
  id: string;
  title: string;
  kind: "question" | "accept" | typeof DRAFT_STATUS | "drop";
  detail: string;
}

/** TE-0707: one role's automatic down state — persists across restarts. */
export interface RoleDown {
  role: "coder" | "reviewer";
  /** the cause from the failed run's own output — never a bare `exit N` */
  cause: string;
  /** when the role went down */
  since: string;
  /** probe runs that failed since the role went down */
  retries: number;
  /** when the next single probe run may start */
  next_retry_at: string;
}

/** TE-0590: GET /api/dispatch/report — read-only; it starts nothing. */
export interface DispatchReport {
  generated_at: string;
  workspace: string;
  enabled: boolean;
  paused: string | null;
  max_issues: number;
  online_issues: number;
  cap_over: boolean;
  live_sessions: number;
  filter: string;
  agents_ready: boolean;
  why_idle: string | null;
  warnings: string[];
  running: DispatchReportAgent[];
  next: DispatchReportNext[];
  waiting_human: DispatchReportWait[];
  failures: Record<string, number>;
  item_failures: Array<{ id: string; failures: number }>;
  blocks: Array<{ id: string; reason: string; at: string; by?: string }>;
  agents: DispatchAgent[];
  /** TE-0707: roles marked down by three failed runs in a row */
  role_downs: RoleDown[];
}

/** TE-0590: no activity past this marks a running agent stuck (report default). */
const REPORT_STUCK_AFTER_MS = 20 * 60_000;

/**
 * TE-0684: a failed seat run retries after 2, then 5, then 15 minutes —
 * the last step repeats so a broken steward command cannot spin the sweep.
 */
const SEAT_RETRY_BACKOFF_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000];

/**
 * TE-0707: a down role retries one run after 15, then 30, then 60 minutes —
 * the last step repeats so a broken agent command cannot spin dispatch.
 */
const ROLE_DOWN_BACKOFF_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000];

/** TE-0707: a stored failure cause caps at 240 characters. */
const ROLE_CAUSE_MAX = 240;

/**
 * TE-0594: the event kinds a steward run answers. The spellings avoid the
 * pack vocabulary the kernel guard scans for — "verdict" for a recorded
 * review, "approval" for a draft awaiting approve, "blocked" for a
 * dispatch_blocked refusal.
 */
export type StewardEventKind = "question" | "verdict" | "approval" | "blocked" | "stuck";

/** TE-0677: one item inside a mandate's scope that waits on the human. */
interface StewardWait {
  itemId: string;
  kind: StewardEventKind;
  detail: string;
}

/** TE-0678: the newest decision record on an item, as the fingerprint reads it. */
interface StewardItemDecision {
  /** ordering key — created date then decision id */
  stamp: string;
  /** the fingerprint fragment — id plus the processed mark */
  fp: string;
}

/** TE-0678: two fingerprint maps name the same board — same keys, same values. */
function seatFingerprintsEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}

/** TE-0594: a live steward run — what /api/steward/decision validates against. */
export interface StewardRun {
  id: string;
  mandate: string;
  /** TE-0677: every item id the mandate scope resolved to at start — a decision outside them is refused */
  items: string[];
  agent?: string;
  model?: string;
  pid: number;
  started_at: string;
}

/** TEO-0010: one fixed steward slot in GET /api/dispatch. */
export interface DispatchFixedSteward {
  id: string;
  slot: NonNullable<Mandate["fixed"]>;
  state: Mandate["state"];
  scope: string;
  powers: Mandate["powers"];
  /** an empty scope is the fixed steward's off switch */
  off: boolean;
  run: { id: string; items: string[]; pid: number; started_at: string } | null;
}

interface StewardChild extends StewardRun {
  child?: ChildProcess;
  command?: string;
  log?: string;
  /** TE-0677: why the daemon killed the session — the exit event carries it */
  exitNote?: string;
  /** TE-0679: items this run already counted a no-progress strike for */
  adviceCounted?: Set<string>;
  /** TE-0679: items this run already made a powered action on */
  powered?: Set<string>;
  /** TE-0684: the board fingerprints this run answers — committed to
   *  seatState only when the run exits with code 0 */
  fingerprints?: Record<string, string>;
}

/** TE-0677: the inbox's steward decisions, as ops.stewardDecisions serves them */
type StewardDecisions = Awaited<ReturnType<WorkspaceOps["stewardDecisions"]>>;

export interface DispatchUpdate {
  enabled?: boolean;
  max_issues?: number;
  filter?: string;
}

/** TE-0223: runtime state written to <home>/dispatch/<ws>.json on every change. */
interface DispatchPersistedState {
  enabled?: boolean;
  max_issues?: number;
  filter?: string;
  /** pausedReason — null means "not paused"; "" is a pause with no reason */
  paused?: string | null;
  fixes?: Record<string, number>;
  tried_versions?: Record<string, number>;
  item_failures?: Record<string, number>;
  /** TE-0877: item → reviewer command → failed runs on that item */
  reviewer_item_failures?: Record<string, Record<string, number>>;
  /** TEO-0018: open batch id → member item id → failed night runs */
  batch_failures?: Record<string, Record<string, number>>;
  minted_ids?: string[];
  /** TE-0423: item → earliest re-pick ms after a swept claim release */
  retry_until?: Record<string, number>;
  /** TE-0484: pushed --now items still waiting for their over-cap run */
  push_now?: string[];
  /** TE-0484: item ids whose live child is a --now run — the claim cap guard reads this */
  now_runs?: string[];
  /** TE-0678: mandate id → in-scope item id → board fingerprint of its last seat run */
  seat_state?: Record<string, Record<string, string>>;
  /** TEO-0010: mandate id → the scope text the seat memory belongs to */
  seat_scopes?: Record<string, string>;
  /** TE-0679: mandate id → item id → seat touches without a powered action */
  seat_no_progress?: Record<string, Record<string, number>>;
  /** TE-0679: mandate id → item id → the board fingerprint it was held at */
  seat_held?: Record<string, Record<string, string>>;
  /** TE-0707: role → automatic down state — dispatch itself stays enabled */
  role_downs?: Record<
    string,
    { cause?: string; since?: string; retries?: number; next_retry_at?: string }
  >;
  /** TE-0872: reviewer command → automatic down state; the role is down only when every command is */
  command_downs?: Record<
    string,
    { cause?: string; since?: string; retries?: number; next_retry_at?: string }
  >;
}

interface CommandDown extends RoleDown {
  command: string;
}

interface ActiveChild extends RunningDispatch {
  child?: ChildProcess;
  token?: string;
  sessionId?: string;
  /** TE-0229: the run log this child's stdout/stderr is piped to */
  log?: string;
  /** TE-0289: the write stream behind `log` — daemon marker lines go through it */
  logStream?: WriteStream;
  /** the spawned command — the conversation probe picks the agent's method from it */
  command?: string;
  /** TE-0872: the configured command whose down state this run feeds — a mail resume keeps the original */
  downCommand?: string;
  /** TE-0289: tick probes so far — capped so a quiet agent is not polled forever */
  conversationTries?: number;
  /** TE-0219: item meta.attempts when an orphan was reattached — the reap baseline */
  baselineAttempts?: number;
  heldAtStart?: boolean;
  /** TE-0383: the run tag this tree was spawned under — the stop sweep kills by it */
  run?: string;
  /** TE-0473: clock ms of the child's newest stdout/stderr byte */
  lastOutputAt?: number;
  /** TE-0473: clock ms of the newest output/cpu/io/process sign */
  lastActivityAt?: number;
  /** TE-0473: clock ms of the newest heartbeat write — paces the regular lines */
  lastHeartbeatAt?: number;
  /** TE-0473: per-pid cumulative counters at the newest heartbeat sample */
  activityProcesses?: Map<number, ProcessActivityCounters>;
  /** TE-0473: counter deltas measured by the newest heartbeat sample */
  activityCpuDeltaTicks?: number;
  activityIoDeltaBytes?: number;
  /** TE-0473: the newest stuck state — transitions emit one dispatch_life event */
  possiblyStuck?: boolean;
  /** TE-0590: the agent CLI name and model this run was spawned with — the report reads them */
  agent?: string;
  model?: string;
  /** TE-0707: rolling tail of the child's own stdout/stderr — the exit path reads the cause from it */
  outTail?: string;
  /** TE-0707: this run is the down role's one backoff probe */
  probe?: boolean;
  /** TE-0872: the down subject this probe locks — the coder role or one reviewer command */
  probeKey?: string;
}

interface ResolvedCommand {
  command: string;
  source: "dispatch" | "run";
  /** dispatch.agents or run.coder entry tier — absent means untiered (every tier) */
  tier?: Tier;
  /** TE-0386 / K4: the command as an Actor — admission reads it, never the command */
  actor: Actor;
}

interface ResolvedCommands {
  coders: ResolvedCommand[];
  reviewers: ResolvedCommand[];
  fixRounds: number;
  defaultConcurrency: number;
  coderConfigValid: boolean;
  reviewerConfigValid: boolean;
  /** machine.yaml run.coder_resume_command / reviewer_resume_command (TE-0289) */
  coderResume?: string;
  reviewerResume?: string;
  /** machine.yaml run.steward — the decision-point agent (TE-0594) */
  steward?: string;
}

const LEGACY_TE_RUN_RE = /(?:^|\s|\/)(?:te|teamengage)\s+run(?:\s|$)/;
const PROMPT_ARG_TAIL_RE = /(?:^|\s)(?:--|-p|--prompt)\s*$/;
const execFileAsync = promisify(execFile);
/** TE-0289: how often a tick probes a child's log/devin for its conversation id */
const CONVERSATION_PROBE_MAX = 12;
/** TE-0289: a killed child's tree gets this long to die before the resume spawns */
const RESUME_KILL_WAIT_MS = 10_000;
/** TE-0473: one life line a minute is enough to tell a slow run from a frozen one */
const LIFE_HEARTBEAT_MS = 60_000;
/** TE-0473: ten quiet minutes means possibly stuck — model calls can think for minutes */
const LIFE_STUCK_AFTER_MS = 10 * 60_000;
/** Linux exposes /proc cpu times in clock ticks; TeamEngage is Linux-only and the usual tick is 100/s */
const PROC_CLOCK_TICKS_PER_SECOND = 100;

const UNPROTECTED_DISPATCH_WARNING =
  "this daemon is not the teamengaged systemd service main process. Dispatched agents are unprotected. SIGTERM to this daemon stops every agent";

/** the unit name main.ts's daemonEnv rule gives this deployment */
function dispatchUnitName(home?: string): string {
  const base = basename(home ?? homedir());
  return (process.env.TE_ENV ?? (base.endsWith("-test") ? "test" : "live")) === "test"
    ? "teamengaged-test"
    : "teamengaged";
}

const systemdMainAnswers = new Map<string, boolean>();

/**
 * TE-0498: undefined when this daemon is the systemd unit's main process,
 * else the loud warning every dispatched child must carry. A process cannot
 * become the unit main pid after birth, so the answer is cached per unit.
 */
export function daemonChildrenProtectionWarning(home?: string): string | undefined {
  const unit = dispatchUnitName(home);
  const cached = systemdMainAnswers.get(unit);
  if (cached === true) return undefined;
  if (cached === false) return UNPROTECTED_DISPATCH_WARNING;
  let protectedMain = false;
  if (process.env.INVOCATION_ID) {
    const probe = spawnSync("systemctl", ["--user", "show", "-p", "MainPID", "--value", unit], {
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
    });
    const mainPid = Number((probe.stdout ?? "").trim());
    protectedMain = !probe.error && probe.status === 0 && Number.isInteger(mainPid) && mainPid === process.pid;
  }
  systemdMainAnswers.set(unit, protectedMain);
  return protectedMain ? undefined : UNPROTECTED_DISPATCH_WARNING;
}

/** Test seam for the heartbeat cadence — production uses the constants above. */
export interface DispatchLifeSignOptions {
  heartbeatMs?: number;
  stuckAfterMs?: number;
  /** TE-0707: role-down retry cadence in ms — production uses ROLE_DOWN_BACKOFF_MS */
  roleDownBackoffMs?: number[];
}

interface ProcessActivityCounters {
  cpuTicks: number;
  ioBytes: number;
}

interface ProcessActivitySample {
  processes: Map<number, ProcessActivityCounters>;
  active: boolean;
  cpuDeltaTicks: number;
  ioDeltaBytes: number;
}

/** /proc/<pid> cumulative cpu and syscall-io counters — undefined when the process is gone. */
function processActivityCounters(pid: number, procRoot = "/proc"): ProcessActivityCounters | undefined {
  let stat: string;
  try {
    stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
  } catch {
    return undefined;
  }
  const close = stat.lastIndexOf(")");
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const cpuTicks = Number(fields[11] ?? 0) + Number(fields[12] ?? 0);
  let ioBytes = 0;
  try {
    for (const line of readFileSync(join(procRoot, String(pid), "io"), "utf8").split("\n")) {
      const m = /^(rchar|wchar):\s*(\d+)$/.exec(line);
      if (m) ioBytes += Number(m[2]);
    }
  } catch {
    // io is permission- or race-sensitive — cpu still counts as activity
  }
  if (!Number.isFinite(cpuTicks)) return undefined;
  return { cpuTicks, ioBytes };
}

/** TE-0473: a compact age for heartbeat lines and the seat card preview. */
function lifeAgeText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/** TE-0473: compact byte counts for the heartbeat's io delta. */
function lifeBytesText(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.floor(bytes))}B`;
  const kib = bytes / 1024;
  if (kib < 1024) return `${kib >= 10 ? Math.floor(kib) : kib.toFixed(1)}KiB`;
  const mib = kib / 1024;
  return `${mib >= 10 ? Math.floor(mib) : mib.toFixed(1)}MiB`;
}

export function isLegacyTeRunCommand(command: string): boolean {
  return LEGACY_TE_RUN_RE.test(command.trim());
}

/**
 * TE-0496: a spawned agent must not inherit the daemon's IDE-integration env.
 * When the daemon starts inside a Devin/Windsurf terminal it carries
 * WINDSURF_EXT_HOST_PID; after the IDE restarts that pid is dead and a
 * `devin -p` child reads it as a dead host and cancels its session at once.
 * Drop the whole IDE set, not only the session markers.
 */
const IDE_ENV_RE = /^(WINDSURF|VSCODE|ELECTRON|CHROME_DESKTOP|SBX_CHROME|CODEIUM)_/;
export function stripIdeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of Object.keys(out)) {
    if (IDE_ENV_RE.test(k) || k === "DEVIN_FD_PATH") delete out[k];
  }
  return out;
}

/** POSIX single-quote — the only safe way to nest a script in `bash -c '…'`. */
function shQuote(script: string): string {
  return `'${script.replace(/'/g, `'\\''`)}'`;
}

export function buildSpawnScript(command: string, source: "dispatch" | "run", nice = 0): string {
  let script = command;
  if (!command.includes("TE_PROMPT")) {
    script =
      source === "run" || PROMPT_ARG_TAIL_RE.test(command)
        ? `${command} "$TE_PROMPT"`
        : command;
  }
  // TE-0571: agents yield CPU. nice wraps a nested bash so compound
  // commands (`while …; do`, `a && b`) keep their shell meaning; the
  // inner bash still expands $TE_PROMPT from the inherited env.
  return nice > 0 ? `nice -n ${nice} bash -c ${shQuote(script)}` : script;
}

/** A process found in /proc — TE_* markers identify a spawned agent. */
export interface ProcScan {
  pid: number;
  ppid: number;
  started_at: string;
  item?: string;
  mode?: Mode;
  role?: "coder" | "reviewer";
  token?: string;
  /** TE-0383: the dispatcher run tag the tree was spawned under (TE_RUN) */
  run?: string;
  /** TE-0238: raw /proc/<pid>/cmdline (NUL-separated argv) — the agent check */
  cmdline?: string;
}

export interface DiscoverReattached {
  pid: number;
  id: string;
  session: string;
  claim: "adopted" | "none";
  token: boolean;
}

export interface DiscoverSkipped {
  pid: number;
  item?: string;
  reason: string;
}

export interface DiscoverReport {
  scanned: number;
  reattached: DiscoverReattached[];
  skipped: DiscoverSkipped[];
}

const SCAN_MODES = new Set(["work", "fix", "resume", REVIEW_MODE, "takeover", "mail"]);

/**
 * TE-0219: read /proc for agent processes — a spawned child carries TE_ITEM,
 * TE_MODE, TE_ROLE and its X-TE-Session token in TE_SESSION. Processes whose
 * environ is unreadable (another uid, gone mid-scan) come back unmarked.
 */
export function scanProcesses(procRoot = "/proc"): ProcScan[] {
  const out: ProcScan[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(procRoot);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const dir = join(procRoot, name);
    const scan: ProcScan = { pid: Number(name), ppid: 0, started_at: "" };
    try {
      scan.started_at = statSync(dir).mtime.toISOString();
      const env: Record<string, string> = {};
      for (const part of readFileSync(join(dir, "environ")).toString("latin1").split("\0")) {
        const eq = part.indexOf("=");
        if (eq > 0) env[part.slice(0, eq)] = part.slice(eq + 1);
      }
      scan.ppid = Number(/^PPid:\s*(\d+)$/m.exec(readFileSync(join(dir, "status"), "utf8"))?.[1] ?? 0);
      if (env.TE_ITEM) scan.item = env.TE_ITEM;
      if (env.TE_MODE && SCAN_MODES.has(env.TE_MODE)) scan.mode = env.TE_MODE as Mode;
      if (env.TE_ROLE === "coder" || env.TE_ROLE === "reviewer") scan.role = env.TE_ROLE;
      if (env.TE_SESSION) scan.token = env.TE_SESSION;
      if (env.TE_RUN) scan.run = env.TE_RUN;
    } catch {
      // unreadable or exited mid-scan — stays unmarked
    }
    try {
      scan.cmdline = readFileSync(join(dir, "cmdline")).toString("latin1");
    } catch {
      // gone or unreadable — the agent check treats it as unverifiable
    }
    out.push(scan);
  }
  return out;
}

/** /proc/<pid>/cmdline — undefined when the process is gone or unreadable. */
function procCmdline(pid: number, procRoot = "/proc"): string | undefined {
  try {
    return readFileSync(join(procRoot, String(pid), "cmdline")).toString("latin1");
  } catch {
    return undefined;
  }
}

/**
 * A shell child shows its argv early, then execs the real command — a read
 * that lands inside exec() comes back empty even though the process is
 * alive, and the agent check would skip a real orphan as not_an_agent.
 * Retry an empty read for a short while; a process that is gone
 * (undefined) is not retried.
 */
async function procCmdlineSettled(pid: number, procRoot = "/proc"): Promise<string | undefined> {
  for (let i = 0; i < 50; i++) {
    const cmdline = procCmdline(pid, procRoot);
    if (cmdline === undefined || cmdline.length > 0) return cmdline;
    await new Promise((r) => setTimeout(r, 10));
  }
  return "";
}

/**
 * TE-0238: a marked root counts as an agent only when an argv token's
 * basename names a configured agent command. The TE_* env propagates to
 * every descendant, so a helper (dev server, watcher) that outlived its
 * agent still looks marked — its cmdline names its own binary instead.
 */
export function cmdlineMatchesAgent(
  cmdline: string | undefined,
  agentNames: ReadonlySet<string>,
): boolean {
  if (!cmdline) return false;
  for (const token of cmdline.split(/[\s\0]+/)) {
    if (!token) continue;
    const base = basename(token).replace(/\.[A-Za-z0-9]+$/, "");
    if (agentNames.has(base)) return true;
  }
  return false;
}

/**
 * TE-0229: the last n lines of a file, read in tail chunks so a large run
 * log never loads whole. A trailing partial line (still being written)
 * counts as a line.
 */
function tailLines(path: string, n: number): string[] {
  const { size } = statSync(path);
  if (size === 0) return [];
  const fd = openSync(path, "r");
  try {
    let end = size;
    let buf = Buffer.alloc(0);
    let breaks = 0;
    while (end > 0 && breaks <= n) {
      const start = Math.max(0, end - 64 * 1024);
      const chunk = Buffer.alloc(end - start);
      readSync(fd, chunk, 0, chunk.length, start);
      for (const byte of chunk) if (byte === 0x0a) breaks++;
      buf = Buffer.concat([chunk, buf]);
      end = start;
    }
    const lines = buf.toString("utf8").split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-n);
  } finally {
    closeSync(fd);
  }
}

/** TE-0383: per-process counter behind each dispatcher instance's runTag */
let dispatchRunSeq = 0;

export class Dispatcher {
  private children = new Map<string, ActiveChild>();
  private failures = new Map<string, number>();
  private fixes = new Map<string, number>();
  private triedVersions = new Map<string, number>();
  /** failed runs per item — two in a row set dispatch_blocked (TE-0208) */
  private itemFailures = new Map<string, number>();
  /** TE-0877: item → reviewer command → failed runs on that item — a command
   *  exhausted on one item can still serve another, and the item breaker waits
   *  while a permitted reviewer can still retry there */
  private reviewerItemFailures = new Map<string, Map<string, number>>();
  /** TEO-0018: batch id → member item id → failed runs during that night */
  private batchFailures = new Map<string, Map<string, number>>();
  /** TEO-0018: uppercased item id → why an offline machine keeps it waiting this sweep */
  private batchOfflineBlocks = new Map<string, string>();
  /** automatic review blocks currently being lifted because an unexhausted reviewer exists */
  private reviewerBlockLifts = new Set<string>();
  /** session ids this dispatcher opened — resume trusts only these (TE-0208) */
  private mintedIds = new Set<string>();
  /** TE-0423: item → earliest re-pick ms (this clock) — a swept claim's release sets it */
  private retryUntil = new Map<string, number>();
  /** TE-0484: items pushed with --now that still wait for their over-cap run */
  private pushNow = new Set<string>();
  /** dispatch.agents entries filtered as legacy te run commands (TE-0208) */
  private configWarnings: string[] = [];
  private pendingClaim?: string;
  /** set by the pause lever (TE-0209) — reported through status().why_idle */
  pausedReason?: string;
  private eventLog: Array<{ kind: string; at: string; data: Record<string, unknown> }> = [];
  /** TE-0678: mandate id → in-scope item id → the board fingerprint its last seat run saw */
  private seatState = new Map<string, Record<string, string>>();
  /** TEO-0010: mandate id → the scope text that seatState, holds and retry memory belong to */
  private seatScopes = new Map<string, string>();
  /** TE-0679: mandate id → item id → no-progress strikes under stop.no_progress */
  private seatNoProgress = new Map<string, Map<string, number>>();
  /** TE-0679: mandate id → item id → the board fingerprint it was held at */
  private seatHolds = new Map<string, Map<string, string>>();
  /** TE-0594: live steward runs by run id — one seat session per mandate at a time */
  private stewardRuns = new Map<string, StewardChild>();
  private stewardSeq = 0;
  /** TE-0684: mandate id → consecutive failed seat runs and the earliest retry */
  private seatRetry = new Map<string, { count: number; nextAt: number }>();
  /** TE-0289: items whose conversation probe is running */
  private conversationProbing = new Set<string>();
  /** TE-0289: items mid stop+resume — the next sweep skips them */
  private resumeInFlight = new Set<string>();
  /** TE-0571: run.nice resolved once — {value: nice to apply, unavailable: configured but no nice} */
  private niceSetting?: { value: number; unavailable: boolean };
  private niceUnavailableNoted = false;
  private enabled: boolean;
  private maxIssues: number;
  private filter: DispatchFilter;
  private baseUrl?: string;
  /** the store's clock — sweeps, admission and record stamps read it (TE-0310);
   *  real-time wait deadlines keep Date.now() — a pinned test clock must not stall them */
  private readonly clock: Clock;
  /** TE-0383: stamped as TE_RUN into every spawned child so a marked tree is
   *  attributable to this dispatcher — the stop sweep kills only its own tag
   *  and untagged strays, never a foreign run's tree that shares the item id */
  private readonly runTag = `run-${process.pid}-${++dispatchRunSeq}`;
  /** TE-0473: heartbeat cadence and the no-activity threshold behind possibly_stuck */
  private readonly lifeHeartbeatMs: number;
  private readonly lifeStuckAfterMs: number;
  /** TE-0707: role → automatic down state — three failed runs in a row mark
   *  the role down; dispatch itself stays enabled and healthy roles keep working */
  private roleDowns = new Map<string, RoleDown>();
  /** TE-0872: reviewer command → automatic down state; one backup can stay up while the default is down */
  private commandDowns = new Map<string, CommandDown>();
  /** TE-0872: reviewer command → consecutive failure count */
  private commandFailures = new Map<string, number>();
  /** TE-0707: down subject → items whose failures fed the current consecutive streak */
  private roleStreakItems = new Map<string, Set<string>>();
  /** TE-0707: down subjects whose one backoff probe run is in flight */
  private downProbing = new Set<string>();
  /** TE-0825: the opener-skill author — ticks with dispatch, stops with stopAll */
  private readonly openerAuthor: OpenerAuthorRunner;
  /** TE-0707: retry cadence for a down role — [15, 30, 60] minutes in production */
  private readonly roleDownBackoffMs: number[];

  constructor(
    private wsr: WorkspaceRuntime,
    private sessions: SessionRegistry,
    private home: string,
    private onEvent?: (kind: string, data: Record<string, unknown>) => void,
    /** the port this daemon means to bind — seeds agent URLs until setBaseUrl */
    private preferredPort?: number,
    lifeSign: DispatchLifeSignOptions = {},
  ) {
    this.clock = wsr.store.clock;
    this.lifeHeartbeatMs = lifeSign.heartbeatMs ?? LIFE_HEARTBEAT_MS;
    this.lifeStuckAfterMs = lifeSign.stuckAfterMs ?? LIFE_STUCK_AFTER_MS;
    this.roleDownBackoffMs = lifeSign.roleDownBackoffMs ?? ROLE_DOWN_BACKOFF_MS;
    const cfg = wsr.ws.config.dispatch;
    this.enabled = cfg?.enabled ?? false;
    this.maxIssues = effectiveDispatchMaxIssues(cfg, home, wsr.ws.name);
    try {
      this.filter = parseDispatchFilter(cfg?.filter ?? "");
    } catch {
      this.filter = parseDispatchFilter("");
    }
    // TE-0223: runtime state saved on every change wins over the
    // workspace.yaml defaults; an absent or corrupt file keeps them.
    const saved = this.loadState();
    if (saved) {
      if (typeof saved.enabled === "boolean") this.enabled = saved.enabled;
      if (typeof saved.filter === "string") {
        try {
          this.filter = parseDispatchFilter(saved.filter);
        } catch {
          // a filter the current parser rejects keeps the config one
        }
      }
      if (typeof saved.paused === "string") this.pausedReason = saved.paused;
      for (const [map, savedCounts] of [
        [this.fixes, saved.fixes],
        [this.triedVersions, saved.tried_versions],
        [this.itemFailures, saved.item_failures],
        [this.retryUntil, saved.retry_until],
      ] as const) {
        for (const [id, count] of Object.entries(savedCounts ?? {})) {
          if (typeof count === "number" && Number.isFinite(count)) map.set(id, count);
        }
      }
      for (const [id, counts] of Object.entries(saved.reviewer_item_failures ?? {})) {
        if (!counts || typeof counts !== "object" || Array.isArray(counts)) continue;
        const clean = new Map<string, number>();
        for (const [command, count] of Object.entries(counts)) {
          if (command && typeof count === "number" && Number.isFinite(count)) clean.set(command, count);
        }
        if (clean.size) this.reviewerItemFailures.set(id, clean);
      }
      for (const [batchId, counts] of Object.entries(saved.batch_failures ?? {})) {
        if (!counts || typeof counts !== "object" || Array.isArray(counts)) continue;
        const clean = new Map<string, number>();
        for (const [itemId, count] of Object.entries(counts)) {
          if (itemId && typeof count === "number" && Number.isFinite(count)) clean.set(itemId, count);
        }
        if (clean.size) this.batchFailures.set(batchId, clean);
      }
      for (const id of saved.minted_ids ?? []) {
        if (typeof id === "string") this.mintedIds.add(id);
      }
      for (const id of saved.push_now ?? []) {
        if (typeof id === "string") this.pushNow.add(id);
      }
      for (const [mandateId, fps] of Object.entries(saved.seat_state ?? {})) {
        if (!fps || typeof fps !== "object" || Array.isArray(fps)) continue;
        const clean: Record<string, string> = {};
        for (const [itemId, fp] of Object.entries(fps)) {
          if (typeof fp === "string") clean[itemId] = fp;
        }
        this.seatState.set(mandateId, clean);
      }
      for (const [mandateId, scope] of Object.entries(saved.seat_scopes ?? {})) {
        if (typeof scope === "string") this.seatScopes.set(mandateId, scope);
      }
      for (const [mandateId, counts] of Object.entries(saved.seat_no_progress ?? {})) {
        if (!counts || typeof counts !== "object" || Array.isArray(counts)) continue;
        const clean = new Map<string, number>();
        for (const [itemId, n] of Object.entries(counts)) {
          if (typeof n === "number" && Number.isFinite(n)) clean.set(itemId, n);
        }
        this.seatNoProgress.set(mandateId, clean);
      }
      for (const [mandateId, held] of Object.entries(saved.seat_held ?? {})) {
        if (!held || typeof held !== "object" || Array.isArray(held)) continue;
        const clean = new Map<string, string>();
        for (const [itemId, fp] of Object.entries(held)) {
          if (typeof fp === "string") clean.set(itemId, fp);
        }
        this.seatHolds.set(mandateId, clean);
      }
      for (const [role, down] of Object.entries(saved.role_downs ?? {})) {
        if (!down || typeof down !== "object" || Array.isArray(down)) continue;
        if (typeof down.cause !== "string" || typeof down.since !== "string") continue;
        this.roleDowns.set(role, {
          role: role === "reviewer" ? "reviewer" : "coder",
          cause: down.cause,
          since: down.since,
          retries: typeof down.retries === "number" && Number.isFinite(down.retries) ? down.retries : 0,
          next_retry_at: typeof down.next_retry_at === "string" ? down.next_retry_at : down.since,
        });
      }
      for (const [key, down] of Object.entries(saved.command_downs ?? {})) {
        if (!key || !down || typeof down !== "object" || Array.isArray(down)) continue;
        if (typeof down.cause !== "string" || typeof down.since !== "string") continue;
        const coderKey = key.startsWith("coder:");
        const command = coderKey ? key.slice("coder:".length) : key;
        if (!command) continue;
        this.commandDowns.set(key, {
          role: coderKey ? "coder" : "reviewer",
          command,
          cause: down.cause,
          since: down.since,
          retries: typeof down.retries === "number" && Number.isFinite(down.retries) ? down.retries : 0,
          next_retry_at: typeof down.next_retry_at === "string" ? down.next_retry_at : down.since,
        });
      }
      const initialCommands = this.resolveCommands();
      const legacyReviewerDown = this.roleDowns.get("reviewer");
      if (legacyReviewerDown && saved.command_downs === undefined) {
        for (const entry of initialCommands.reviewers) {
          this.commandDowns.set(entry.command, { ...legacyReviewerDown, command: entry.command });
        }
      }
      // TEO-0005: coder role markers written before per-command state existed
      // become a down mark on every configured coder command — conservative,
      // and the empty command_downs object cannot mean a coder prune there
      const legacyCoderDown = this.roleDowns.get("coder");
      const hasCoderCommandDowns = [...this.commandDowns.values()].some((down) => down.role === "coder");
      if (legacyCoderDown && !hasCoderCommandDowns) {
        for (const entry of initialCommands.coders) {
          this.commandDowns.set(this.commandStateKey("coder", entry.command), {
            ...legacyCoderDown,
            role: "coder",
            command: entry.command,
          });
        }
      }
      if (initialCommands.coderConfigValid) {
        this.pruneCommandState("coder", initialCommands.coders);
      }
      if (initialCommands.reviewerConfigValid) {
        this.pruneCommandState("reviewer", initialCommands.reviewers);
      }
      // TE-0711: restored memory for an item the workspace no longer has —
      // or one that closed while the daemon was down — is stale at birth
      this.pruneItemMemory();
    }
    // TE-0208: a legacy te run command in dispatch.agents is filtered — never
    // silently. One event and a status warning name every dropped entry.
    for (const agent of cfg?.agents ?? []) {
      if (!isLegacyTeRunCommand(agent.command)) continue;
      const warning = `dispatch.agents ${agent.role} command '${agent.command}' is a legacy te run — ignored`;
      this.configWarnings.push(warning);
      this.emit("dispatch_config", { warning });
    }
    // TE-0825: the opener-skill author shares this dispatcher's clock, bus
    // channel and lifecycle — it ticks even while dispatch itself is off
    this.openerAuthor = new OpenerAuthorRunner({
      wsr: this.wsr,
      home: this.home,
      clock: this.clock,
      // bus channel only — author notes are not dispatch events
      notify: (kind, data) => this.onEvent?.(kind, data),
      baseUrl: () =>
        this.baseUrl ??
        (() => {
          const port =
            this.preferredPort ??
            readDaemonInfo(this.home)?.port ??
            (Number(process.env.TE_PORT) || 0);
          return port > 0 ? `http://127.0.0.1:${port}` : undefined;
        })(),
    });
  }

  /** TE-0825: the human's `te skills --author` — start an opener-author run now. */
  requestOpenerAuthor(): { accepted: boolean; note: string } {
    return this.openerAuthor.requestOpenerAuthor();
  }

  private stateFile(): string {
    return join(this.home, "dispatch", `${this.wsr.ws.name}.json`);
  }

  private loadState(): DispatchPersistedState | undefined {
    let raw: string;
    try {
      raw = readFileSync(this.stateFile(), "utf8");
    } catch {
      return undefined;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      return parsed as DispatchPersistedState;
    } catch {
      return undefined;
    }
  }

  /**
   * TE-0223: every runtime-state change lands on disk at once — a restart
   * must never lose enabled, pause, the filter or the retry counters.
   * A failed write is reported, never thrown: dispatch keeps running.
   */
  private persist(): void {
    const state: DispatchPersistedState = {
      enabled: this.enabled,
      max_issues: this.maxIssues,
      filter: this.filter.raw,
      paused: this.pausedReason ?? null,
      fixes: Object.fromEntries(this.fixes),
      tried_versions: Object.fromEntries(this.triedVersions),
      item_failures: Object.fromEntries(this.itemFailures),
      reviewer_item_failures: Object.fromEntries(
        [...this.reviewerItemFailures].map(([id, counts]) => [id, Object.fromEntries(counts)]),
      ),
      batch_failures: Object.fromEntries(
        [...this.batchFailures].map(([id, counts]) => [id, Object.fromEntries(counts)]),
      ),
      minted_ids: [...this.mintedIds],
      retry_until: Object.fromEntries(this.retryUntil),
      push_now: [...this.pushNow],
      // the claim cap guard reads this — a --now run's own claim is the one
      // deliberate overrun; every other dispatch claim still stops at the cap
      now_runs: [...this.children.values()].filter((e) => e.now).map((e) => e.id),
      seat_state: Object.fromEntries(this.seatState),
      seat_scopes: Object.fromEntries(this.seatScopes),
      seat_no_progress: Object.fromEntries(
        [...this.seatNoProgress].map(([mandateId, counts]) => [mandateId, Object.fromEntries(counts)]),
      ),
      seat_held: Object.fromEntries(
        [...this.seatHolds].map(([mandateId, held]) => [mandateId, Object.fromEntries(held)]),
      ),
      role_downs: Object.fromEntries(
        [...this.roleDowns].map(([role, down]) => [
          role,
          { cause: down.cause, since: down.since, retries: down.retries, next_retry_at: down.next_retry_at },
        ]),
      ),
      command_downs: Object.fromEntries(
        [...this.commandDowns].map(([command, down]) => [
          command,
          { cause: down.cause, since: down.since, retries: down.retries, next_retry_at: down.next_retry_at },
        ]),
      ),
    };
    try {
      writeFileAtomicSync(this.stateFile(), `${JSON.stringify(state, null, 2)}\n`);
    } catch (e) {
      this.emit("dispatch_persist_error", { error: (e as Error).message });
    }
  }

  setBaseUrl(url: string): void {
    this.baseUrl = url;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    if (on && !this.enabled) {
      this.triedVersions.clear();
    }
    // TE-0209: "on" also lifts a pause — one obvious way to resume
    if (on) this.pausedReason = undefined;
    this.enabled = on;
    this.persist();
  }

  update(patch: DispatchUpdate): void {
    // validate everything before mutating: the resulting filter decides
    // whether enabling is even allowed — a blank filter admits nothing,
    // so turning dispatch on with one is always a mistake
    const nextFilter =
      patch.filter !== undefined ? parseDispatchFilter(patch.filter) : this.filter;
    if (patch.enabled === true && !nextFilter.raw) {
      throw new ValidationError(
        "dispatch needs a filter to start — a blank one admits nothing; set a selector first (e.g. \"SE-01xx:inreview, Plan PL-1032:ready\")",
      );
    }
    if (patch.max_issues !== undefined) {
      if (!Number.isInteger(patch.max_issues) || patch.max_issues < 1) {
        throw new ValidationError("max_issues must be an integer >= 1");
      }
      this.maxIssues = patch.max_issues;
    }
    if (patch.filter !== undefined) {
      this.filter = nextFilter;
      this.triedVersions.clear();
    }
    if (patch.enabled !== undefined) {
      this.setEnabled(patch.enabled);
    }
    this.persist();
  }

  stopAll(): void {
    for (const active of this.children.values()) {
      active.child?.kill();
      if (active.token && this.baseUrl) {
        void this.closeRemoteSession(this.baseUrl, active.token);
      }
    }
    this.children.clear();
    // TE-0707: every probe run stopped — the backoff window reopens at once
    this.downProbing.clear();
    // TE-0594: steward runs are short decision calls — they stop with the team
    for (const run of this.stewardRuns.values()) {
      // TE-0684: a deliberate kill is neutral — no retry backoff, no
      // fingerprints committed; the exit handler reads exitNote
      run.exitNote ??= "dispatcher stopped";
      run.child?.kill();
    }
    this.stewardRuns.clear();
    this.pendingClaim = undefined;
    // TE-0825: an in-flight author run stops with the team — no ledger stamp
    this.openerAuthor.stop();
    // TE-0484: drop the now_runs claim exemptions with the children they name
    this.persist();
  }

  // ---- forced correction levers (TE-0209) — the human's hand on dispatch --

  private persistLever(action: string, note: string, item?: string): void {
    void this.wsr.store
      .logEvent({
        ts: this.clock.iso(),
        actor: "human",
        action,
        ...(item ? { item } : {}),
        note,
      })
      .catch(() => {});
  }

  /** Stop new starts at once; kill also stops the running children. */
  pause(reason?: string, kill = false): void {
    this.pausedReason = reason || "";
    this.emit("dispatch_pause", { reason: this.pausedReason, kill });
    this.persistLever("dispatch_pause", reason ? `paused: ${reason}` : "paused");
    if (kill) this.stopAll();
    this.persist();
  }

  unpause(): void {
    if (this.pausedReason === undefined) return;
    this.pausedReason = undefined;
    this.emit("dispatch_resume", {});
    this.persistLever("dispatch_resume", "resumed");
    this.persist();
    if (this.enabled) this.tick();
  }

  /** Persisted block — the human's version of the per-item breaker.
   *  TE-0593: carries the mandate id when a mandate powers the block. */
  async blockItem(id: string, reason: string, mandate?: string, cost?: number): Promise<void> {
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const it = ops.index.get(id);
    if (!it) throw new NotFoundError(`no item '${id}'`);
    const m = await ops.mandateCheck(mandate, id, "block");
    await ops.store.perform(it.meta.id, it.meta.version, this.humanActor(), {
      type: "dispatch_block",
      reason,
    });
    await ops.mandateUsed(m, id, "block", cost);
    this.emit("dispatch_block", { id, reason });
  }

  async unblockItem(id: string, mandate?: string, cost?: number): Promise<void> {
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const it = ops.index.get(id);
    if (!it) throw new NotFoundError(`no item '${id}'`);
    const m = await ops.mandateCheck(mandate, id, "unblock");
    await ops.store.perform(it.meta.id, it.meta.version, this.humanActor(), {
      type: "dispatch_unblock",
    });
    await ops.mandateUsed(m, id, "unblock", cost);
    this.emit("dispatch_unblock", { id });
  }

  /**
   * TE-0236: queue one item for dispatch — the positive mirror of blockItem.
   * The flag lives on the item meta and clears on claim; a stale tried
   * marker at the current version would keep it down, so push lifts it.
   */
  async pushItem(id: string, opts: { now?: boolean } = {}): Promise<void> {
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const it = ops.index.get(id);
    if (!it) throw new NotFoundError(`no item '${id}'`);
    this.triedVersions.delete(id);
    // TE-0484: --now answers at once — run the same admission the next tick
    // will and refuse with the reason instead of queueing a run that cannot start
    if (opts.now) {
      const refusal = this.nowPushRefusal(it.meta.id);
      if (refusal) throw new ValidationError(`'${it.meta.id}' cannot start now — ${refusal}`);
    }
    this.persist();
    await ops.store.perform(it.meta.id, it.meta.version, this.humanActor(), {
      type: "dispatch_push",
    });
    if (opts.now) {
      this.pushNow.add(it.meta.id);
      this.persist();
    }
    this.emit("dispatch_push", { id: it.meta.id, ...(opts.now ? { now: true } : {}) });
  }

  async unpushItem(id: string): Promise<void> {
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const it = ops.index.get(id);
    if (!it) throw new NotFoundError(`no item '${id}'`);
    // TE-0484: a pending --now dies with its push — it must never fire later
    if (this.pushNow.delete(it.meta.id)) this.persist();
    await ops.store.perform(it.meta.id, it.meta.version, this.humanActor(), {
      type: "dispatch_unpush",
    });
    this.emit("dispatch_unpush", { id });
  }

  /**
   * TE-0591: a stopped item's uncommitted work becomes a WIP commit on its
   * te/<id> branch before the child goes away. Claim worktrees come first;
   * a worktree:false resource or a plain repos: checkout counts only when
   * it already sits on this item's branch — dispatch never switches a
   * shared checkout onto one.
   */
  private async commitStoppedWork(id: string, ops: WorkspaceOps): Promise<void> {
    const it = ops.index.get(id);
    const claim = it?.claim;
    if (!it || !claim) return;
    const dirs = new Set<string>();
    const addDir = (dir: string | undefined) => {
      if (dir !== undefined) dirs.add(dir);
    };
    for (const target of claim.targets) {
      const { resource } = parseTargetRef(target);
      const resourceConfig = this.wsr.ws.resources.get(resource);
      if (!resourceConfig || resourceConfig.config.kind !== "git") continue;
      if (resourceConfig.config.worktree === false) {
        addDir(claim.paths?.[resource] ?? resourceConfig.path);
        continue;
      }
      const repo = await repoForResource(this.wsr.ws, resource, this.home);
      if (repo && (await isRepo(repo))) {
        addDir(claim.paths?.[resource] ?? worktreePath(this.wsr.ws, id, resource));
      }
    }
    for (const dir of Object.values(claim.paths ?? {})) addDir(dir);
    const repoDirs = resolveRepoDirs(this.wsr.ws, this.home);
    for (const touch of it.meta.touches ?? []) {
      const repoName = touch.includes(":") ? touch.slice(0, touch.indexOf(":")) : touch;
      if (repoName) addDir(resolveRepoDir(this.wsr.ws, repoName, repoDirs, this.home));
    }
    const seen = new Set<string>();
    for (const dir of dirs) await this.commitItemBranchWork(id, dir, seen);
  }

  private async commitItemBranchWork(id: string, dir: string, seen: Set<string>): Promise<void> {
    if (!isAbsolute(dir)) return;
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    if (!(await isRepo(real)) || !(await isDirty(real))) return;
    const branch = (await git(real, ["branch", "--show-current"]).catch(() => "")).trim();
    if (itemOfWorkBranch(branch) !== id) return;
    await git(real, ["add", "-A"]);
    await git(real, ["commit", "-q", "-m", `wip: uncommitted work on ${id}`]);
  }

  /**
   * TE-0230: stop one active child — the per-item version of pause --kill.
   * A spawned child gets child.kill(); a rediscovered orphan has no
   * ChildProcess handle, so its pid gets SIGTERM. The minted session is
   * closed, a pending claim on the item is cleared and the item's version
   * goes into triedVersions so the next tick does not restart it. With
   * release=true the item's claim is freed too — only while it holds one
   * in a status release accepts (in_progress/waiting). TE-0591: block also
   * writes dispatch_blocked with the reason in the same call.
   */
  async stopItem(id: string, release = false, block?: string): Promise<void> {
    const active = this.children.get(id);
    if (!active) throw new NotFoundError(`no running dispatch for '${id}'`);
    const blockReason = block?.trim();
    if (block !== undefined && !blockReason) {
      throw new ValidationError("stop.block must be a non-empty reason");
    }
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    // the WIP commit runs before the kill: a commit that cannot be made
    // leaves the child alive and the work untouched for a retry
    await this.commitStoppedWork(id, ops);
    this.children.delete(id);
    if (active.probeKey) this.downProbing.delete(active.probeKey);
    if (this.pendingClaim === id) this.pendingClaim = undefined;
    this.killMarkedTree(id, active);
    const it = ops.index.get(id);
    const canRelease =
      release &&
      it !== undefined &&
      it.claim != null &&
      (it.meta.status === PROGRESS_STATUS || it.meta.status === AWAIT_STATUS);
    try {
      if (canRelease) await ops.release(id, "human");
      if (blockReason) await this.blockItem(id, blockReason);
    } finally {
      // the tried marker lands after the release — release bumps the
      // version and collectBoard drops a marker that names a stale one
      const version = ops.index.get(id)?.meta.version;
      if (version !== undefined) this.triedVersions.set(id, version);
      this.persist();
      const cleanup =
        active.token && this.baseUrl
          ? this.closeRemoteSession(this.baseUrl, active.token)
          : Promise.resolve();
      void cleanup.finally(() => this.persist());
      if (active.sessionId) this.sessions.disconnect(active.sessionId);
      this.emit("dispatch_stop", { id, pid: active.pid, release, ...(blockReason ? { block: blockReason } : {}) });
      const note = [release ? "stopped + claim released" : STOPPED_TEXT];
      if (blockReason) note.push(`blocked: ${blockReason}`);
      this.persistLever("dispatch_stop", note.join(" · "), id);
    }
  }

  /**
   * Kill the child's whole marked tree (TE-0238): every descendant inherited
   * TE_ITEM; a survivor would be rediscovered as the agent. Shared by the
   * per-item stop and the TE-0289 stop-for-resume.
   */
  private killMarkedTree(id: string, active: ActiveChild): void {
    if (active.child) {
      active.child.kill();
    } else if (active.pid > 0) {
      try {
        process.kill(active.pid, "SIGTERM");
      } catch {
        // already gone — the next reap probe would have caught it
      }
    }
    // TE-0383: kill only this tree's run — a foreign dispatcher can mark a
    // tree under the same item id (a second daemon, a parallel test run),
    // and an untagged proc is a stray the old sweep would also have caught
    const tag = active.run ?? this.runTag;
    for (const p of scanProcesses()) {
      if (p.item !== id || p.pid === process.pid || p.pid === active.pid) continue;
      if (p.run && p.run !== tag) continue;
      try {
        process.kill(p.pid, "SIGTERM");
      } catch {
        // gone mid-sweep — the next discover run would have caught it
      }
    }
  }

  /**
   * Clear the in-memory triedVersions, fix count and per-item failure count
   * for one item so a repaired environment can retry clean. A persisted
   * dispatch_blocked stays — that is the unblock lever's job.
   */
  async resetItem(id: string): Promise<void> {
    this.triedVersions.delete(id);
    this.fixes.delete(id);
    this.itemFailures.delete(id);
    this.reviewerItemFailures.delete(id);
    this.retryUntil.delete(id);
    this.persist();
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const it = ops.index.get(id);
    if (!it) throw new NotFoundError(`no item '${id}'`);
    await ops.store.perform(it.meta.id, it.meta.version, this.humanActor(), {
      type: "dispatch_reset",
    });
    this.emit("dispatch_reset", { id });
  }

  private humanActor() {
    return { kind: "human" as const, session: "human", machine: this.wsr.store.machine };
  }

  private resolveCommands(): ResolvedCommands {
    let runCfg = RunConfig.parse({});
    let machineRunValid = true;
    try {
      const machineCfg = loadMachineConfig(this.home);
      runCfg = RunConfig.parse(machineCfg.run ?? {});
    } catch {
      machineRunValid = false;
      runCfg = RunConfig.parse({});
    }
    const configuredAgents = (this.wsr.ws.config.dispatch?.agents ?? []).filter(
      (agent) => !isLegacyTeRunCommand(agent.command),
    );
    // TE-0225: every non-legacy entry stays a candidate — the pick chooses
    // one per item; the machine.yaml run: block fills a role with no entry
    // TE-0386 / K4: every command becomes an Actor once, here — admission
    // reads the Actor's tier, model, role and domain access, never the
    // command string or machine.yaml again
    const machine = this.wsr.store.machine;
    const toActor = (command: string, role: "coder" | "reviewer", tier?: Tier): Actor =>
      actorOfCommand(command, {
        machine,
        role,
        ...(tier ? { tier } : {}),
        ...(runCfg.exclude_domains ? { exclude_domains: runCfg.exclude_domains } : {}),
      });
    const coders: ResolvedCommand[] = configuredAgents
      .filter((agent) => agent.role === "coder")
      .map((agent) => ({
        command: agent.command,
        source: "dispatch",
        tier: agent.tier,
        actor: toActor(agent.command, "coder", agent.tier),
      }));
    const reviewers: ResolvedCommand[] = configuredAgents
      .filter((agent) => agent.role === "reviewer")
      .map((agent) => ({
        command: agent.command,
        source: "dispatch",
        tier: agent.tier,
        actor: toActor(agent.command, "reviewer", agent.tier),
      }));
    const workspaceCodersConfigured = coders.length > 0;
    if (!coders.length) {
      for (const entry of runCoderCommands(runCfg)) {
        coders.push({
          command: entry.command,
          source: "run",
          ...(entry.tier ? { tier: entry.tier } : {}),
          actor: toActor(entry.command, "coder", entry.tier),
        });
      }
    }
    const workspaceReviewersConfigured = reviewers.length > 0;
    if (!reviewers.length) {
      for (const command of runReviewerCommands(runCfg)) {
        reviewers.push({
          command,
          source: "run",
          actor: toActor(command, "reviewer"),
        });
      }
    }
    return {
      coders,
      reviewers,
      fixRounds: runCfg.fix_rounds,
      defaultConcurrency: defaultDispatchConcurrency(this.home),
      coderConfigValid: workspaceCodersConfigured || machineRunValid,
      reviewerConfigValid: workspaceReviewersConfigured || machineRunValid,
      ...(runCfg.coder_resume_command ? { coderResume: runCfg.coder_resume_command } : {}),
      ...(runCfg.reviewer_resume_command ? { reviewerResume: runCfg.reviewer_resume_command } : {}),
      ...(runCfg.steward ? { steward: runCfg.steward } : {}),
    };
  }

  /**
   * TE-0386 / K4: the command behind the actor the pick qualified — the
   * pick's actor is an object from this resolve pass, so identity finds it.
   * A pick with no actor (a caller that gave no admission context) falls
   * back to the role's first entry.
   */
  private commandForActor(
    pool: ResolvedCommand[],
    actor: Actor | undefined,
  ): ResolvedCommand | undefined {
    return (actor ? pool.find((entry) => entry.actor === actor) : undefined) ?? pool[0];
  }

  /** TE-0877: the review-item fields the reviewer permission reads. */
  private reviewerItemSnapshot(ops: WorkspaceOps, id: string): RunItem | undefined {
    const indexed = ops.index.get(id);
    if (!indexed) return undefined;
    const policy = ops.dispatchPolicy(indexed);
    return {
      id: indexed.meta.id,
      status: indexed.meta.status,
      title: indexed.meta.title,
      ...(indexed.meta.domains !== undefined ? { domains: indexed.meta.domains } : {}),
      ...(policy.tier !== undefined ? { tier: policy.tier } : {}),
      ...(policy.review_depth !== undefined ? { review_depth: policy.review_depth } : {}),
      ...(indexed.meta.submitted_model !== undefined ? { submitted_model: indexed.meta.submitted_model } : {}),
      ...(indexed.meta.reviewer_selection !== undefined
        ? { reviewer_selection: indexed.meta.reviewer_selection }
        : {}),
    };
  }

  /** TE-0877: the configured reviewers this item permits — down state is availability, not permission. */
  private permittedReviewerCommands(item: RunItem, reviewers: ResolvedCommand[]): ResolvedCommand[] {
    if (item.reviewer_selection?.kind === "human") return [];
    return reviewers.filter((entry) => {
      if (actorDomainRefusal(entry.actor, item)) return false;
      return item.reviewer_selection
        ? selectionMatchesCommandActor(item.reviewer_selection, entry.actor)
        : reviewerModelAllowed(entry.actor.model, item, this.wsr.ws.config.review_models);
    });
  }

  /**
   * TE-0877: a reviewer failure is not yet the item's fault while a permitted
   * command has not exhausted its two item runs. A down command still counts:
   * its down state is not a failure on this item, and its recovery can still
   * review it.
   */
  private unexhaustedPermittedReviewerExists(
    itemId: string,
    ops: WorkspaceOps,
    resolved = this.resolveCommands(),
  ): boolean {
    const item = this.reviewerItemSnapshot(ops, itemId);
    if (!item) return false;
    const counts = this.reviewerItemFailures.get(itemId);
    return this.permittedReviewerCommands(item, resolved.reviewers).some(
      (entry) => (counts?.get(entry.command) ?? 0) < 2,
    );
  }

  /**
   * TE-0879: repair an automatic review block that violates the backup rule.
   * The block is valid only after every permitted reviewer has exhausted its
   * two item runs; while one can still retry the block lifts and the normal
   * queue can wait for that reviewer or try it after recovery.
   */
  private liftUnexhaustedReviewerBlocks(
    items: RunItem[],
    ops: WorkspaceOps,
    resolved: ResolvedCommands,
  ): void {
    for (const item of items) {
      if (item.status !== REVIEW_STATUS || item.ai_review) continue;
      const block = ops.index.get(item.id)?.meta.dispatch_blocked;
      if (!isAutomaticItemBlock(block)) continue;
      if (this.reviewerBlockLifts.has(item.id)) continue;
      if (!this.unexhaustedPermittedReviewerExists(item.id, ops, resolved)) continue;
      this.reviewerBlockLifts.add(item.id);
      void (async () => {
        try {
          const current = ops.index.get(item.id);
          const currentBlock = current?.meta.dispatch_blocked;
          if (!current || !isAutomaticItemBlock(currentBlock)) return;
          if (!this.unexhaustedPermittedReviewerExists(item.id, ops)) return;
          await ops.store.perform(current.meta.id, current.meta.version, this.daemonActor(), {
            type: "dispatch_unblock",
          });
          await this.wsr.store.annotate(item.id, {
            heading: "Log",
            lines: [
              `- ${this.clock.iso()} daemon unblocked — a permitted reviewer can still retry this item`,
            ],
          });
        } catch {
          // a version race or a concurrent edit can refuse the unblock; the next tick judges a remaining block again
        } finally {
          this.reviewerBlockLifts.delete(item.id);
        }
      })();
    }
  }

  private noteReviewerItemFailure(itemId: string, command: string): void {
    const counts = this.reviewerItemFailures.get(itemId) ?? new Map<string, number>();
    counts.set(command, (counts.get(command) ?? 0) + 1);
    this.reviewerItemFailures.set(itemId, counts);
  }

  /** TE-0877: count the run against the item, but hold its breaker while a permitted backup can still retry it. */
  private recordRunItemFailure(
    role: "coder" | "reviewer",
    itemId: string,
    why: string,
    command: string,
    ops: WorkspaceOps,
  ): void {
    if (role !== "reviewer") {
      this.recordItemFailure(itemId, why);
      return;
    }
    this.noteReviewerItemFailure(itemId, command);
    this.recordItemFailure(itemId, why, this.unexhaustedPermittedReviewerExists(itemId, ops));
  }

  /**
   * TE-0877: two failures on one item exhaust a reviewer command for that
   * item only. The next pick uses the first permitted backup admission
   * accepts; the command itself stays available for other items and its
   * global down rule still needs its own three-failure streak.
   */
  private reviewerCommandForItem(
    pick: Pick,
    item: RunItem | undefined,
    pool: ResolvedCommand[],
    admission: AdmissionContext,
  ): ResolvedCommand | undefined {
    const chosen = this.commandForActor(pool, pick.actor);
    if (!chosen || pick.mode !== REVIEW_MODE || !item) return chosen;
    const counts = this.reviewerItemFailures.get(pick.id);
    const exhausted = (entry: ResolvedCommand) => (counts?.get(entry.command) ?? 0) >= 2;
    if (!exhausted(chosen)) return chosen;
    // An unexhausted permitted backup can still recover. While the item waits
    // for it, even a due down-probe of the exhausted reviewer is not its review run.
    const unexhaustedPermitted = this.permittedReviewerCommands(item, pool).some(
      (entry) => (counts?.get(entry.command) ?? 0) < 2,
    );
    // a down command whose backoff is due still owns its one probe run
    if (
      !unexhaustedPermitted &&
      this.commandDowns.has(this.commandStateKey("reviewer", chosen.command)) &&
      this.commandDownReason("reviewer", chosen.command) === undefined
    ) {
      return chosen;
    }
    for (const entry of pool) {
      if (entry.command === chosen.command || exhausted(entry)) continue;
      const answer = admit(item, entry.actor, REVIEW_MODE, admission);
      if (!answer.ok) continue;
      pick.actor = entry.actor;
      pick.reasons = answer.reasons;
      return entry;
    }
    if (unexhaustedPermitted) return undefined;
    return chosen;
  }

  private effectiveAgents(resolved: ResolvedCommands): DispatchAgent[] {
    const out: DispatchAgent[] = [];
    for (const entry of resolved.coders) {
      out.push({ role: "coder", command: entry.command, ...(entry.tier ? { tier: entry.tier } : {}) });
    }
    for (const entry of resolved.reviewers) {
      out.push({ role: "reviewer", command: entry.command, ...(entry.tier ? { tier: entry.tier } : {}) });
    }
    return out;
  }

  /**
   * Live-capacity window (TE-0206): a claim counts while its holder session
   * is live AND its last_seen is fresher than this. Active work keeps a
   * claim fresh through throttled touches; adopted-but-idle claims go stale.
   */
  private liveWindowMs(): number {
    return parseDuration(this.wsr.ws.config.live_claim_window);
  }

  private async runEverHeldItem(entry: ActiveChild): Promise<boolean> {
    if (entry.heldAtStart || entry.mode === "resume" || !entry.sessionId) return true;
    try {
      const log = new EventLog(
        join(this.wsr.ws.plansDir, "events"),
        this.wsr.store.machine,
        this.clock,
      );
      const { events } = await log.read();
      return events.some((event) => {
        if (event.item !== entry.id || event.action !== "claim") return false;
        return (event.session ?? event.actor) === entry.sessionId;
      });
    } catch {
      return true;
    }
  }

  private async runAskedItem(entry: ActiveChild): Promise<boolean> {
    if (!entry.sessionId) return false;
    try {
      const log = new EventLog(
        join(this.wsr.ws.plansDir, "events"),
        this.wsr.store.machine,
        this.clock,
      );
      const { events } = await log.read();
      return events.some((event) => {
        if (event.item !== entry.id || event.action !== "ask") return false;
        return (event.session ?? event.actor) === entry.sessionId;
      });
    } catch {
      return false;
    }
  }

  /**
   * TE-0655: a run whose log shows refused tool calls leaves one ## Log line
   * naming the refusal and the count — the devin print-mode warning carries
   * no command, tool name or args (D-0046), so the count is all the log can
   * honestly report. Best-effort like recordItemFailure: a missing item or
   * repo problem never breaks the reap.
   */
  private noteRefusedToolCalls(itemId: string, logPath: string | undefined, agent: string | undefined): void {
    if (!logPath || !existsSync(logPath)) return;
    let count = 0;
    try {
      count = (
        readFileSync(logPath, "utf8").match(/rejected a tool call that requires confirmation/g) ?? []
      ).length;
    } catch {
      return;
    }
    if (!count) return;
    const who = agent ?? "agent";
    void this.wsr.store
      .annotate(itemId, {
        heading: "Log",
        lines: [
          `- ${this.clock.iso()} ${who} refused ${count} tool call${count === 1 ? "" : "s"} needing confirmation`,
        ],
      })
      .catch(() => {});
  }

  /**
   * TE-0219: a rediscovered orphan has no ChildProcess handle — the pid
   * probe is its exit. Reaped like a normal exit: the token's session is
   * closed, and "gone with the item ready or in_progress and no submission"
   * counts as a failed run under the TE-0208 breaker (TE-0245: the outcome
   * decides, not the version — a handoff grew meta.attempts and is no
   * failure).
   */
  private reapAdoptedChildren(): void {
    for (const entry of [...this.children.values()]) {
      if (entry.child !== undefined || entry.pid <= 0 || pidAlive(entry.pid)) continue;
      this.children.delete(entry.id);
      if (entry.probeKey) this.downProbing.delete(entry.probeKey);
      if (this.pendingClaim === entry.id) this.pendingClaim = undefined;
      const baseline = entry.baselineAttempts ?? 0;
      const cleanup =
        entry.token && this.baseUrl
          ? this.closeRemoteSession(this.baseUrl, entry.token)
          : Promise.resolve();
      void cleanup.finally(() => {
        void (async () => {
          try {
            const current = new WorkspaceOps(
              this.wsr,
              this.sessions,
              this.wsr.links,
              this.home,
            ).index.get(entry.id);
            const askedDuringRun =
              current &&
              (current.meta.status === READY_STATUS || current.meta.status === PROGRESS_STATUS)
                ? await this.runAskedItem(entry)
                : false;
            this.noteRefusedToolCalls(
              entry.id,
              entry.log ?? this.latestLogPath(entry.id),
              entry.agent ?? (entry.command !== undefined ? agentName(entry.command) : undefined),
            );
            const unsubmitted =
              entry.mode !== REVIEW_MODE &&
              // TE-0289: a re-discovered mail child keeps TE_MODE=mail — its
              // exit is one-shot delivery, never a failed run
              entry.mode !== "mail" &&
              current &&
              !askedDuringRun &&
              (current.meta.attempts ?? 0) <= baseline &&
              (current.meta.status === READY_STATUS || current.meta.status === PROGRESS_STATUS);
            if (unsubmitted && (await this.runEverHeldItem(entry))) {
              this.triedVersions.set(entry.id, current.meta.version);
              this.recordItemFailure(entry.id, "discovered agent exited with no submission");
            } else if (!unsubmitted) {
              this.itemFailures.delete(entry.id);
              this.reviewerItemFailures.delete(entry.id);
            }
          } finally {
            this.persist();
          }
        })();
      });
      this.emit("dispatch_reaped", { id: entry.id, pid: entry.pid });
    }
  }

  /**
   * TE-0711: drop every per-item memory entry whose id is not an item of
   * this workspace or sits on a terminal status — restored state and
   * sweep memory must not keep failures (or retries, pushes and seat
   * fingerprints) of items that are gone or closed. minted_ids and
   * role_downs are keyed by session and role — never item ids.
   */
  private pruneItemMemory(): void {
    const index = this.wsr.store.idx;
    const stale = (id: string): boolean => {
      const it = index.get(id);
      return it === undefined || isTerminal(it.meta.status);
    };
    for (const map of [this.fixes, this.triedVersions, this.itemFailures, this.retryUntil] as const) {
      for (const id of map.keys()) {
        if (stale(id)) map.delete(id);
      }
    }
    for (const id of this.reviewerItemFailures.keys()) {
      if (stale(id)) this.reviewerItemFailures.delete(id);
    }
    for (const id of [...this.pushNow]) {
      if (stale(id)) this.pushNow.delete(id);
    }
    for (const [mandateId, fps] of this.seatState) {
      for (const itemId of Object.keys(fps)) {
        if (stale(itemId)) delete fps[itemId];
      }
      if (Object.keys(fps).length === 0) this.seatState.delete(mandateId);
    }
    for (const counts of this.seatNoProgress.values()) {
      for (const itemId of counts.keys()) {
        if (stale(itemId)) counts.delete(itemId);
      }
    }
    for (const held of this.seatHolds.values()) {
      for (const itemId of held.keys()) {
        if (stale(itemId)) held.delete(itemId);
      }
    }
  }

  private collectBoard(ops: WorkspaceOps, reapAdopted = true): {
    items: RunItem[];
    ready: string[];
    onlineIds: Set<string>;
    tried: Set<string>;
  } {
    // TE-0590: the report reads state only — it skips the reap, which
    // deletes dead children and persists failure memory
    if (reapAdopted) {
      this.reapAdoptedChildren();
      // TE-0711: a gone or closed item's memory is stale — sweep it
      this.pruneItemMemory();
    }
    const machine = this.wsr.store.machine;
    const now = this.clock.now();
    const windowMs = this.liveWindowMs();
    const onlineIds = new Set<string>();
    for (const [id, entry] of this.children) {
      // without the reap a dead orphan still sits in the map — count it
      // online only while its pid probe says it lives, same rule the reap uses
      if (reapAdopted || entry.child !== undefined || entry.pid <= 0 || pidAlive(entry.pid)) {
        onlineIds.add(id);
      }
    }
    if (this.pendingClaim) onlineIds.add(this.pendingClaim);
    const tried = new Set<string>();
    const items: RunItem[] = [];
    // TE-0344 touch_overlap: hold — ready-id → the in-flight claim holding
    // its paths; empty unless the workspace sets the setting
    const touchHeld = ops.touchHeldIds();
    // TEO-0017: batch membership — read once per board build so a batch:
    // filter clause matches; fresh each sweep, so a grown member joins the
    // dispatch set on the sweep after the growth write
    const batchMemberships = ops.batchMemberships();

    for (const indexed of ops.index.items.values()) {
      if (indexed.meta.archived) continue;
      const dead = indexed.claim ? ops.claimDead(indexed.claim) : false;
      if (
        indexed.meta.status === PROGRESS_STATUS &&
        indexed.claim &&
        this.sessions.claimIsLiveCapacity(indexed.claim, machine, windowMs, now)
      ) {
        onlineIds.add(indexed.meta.id);
        tried.add(indexed.meta.id);
      }
      const triedAtVersion = this.triedVersions.get(indexed.meta.id);
      if (triedAtVersion !== undefined) {
        if (triedAtVersion === indexed.meta.version) {
          tried.add(indexed.meta.id);
        } else {
          this.triedVersions.delete(indexed.meta.id);
        }
      }
      if (
        this.fixes.has(indexed.meta.id) &&
        (isTerminal(indexed.meta.status) ||
          indexed.meta.status === DRAFT_STATUS)
      ) {
        this.fixes.delete(indexed.meta.id);
      }
      // TE-0799: the effective delegation policy — min_tier folds into the
      // tier, review:deep rides to the review pick's model rule
      const policy = ops.dispatchPolicy(indexed);
      const batch_membership = batchMemberships.get(indexed.meta.id.toUpperCase());
      items.push({
        id: indexed.meta.id,
        status: indexed.meta.status,
        title: indexed.meta.title,
        type: indexed.meta.type,
        parent: indexed.meta.parent,
        domains: indexed.meta.domains,
        tier: policy.tier,
        min_tier: policy.min_tier,
        review_depth: policy.review_depth,
        autonomy: policy.autonomy,
        attempts: indexed.meta.attempts,
        dispatch_blocked: indexed.meta.dispatch_blocked,
        dispatch_push: indexed.meta.dispatch_push,
        drop_request: indexed.meta.drop_request,
        findings: indexed.meta.findings?.length,
        touch_held_by: touchHeld.get(indexed.meta.id),
        paused_by: indexed.paused_by,
        paused_status: indexed.paused_status,
        claim: indexed.claim ? { ...indexed.claim, dead } : null,
        ai_review: indexed.meta.ai_review,
        submitted_model: indexed.meta.submitted_model,
        reviewer_selection: indexed.meta.reviewer_selection,
        question: indexed.meta.question,
        ...ops.appSelectorScope(indexed),
        ...(batch_membership ? { batch_membership } : {}),
        waits_on: Array.isArray((indexed.meta as unknown as Record<string, unknown>).waits_on)
          ? ((indexed.meta as unknown as Record<string, unknown>).waits_on as unknown[]).filter(
              (x): x is string => typeof x === "string",
            )
          : undefined,
      });
    }

    const ready = ops.next(500).map((entry) => entry.meta.id);
    return { items, ready, onlineIds, tried };
  }

  /**
   * TE-0208 → TE-0386: the live view admit() needs — rebuilt per tick,
   * never cached. Every configured command is already an Actor on
   * `resolved`; the view adds dispatcher state, liveness and bounds.
   */
  private admissionCtx(resolved: ResolvedCommands, ops: WorkspaceOps): AdmissionContext {
    const commandByActor = new Map(
      [...resolved.coders.map((entry) => [entry.actor, entry] as const), ...resolved.reviewers.map((entry) => [entry.actor, entry] as const)],
    );
    return {
      machine: this.wsr.store.machine,
      actors: [...resolved.coders, ...resolved.reviewers].map((entry) => entry.actor),
      actorDown: (actor) => {
        const entry = commandByActor.get(actor);
        return entry ? this.commandDownReason(entry.actor.role === "reviewer" ? "reviewer" : "coder", entry.command) : undefined;
      },
      clock: this.clock,
      maxAttempts: this.wsr.ws.config.max_attempts,
      fixRounds: resolved.fixRounds,
      fixes: this.fixes,
      mintedSessions: this.mintedIds,
      isLive: (id) => this.sessions.isLive(id),
      takeoverGraceMs: parseDuration(this.wsr.ws.config.takeover_grace_after),
      retryUntil: this.retryUntil,
      reviewModels: this.wsr.ws.config.review_models,
      // TE-0273 / B6: the same admission the claim gate runs — the item's
      // own allocation never counts against it (except_item)
      resourceCheck: (id) => {
        const it = ops.index.get(id);
        return it ? ops.index.resourceAdmission(it.meta, id) : { ok: true };
      },
      waitState: (ref) => ops.waitState(ref),
    };
  }

  /** TEO-0010: the fixed steward slots as GET /api/dispatch reports them. */
  private fixedStewardViews(ops: WorkspaceOps): DispatchFixedSteward[] {
    const out: DispatchFixedSteward[] = [];
    for (const m of ops.mandates.list()) {
      if (m.fixed === undefined) continue;
      const live = [...this.stewardRuns.values()].find(
        (run) => run.mandate === m.id && (run.pid <= 0 || pidAlive(run.pid)),
      );
      out.push({
        id: m.id,
        slot: m.fixed,
        state: m.state,
        scope: m.scope,
        powers: m.powers,
        off: m.scope.trim() === "",
        run: live
          ? { id: live.id, items: [...live.items], pid: live.pid, started_at: live.started_at }
          : null,
      });
    }
    return out;
  }

  status() {
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const resolved = this.resolveCommands();
    const agents = this.effectiveAgents(resolved);
    const { items, ready, onlineIds, tried } = this.collectBoard(ops);
    const runCfg = RunConfig.parse({
      ...(resolved.coders[0] ? { coder: resolved.coders[0].command } : {}),
      ...(resolved.reviewers[0] ? { reviewer: resolved.reviewers[0].command } : {}),
      concurrency: this.maxIssues,
      fix_rounds: resolved.fixRounds,
    });
    const admission = this.admissionCtx(resolved, ops);
    const blockedIds = new Set(items.filter((i) => i.dispatch_blocked).map((i) => i.id));
    // TE-0236: pushed-but-unclaimed items — the queue flags awaiting a claim.
    // TE-0277: an in_review item keeps its submitter's claim — the flag there
    // queues a one-shot review pick instead.
    const pushedIds = new Set(
      items
        .filter((i) => i.dispatch_push && (!i.claim || i.status === REVIEW_STATUS))
        .map((i) => i.id),
    );
    const itemById = new Map(items.map((item) => [item.id, item]));
    const matched: Array<
      MatchedCandidate & {
        blocked?: boolean;
        pushed?: boolean;
        claim?: NonNullable<RunItem["claim"]>;
        label?: string;
      }
    > =
      resolved.coders.length || resolved.reviewers.length
        ? this.applyRoleDownGate(
            listDispatchCandidates(
              runCfg,
              { fixes: this.fixes, tried },
              items,
              ready,
              this.wsr.store.machine,
              undefined,
              this.filter,
              admission,
            ),
            resolved,
          ).map((candidate) => {
            const claim = itemById.get(candidate.id)?.claim;
            return {
              ...candidate,
              blocked: blockedIds.has(candidate.id),
              pushed: pushedIds.has(candidate.id),
              ...(claim ? { claim } : {}),
              ...(claim?.dead && (candidate.mode === "resume" || candidate.mode === "takeover")
                ? { label: `${candidate.mode} · dead claim` }
                : {}),
            };
          })
        : [];
    const statusNow = this.clock.now();
    const running = this.runningViews(statusNow);
    const agentsReady = Boolean(resolved.coders.length || resolved.reviewers.length);
    // TE-0206: a starved dispatcher is never silent — name why nothing starts
    let whyIdle: string | null = null;
    if (this.pausedReason !== undefined)
      whyIdle = `paused${this.pausedReason ? `: ${this.pausedReason}` : ""}`;
    else if (!this.enabled) whyIdle = "disabled";
    else if (!agentsReady) whyIdle = "no_agents";
    else if (onlineIds.size >= this.maxIssues) whyIdle = "cap";
    // a blank filter admits nothing by design — say so instead of the
    // generic "filter", so the board never reads it as a selector mismatch
    else if (!this.filter.raw) whyIdle = "no_filter";
    else if (!matched.length) {
      const unfiltered = listDispatchCandidates(
        runCfg,
        { fixes: this.fixes, tried },
        items,
        ready,
        this.wsr.store.machine,
        undefined,
        undefined,
      );
      whyIdle = unfiltered.length ? "filter" : "no_match";
    } else if (!matched.some((c) => c.admission?.ok !== false)) {
      // candidates exist but admission refused every one — the board names why
      whyIdle = "admission";
    } else if (this.pendingClaim) whyIdle = "backlog";
    return {
      enabled: this.enabled,
      max_issues: this.maxIssues,
      max_sessions: this.maxIssues,
      online_issues: onlineIds.size,
      live_issues: onlineIds.size,
      cap_over: onlineIds.size >= this.maxIssues,
      why_idle: whyIdle,
      paused: this.pausedReason !== undefined ? this.pausedReason : null,
      live_sessions: this.sessions.list().length,
      filter: this.filter.raw,
      warnings: this.configWarnings,
      matched,
      pushed: [...pushedIds],
      push_now: [...this.pushNow],
      running,
      agents,
      agents_ready: agentsReady,
      // TE-0638: machine.yaml run.steward — the command or null; the your-desk
      // mandate form reads it to say when no steward can act on a mandate
      steward: resolved.steward ?? null,
      // TEO-0010: the fixed steward slots — an empty scope reads as off here
      fixed_stewards: this.fixedStewardViews(ops),
      failures: Object.fromEntries(this.failures),
      // TE-0707: down roles with their cause, down-since and next retry time
      role_downs: this.roleDownsList(),
      // TE-0691: the whole retained log — a live steward run's start
      // must still be on the slice after other events interleave
      events: [...this.eventLog],
    };
  }

  /** The status() running rows — shared with the TE-0590 report. */
  private runningViews(now: number): RunningDispatch[] {
    return [...this.children.values()].map((entry) => {
      const known = entry.log ?? this.latestLogPath(entry.id);
      const log = known !== undefined && existsSync(known) ? known : undefined;
      const rawLastLine = log === undefined ? "" : this.lastLogLine(log);
      const lastLifeAt = this.lifeActivityAt(entry, now);
      const lastLifeAgeMs = Math.max(0, now - lastLifeAt);
      return {
        id: entry.id,
        mode: entry.mode,
        role: entry.role,
        pid: entry.pid,
        started_at: entry.started_at,
        has_log: log !== undefined,
        // a heartbeat already replaces the agent's text while it is silent —
        // recompute its ages at the status read so the seat card never shows
        // a stale "0s ago" for the next minute
        last_line: rawLastLine.startsWith("[teamengage] life ")
          ? this.lifeLine(entry, now).slice(0, 160)
          : rawLastLine,
        last_life_sign_at: new Date(lastLifeAt).toISOString(),
        last_life_sign_age_ms: lastLifeAgeMs,
        possibly_stuck: lastLifeAgeMs >= this.lifeStuckAfterMs,
        ...(entry.conversation ? { conversation: entry.conversation } : {}),
        ...(entry.now ? { now: true } : {}),
        ...(entry.sessionId ? { session_id: entry.sessionId } : {}),
      };
    });
  }

  /**
   * TE-0590: the read-only dispatch report behind GET /api/dispatch/report
   * and `te dispatch report`. It reads the same board, admission and pick
   * rules status()/tick() use, but starts nothing and persists nothing —
   * collectBoard runs without the orphan reap.
   */
  report(opts: { stuckAfterMs?: number } = {}): DispatchReport {
    const stuckAfterMs = opts.stuckAfterMs ?? REPORT_STUCK_AFTER_MS;
    const now = this.clock.now();
    const machine = this.wsr.store.machine;
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const resolved = this.resolveCommands();
    // collectBoard garbage-collects fixes/triedVersions as it reads — keep
    // the report read-only by restoring both maps afterwards
    const fixesBefore = new Map(this.fixes);
    const triedVersionsBefore = new Map(this.triedVersions);
    const { items, ready, onlineIds, tried } = this.collectBoard(ops, false);
    this.fixes = fixesBefore;
    this.triedVersions = triedVersionsBefore;
    // tick() drops a stale pendingClaim before reading the board — the
    // report computes the same answer without writing it back
    let pendingClaim = this.pendingClaim;
    if (pendingClaim) {
      const pendingItem = ops.index.get(pendingClaim);
      if (
        !this.children.has(pendingClaim) ||
        pendingItem?.claim != null ||
        pendingItem?.meta.status !== READY_STATUS
      ) {
        onlineIds.delete(pendingClaim);
        pendingClaim = undefined;
      }
    }
    const itemById = new Map(items.map((item) => [item.id, item]));
    const agents = this.effectiveAgents(resolved);
    const agentsReady = Boolean(resolved.coders.length || resolved.reviewers.length);
    const maxAttempts = this.wsr.ws.config.max_attempts;
    const roleFallback = (role: "coder" | "reviewer") => {
      const first = (role === "reviewer" ? resolved.reviewers : resolved.coders)[0];
      return first ? agentName(first.command) : undefined;
    };

    // the same liveness rule reapAdoptedChildren applies — a dead orphan
    // still in the map is not a running agent
    const liveEntries = [...this.children.values()].filter(
      (entry) => entry.child !== undefined || entry.pid <= 0 || pidAlive(entry.pid),
    );
    const views = new Map(this.runningViews(now).map((view) => [view.id, view]));
    const running: DispatchReportAgent[] = liveEntries.map((entry) => {
      const view = views.get(entry.id);
      const indexed = ops.index.get(entry.id);
      const meta = indexed?.meta;
      // last activity: the newest of the dispatcher life sign, the claim's
      // last_seen and the run log's mtime — daemon calls and agent output
      // both count as life
      const activityCandidates = [this.lifeActivityAt(entry, now)];
      const claimSeen = Date.parse(indexed?.claim?.last_seen ?? "");
      if (Number.isFinite(claimSeen)) activityCandidates.push(claimSeen);
      const log = entry.log ?? this.latestLogPath(entry.id);
      if (log !== undefined && existsSync(log)) {
        try {
          activityCandidates.push(statSync(log).mtimeMs);
        } catch {
          // gone between the checks — the other candidates still answer
        }
      }
      const lastActivityAt = Math.max(...activityCandidates);
      const lastActivityAgeMs = Math.max(0, now - lastActivityAt);
      const startedMs = Date.parse(entry.started_at);
      const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : 0;
      const attempts = meta?.attempts ?? 0;
      const stuckReasons: string[] = [];
      if (lastActivityAgeMs > stuckAfterMs) {
        stuckReasons.push(
          `no activity for ${lifeAgeText(lastActivityAgeMs)} (limit ${lifeAgeText(stuckAfterMs)})`,
        );
      }
      if (attempts >= maxAttempts) {
        stuckReasons.push(`attempts ${attempts} ≥ max_attempts ${maxAttempts}`);
      }
      const results = indexed ? ops.verifyOf(indexed) : [];
      const lastCheck = results.reduce<(typeof results)[number] | undefined>(
        (best, r) => (best === undefined || r.at > best.at ? r : best),
        undefined,
      );
      const agent =
        entry.agent ??
        (entry.command !== undefined ? agentName(entry.command) : roleFallback(entry.role));
      const model =
        entry.model ?? (entry.command !== undefined ? commandModel(entry.command) : undefined);
      return {
        id: entry.id,
        title: meta?.title ?? entry.id,
        mode: entry.mode,
        role: entry.role,
        ...(agent ? { agent } : {}),
        ...(model ? { model } : {}),
        pid: entry.pid,
        started_at: entry.started_at,
        elapsed_ms: elapsedMs,
        last_activity_at: new Date(lastActivityAt).toISOString(),
        last_activity_age_ms: lastActivityAgeMs,
        last_line: view?.last_line,
        files_changed: indexed ? ops.branchChangedFiles(indexed) : [],
        last_check: lastCheck
          ? {
              check: lastCheck.check,
              passed: lastCheck.passed,
              at: lastCheck.at,
              commit: lastCheck.commit,
              ...(lastCheck.actor ? { actor: lastCheck.actor } : {}),
            }
          : null,
        attempts,
        max_attempts: maxAttempts,
        stuck: stuckReasons.length > 0,
        stuck_reasons: stuckReasons,
        ...(entry.now ? { now: true } : {}),
      };
    });

    // the next picks — the same pickNext loop tick() runs, on copies so
    // nothing starts and no fix/tried counter moves
    const runCfg = RunConfig.parse({
      ...(resolved.coders[0] ? { coder: resolved.coders[0].command } : {}),
      ...(resolved.reviewers[0] ? { reviewer: resolved.reviewers[0].command } : {}),
      concurrency: Math.max(1, this.maxIssues),
      fix_rounds: resolved.fixRounds,
    });
    const fixesSim = new Map(this.fixes);
    const runningModes = new Map<string, Mode>();
    for (const entry of liveEntries) runningModes.set(entry.id, entry.mode);
    const simOnline = new Set(onlineIds);
    const state: RunState = {
      running: runningModes,
      fixes: fixesSim,
      tried,
      pendingClaim,
      started: 0,
    };
    const admission = this.admissionCtx(resolved, ops);
    const next: DispatchReportNext[] = [];
    const pushNext = (pick: Pick): boolean => {
      const pool = pick.mode === REVIEW_MODE ? resolved.reviewers : resolved.coders;
      const cmdSpec =
        pick.mode === REVIEW_MODE
          ? this.reviewerCommandForItem(pick, itemById.get(pick.id), pool, admission)
          : this.commandForActor(pool, pick.actor);
      if (!cmdSpec) return false;
      const model = commandModel(cmdSpec.command);
      next.push({
        id: pick.id,
        mode: pick.mode,
        title: itemById.get(pick.id)?.title ?? "",
        agent: agentName(cmdSpec.command),
        ...(model ? { model } : {}),
        ...(pick.reasons?.length ? { reasons: pick.reasons } : {}),
      });
      return true;
    };
    // the next picks — the same pickNext loop `te run --dry-run` prints,
    // seeded with the live children so the cap answer stays dispatch's own:
    // a simulated work pick does not set pendingClaim (the dry loop does
    // not either) — the claim lands seconds later and frees the next pick
    let pickableItems = [...items];
    while (next.length < 3 && simOnline.size < this.maxIssues) {
      // TE-0707: the simulated pick sees the same down-role gate tick() does
      const gated = this.gateDownRoleItems(pickableItems, ready, resolved);
      const pick = pickNext(
        runCfg,
        state,
        gated.items,
        gated.ready,
        machine,
        Infinity,
        undefined,
        this.filter,
        admission,
      );
      if (!pick) break;
      if (!pushNext(pick)) {
        // a review item that waits for an unexhausted down backup has no command
        // now; leave it out of this simulation and look behind it in the queue
        const before = pickableItems.length;
        pickableItems = pickableItems.filter((entry) => entry.id !== pick.id);
        if (pickableItems.length === before) break;
        continue;
      }
      simOnline.add(pick.id);
      state.running.set(pick.id, pick.mode);
      if (pick.mode === "work") state.started++;
    }
    // TE-0484: a pending --now push starts past the cap on the next tick —
    // it belongs to "next" even when the cap is already full
    if (this.pushNow.size > 0 && next.length < 3) {
      const candidates = listDispatchCandidates(
        runCfg,
        { fixes: fixesSim, tried },
        items,
        ready,
        machine,
        undefined,
        this.filter,
        admission,
      );
      const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
      for (const id of this.pushNow) {
        if (next.length >= 3) break;
        if (state.running.has(id) || simOnline.has(id)) continue;
        const candidate = byId.get(id);
        if (!candidate || (candidate.admission && !candidate.admission.ok)) continue;
        // TE-0707: a down role's pushed run is refused on the real tick too
        if (this.roleDownReason(candidate.mode === REVIEW_MODE ? "reviewer" : "coder", resolved)) continue;
        const pick: Pick = {
          id: candidate.id,
          mode: candidate.mode,
          reasons: candidate.admission?.reasons,
          actor: candidate.admission?.actor,
        };
        if (!pushNext(pick)) continue;
        simOnline.add(id);
        state.running.set(id, pick.mode);
      }
    }

    // what waits on the human — questions and accept waits always count;
    // a draft counts only when the dispatch filter names it
    const itemsByIdUpper = new Map(items.map((item) => [item.id.toUpperCase(), item]));
    const filterModes: Mode[] = ["work", "fix", "resume", "takeover", REVIEW_MODE];
    const inFilter = (item: RunItem) =>
      filterModes.some((mode) => matchesDispatchFilter(this.filter, item, mode, itemsByIdUpper));
    const waitingHuman: DispatchReportWait[] = [];
    for (const item of items) {
      // TE-0614: a closed item keeps stale question/drop metadata — it
      // waits on nobody
      if (isTerminal(item.status)) continue;
      const base = { id: item.id, title: item.title };
      const peerQuestion = ops.index.get(item.id)?.meta.question?.to === "peer";
      if (item.question && !peerQuestion) {
        waitingHuman.push({ ...base, kind: "question", detail: item.question.text });
      } else if (item.status === REVIEW_STATUS && item.ai_review) {
        waitingHuman.push({
          ...base,
          kind: "accept",
          detail: `${item.ai_review.verdict}${item.ai_review.needs_human ? " · needs human" : ""}`,
        });
      } else if (item.status === DRAFT_STATUS && inFilter(item)) {
        waitingHuman.push({ ...base, kind: DRAFT_STATUS, detail: "draft waits for approve" });
      } else if (item.drop_request) {
        waitingHuman.push({
          ...base,
          kind: "drop",
          detail: `drop requested by ${item.drop_request.by}${item.drop_request.reason ? `: ${item.drop_request.reason}` : ""}`,
        });
      }
    }

    // why nothing starts — the same chain status() reports
    const matched =
      resolved.coders.length || resolved.reviewers.length
        ? this.applyRoleDownGate(
            listDispatchCandidates(
              runCfg,
              { fixes: this.fixes, tried },
              items,
              ready,
              machine,
              undefined,
              this.filter,
              admission,
            ),
            resolved,
          )
        : [];
    let whyIdle: string | null = null;
    if (this.pausedReason !== undefined)
      whyIdle = `paused${this.pausedReason ? `: ${this.pausedReason}` : ""}`;
    else if (!this.enabled) whyIdle = "disabled";
    else if (!agentsReady) whyIdle = "no_agents";
    else if (onlineIds.size >= this.maxIssues) whyIdle = "cap";
    else if (!this.filter.raw) whyIdle = "no_filter";
    else if (!matched.length) {
      const unfiltered = listDispatchCandidates(
        runCfg,
        { fixes: this.fixes, tried },
        items,
        ready,
        machine,
        undefined,
        undefined,
      );
      whyIdle = unfiltered.length ? "filter" : "no_match";
    } else if (!matched.some((c) => c.admission?.ok !== false)) {
      whyIdle = "admission";
    } else if (this.pendingClaim) whyIdle = "backlog";

    const blocks: DispatchReport["blocks"] = [];
    for (const item of items) {
      // TE-0614: a closed item keeps stale block metadata — nothing waits on it
      if (isTerminal(item.status)) continue;
      if (!item.dispatch_blocked) continue;
      const meta = ops.index.get(item.id)?.meta;
      blocks.push({
        id: item.id,
        reason: item.dispatch_blocked.reason,
        at: item.dispatch_blocked.at,
        ...(meta?.dispatch_blocked?.by ? { by: meta.dispatch_blocked.by } : {}),
      });
    }

    return {
      generated_at: new Date(now).toISOString(),
      workspace: this.wsr.ws.name,
      enabled: this.enabled,
      paused: this.pausedReason !== undefined ? this.pausedReason : null,
      max_issues: this.maxIssues,
      online_issues: onlineIds.size,
      cap_over: onlineIds.size >= this.maxIssues,
      live_sessions: this.sessions.list().length,
      filter: this.filter.raw,
      agents_ready: agentsReady,
      why_idle: whyIdle,
      warnings: [...this.configWarnings],
      running,
      next,
      waiting_human: waitingHuman,
      failures: Object.fromEntries(this.failures),
      // TE-0614/TE-0711: failure counts on a closed item are history, and a
      // count for an id the workspace no longer has is stale — neither is a
      // live failure
      item_failures: [...this.itemFailures]
        .filter(([id]) => {
          const item = ops.index.get(id);
          return item !== undefined && !isTerminal(item.meta.status);
        })
        .map(([id, failures]) => ({ id, failures })),
      blocks,
      agents,
      role_downs: this.roleDownsList(),
    };
  }

  /** TE-0473: the activity time all life lines and status fields read. */
  private lifeActivityAt(entry: ActiveChild, fallbackNow: number): number {
    if (entry.lastActivityAt !== undefined) return entry.lastActivityAt;
    const started = Date.parse(entry.started_at);
    return Number.isFinite(started) ? started : fallbackNow;
  }

  /** TE-0473: one compact line with the time, the life age and the measured child activity. */
  private lifeLine(entry: ActiveChild, now: number): string {
    const activityAge = Math.max(0, now - this.lifeActivityAt(entry, now));
    const output =
      entry.lastOutputAt === undefined
        ? "no output yet"
        : `output ${lifeAgeText(Math.max(0, now - entry.lastOutputAt))} ago`;
    const cpuSeconds = (entry.activityCpuDeltaTicks ?? 0) / PROC_CLOCK_TICKS_PER_SECOND;
    const cpu = cpuSeconds >= 10 ? String(Math.floor(cpuSeconds)) : cpuSeconds.toFixed(1);
    const io = lifeBytesText(entry.activityIoDeltaBytes ?? 0);
    const stuck = activityAge >= this.lifeStuckAfterMs ? " · possibly stuck" : "";
    return `[teamengage] life ${new Date(now).toISOString()} · active ${lifeAgeText(activityAge)} ago · ${output} · cpu +${cpu}s · io +${io}${stuck}`;
  }

  /**
   * TE-0473: sum the marked tree's cumulative /proc counters. A counter rise
   * or a pid entering/leaving the tree is activity; a quiet sleep is not.
   * Untagged processes are admitted for pre-TE-0383 orphans, but a different
   * run tag never feeds this entry.
   */
  private sampleLifeActivity(entry: ActiveChild, scans: ProcScan[]): ProcessActivitySample {
    const processes = new Map<number, ProcessActivityCounters>();
    for (const scan of scans) {
      if (scan.item !== entry.id) continue;
      if (scan.run && entry.run && scan.run !== entry.run) continue;
      const counters = processActivityCounters(scan.pid);
      if (counters) processes.set(scan.pid, counters);
    }
    const previous = entry.activityProcesses;
    let active = false;
    let cpuDeltaTicks = 0;
    let ioDeltaBytes = 0;
    if (!previous) {
      active = processes.size > 0;
    } else {
      for (const [pid, counters] of processes) {
        const before = previous.get(pid);
        if (!before) {
          active = true;
          continue;
        }
        const cpuDelta = Math.max(0, counters.cpuTicks - before.cpuTicks);
        const ioDelta = Math.max(0, counters.ioBytes - before.ioBytes);
        if (cpuDelta > 0 || ioDelta > 0) active = true;
        cpuDeltaTicks += cpuDelta;
        ioDeltaBytes += ioDelta;
      }
      for (const pid of previous.keys()) {
        if (!processes.has(pid)) active = true;
      }
    }
    return { processes, active, cpuDeltaTicks, ioDeltaBytes };
  }

  /**
   * TE-0473: write the heartbeat for due children. The sweep stays ahead of
   * the enabled/paused gates in tick() — a pause that keeps agents alive must
   * not make a healthy child look frozen.
   */
  private lifeSignSweep(): void {
    const now = this.clock.now();
    const due = [...this.children.values()].filter(
      (entry) => entry.lastHeartbeatAt === undefined || now - entry.lastHeartbeatAt >= this.lifeHeartbeatMs,
    );
    if (!due.length) return;
    const scans = scanProcesses();
    for (const entry of due) {
      const sample = this.sampleLifeActivity(entry, scans);
      entry.activityProcesses = sample.processes;
      entry.activityCpuDeltaTicks = sample.cpuDeltaTicks;
      entry.activityIoDeltaBytes = sample.ioDeltaBytes;
      if (sample.active) entry.lastActivityAt = now;
      const line = this.lifeLine(entry, now);
      entry.lastHeartbeatAt = now;
      try {
        if (entry.logStream) entry.logStream.write(`\n${line}\n`);
        else if (entry.log) appendFileSync(entry.log, `\n${line}\n`);
      } catch {
        // a missing log only loses the marker — the status fields still carry life
      }
      const activityAge = Math.max(0, now - this.lifeActivityAt(entry, now));
      const stuck = activityAge >= this.lifeStuckAfterMs;
      const wasStuck = entry.possiblyStuck ?? false;
      entry.possiblyStuck = stuck;
      if (stuck !== wasStuck) {
        this.emit("dispatch_life", {
          id: entry.id,
          possibly_stuck: stuck,
          last_life_sign_age_ms: activityAge,
        });
      }
    }
  }

  private runsDir(): string {
    return join(this.home, "runs", this.wsr.ws.name);
  }

  /**
   * TE-0229: the newest dispatch-<id>-<mode>-<ts>.log under
   * <home>/runs/<ws>/ — the numeric <ts> suffix after the last '-'
   * decides, not the file name's text (the mode word sorts before the
   * time stamp, so a text compare lets an old work log hide a newer
   * review or fix log). The id segment must match exactly.
   * TE-0691: a steward run's steward-<run>-<ts>.log resolves the same
   * way — the card's log link passes the run id as the id.
   */
  latestLogPath(id: string): string | undefined {
    let best: string | undefined;
    let bestTs = -1;
    try {
      for (const name of readdirSync(this.runsDir())) {
        const m =
          /^dispatch-(.+)-[a-z]+-(\d+)\.log$/.exec(name) ?? /^steward-(.+)-(\d+)\.log$/.exec(name);
        if (m === null || m[1] !== id) continue;
        const ts = Number(m[2]);
        if (ts > bestTs) {
          best = name;
          bestTs = ts;
        }
      }
    } catch {
      return undefined;
    }
    return best === undefined ? undefined : join(this.runsDir(), best);
  }

  /** The log's last non-empty line, trimmed and capped at 160 chars. */
  private lastLogLine(path: string): string {
    try {
      const tail = tailLines(path, 20);
      for (let i = tail.length - 1; i >= 0; i--) {
        const line = tail[i].trim();
        if (line) return line.slice(0, 160);
      }
    } catch {
      // gone between the dir scan and the read — treated as empty
    }
    return "";
  }

  /**
   * TE-0229: the tail of the item's newest dispatch log, for the human's
   * GET /api/dispatch/log. The resolved realpath must stay inside
   * <home>/runs/<ws>/ — an id that escapes it is refused, a missing log
   * answers 404.
   */
  dispatchLogTail(id: string, lines = 80): { id: string; file: string; lines: string[] } {
    const path = this.latestLogPath(id);
    if (path === undefined) throw new NotFoundError(`no dispatch log for '${id}'`);
    const real = realpathSync(path);
    const rel = relative(realpathSync(this.runsDir()), real);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      throw new ForbiddenError(`log for '${id}' is outside the runs dir`);
    }
    const capped = Math.min(500, Math.max(1, Math.trunc(lines)));
    return { id, file: basename(real), lines: tailLines(real, capped) };
  }

  private emit(kind: string, data: Record<string, unknown>): void {
    this.eventLog.push({ kind, at: this.clock.iso(), data });
    if (this.eventLog.length > 20) this.eventLog.splice(0, this.eventLog.length - 20);
    this.onEvent?.(kind, data);
  }

  private batchNightActor(): { session: string; machine: string } {
    return { session: "daemon", machine: this.wsr.store.machine };
  }

  /**
   * TEO-0018: the night lifecycle sweep. It runs before the enabled/paused
   * gate so the end rules and the restore still act when dispatch itself is
   * off. Every shared value lives on the batch record; the local dispatch
   * filter is only the machine-side half of the swap.
   */
  private batchNightSweep(ops: WorkspaceOps): void {
    try {
      let offlineBlocks = new Map<string, string>();
      const batches = ops.batches.list();
      const open = ops.batches.open();
      for (const batch of batches) {
        if (batch.state !== BATCH_STATE_CLOSED) continue;
        const saved = batchNightSavedOf(batch);
        if (saved && saved.phase !== "restored") this.batchNightRestore(batch, ops);
      }
      if (!open && this.filter.raw === BATCH_NIGHT_SCOPE) {
        // batch: with no open batch is only ever the night's leftover —
        // a machine down at the close still puts its own filter back when
        // it returns, even though the shared restore is long stamped
        const filterBack = this.batchNightLatestFilterBack(batches, this.wsr.store.machine);
        if (filterBack !== undefined && filterBack !== BATCH_NIGHT_SCOPE && this.filter.raw !== filterBack) {
          this.update({ filter: filterBack });
        }
      }
      if (open) {
        const started = this.batchNightEnsure(open, ops);
        if (started) {
          this.batchNightSyncExclusions(started, ops);
          offlineBlocks = this.batchNightOfflineSweep(started, ops);
          const reason = this.batchNightEndReason(started, ops);
          if (reason) {
            const closed = ops.batches.close(started.id, reason, this.batchNightActor());
            this.batchNightRestore(closed, ops);
            offlineBlocks = new Map();
          }
        }
      }
      this.batchOfflineBlocks = offlineBlocks;
    } catch (e) {
      this.batchOfflineBlocks = new Map();
      this.emit("batch_night_fail", { error: (e as Error).message });
    }
  }

  private batchNightMachineFilterValue(batch: Batch, machine: string): string | undefined {
    const saved = batchNightSavedOf(batch);
    if (!saved) return undefined;
    const filters = saved.dispatch_filters;
    if (!filters) return saved.dispatch_filter;
    return Object.prototype.hasOwnProperty.call(filters, machine) ? filters[machine] : undefined;
  }

  private batchNightLatestFilterBack(batches: Batch[], machine: string, restoredOnly = true): string | undefined {
    const closed = batches
      .filter((batch) => batch.state === BATCH_STATE_CLOSED)
      .sort((a, b) => compareIds(b.id, a.id));
    for (const batch of closed) {
      const saved = batchNightSavedOf(batch);
      if (!saved || (restoredOnly && saved.phase !== "restored")) continue;
      const value = this.batchNightMachineFilterValue(batch, machine);
      if (value !== undefined) return value;
    }
    return undefined;
  }

  private batchNightPreNightFilter(ops: WorkspaceOps, machine: string): string {
    if (this.filter.raw !== BATCH_NIGHT_SCOPE) return this.filter.raw;
    return this.batchNightLatestFilterBack(ops.batches.list(), machine, false) ?? this.filter.raw;
  }

  /**
   * Start the open batch's night, or finish an interrupted start after a
   * restart. The pre-night values are written before the swap; a batch whose
   * saved record still says `starting` is applied again idempotently.
   */
  private batchNightEnsure(batch: Batch, ops: WorkspaceOps): Batch | undefined {
    let saved = batchNightSavedOf(batch);
    if (saved?.phase === "restored") return undefined;
    const by = this.batchNightActor();
    ops.ensureFixedStewards(by);
    const fixed = ops.batchNightFixedStewards();
    const custom = fixed.custom;
    if (!custom) throw new ValidationError("fixed steward slot 'custom' is missing");
    const powers = batchNightPowers(batch);
    const machine = this.wsr.store.machine;
    if (!saved) {
      const stewards: BatchNightSaved["stewards"] = {};
      for (const slot of ["light", "full"] as const) {
        const steward = fixed[slot];
        if (steward) stewards[slot] = { id: steward.id, scope: steward.scope };
      }
      const preNightFilter = this.batchNightPreNightFilter(ops, machine);
      saved = {
        version: 1,
        phase: "starting",
        dispatch_filter: preNightFilter,
        dispatch_filters: { [machine]: preNightFilter },
        custom: { id: custom.id, scope: custom.scope, powers: [...custom.powers] },
        stewards,
        offline: {},
      };
      batch = ops.batches.saveNight(batch.id, saved as unknown as Record<string, unknown>);
    } else if (saved.dispatch_filters?.[machine] === undefined) {
      // a further machine joins the night — its own pre-night filter lands
      // on the shared record before its swap, the same crash rule as the
      // first; this must run before the active fast path's apply or the
      // machine's own value is lost under the swap
      const preNightFilter = this.batchNightPreNightFilter(ops, machine);
      if (preNightFilter !== BATCH_NIGHT_SCOPE) {
        saved = {
          ...saved,
          dispatch_filters: { ...(saved.dispatch_filters ?? {}), [machine]: preNightFilter },
        };
        batch = ops.batches.saveNight(batch.id, saved as unknown as Record<string, unknown>);
      }
    }
    if (saved.phase === "active") {
      // the batch record is the night state — the sweep re-asserts the swap
      // every tick, so a drifted steward or filter converges back
      this.batchNightApply(ops, powers);
      return batch;
    }
    this.batchNightApply(ops, powers);
    return ops.batches.saveNight(
      batch.id,
      { ...saved, phase: "active" } as unknown as Record<string, unknown>,
    );
  }

  /** Put the custom steward and this machine's dispatch filter on the batch. */
  private batchNightApply(ops: WorkspaceOps, powers: ReturnType<typeof batchNightPowers>): void {
    const custom = ops.batchNightFixedStewards().custom;
    if (!custom) throw new ValidationError("fixed steward slot 'custom' is missing");
    const samePowers =
      custom.powers.length === powers.length && custom.powers.every((power) => powers.includes(power));
    if (custom.scope !== BATCH_NIGHT_SCOPE || !samePowers) {
      ops.batchNightWriteMandates(
        [{ id: custom.id, scope: BATCH_NIGHT_SCOPE, powers }],
        this.batchNightActor(),
      );
    }
    if (this.filter.raw !== BATCH_NIGHT_SCOPE) this.update({ filter: BATCH_NIGHT_SCOPE });
  }

  /**
   * Move every batch member out of light/full for the night by exact negated
   * clauses. The sweep repeats while the batch is open, so a grown member is
   * covered by the same rule on the tick after it joins.
   */
  private batchNightSyncExclusions(batch: Batch, ops: WorkspaceOps): void {
    const fixed = ops.batchNightFixedStewards();
    const memberIds = batch.members.map((member) => member.id);
    const changes: Array<{ id: string; scope: string }> = [];
    for (const slot of ["light", "full"] as const) {
      const steward = fixed[slot];
      if (!steward) continue;
      const covered = ops.batchNightCoveredMembers(steward.scope, memberIds);
      if (!covered.length) continue;
      const scope = batchNightScopeWithExclusions(steward.scope, covered);
      if (scope !== steward.scope) changes.push({ id: steward.id, scope });
    }
    if (changes.length) ops.batchNightWriteMandates(changes, this.batchNightActor());
  }

  /**
   * Grown members that need an offline machine stay members but cannot start.
   * The first wait is recorded on the batch and written to the child and its
   * parent/source logs; reach itself is re-evaluated every sweep, so the item
   * runs again when the machine returns.
   */
  private batchNightOfflineSweep(batch: Batch, ops: WorkspaceOps): Map<string, string> {
    const members = batch.members.flatMap((member) => {
      const item = ops.index.getInsensitive(member.id);
      return item
        ? [{ member, id: item.meta.id, meta: item.meta as unknown as Record<string, unknown> }]
        : [];
    });
    const waits = batchNightMachineWaits({
      members,
      root: this.wsr.ws.root,
      plansDir: this.wsr.ws.plansDir,
      workspace: this.wsr.ws.name,
      home: this.home,
      targets: this.wsr.ws.config.targets,
      now: this.clock.now(),
    });
    const saved = batchNightSavedOf(batch);
    if (saved && waits.size) {
      const offline = { ...(saved.offline ?? {}) };
      const fresh = [];
      for (const wait of waits.values()) {
        const key = wait.item.toUpperCase();
        if (offline[key]) continue;
        offline[key] = {
          machine: wait.machine,
          reason: wait.reason,
          parents: wait.parents,
          at: this.clock.iso(),
        };
        fresh.push(wait);
      }
      if (fresh.length) {
        ops.batches.saveNight(batch.id, { ...saved, offline } as unknown as Record<string, unknown>);
        for (const wait of fresh) this.batchNightAnnotateOffline(batch, wait, ops);
      }
    }
    return new Map([...waits.entries()].map(([key, wait]) => [key, wait.reason]));
  }

  private batchNightAnnotateOffline(
    batch: Batch,
    wait: { item: string; reason: string; parents: string[] },
    ops: WorkspaceOps,
  ): void {
    const at = this.clock.iso();
    const write = (id: string, lines: string[]) => {
      if (!ops.index.getInsensitive(id)) return;
      void ops.store
        .annotate(id, { heading: "Log", lines, actor: this.daemonActor() })
        .catch((e) => this.emit("batch_night_mark_fail", { batch: batch.id, item: id, error: (e as Error).message }));
    };
    write(wait.item, [`- ${at} batch ${batch.id} waits — ${wait.reason}`]);
    for (const parent of [...new Set(wait.parents)]) {
      write(parent, [`- ${at} batch ${batch.id}: ${wait.item} waits — ${wait.reason}`]);
    }
  }

  private batchNightMemberCanStillRun(batch: Batch, member: BatchMember, ops: WorkspaceOps): boolean {
    const members = new Map(batch.members.map((entry) => [entry.id.toUpperCase(), entry]));
    return this.batchNightMemberChainCanStillRun(batch, member.id, ops, members, new Set(), true);
  }

  private batchNightMemberStateCanStillRun(
    batch: Batch,
    member: BatchMember,
    item: IndexedItem,
    ops: WorkspaceOps,
  ): boolean {
    if (
      item.meta.archived === true ||
      isTerminal(item.meta.status) ||
      item.meta.status === DONE_STATUS ||
      item.meta.status === REVIEW_STATUS
    ) {
      return false;
    }
    if (item.meta.dispatch_blocked || item.meta.drop_request || item.paused_by) return false;
    const powers = batchNightPowers(batch);
    if (item.meta.status === DRAFT_STATUS) {
      return powers.includes("approve") && ops.batchNightGrownDraftApprovable(batch, member, item.meta.id);
    }
    if (item.meta.status === HOLD_STATUS) return false;
    const question = item.meta.question;
    const humanQuestion = question !== undefined && question.to !== "peer";
    if (item.meta.status === AWAIT_STATUS) {
      return question !== undefined && (!humanQuestion || powers.includes("answer"));
    }
    if (humanQuestion && !powers.includes("answer")) return false;
    return item.meta.status === READY_STATUS || item.meta.status === PROGRESS_STATUS;
  }

  /**
   * A member met inside a dependency chain does not need a run — it needs to
   * finish. Every status reads as in batchNightMemberStateCanStillRun except
   * in_review: the member already ran, and only the night's accept is left.
   */
  private batchNightMemberStateCanStillFinish(
    batch: Batch,
    member: BatchMember,
    item: IndexedItem,
    ops: WorkspaceOps,
  ): boolean {
    if (item.meta.status === REVIEW_STATUS) return this.batchNightReviewCanFinish(batch, item, ops);
    return this.batchNightMemberStateCanStillRun(batch, member, item, ops);
  }

  /**
   * Can the night steward really accept this in_review member? The night must
   * hold the accept power and nothing may reserve the call for the human: no
   * human-only mark or policy, no dispatch block, no pause, no drop request
   * and no verdict that needs the human.
   */
  private batchNightReviewCanFinish(batch: Batch, item: IndexedItem, ops: WorkspaceOps): boolean {
    if (!batchNightPowers(batch).includes("accept")) return false;
    const meta = item.meta;
    if (meta.dispatch_blocked || meta.drop_request || item.paused_by) return false;
    if (meta.auto_accept_off || meta.unverified_reason) return false;
    if (meta.reviewer_selection?.kind === "human") return false;
    if (meta.ai_review?.needs_human === true) return false;
    return ops.dispatchPolicy(item).autonomy !== "human_only";
  }

  private batchNightMemberChainCanStillRun(
    batch: Batch,
    itemId: string,
    ops: WorkspaceOps,
    members: Map<string, BatchMember>,
    visiting: Set<string>,
    root = false,
  ): boolean {
    const item = ops.index.getInsensitive(itemId);
    if (!item) return false;
    const key = item.meta.id.toUpperCase();
    const member = members.get(key);
    if (!member || visiting.has(key)) return false;
    visiting.add(key);
    try {
      const stateOk = root
        ? this.batchNightMemberStateCanStillRun(batch, member, item, ops)
        : this.batchNightMemberStateCanStillFinish(batch, member, item, ops);
      if (!stateOk) return false;
      for (const ref of item.meta.depends_on ?? []) {
        if (!this.batchNightDependencyCanStillRun(batch, ref, ops, members, visiting)) return false;
      }
      return true;
    } finally {
      visiting.delete(key);
    }
  }

  private batchNightDependencyCanStillRun(
    batch: Batch,
    ref: string,
    ops: WorkspaceOps,
    members: Map<string, BatchMember>,
    visiting: Set<string>,
  ): boolean {
    if (ops.dependencySatisfied(ref)) return true;
    let parsed: ReturnType<typeof parseItemRef>;
    try {
      parsed = parseItemRef(ref);
    } catch {
      return false;
    }
    if (parsed.workspace) return false;
    const item = ops.index.getInsensitive(parsed.id);
    if (!item) return false;
    const key = item.meta.id.toUpperCase();
    if (!members.has(key)) return false;
    return this.batchNightMemberChainCanStillRun(batch, item.meta.id, ops, members, visiting);
  }

  /** The first end rule the open batch crosses, in the record's own reason vocabulary. */
  private batchNightEndReason(batch: Batch, ops: WorkspaceOps): BatchCloseReason | undefined {
    if (batch.end_rules.until) {
      const until = Date.parse(batch.end_rules.until);
      if (!Number.isNaN(until) && this.clock.now() >= until) return "until";
    }
    if (batch.end_rules.on_empty) {
      const stillRuns = batch.members.some((member) => this.batchNightMemberCanStillRun(batch, member, ops));
      if (!stillRuns) return "empty";
    }
    if (batch.end_rules.max_failures !== undefined) {
      const failures = [...(this.batchFailures.get(batch.id)?.values() ?? [])].reduce((sum, count) => sum + count, 0);
      if (failures >= batch.end_rules.max_failures) return "failures";
    }
    if (batch.end_rules.max_questions !== undefined) {
      let questions = 0;
      for (const member of batch.members) {
        const item = ops.index.getInsensitive(member.id);
        if (item?.meta.question && item.meta.question.to !== "peer") questions += 1;
      }
      if (questions >= batch.end_rules.max_questions) return "questions";
    }
    return undefined;
  }

  /**
   * Restore the saved steward and dispatch values once, then mark unfinished
   * members with the batch's pool-return line. A crash anywhere before the
   * restored stamp replays the idempotent writes on the next daemon tick.
   */
  private batchNightRestore(batch: Batch, ops: WorkspaceOps): void {
    const saved = batchNightSavedOf(batch);
    if (!saved || saved.phase === "restored") return;
    const by = this.batchNightActor();
    ops.ensureFixedStewards(by);
    const fixed = ops.batchNightFixedStewards();
    const changes: Array<{ id: string; scope?: string; powers?: string[] }> = [];
    const custom = fixed.custom;
    if (custom) {
      const samePowers =
        custom.powers.length === saved.custom.powers.length &&
        custom.powers.every((power) => saved.custom.powers.includes(power));
      if (custom.scope !== saved.custom.scope || !samePowers) {
        changes.push({ id: custom.id, scope: saved.custom.scope, powers: saved.custom.powers });
      }
    }
    for (const slot of ["light", "full"] as const) {
      const before = saved.stewards[slot];
      const steward = fixed[slot];
      if (!before || !steward || steward.scope === before.scope) continue;
      changes.push({ id: steward.id, scope: before.scope });
    }
    if (changes.length) ops.batchNightWriteMandates(changes, by);
    const filterBack = this.batchNightMachineFilterValue(batch, this.wsr.store.machine);
    if (filterBack !== undefined && this.filter.raw !== filterBack) this.update({ filter: filterBack });
    this.batchNightMarkUnfinished(batch, ops);
    ops.batches.saveNight(
      batch.id,
      { ...saved, phase: "restored", restored_at: this.clock.iso() } as unknown as Record<string, unknown>,
    );
    this.emit("batch_night_restored", { batch: batch.id });
  }

  /** Write the pool-return mark once on every member that is not done or in review. */
  private batchNightMarkUnfinished(batch: Batch, ops: WorkspaceOps): void {
    const at = this.clock.iso();
    for (const member of batch.members) {
      const item = ops.index.getInsensitive(member.id);
      if (!item || item.meta.archived === true) continue;
      if (isTerminal(item.meta.status) || item.meta.status === DONE_STATUS || item.meta.status === REVIEW_STATUS) {
        continue;
      }
      let already = false;
      try {
        already = readFileSync(join(this.wsr.ws.plansDir, item.path), "utf8").includes(`from batch ${batch.id}`);
      } catch {
        // an unreadable file still gets the normal annotate attempt below
      }
      if (already) continue;
      void ops.store
        .annotate(item.meta.id, {
          heading: "Log",
          lines: [`- ${at} from batch ${batch.id}`],
          actor: this.daemonActor(),
        })
        .catch((e) =>
          this.emit("batch_night_mark_fail", { batch: batch.id, item: item.meta.id, error: (e as Error).message }),
        );
    }
  }

  tick(): void {
    // TE-0825: the opener author runs even while dispatch is disabled or paused
    try {
      this.openerAuthor.tick();
    } catch {
      /* an author fault never stalls the dispatch sweep */
    }
    this.lifeSignSweep();
    // TE-0289: mail delivery runs even while disabled or paused — an urgent
    // message to a child that is still running is the human's hand
    for (const entry of this.children.values()) {
      if (!entry.conversation && (entry.conversationTries ?? 0) < CONVERSATION_PROBE_MAX) {
        void this.captureConversation(entry);
      }
    }
    void this.mailSweep();
    // TEO-0018: the batch night lifecycle is independent of the enabled and
    // paused gates — an open batch still starts its night state here, and its
    // end rules close it even while dispatch itself is off
    this.batchNightSweep(new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home));
    if (!this.enabled || this.pausedReason !== undefined) return;
    const resolved = this.resolveCommands();
    if (resolved.coderConfigValid) this.pruneCommandState("coder", resolved.coders);
    if (resolved.reviewerConfigValid) this.pruneCommandState("reviewer", resolved.reviewers);
    // TE-0594: a steward-only machine still sweeps decision points — the
    // pick loop below breaks on the first empty command pool
    if (!resolved.coders.length && !resolved.reviewers.length && !resolved.steward) return;

    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    if (this.pendingClaim) {
      const pendingItem = ops.index.get(this.pendingClaim);
      if (
        !this.children.has(this.pendingClaim) ||
        pendingItem?.claim != null ||
        pendingItem?.meta.status !== READY_STATUS
      ) {
        this.pendingClaim = undefined;
      }
    }

    const { items, ready, onlineIds, tried } = this.collectBoard(ops);
    this.liftUnexhaustedReviewerBlocks(items, ops, resolved);
    const runningModes = new Map<string, Mode>();
    for (const [id, entry] of this.children) {
      runningModes.set(id, entry.mode);
    }

    const runCfg = RunConfig.parse({
      ...(resolved.coders[0] ? { coder: resolved.coders[0].command } : {}),
      ...(resolved.reviewers[0] ? { reviewer: resolved.reviewers[0].command } : {}),
      concurrency: Math.max(1, this.maxIssues),
      fix_rounds: resolved.fixRounds,
    });
    const state: RunState = {
      running: runningModes,
      fixes: this.fixes,
      tried,
      pendingClaim: this.pendingClaim,
      started: 0,
    };
    const admission = this.admissionCtx(resolved, ops);

    let pickableItems = [...items];
    // TEO-0018: a grown member waiting for an offline machine stays on the
    // board but out of the pick — the night sweep re-evaluates reach every tick
    if (this.batchOfflineBlocks.size) {
      pickableItems = pickableItems.filter((entry) => !this.batchOfflineBlocks.has(entry.id.toUpperCase()));
    }
    while (this.enabled && onlineIds.size < this.maxIssues) {
      // TE-0707: a down role's items stay out of the pick — recomputed each
      // pass so a probe just started locks the role's other items again
      const gated = this.gateDownRoleItems(pickableItems, ready, resolved);
      const pick = pickNext(
        runCfg,
        state,
        gated.items,
        gated.ready,
        this.wsr.store.machine,
        Infinity,
        undefined,
        this.filter,
        admission,
      );
      if (!pick) break;
      // TE-0386: the pick already carries the actor admission qualified —
      // the spawn is its command, whatever mode it is. TE-0877: a reviewer
      // command exhausted on this item steps aside for a permitted backup.
      const pool = pick.mode === REVIEW_MODE ? resolved.reviewers : resolved.coders;
      const cmdSpec =
        pick.mode === REVIEW_MODE
          ? this.reviewerCommandForItem(
              pick,
              items.find((entry) => entry.id === pick.id),
              pool,
              admission,
            )
          : this.commandForActor(pool, pick.actor);
      if (!cmdSpec) {
        // TE-0879: a review item can wait for an unexhausted down backup. It must
        // not become a head-of-line block for every later pick in the queue.
        const before = pickableItems.length;
        pickableItems = pickableItems.filter((entry) => entry.id !== pick.id);
        if (pickableItems.length === before) break;
        continue;
      }
      const atStart = ops.index.get(pick.id);
      const startVersion = atStart?.meta.version ?? 0;
      const startAttempts = atStart?.meta.attempts ?? 0;
      onlineIds.add(pick.id);
      state.running.set(pick.id, pick.mode);
      if (pick.mode === "work") {
        this.pendingClaim = pick.id;
        state.pendingClaim = pick.id;
      }
      if (pick.mode === "fix") {
        this.fixes.set(pick.id, (this.fixes.get(pick.id) ?? 0) + 1);
        this.persist();
      }
      this.startItem(pick, cmdSpec, startVersion, startAttempts);
      if (pick.mode === "work") break;
    }
    // TE-0484: --now pushes start past the cap — each was a deliberate human
    // act; every non-cap admission refusal still applies to them
    this.startNowPushes(runCfg, state, items, ready, admission, resolved, ops, onlineIds);
    // TE-0594 / TE-0677: decision points inside an active mandate's scope
    // wake the seat session — one long-lived run per mandate, restarted
    // when the in-scope waiting board changes
    void this.stewardSweep(resolved, ops, items).catch((err) => {
      this.emit("steward_fail", { error: (err as Error).message });
    });
  }

  /**
   * TE-0484: the --now answer at push time — the same board, filter and
   * admission the next tick computes, with the push flag forced on so the
   * filter answer matches the state perform() is about to leave. Returns
   * the refusal reason, or undefined when the item can start.
   */
  private nowPushRefusal(id: string): string | undefined {
    const resolved = this.resolveCommands();
    if (!resolved.coders.length && !resolved.reviewers.length) {
      return "no dispatch commands are configured";
    }
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const { items, ready, tried } = this.collectBoard(ops);
    const pushed = items.map((entry) =>
      entry.id === id ? { ...entry, dispatch_push: { at: this.clock.iso() } } : entry,
    );
    const runCfg = RunConfig.parse({
      ...(resolved.coders[0] ? { coder: resolved.coders[0].command } : {}),
      ...(resolved.reviewers[0] ? { reviewer: resolved.reviewers[0].command } : {}),
      concurrency: Math.max(1, this.maxIssues),
      fix_rounds: resolved.fixRounds,
    });
    const candidate = listDispatchCandidates(
      runCfg,
      { fixes: this.fixes, tried },
      pushed,
      ready,
      this.wsr.store.machine,
      undefined,
      this.filter,
      this.admissionCtx(resolved, ops),
    ).find((c) => c.id === id);
    if (!candidate) {
      const entry = items.find((e) => e.id === id);
      return entry?.claim
        ? `'${id}' is claimed by ${entry.claim.holder}`
        : `'${id}' has no dispatch pick in its current state`;
    }
    // TE-0707: a down role refuses its pushes too, until the backoff probe
    const downReason = this.roleDownReason(candidate.mode === REVIEW_MODE ? "reviewer" : "coder", resolved);
    if (downReason) return downReason;
    if (candidate.admission && !candidate.admission.ok) {
      return candidate.admission.reasons.join("; ");
    }
    const cmdSpec = this.commandForActor(
      candidate.mode === REVIEW_MODE ? resolved.reviewers : resolved.coders,
      candidate.admission?.actor,
    );
    return cmdSpec ? undefined : "no configured command covers this pick";
  }

  /**
   * TE-0484: start every pending --now push — past the cap, one run each.
   * The candidate list is the tick's own, so mode, actor and every
   * non-cap admission gate answer exactly as a normal pick would. A
   * refusal drops the pending mark and lands on the event log; the item
   * keeps its push flag for the ordinary queue.
   */
  private startNowPushes(
    runCfg: RunConfig,
    state: RunState,
    items: RunItem[],
    ready: string[],
    admission: AdmissionContext,
    resolved: ResolvedCommands,
    ops: WorkspaceOps,
    onlineIds: Set<string>,
  ): void {
    if (!this.pushNow.size) return;
    const candidates = listDispatchCandidates(
      runCfg,
      { fixes: this.fixes, tried: state.tried },
      items,
      ready,
      this.wsr.store.machine,
      undefined,
      this.filter,
      admission,
    );
    const byId = new Map(candidates.map((c) => [c.id, c]));
    for (const id of [...this.pushNow]) {
      // a normal pick may have taken the item earlier in this same tick —
      // the run starts either way, the over-cap mark is simply not needed
      if (state.running.has(id) || onlineIds.has(id)) {
        this.pushNow.delete(id);
        this.persist();
        continue;
      }
      const candidate = byId.get(id);
      const drop = (reason: string) => {
        this.pushNow.delete(id);
        this.persist();
        this.emit("dispatch_push_now", { id, started: false, reason });
      };
      if (!candidate) {
        drop("no dispatch pick in its current state");
        continue;
      }
      // TE-0707: a down role refuses its pushes too — checked live so a
      // probe started earlier in this loop locks the next push again
      const downReason = this.roleDownReason(candidate.mode === REVIEW_MODE ? "reviewer" : "coder", resolved);
      if (downReason) {
        drop(downReason);
        continue;
      }
      if (candidate.admission && !candidate.admission.ok) {
        drop(candidate.admission.reasons.join("; "));
        continue;
      }
      const pick: Pick = {
        id: candidate.id,
        mode: candidate.mode,
        reasons: candidate.admission?.reasons,
        actor: candidate.admission?.actor,
      };
      const pool = pick.mode === REVIEW_MODE ? resolved.reviewers : resolved.coders;
      const cmdSpec =
        pick.mode === REVIEW_MODE
          ? this.reviewerCommandForItem(
              pick,
              items.find((entry) => entry.id === pick.id),
              pool,
              admission,
            )
          : this.commandForActor(pool, pick.actor);
      if (!cmdSpec) {
        drop("no configured command covers this pick");
        continue;
      }
      const atStart = ops.index.get(pick.id);
      const startVersion = atStart?.meta.version ?? 0;
      const startAttempts = atStart?.meta.attempts ?? 0;
      onlineIds.add(pick.id);
      state.running.set(pick.id, pick.mode);
      if (pick.mode === "work") {
        this.pendingClaim = pick.id;
        state.pendingClaim = pick.id;
      }
      if (pick.mode === "fix") {
        this.fixes.set(pick.id, (this.fixes.get(pick.id) ?? 0) + 1);
      }
      this.pushNow.delete(pick.id);
      // startItem registers the child with now=true; the persist after it
      // writes both the spent push_now mark and the now_runs claim exemption
      this.startItem(pick, cmdSpec, startVersion, startAttempts, true);
      this.persist();
      this.emit("dispatch_push_now", { id: pick.id, started: true, mode: pick.mode });
      if (pick.mode === "work") break;
    }
  }

  // ---- TE-0289: mail delivery path 3 — stop and resume for the message --

  /**
   * Record the child agent's own conversation id on the active entry, in
   * the run log and on status().running. A `session_id` printed in the log
   * covers stream-json agents (claude --output-format stream-json); devin
   * names its sessions through `devin list --format json` run in the
   * workspace root (TE-0288). Returns the id once known, else undefined.
   */
  async captureConversation(entry: ActiveChild): Promise<string | undefined> {
    if (entry.conversation) return entry.conversation;
    if (this.conversationProbing.has(entry.id)) return undefined;
    this.conversationProbing.add(entry.id);
    // a try counts only when a probe actually starts — a tick that finds a
    // probe still in flight spends nothing from the budget
    entry.conversationTries = (entry.conversationTries ?? 0) + 1;
    try {
      const found = await this.probeConversation(entry);
      if (found && this.children.get(entry.id) === entry && !entry.conversation) {
        entry.conversation = found;
        try {
          // the stream keeps write order with the child's output; an adopted
          // orphan has none — append to the file directly
          if (entry.logStream) entry.logStream.write(`\n[teamengage] agent conversation: ${found}\n`);
          else if (entry.log) appendFileSync(entry.log, `\n[teamengage] agent conversation: ${found}\n`);
        } catch {
          // a closed stream only loses the marker line — the id still lands
        }
        this.emit("dispatch_conversation", { id: entry.id, conversation: found });
      }
      return entry.conversation;
    } finally {
      this.conversationProbing.delete(entry.id);
    }
  }

  private async probeConversation(entry: ActiveChild): Promise<string | undefined> {
    // the log scan covers stream-json agents — claude prints session_id
    if (entry.log && existsSync(entry.log)) {
      try {
        for (const line of tailLines(entry.log, 100)) {
          const m = /"session_id"\s*:\s*"([A-Za-z0-9_-]+)"/.exec(line);
          if (m) return m[1];
        }
      } catch {
        // log unreadable — fall through to the agent probe
      }
    }
    // devin keeps sessions in its own store; `devin list` in the workspace
    // root names them — the one active since this spawn is the child's.
    // Word-match: an adopted orphan's argv is `bash -c devin -p ...`.
    if (entry.command && /\bdevin\b/.test(entry.command)) {
      return this.devinConversation(entry);
    }
    return undefined;
  }

  private async devinConversation(entry: ActiveChild): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync("devin", ["list", "--format", "json"], {
        cwd: this.wsr.ws.root,
        timeout: 15_000,
      });
      const parsed: unknown = JSON.parse(stdout);
      const rows = Array.isArray(parsed)
        ? parsed
        : ((parsed as { sessions?: unknown[] }).sessions ?? []);
      // only a session touched since the spawn counts — an older devin
      // session in the same root must never be resumed by mistake
      const floor = Date.parse(entry.started_at) - 60_000;
      let bestId: string | undefined;
      let bestTs = -Infinity;
      for (const row of rows as Array<Record<string, unknown>>) {
        // devin reports epoch seconds as a bare number; a numeric string or
        // an ISO date also shows up in older versions
        const raw =
          row.last_activity_at ?? row.last_activity ?? row.updated_at ?? row.created_at;
        const ts =
          typeof raw === "number" || /^\d+$/.test(String(raw ?? ""))
            ? Number(raw) * (Number(raw) < 1e12 ? 1000 : 1)
            : Date.parse(String(raw ?? ""));
        if (!Number.isFinite(ts) || ts < floor || ts <= bestTs) continue;
        bestTs = ts;
        if (typeof row.id === "string" && row.id) bestId = row.id;
      }
      return bestId;
    } catch {
      return undefined;
    }
  }

  /**
   * TE-0289: every queued message that is due for stop+resume — urgent at
   * once, normal after message_resume_after undelivered — to an item with
   * a dispatched child. With a resume_command and a recorded conversation
   * the child is stopped (claim, session and token kept — not an attempt)
   * and restarted with the message as the prompt; without either the child
   * keeps running and the message is flagged 'cannot deliver now'.
   * Called on every tick and kicked by the tell route for urgent mail.
   */
  async mailSweep(): Promise<void> {
    if (this.children.size === 0) return;
    let messages: Message[];
    try {
      messages = await this.wsr.store.mailStore.list();
    } catch {
      return; // store not ready — the next tick retries
    }
    let resumeAfterMs: number;
    try {
      resumeAfterMs = parseDuration(this.wsr.ws.config.message_resume_after);
    } catch {
      resumeAfterMs = 10 * 60_000;
    }
    const now = this.clock.now();
    const due = new Map<string, Message[]>();
    for (const m of messages) {
      if (m.state !== "queued" || !this.children.has(m.item)) continue;
      const age = now - Date.parse(m.sent_at);
      if (m.priority !== "urgent" && (!Number.isFinite(age) || age < resumeAfterMs)) continue;
      due.set(m.item, [...(due.get(m.item) ?? []), m]);
    }
    if (due.size === 0) return;
    const resolved = this.resolveCommands();
    for (const [item, list] of due) {
      if (this.resumeInFlight.has(item)) continue;
      const active = this.children.get(item);
      if (!active) continue;
      const resumeCommand =
        active.role === "reviewer" ? resolved.reviewerResume : resolved.coderResume;
      if (!resumeCommand) {
        for (const m of list) await this.flagUndeliverable(m, "no resume_command configured");
        continue;
      }
      let conversation = active.conversation;
      if (!conversation) {
        // one last probe round before the message is flagged — a slow agent
        // may not have printed its session id yet
        const deadline = Date.now() + 5_000;
        while (!conversation && Date.now() < deadline) {
          conversation = await this.captureConversation(active);
          if (!conversation) await new Promise((r) => setTimeout(r, 200));
        }
      }
      if (!conversation) {
        for (const m of list) await this.flagUndeliverable(m, "no agent conversation id");
        continue;
      }
      this.resumeInFlight.add(item);
      try {
        await this.deliverByResume(item, list, active, resumeCommand);
      } finally {
        this.resumeInFlight.delete(item);
      }
    }
  }

  /**
   * Flag a queued message the resume path cannot deliver — the child keeps
   * running. The record's delivery_problem line is what the human reads;
   * a later resume still works (delivery replaces the flag).
   */
  private async flagUndeliverable(m: Message, why: string): Promise<void> {
    const note = `cannot deliver now — ${why}`;
    if (typeof m.delivery_problem === "string" && m.delivery_problem === note) return;
    try {
      await this.wsr.store.enqueue(async () => {
        await this.wsr.store.mailStore.update(m.id, {
          delivery_problem: note,
          flagged_at: this.clock.iso(),
        } as Partial<Message>);
        await this.wsr.store.logEvent({
          ts: this.clock.iso(),
          actor: "daemon",
          item: m.item,
          action: "mail_blocked",
          note: `${m.id} ${note}`,
        });
      });
      this.emit("dispatch_mail_blocked", { id: m.item, message: m.id, reason: why });
    } catch {
      // store not ready — the next sweep retries
    }
  }

  /**
   * Stop the child and restart it on the role's resume_command with the
   * queued messages as the prompt. The entry keeps its token, session and
   * claim — a stop for resume is never an attempt — and each message is
   * marked delivered via resume so the resumed session may ack it.
   */
  private async deliverByResume(
    item: string,
    list: Message[],
    active: ActiveChild,
    resumeCommand: string,
  ): Promise<void> {
    const conversation = active.conversation!;
    // the killed child's exit handlers go first — its late exit must not
    // reap the resumed entry or count a failure
    active.child?.removeAllListeners("exit");
    active.child?.removeAllListeners("error");
    const oldPid = active.pid;
    this.killMarkedTree(item, active);
    active.child = undefined;
    // pid 0 makes the reap probe skip the entry while the tree dies —
    // resume CLIs refuse to start while the old run holds the session lock
    active.pid = 0;
    const killDeadline = Date.now() + RESUME_KILL_WAIT_MS;
    const killTag = active.run ?? this.runTag;
    while (Date.now() < killDeadline) {
      const alive = scanProcesses().some(
        (p) =>
          p.item === item &&
          p.pid !== process.pid &&
          (!p.run || p.run === killTag) &&
          pidAlive(p.pid),
      );
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    // a stopAll/per-item stop during the wait removed the entry — no resume
    if (this.children.get(item) !== active) return;
    // the delivery run is mode 'mail' — not 'resume': a dead-claim resume is
    // a real work run whose exit books failures, a mail child is one-shot
    // delivery and its exit never counts as a run on the item
    active.mode = "mail";
    active.started_at = this.clock.iso();
    const command = resumeCommand.replace(/\{conversation\}/g, conversation);
    const prompt = this.resumePrompt(list, active);
    const startAttempts =
      new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home).index.get(item)?.meta
        .attempts ?? 0;
    this.emit("dispatch_resume", { id: item, pid: oldPid, messages: list.map((m) => m.id) });
    this.spawnChildProcess(
      { id: item, mode: "mail", reasons: list.map((m) => `mail ${m.id} ${m.priority}`) },
      active.role,
      { command, source: "run" },
      startAttempts,
      active,
      active.token,
      { prompt },
    );
    // a failed spawn removed the entry and booked the role failure — the
    // resume never ran, so the messages stay queued for the next try
    if (this.children.get(item) !== active || active.child === undefined) return;
    const deliveredAt = this.clock.iso();
    try {
      await this.wsr.store.enqueue(async () => {
        for (const m of list) {
          // delivery replaces a 'cannot deliver now' flag — drop both fields
          await this.wsr.store.mailStore.update(m.id, {
            state: "delivered",
            delivered_via: "resume",
            delivered_at: deliveredAt,
            delivery_problem: undefined,
            flagged_at: undefined,
            ...(active.sessionId ? { delivered_to: active.sessionId } : {}),
          });
        }
        await this.wsr.store.logEvent({
          ts: deliveredAt,
          actor: "daemon",
          item,
          action: "mail",
          note: `${list.map((m) => m.id).join(", ")} delivered via resume`,
        });
      });
    } catch {
      // store not ready — the prompt already delivered it; the record stays queued
    }
  }

  /** The prompt the resume command gets: the message plus how to ack it. */
  private resumePrompt(list: Message[], active: ActiveChild): string {
    const port =
      this.preferredPort ?? readDaemonInfo(this.home)?.port ?? (Number(process.env.TE_PORT) || 0);
    const base = this.baseUrl ?? `http://127.0.0.1:${port}`;
    const tokenArg = active.token ?? "<your session token>";
    const lines = list
      .map((m) => `MESSAGE FROM THE HUMAN (${m.id}, ${m.priority}): ${m.text}`)
      .join("\n");
    const acks = list
      .map(
        (m) =>
          `curl ${base}/agent/ack/${m.id} -s -X POST -H "X-TE-Session: ${tokenArg}" -d '{"reply":"..."}'`,
      )
      .join(" ; ");
    return (
      `${lines}\n` +
      `You still hold ${active.id} — do not claim it again; send the header "X-TE-Session: ${tokenArg}" on every call. ` +
      `Answer the message${list.length > 1 ? "s" : ""} now (${acks}), then continue your work on ${active.id}.`
    );
  }

  private async openRemoteSession(
    baseUrl: string,
    agent: string,
    role: "coder" | "reviewer",
    label: string,
    adopt: boolean,
    model?: string,
  ): Promise<{ token: string; resume: string[]; sessionId?: string }> {
    const res = await fetch(`${baseUrl}/agent/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent,
        role,
        label,
        workspace: this.wsr.ws.name,
        dispatch: true,
        adopt,
        ...(model ? { model } : {}),
      }),
    });
    const text = await res.text();
    const token = /^token (\S+)/m.exec(text)?.[1];
    if (!res.ok || !token) {
      throw new Error(`hello failed: ${text.split("\n")[0] ?? res.status}`);
    }
    const resume = /^resume: (.+)$/m.exec(text)?.[1]?.split(/,\s*/) ?? [];
    // TE-0206: mark the minted session on the shared registry — ops.claim
    // hard-caps claims from sessions the dispatcher opened
    const sessionId = /^session (\S+)/m.exec(text)?.[1];
    if (sessionId) {
      this.sessions.markDispatchMinted(sessionId);
      // TE-0208: resume admits only holders this dispatcher minted itself
      this.mintedIds.add(sessionId);
      this.persist();
    }
    return { token, resume, sessionId };
  }

  /**
   * Item ids this dispatcher holds right now — running children plus the
   * pending work claim. The claim sweep (TE-0207) must never touch them.
   */
  heldItemIds(): Set<string> {
    const ids = new Set<string>(this.children.keys());
    if (this.pendingClaim) ids.add(this.pendingClaim);
    return ids;
  }

  /**
   * TE-0809: the item ids the steward sweep would mark 'stuck' right now —
   * a live child with no life activity past the report's stuck threshold.
   * The inbox's steward_escalations reads this so an escalate on a stuck
   * item is not filtered out of the waiting set.
   */
  stuckItemIds(): string[] {
    const now = this.clock.now();
    const ids: string[] = [];
    for (const entry of this.children.values()) {
      if (now - this.lifeActivityAt(entry, now) > REPORT_STUCK_AFTER_MS) ids.push(entry.id);
    }
    return ids;
  }

  /**
   * TE-0423: did this dispatcher mint the session id? mintedIds persists,
   * so the answer still holds after a restart emptied the session
   * registry — that is what the dead-session sweep needs.
   */
  isMintedSession(id: string): boolean {
    return this.mintedIds.has(id);
  }

  /**
   * TE-0423: the claim sweep released these items — hold each one's next
   * pick for dispatch_retry_after so a spawn→die→release loop on a flaky
   * link cannot churn.
   */
  noteSwept(ids: string[]): void {
    if (!ids.length) return;
    const until = this.clock.now() + parseDuration(this.wsr.ws.config.dispatch_retry_after);
    for (const id of ids) this.retryUntil.set(id, until);
    this.persist();
  }

  /**
   * TE-0219 — reattach orphaned agent processes. A dispatch child outlives
   * its session two ways: the session is idle-pruned while the agent stays
   * quiet, or the daemon restarts (sessions, HTTP tokens and `children` are
   * in-memory). For each marked orphan: mint a session carrying its pid,
   * adopt the item's dead claim so the holder matches the new session,
   * rebind its recovered TE_SESSION token so the next X-TE-Session call
   * works without a new hello, and put the pid back in `children` so it
   * counts toward `online_issues` and exits are reaped.
   */
  async discoverOrphans(
    opts: {
      scan?: () => ProcScan[];
      rebind?: (token: string, session: Session, wsr: WorkspaceRuntime) => void;
    } = {},
  ): Promise<DiscoverReport> {
    const rebind = opts.rebind ?? agentTokens.rebind;
    const procs = (opts.scan ?? (() => scanProcesses()))();
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const report: DiscoverReport = { scanned: procs.length, reattached: [], skipped: [] };
    // TE-0238: a marked root must look like a real agent — an argv token
    // basename matching a configured coder or reviewer command
    const resolved = this.resolveCommands();
    const agentNames = new Set(
      [...resolved.coders, ...resolved.reviewers].map((entry) => agentName(entry.command)),
    );
    // a marker tree shares one env — only the process whose parent does NOT
    // carry the same TE_ITEM is the spawned root we track
    const markedByItem = new Map<string, Set<number>>();
    for (const p of procs) {
      if (!p.item) continue;
      let set = markedByItem.get(p.item);
      if (!set) markedByItem.set(p.item, (set = new Set()));
      set.add(p.pid);
    }
    const roots = procs
      .filter((p) => p.item !== undefined && !markedByItem.get(p.item)!.has(p.ppid))
      .sort((a, b) => a.pid - b.pid);
    const rootPids = new Set(roots.map((p) => p.pid));
    // TE-0484: snapshot the persisted --now marks before the loop — the
    // per-item persist() below rewrites now_runs from the children map and
    // would erase the marks of orphans not yet reattached
    const nowRuns = new Set(this.loadState()?.now_runs ?? []);
    for (const p of procs) {
      if (!p.item) report.skipped.push({ pid: p.pid, reason: "no_marker" });
      else if (!rootPids.has(p.pid))
        report.skipped.push({ pid: p.pid, item: p.item, reason: "child_process" });
    }
    for (const p of roots) {
      const item = p.item!;
      const skip = (reason: string) => report.skipped.push({ pid: p.pid, item, reason });
      // the daemon itself may carry TE_* from the agent whose te call spawned it
      if (p.pid === process.pid) {
        skip("daemon_self");
        continue;
      }
      if (this.children.has(item)) {
        skip("already_running");
        continue;
      }
      if (!pidAlive(p.pid)) {
        skip("exited");
        continue;
      }
      // TE-0238: the marker env propagates to every descendant — a reparented
      // helper is a marked root too. When agent commands are configured,
      // trust only a root whose argv names one; a workspace with no
      // configured commands has nothing to compare and keeps the old trust.
      // an argv read — the scan entry's or a live one — can land in the
      // child's exec window and come back empty; settle it before the check
      const cmdline = p.cmdline || (await procCmdlineSettled(p.pid));
      if (agentNames.size && !cmdlineMatchesAgent(cmdline, agentNames)) {
        skip("not_an_agent");
        continue;
      }
      const it = ops.index.get(item);
      if (!it) {
        skip("unknown_item");
        continue;
      }
      // a reviewer never holds the claim — the submitter's claim stays as is
      const isReview = p.mode === REVIEW_MODE;
      if (!isReview && it.claim && !ops.claimDead(it.claim)) {
        skip("claim_live");
        continue;
      }
      // adoption matches the holder's agent name — take it from the dead
      // claim; an unclaimed item gets a plain "discovered" session.
      // A reviewer gets the "<agent>-review" name and does not adopt.
      const baseAgent = it.claim ? it.claim.holder.split("@")[0].split("#")[0] : "discovered";
      const agent = isReview ? `${baseAgent}-review` : baseAgent;
      // TE-0484: a --now run keeps its over-cap mark across a daemon restart —
      // the persisted now_runs still names it, so its claim stays exempt
      const wasNowRun = nowRuns.has(item);
      const { session, resume } = await ops.hello(
        agent,
        p.pid,
        undefined,
        p.role,
        undefined,
        item,
        !isReview,
      );
      this.mintedIds.add(session.id);
      this.persist();
      if (p.token) rebind?.(p.token, session, this.wsr);
      // TE-0590: recover the configured agent/model an orphan runs — its
      // argv still names the agent CLI through a bash -c wrapper
      const matchedSpec = [...resolved.coders, ...resolved.reviewers].find((entry) =>
        cmdlineMatchesAgent(cmdline ?? "", new Set([agentName(entry.command)])),
      );
      this.children.set(item, {
        id: item,
        mode: p.mode ?? "work",
        role: p.role ?? "coder",
        pid: p.pid,
        started_at: p.started_at || this.clock.iso(),
        token: p.token,
        sessionId: session.id,
        run: p.run,
        baselineAttempts: it.meta.attempts ?? 0,
        heldAtStart: resume.length > 0,
        log: this.latestLogPath(item),
        // TE-0289: the whole argv — a `bash -c` wrapper still names its agent
        command: cmdline?.split("\0").filter(Boolean).join(" "),
        agent: matchedSpec ? agentName(matchedSpec.command) : agent,
        ...(matchedSpec && commandModel(matchedSpec.command)
          ? { model: commandModel(matchedSpec.command) }
          : {}),
        ...(wasNowRun ? { now: true } : {}),
      });
      this.emit("dispatch_discover", {
        id: item,
        pid: p.pid,
        session: session.id,
        adopted: resume.length > 0,
      });
      report.reattached.push({
        pid: p.pid,
        id: item,
        session: session.id,
        claim: resume.length > 0 ? "adopted" : "none",
        token: p.token !== undefined,
      });
    }
    return report;
  }

  private closeRemoteSession(baseUrl: string, token: string): Promise<void> {
    return fetch(`${baseUrl}/agent/bye`, {
      method: "POST",
      headers: { "x-te-session": token },
    }).then(
      () => {},
      () => {},
    );
  }

  private startItem(
    pick: Pick,
    cmdSpec: { command: string; source: "dispatch" | "run" },
    startVersion: number,
    startAttempts: number,
    now = false,
  ): void {
    const role: "coder" | "reviewer" = pick.mode === REVIEW_MODE ? "reviewer" : "coder";
    const startedAt = this.clock.iso();
    const model = commandModel(cmdSpec.command);
    const activeEntry: ActiveChild = {
      id: pick.id,
      mode: pick.mode,
      role,
      pid: 0,
      started_at: startedAt,
      run: this.runTag,
      // TE-0590: the report names the agent and model without re-parsing argv
      agent: agentName(cmdSpec.command),
      downCommand: cmdSpec.command,
      ...(model ? { model } : {}),
      ...(now ? { now: true } : {}),
    };
    // TE-0707/TE-0872/TEO-0005: a run started for a down command is its one
    // backoff probe — the gate refuses that command again until it exits
    const probeKey = this.downSubjectKey(role, cmdSpec.command);
    const probeSubjectDown = this.commandDowns.has(this.commandStateKey(role, cmdSpec.command));
    if (probeSubjectDown) {
      activeEntry.probe = true;
      activeEntry.probeKey = probeKey;
      this.downProbing.add(probeKey);
    }
    this.children.set(pick.id, activeEntry);

    if (!this.baseUrl) {
      this.spawnChildProcess(pick, role, cmdSpec, startAttempts, activeEntry, undefined);
      return;
    }

    const baseUrl = this.baseUrl;
    const baseAgent = agentName(cmdSpec.command);
    const sessionAgent = role === "reviewer" ? `${baseAgent}-review` : baseAgent;
    void this.openRemoteSession(baseUrl, sessionAgent, role, pick.id, pick.mode === "resume", model)
      .then((opened) => {
        if (!this.children.has(pick.id)) {
          void this.closeRemoteSession(baseUrl, opened.token);
          return;
        }
        if (pick.mode === "resume" && !opened.resume.includes(pick.id)) {
          this.children.delete(pick.id);
          this.triedVersions.set(pick.id, startVersion);
          this.persist();
          void this.closeRemoteSession(baseUrl, opened.token);
          return;
        }
        activeEntry.token = opened.token;
        activeEntry.sessionId = opened.sessionId;
        activeEntry.heldAtStart = opened.resume.includes(pick.id);
        this.spawnChildProcess(pick, role, cmdSpec, startAttempts, activeEntry, opened.token);
      })
      .catch((err: Error) => {
        this.children.delete(pick.id);
        if (activeEntry.probeKey) this.downProbing.delete(activeEntry.probeKey);
        if (this.pendingClaim === pick.id) this.pendingClaim = undefined;
        this.recordFailure(role, pick.id, err.message, undefined, activeEntry.downCommand ?? cmdSpec.command);
      });
  }

  /**
   * TE-0571: the nice value every spawned agent gets — run.nice from
   * machine.yaml (default 10, 0 = off), applied only where `nice` exists.
   * Resolved once; `unavailable` tells the caller to log the one note.
   */
  private spawnNice(): { value: number; unavailable: boolean } {
    if (!this.niceSetting) {
      let configured = 10;
      try {
        configured = RunConfig.parse(loadMachineConfig(this.home).run ?? {}).nice ?? 10;
      } catch {
        configured = 10;
      }
      const available = niceCommandAvailable();
      this.niceSetting = {
        value: configured > 0 && available ? configured : 0,
        unavailable: configured > 0 && !available,
      };
    }
    return this.niceSetting;
  }

  private spawnChildProcess(
    pick: Pick,
    role: "coder" | "reviewer",
    cmdSpec: { command: string; source: "dispatch" | "run" },
    startAttempts: number,
    activeEntry: ActiveChild,
    token: string | undefined,
    opts: { prompt?: string } = {},
  ): void {
    const logDir = join(this.home, "runs", this.wsr.ws.name);
    mkdirSync(logDir, { recursive: true });
    const log = join(logDir, `dispatch-${pick.id}-${pick.mode}-${this.clock.now()}.log`);
    const out = createWriteStream(log);
    activeEntry.log = log;
    activeEntry.logStream = out;
    activeEntry.command = cmdSpec.command;
    // an unhandled stream error (e.g. home removed mid-run) must not crash the daemon
    out.on("error", () => {});
    // TE-0498: an ad-hoc daemon cannot keep its agents alive through SIGTERM —
    // say so where the agent and the human must see it: the run log itself
    const protectionWarning = daemonChildrenProtectionWarning(this.home);
    if (protectionWarning) out.write(`[teamengage] WARNING: ${protectionWarning}\n`);
    // baseUrl is the bound port set right after listen; before that use the
    // port this daemon means to bind (or its last recorded one), never a guess
    const port = this.preferredPort ?? readDaemonInfo(this.home)?.port ?? (Number(process.env.TE_PORT) || 0);
    const base = this.baseUrl ?? `http://127.0.0.1:${port}`;
    const name = agentName(cmdSpec.command);
    // TE-0289: a resume spawn passes the message itself, not the te-work prompt
    const prompt = opts.prompt ?? promptFor(pick.mode, pick.id, name, base, token);
    const nice = this.spawnNice();
    if (nice.unavailable && !this.niceUnavailableNoted) {
      this.niceUnavailableNoted = true;
      out.write(
        "[teamengage] note: run.nice is set but 'nice' is not available on this platform — agents start at normal priority\n",
      );
    }
    const script = buildSpawnScript(cmdSpec.command, cmdSpec.source, nice.value);
    const { ACP_BACKEND: _acp, AI_AGENT: _ai, ...cleanEnv } = stripIdeEnv(process.env);

    let child: ChildProcess;
    try {
      child = spawn("bash", ["-c", script], {
        cwd: this.wsr.ws.root,
        env: {
          ...cleanEnv,
          TE_ROLE: role,
          TE_ITEM: pick.id,
          TE_MODE: pick.mode,
          TE_PROMPT: prompt,
          TE_RUN: this.runTag,
          TE_URL: base,
          ...(token ? { TE_SESSION: token } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      out.close();
      this.children.delete(pick.id);
      if (activeEntry.probeKey) this.downProbing.delete(activeEntry.probeKey);
      if (this.pendingClaim === pick.id) this.pendingClaim = undefined;
      if (token && this.baseUrl) void this.closeRemoteSession(this.baseUrl, token);
      this.recordFailure(role, pick.id, `spawn failed: ${(e as Error).message}`, undefined, activeEntry.downCommand ?? cmdSpec.command);
      return;
    }

    activeEntry.child = child;
    activeEntry.pid = child.pid ?? 0;
    // TE-0473: the first heartbeat is due one interval after the spawn;
    // process creation itself is the initial sign of life
    activeEntry.lastActivityAt = this.clock.now();
    activeEntry.lastHeartbeatAt = this.clock.now();
    activeEntry.activityProcesses = new Map();
    // TE-0218: the minted session carries no pid from hello — attach the
    // child's so the pid probe (not the 2h idle limit) keeps a quiet agent
    // live while its process runs
    if (activeEntry.sessionId && child.pid) {
      this.sessions.attachPid(activeEntry.sessionId, child.pid);
    }
    const noteOutput = (chunk: Buffer) => {
      const at = this.clock.now();
      activeEntry.lastOutputAt = at;
      activeEntry.lastActivityAt = at;
      // TE-0707: keep a rolling tail of the agent's own output — the exit
      // path reads the real cause (e.g. "auth expired") out of its last line
      const tail = (activeEntry.outTail ?? "") + chunk.toString();
      activeEntry.outTail = tail.length > 8192 ? tail.slice(-8192) : tail;
    };
    child.stdout?.on("data", noteOutput);
    child.stderr?.on("data", noteOutput);
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    this.emit("dispatch_start", {
      id: pick.id,
      mode: pick.mode,
      role,
      command: cmdSpec.command,
      pid: child.pid ?? 0,
      log,
      // TE-0208: the admission checks this pick qualified on
      reasons: pick.reasons ?? [],
    });
    if (protectionWarning) {
      this.emit("dispatch_unprotected", { id: pick.id, role, error: protectionWarning });
    }
    // TE-0277: a review push is one-shot like a work push — a reviewer never
    // claims, so the daemon consumes the flag as the session spawns. The
    // failed paths above already returned with the flag kept.
    if (pick.mode === REVIEW_MODE) this.clearReviewPush(pick.id);

    const finalizeExit = (errOrCode: Error | number | null) => {
      if (!this.children.has(pick.id)) return;
      this.children.delete(pick.id);
      if (activeEntry.probeKey) this.downProbing.delete(activeEntry.probeKey);
      if (this.pendingClaim === pick.id) this.pendingClaim = undefined;
      const cleanup =
        token && this.baseUrl ? this.closeRemoteSession(this.baseUrl, token) : Promise.resolve();
      void cleanup.finally(() => {
        void (async () => {
          try {
            if (errOrCode instanceof Error) {
              const downCommand = activeEntry.downCommand ?? cmdSpec.command;
              this.recordFailure(role, pick.id, errOrCode.message, undefined, downCommand);
              // TE-0707/TE-0872: a down subject's run failure is its fault —
              // it never feeds the per-item breaker
              const subjectDown = this.commandDowns.has(this.commandStateKey(role, downCommand));
              if (!subjectDown) {
                this.recordRunItemFailure(
                  role,
                  pick.id,
                  errOrCode.message,
                  downCommand,
                  new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home),
                );
              }
              return;
            }
            const exitOps = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
            const current = exitOps.index.get(pick.id);
            // TE-0467: a run that never held the item proves nothing about it —
            // a takeover whose start was refused because another live session
            // holds the claim (a revived holder, a takeover winner) exits
            // unsubmitted through no fault of the item. Neither the clean-exit
            // nor the nonzero-exit path may feed the per-item breaker then.
            // A review run never holds the item — the submitter keeps the
            // claim — so this exception belongs to the claiming modes only.
            const heldByLiveOther =
              pick.mode !== REVIEW_MODE &&
              current?.claim != null &&
              current.claim.holder !== activeEntry.sessionId &&
              !exitOps.claimDead(current.claim);
            const askedDuringRun =
              current &&
              (current.meta.status === READY_STATUS || current.meta.status === PROGRESS_STATUS)
                ? await this.runAskedItem(activeEntry)
                : false;
            this.noteRefusedToolCalls(
              pick.id,
              log,
              activeEntry.agent ?? agentName(cmdSpec.command),
            );
            if (errOrCode === 0) {
              const downCommand = activeEntry.downCommand ?? cmdSpec.command;
              this.commandFailures.set(this.commandStateKey(role, downCommand), 0);
              // TE-0707/TE-0872: a working run clears the streak — and a probe's
              // clean exit puts its down role or reviewer command back in service
              this.recoverRole(role, downCommand);
              // TE-0245: the outcome decides, not the version — a run that
              // claimed, wrote logs and released bumps the version yet ends
              // ready with no submission, and counts as a failed run. A
              // handoff also ends ready but grew meta.attempts, which already
              // counts toward tier escalation.
              const endedInHandoff = (current?.meta.attempts ?? 0) > startAttempts;
              const unsubmitted =
                pick.mode !== REVIEW_MODE &&
                // TE-0289: a mail child is one-shot delivery — its clean exit
                // is the message answered, not a run that ended unsubmitted
                pick.mode !== "mail" &&
                current &&
                !endedInHandoff &&
                !askedDuringRun &&
                (current.meta.status === READY_STATUS || current.meta.status === PROGRESS_STATUS);
              if (heldByLiveOther) {
                // TE-0467: leave the breaker untouched — not a failed run, and
                // not a healthy outcome that resets it either
              } else if (unsubmitted && (await this.runEverHeldItem(activeEntry))) {
                this.triedVersions.set(pick.id, current.meta.version);
                // TE-0208: a clean exit with no submission counts as a failed run
                this.recordItemFailure(pick.id, "finished with no submission");
              } else if (!unsubmitted) {
                this.itemFailures.delete(pick.id);
                this.reviewerItemFailures.delete(pick.id);
              }
            } else {
              // TE-0707: the agent's last line names the cause — never a
              // bare exit code; a down role's probe failure is still the
              // role's fault, never the item's
              const cause = this.failureCause(activeEntry, log);
              const why = cause ? `exit ${errOrCode}: ${cause}` : `exit ${errOrCode}`;
              const downCommand = activeEntry.downCommand ?? cmdSpec.command;
              this.recordFailure(role, pick.id, why, cause, downCommand);
              // TE-0707/TE-0872: a down subject's run failure is its fault —
              // it never feeds the per-item breaker
              const subjectDown = this.commandDowns.has(this.commandStateKey(role, downCommand));
              if (!heldByLiveOther && !askedDuringRun && !subjectDown) {
                this.recordRunItemFailure(role, pick.id, why, downCommand, exitOps);
              }
            }
          } finally {
            this.persist();
          }
        })();
      });
    };

    child.on("error", (err) => finalizeExit(err));
    child.on("exit", (code) => finalizeExit(code));
  }

  /**
   * TE-0277: consume a review pick's dispatch_push flag through the machine
   * (dispatch_unpush, daemon actor) — best-effort like recordItemFailure's
   * block write: a stale version just leaves the flag, which only admits
   * the same review pick again anyway.
   */
  // ---- steward (TE-0594 / DC5) --------------------------------------------

  /**
   * TE-0594: the live steward run /api/steward/decision validates against.
   * Undefined once the child exited — the exit handler drops the entry, and
   * a dead pid answers undefined even before the next tick reaps it.
   */
  stewardRun(runId: string): StewardRun | undefined {
    const run = this.stewardRuns.get(runId.trim());
    if (!run) return undefined;
    if (run.pid > 0 && !pidAlive(run.pid)) return undefined;
    return run;
  }

  /**
   * TE-0679: a steward decision landed for a live seat run. A powered
   * action is progress — it clears the item's no-progress count and any
   * hold; advice or escalate is a touch without progress — one strike
   * per run per item, and stop.no_progress holds the item for the
   * mandate until its board fingerprint changes. Returns {held:true}
   * when this decision is the one that held the item.
   */
  noteStewardDecision(runId: string, itemId: string, powered: boolean): { held?: boolean } {
    const run = this.stewardRuns.get(runId.trim());
    if (!run) return {};
    const key = itemId.trim().toUpperCase();
    if (powered) {
      (run.powered ??= new Set()).add(key);
      if (this.seatNoProgress.get(run.mandate)?.delete(key)) this.persist();
      if (this.seatHolds.get(run.mandate)?.delete(key)) this.persist();
      return {};
    }
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const limit = ops.mandates.get(run.mandate)?.stop?.no_progress;
    if (!limit) return {};
    if (run.powered?.has(key)) return {};
    const counted = (run.adviceCounted ??= new Set());
    if (counted.has(key)) return {};
    counted.add(key);
    let counts = this.seatNoProgress.get(run.mandate);
    if (!counts) {
      counts = new Map();
      this.seatNoProgress.set(run.mandate, counts);
    }
    const strikes = (counts.get(key) ?? 0) + 1;
    counts.set(key, strikes);
    let held = false;
    if (strikes >= limit) {
      held = true;
      let heldMap = this.seatHolds.get(run.mandate);
      if (!heldMap) {
        heldMap = new Map();
        this.seatHolds.set(run.mandate, heldMap);
      }
      heldMap.set(key, this.seatFingerprintNow(ops, key));
      this.emit("seat_hold", { mandate: run.mandate, item: key, count: strikes });
    }
    this.persist();
    return held ? { held: true } : {};
  }

  /**
   * TE-0679: the items a mandate holds for no progress — the web mandate
   * row lists them with a short reason.
   */
  seatHeld(mandateId: string): Array<{ item: string; reason: string }> {
    const held = this.seatHolds.get(mandateId);
    if (!held?.size) return [];
    const counts = this.seatNoProgress.get(mandateId);
    return [...held.keys()].map((item) => ({
      item,
      reason: `no progress ×${counts?.get(item) ?? "?"} — waits on the human`,
    }));
  }

  /**
   * TE-0691: the desk's 'run again' — clear one mandate's seat memory (the
   * board fingerprints, the no-progress strikes, the holds and the retry
   * backoff) so the next tick wakes a fresh steward run even on an
   * unchanged board. Same effect as a pause plus a resume, without
   * touching the mandate's state or a live run.
   */
  resetSeat(mandateId: string): { mandate: string } {
    const id = mandateId.trim().toUpperCase();
    this.seatState.delete(id);
    this.seatScopes.delete(id);
    this.seatNoProgress.delete(id);
    this.seatHolds.delete(id);
    this.seatRetry.delete(id);
    this.persist();
    this.emit("seat_reset", { mandate: id });
    return { mandate: id };
  }

  /** TE-0679: the item's current seat fingerprint for a hold record — the
   *  same facts stewardSweep compares, scoped to this one item. */
  private seatFingerprintNow(ops: WorkspaceOps, itemKey: string): string {
    let last: StewardItemDecision | undefined;
    for (const d of ops.index.decisions.values()) {
      const di = typeof d.meta.item === "string" ? d.meta.item.toUpperCase() : "";
      if (di !== itemKey) continue;
      const stamp = `${d.meta.created ?? ""} ${d.meta.id}`;
      if (!last || stamp > last.stamp) {
        last = { stamp, fp: `${d.meta.id}${d.meta.processed ? ":processed" : ""}` };
      }
    }
    const lastDecision = new Map<string, StewardItemDecision>();
    if (last) lastDecision.set(itemKey, last);
    return this.seatItemFingerprint(
      ops,
      itemKey,
      itemKey,
      lastDecision,
      this.seatItemWaitKinds(ops, itemKey, this.clock.now()),
    );
  }

  /** TE-0594: a steward already running for this mandate — one at a time. */
  private stewardBusy(mandateId: string): boolean {
    for (const run of this.stewardRuns.values()) {
      if (run.mandate !== mandateId) continue;
      if (run.pid <= 0 || pidAlive(run.pid)) return true;
    }
    return false;
  }

  /**
   * TE-0594 / TE-0677 / TE-0678: the seat sweep. Dispatch stays
   * deterministic — it only notices events; the steward LLM makes the
   * calls. One seat session per active mandate covers every in-scope item
   * that waits on the human (question, verdict, approval, blocked, stuck).
   * A session starts when the mandate is confirmed or resumed with
   * something waiting, and again only when an in-scope item's fingerprint
   * changed since its last run — an unchanged board never wakes it, no
   * timer does. A mandate that leaves active — paused, ended, a budget
   * stop — kills its session. A draft counts only for a mandate that
   * grants approve; a question only when it is not a peer question.
   * TE-0709: an item two active mandates cover belongs to one of them —
   * the narrower scope wins, the oldest mandate id breaks a tie — so one
   * item event never starts two seat runs.
   */
  private async stewardSweep(resolved: ResolvedCommands, ops: WorkspaceOps, items: RunItem[]): Promise<void> {
    const mandates = ops.mandates.list();
    const activeById = new Map(
      mandates.filter((m) => m.state === MandateState.enum.active).map((m) => [m.id, m] as const),
    );
    const activeIds = new Set(activeById.keys());
    // TE-0677: pause and end kill the seat session — the exit handler
    // drops the run and reports steward_exit with the reason
    let seatStateDirty = false;
    // TEO-0010: the seat memory belongs to one scope text. An amend is a
    // new board for the seat — its next run starts clean, while a live
    // run keeps the item list it started with.
    for (const [id, mandate] of activeById) {
      const remembered = this.seatScopes.get(id);
      if (remembered === undefined && !this.seatScopes.has(id)) {
        this.seatScopes.set(id, mandate.scope);
        seatStateDirty = true;
        continue;
      }
      if (remembered === mandate.scope) continue;
      this.seatScopes.set(id, mandate.scope);
      this.seatState.delete(id);
      this.seatNoProgress.delete(id);
      this.seatHolds.delete(id);
      this.seatRetry.delete(id);
      seatStateDirty = true;
    }
    for (const id of [...this.seatScopes.keys()]) {
      if (!activeIds.has(id)) {
        this.seatScopes.delete(id);
        seatStateDirty = true;
      }
    }
    for (const id of [...this.seatState.keys()]) {
      if (!activeIds.has(id)) {
        this.seatState.delete(id);
        seatStateDirty = true;
      }
    }
    // TE-0679: the no-progress counts and holds are per mandate too — an
    // ended or paused-out mandate's holds die with its seat state
    for (const map of [this.seatNoProgress, this.seatHolds]) {
      for (const id of [...map.keys()]) {
        if (!activeIds.has(id)) {
          map.delete(id);
          seatStateDirty = true;
        }
      }
    }
    // TE-0684: a mandate that left active drops its seat retry backoff too
    for (const id of [...this.seatRetry.keys()]) {
      if (!activeIds.has(id)) this.seatRetry.delete(id);
    }
    // TE-0684: every seatState change lands on disk at once — a restart
    // must not wake the seat again on a board the last run already saw
    if (seatStateDirty) this.persist();
    for (const run of [...this.stewardRuns.values()]) {
      if (activeIds.has(run.mandate)) continue;
      run.exitNote = "mandate no longer active";
      run.child?.kill();
      if (!run.child) this.stewardRuns.delete(run.id);
    }
    const command = resolved.steward;
    if (!command) return;
    const active = mandates.filter((m) => m.state === MandateState.enum.active);
    if (!active.length) return;
    const now = this.clock.now();
    // the scope match sees the same stripped RunItem mandateCheck builds —
    // no type, no dispatch_push — prefilled so plan: clauses resolve
    const batchMemberships = ops.batchMemberships();
    const scopeItems = new Map<string, RunItem>();
    for (const x of ops.index.items.values()) {
      const meta = x.meta;
      const batch_membership = batchMemberships.get(meta.id.toUpperCase());
      scopeItems.set(meta.id.toUpperCase(), {
        id: meta.id,
        status: meta.status,
        title: meta.title,
        parent: meta.parent,
        domains: meta.domains,
        ...ops.appSelectorScope(x),
        ...(batch_membership ? { batch_membership } : {}),
      });
    }
    const scoped = active.map((m) => {
      try {
        return { mandate: m, filter: parseDispatchFilter(m.scope) };
      } catch {
        return { mandate: m, filter: undefined };
      }
    });
    const covers = (filter: DispatchFilter | undefined, itemId: string): boolean => {
      const item = scopeItems.get(itemId.toUpperCase());
      if (!item) return false;
      try {
        return matchesDispatchFilter(filter, item, "work", scopeItems);
      } catch {
        return false;
      }
    };

    const itemById = new Map(items.map((i) => [i.id, i]));
    const candidates: StewardWait[] = [];
    for (const item of items) {
      const meta = ops.index.get(item.id)?.meta;
      if (!meta || meta.archived || isTerminal(item.status)) continue;
      const question = meta.question;
      if (question && question.to !== "peer") {
        candidates.push({ itemId: item.id, kind: "question", detail: question.text });
      }
      if (item.status === REVIEW_STATUS && item.ai_review) {
        const rv = item.ai_review;
        candidates.push({
          itemId: item.id,
          kind: "verdict",
          detail: `${rv.verdict}${rv.summary ? ` — ${rv.summary}` : ""}`,
        });
      }
      // TE-0820: a source node (skill, idea, …) sits at draft forever — no
      // transition row fires on it, so it has no approval to wait for; the
      // drafts inbox hides it for the same reason
      if (item.status === DRAFT_STATUS && !isSourceType(meta.type)) {
        candidates.push({ itemId: item.id, kind: "approval", detail: "draft waits for the human's approve" });
      }
      if (item.dispatch_blocked) {
        candidates.push({ itemId: item.id, kind: "blocked", detail: item.dispatch_blocked.reason });
      }
    }
    // "marked stuck by the report" — the same no-activity threshold report() uses
    for (const entry of this.children.values()) {
      if (!itemById.has(entry.id)) continue;
      const age = now - this.lifeActivityAt(entry, now);
      if (age > REPORT_STUCK_AFTER_MS) {
        candidates.push({
          itemId: entry.id,
          kind: "stuck",
          detail: `no activity for ${lifeAgeText(age)}`,
        });
      }
    }

    // TE-0678: the newest decision record on each item — a human's answer
    // is a board change the seat must see. One pass over the decision
    // index feeds every mandate's fingerprints.
    const lastDecision = new Map<string, StewardItemDecision>();
    for (const d of ops.index.decisions.values()) {
      const itemId = typeof d.meta.item === "string" ? d.meta.item.toUpperCase() : "";
      if (!itemId) continue;
      const stamp = `${d.meta.created ?? ""} ${d.meta.id}`;
      const prev = lastDecision.get(itemId);
      if (prev && stamp <= prev.stamp) continue;
      lastDecision.set(itemId, {
        stamp,
        fp: `${d.meta.id}${d.meta.processed ? ":processed" : ""}`,
      });
    }

    // one seat session per mandate — the daemon resolves the scope to the
    // full item-id list so the agent never reinterprets the scope text
    const seatEntries = scoped.map(({ mandate, filter }) => {
      const scopeIds: string[] = [];
      const scopeSet = new Set<string>();
      for (const id of scopeItems.keys()) {
        if (!covers(filter, id)) continue;
        scopeIds.push(id);
        scopeSet.add(id);
      }
      return { mandate, scopeIds, scopeSet };
    });
    // TE-0709: one item event wakes at most one seat. Two active mandates
    // whose scopes both cover the item would each start a run on the same
    // event, so the item belongs to one of them — the narrower scope
    // (fewer covered items) wins, the oldest mandate id breaks a tie. A
    // mandate that won nothing waits for an event of its own; it takes an
    // item over when the owner leaves active.
    const seatOrder = [...seatEntries].sort(
      (a, b) => a.scopeIds.length - b.scopeIds.length || a.mandate.id.localeCompare(b.mandate.id),
    );
    const seatOwner = new Map<string, string>();
    for (const c of candidates) {
      const key = c.itemId.toUpperCase();
      for (const entry of seatOrder) {
        if (!entry.scopeSet.has(key)) continue;
        if (c.kind === "approval" && !entry.mandate.powers.includes("approve")) continue;
        seatOwner.set(key, entry.mandate.id);
        break;
      }
    }
    const toStart: Array<{
      mandate: Mandate;
      scopeIds: string[];
      waiting: StewardWait[];
      held: StewardWait[];
      fingerprints: Record<string, string>;
    }> = [];
    for (const { mandate, scopeIds, scopeSet } of seatEntries) {
      // TE-0678: a fingerprint per in-scope item — status, question text,
      // the standing review's verdict and stamp, the block reason, the
      // item's last decision and its wait kinds (TE-0684 — a stuck agent
      // leaves no meta trace, so the kind set is the only witness). The
      // seat wakes only when one changed.
      const fingerprints: Record<string, string> = {};
      for (const id of scopeIds) {
        fingerprints[id] = this.seatItemFingerprint(
          ops,
          id,
          scopeItems.get(id)!.id,
          lastDecision,
          this.seatItemWaitKinds(ops, id, now),
        );
      }
      // TE-0679: a held item whose fingerprint moved is released — it
      // rejoins the waiting board below; an item that left the scope
      // reads undefined and releases the same way
      const heldMap = this.seatHolds.get(mandate.id);
      if (heldMap?.size) {
        let released = false;
        for (const [key, fp] of [...heldMap]) {
          if (fingerprints[key] === fp) continue;
          heldMap.delete(key);
          this.seatNoProgress.get(mandate.id)?.delete(key);
          released = true;
        }
        if (released) this.persist();
      }
      const heldKeys = new Set(heldMap?.keys() ?? []);
      // TE-0709: only the items this mandate won wait on it — an event a
      // narrower or older mandate owns never counts toward this seat
      const waiting = candidates.filter(
        (c) =>
          seatOwner.get(c.itemId.toUpperCase()) === mandate.id &&
          !heldKeys.has(c.itemId.toUpperCase()),
      );
      // TE-0679: held items still wait on the human — the prompt marks
      // them, but they never wake the seat on their own
      const held = candidates.filter(
        (c) => scopeSet.has(c.itemId.toUpperCase()) && heldKeys.has(c.itemId.toUpperCase()),
      );
      if (!waiting.length || this.stewardBusy(mandate.id)) continue;
      const seen = this.seatState.get(mandate.id);
      if (seen && seatFingerprintsEqual(seen, fingerprints)) continue;
      // TE-0684: a failed seat run backs off instead of spinning — the
      // unchanged board still differs from the last good run's record
      const retry = this.seatRetry.get(mandate.id);
      if (retry && now < retry.nextAt) continue;
      toStart.push({ mandate, scopeIds, waiting, held, fingerprints });
    }
    if (!toStart.length) return;
    // one read feeds every seat prompt — the mandate's earlier decisions
    let decisions: StewardDecisions = [];
    try {
      decisions = await ops.stewardDecisions(100);
    } catch {
      decisions = [];
    }
    for (const entry of toStart) {
      // the board or the mandate may have moved during the read
      if (this.stewardBusy(entry.mandate.id)) continue;
      const live = ops.mandates.get(entry.mandate.id);
      if (!live || live.state !== MandateState.enum.active) continue;
      // TEO-0010: an amend during the sweep applies from the next run —
      // this resolved item list belongs to the scope the sweep started with
      if (live.scope !== entry.mandate.scope) continue;
      // TE-0684: the fingerprints ride on the run — seatState learns them
      // only when the run exits with code 0, so a failed run leaves the
      // board diff open for the backed-off retry
      this.startSteward(live, entry.scopeIds, entry.waiting, entry.held, entry.fingerprints, decisions, command, ops);
    }
  }

  /**
   * TE-0678: the board facts a seat run answers for one in-scope item —
   * its status, the open question's text, the standing review's verdict
   * and stamp, the dispatch-block reason, the item's latest decision
   * record and its wait kinds (TE-0684). Any change wakes the seat; an
   * unchanged board never does.
   */
  private seatItemFingerprint(
    ops: WorkspaceOps,
    itemKey: string,
    itemId: string,
    lastDecision: Map<string, StewardItemDecision>,
    waitKinds: string,
  ): string {
    const meta = ops.index.get(itemId)?.meta;
    const rv = meta?.ai_review;
    return JSON.stringify([
      meta?.status ?? "",
      meta?.question?.text ?? "",
      rv ? `${rv.verdict}|${rv.reviewed_at}|${rv.needs_human === true}` : "",
      meta?.dispatch_blocked?.reason ?? "",
      lastDecision.get(itemKey)?.fp ?? "",
      waitKinds,
    ]);
  }

  /**
   * TE-0684: the wait kinds one item carries right now — the same facts
   * stewardSweep's candidates encode (a non-peer question, a standing
   * verdict, a draft approval, a dispatch block, a stuck child), sorted
   * and joined. A kind appearing or leaving is a board change the seat
   * must see even when no stored fingerprint field moved — a stuck agent
   * leaves no meta trace.
   */
  private seatItemWaitKinds(ops: WorkspaceOps, itemKey: string, now: number): string {
    const meta = ops.index.get(itemKey)?.meta;
    const kinds = new Set<StewardEventKind>();
    const onBoard = meta !== undefined && !meta.archived;
    if (onBoard && meta && !isTerminal(meta.status)) {
      if (meta.question && meta.question.to !== "peer") kinds.add("question");
      if (meta.status === REVIEW_STATUS && meta.ai_review) kinds.add("verdict");
      // TE-0820: same source-node skip as stewardSweep's approval candidate
      if (meta.status === DRAFT_STATUS && !isSourceType(meta.type)) kinds.add("approval");
      if (meta.dispatch_blocked) kinds.add("blocked");
    }
    if (onBoard) {
      for (const entry of this.children.values()) {
        if (entry.id.toUpperCase() !== itemKey) continue;
        if (now - this.lifeActivityAt(entry, now) > REPORT_STUCK_AFTER_MS) {
          kinds.add("stuck");
          break;
        }
      }
    }
    return [...kinds].sort().join(",");
  }

  /**
   * TE-0684: a seat run that exited with code 0 commits the board
   * fingerprints it answered — persisted at once so a restart does not
   * wake the seat again on an unchanged board — and forgives the retry
   * backoff.
   */
  private seatRunSucceeded(mandateId: string, fingerprints?: Record<string, string>): void {
    this.seatRetry.delete(mandateId);
    if (!fingerprints) return;
    this.seatState.set(mandateId, fingerprints);
    this.persist();
  }

  /**
   * TE-0684: a seat run that failed — a spawn error or a non-zero exit —
   * records no fingerprints, so the board still differs from the last
   * good run and the seat retries after a growing backoff instead of
   * spinning every tick.
   */
  private seatRunFailed(mandateId: string): void {
    const prev = this.seatRetry.get(mandateId);
    const count = (prev?.count ?? 0) + 1;
    const delay = SEAT_RETRY_BACKOFF_MS[Math.min(count, SEAT_RETRY_BACKOFF_MS.length) - 1];
    this.seatRetry.set(mandateId, { count, nextAt: this.clock.now() + delay });
    this.emit("seat_retry", { mandate: mandateId, attempt: count, retry_in_ms: delay });
  }

  /**
   * TE-0594 / TE-0677: spawn the seat session for one mandate. It is not a
   * work child — no TE_ITEM/TE_MODE/TE_ROLE/TE_SESSION, so the orphan scan
   * and the claim machinery never see it; its only channel back is
   * /api/steward/decision under its run id, where it may post many
   * decisions in one run.
   */
  private startSteward(
    mandate: Mandate,
    scopeIds: string[],
    waiting: StewardWait[],
    held: StewardWait[],
    fingerprints: Record<string, string>,
    decisions: StewardDecisions,
    command: string,
    ops: WorkspaceOps,
  ): void {
    const runId = `steward-${mandate.id}-seat-${++this.stewardSeq}`;
    // baseUrl is the bound port set right after listen; before that use the
    // port this daemon means to bind (or its last recorded one), never a guess
    const port = this.preferredPort ?? readDaemonInfo(this.home)?.port ?? (Number(process.env.TE_PORT) || 0);
    const base = this.baseUrl ?? `http://127.0.0.1:${port}`;
    const prompt = this.stewardPrompt(runId, mandate, scopeIds, waiting, held, decisions, base, ops);
    const logDir = join(this.home, "runs", this.wsr.ws.name);
    mkdirSync(logDir, { recursive: true });
    const log = join(logDir, `steward-${runId}-${this.clock.now()}.log`);
    const out = createWriteStream(log);
    out.on("error", () => {});
    const protectionWarning = daemonChildrenProtectionWarning(this.home);
    if (protectionWarning) out.write(`[teamengage] WARNING: ${protectionWarning}\n`);
    const nice = this.spawnNice();
    if (nice.unavailable && !this.niceUnavailableNoted) {
      this.niceUnavailableNoted = true;
      out.write(
        "[teamengage] note: run.nice is set but 'nice' is not available on this platform — agents start at normal priority\n",
      );
    }
    const script = buildSpawnScript(command, "run", nice.value);
    const { ACP_BACKEND: _acp, AI_AGENT: _ai, ...cleanEnv } = stripIdeEnv(process.env);
    let child: ChildProcess;
    try {
      child = spawn("bash", ["-c", script], {
        cwd: this.wsr.ws.root,
        env: {
          ...cleanEnv,
          TE_PROMPT: prompt,
          TE_URL: base,
          TE_WS: this.wsr.ws.name,
          TE_MANDATE: mandate.id,
          TE_STEWARD_RUN: runId,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      out.close();
      this.seatRunFailed(mandate.id);
      this.emit("steward_fail", { run: runId, mandate: mandate.id, error: (e as Error).message });
      return;
    }
    const model = commandModel(command);
    const entry: StewardChild = {
      id: runId,
      mandate: mandate.id,
      items: scopeIds,
      agent: agentName(command),
      ...(model ? { model } : {}),
      pid: child.pid ?? 0,
      started_at: this.clock.iso(),
      child,
      command,
      log,
      fingerprints,
    };
    this.stewardRuns.set(runId, entry);
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    this.emit("steward_start", {
      run: runId,
      mandate: mandate.id,
      items: waiting.map((w) => w.itemId),
      command,
      agent: entry.agent,
      ...(entry.model ? { model: entry.model } : {}),
      pid: child.pid ?? 0,
      log,
    });
    // TE-0684: the run's outcome is accounted once — a spawn 'error' can
    // be followed by 'exit', and only the first one counts the retry
    let accounted = false;
    const account = (fn: () => void) => {
      if (accounted) return;
      accounted = true;
      fn();
    };
    child.on("error", (err) => {
      this.stewardRuns.delete(runId);
      account(() => this.seatRunFailed(mandate.id));
      this.emit("steward_fail", { run: runId, mandate: mandate.id, error: err.message });
    });
    child.on("exit", (code) => {
      this.stewardRuns.delete(runId);
      account(() => {
        // a clean exit commits the fingerprints; a daemon kill (the
        // mandate left active, the dispatcher stopped) is neutral — the
        // board still differs, so an active mandate's seat retries at once
        if (code === 0) this.seatRunSucceeded(mandate.id, entry.fingerprints);
        else if (!entry.exitNote) this.seatRunFailed(mandate.id);
      });
      this.emit("steward_exit", {
        run: runId,
        mandate: mandate.id,
        code,
        ...(entry.exitNote ? { reason: entry.exitNote } : {}),
      });
    });
  }

  /**
   * TE-0594 / TE-0677: the seat session's prompt — the mandate, every item
   * id its scope selects, each waiting item with its facts, the mandate's
   * earlier decisions and the te-as-human rules. The session decides
   * through /api/steward/decision under its run id — many decisions per
   * run, in dependency order.
   */
  private stewardPrompt(
    runId: string,
    mandate: Mandate,
    scopeIds: string[],
    waiting: StewardWait[],
    held: StewardWait[],
    decisions: StewardDecisions,
    base: string,
    ops: WorkspaceOps,
  ): string {
    const earlier = decisions.filter((d) => d.mandate === mandate.id);
    // TE-0683: the SCOPE block lists only open items — terminal and
    // archived ids stay in run.items (the decision route still accepts
    // them) but the seat never needs to re-decide a closed one; the
    // prompt prints how many closed ids the list leaves out
    const byUpperId = new Map<string, { status?: string; archived?: boolean }>();
    for (const it of ops.index.items.values()) {
      byUpperId.set(it.meta.id.toUpperCase(), { status: it.meta.status, archived: it.meta.archived });
    }
    const openScopeIds: string[] = [];
    let closedScopeCount = 0;
    for (const id of scopeIds) {
      const meta = byUpperId.get(id.toUpperCase());
      if (meta && (meta.archived || isTerminal(meta.status))) closedScopeCount += 1;
      else openScopeIds.push(id);
    }
    const waitingLines = waiting.map((w) => {
      const meta = ops.index.get(w.itemId)?.meta;
      const facts: string[] = [];
      if (meta) {
        facts.push(`status ${meta.status}${meta.type ? ` · type ${meta.type}` : ""}`);
        if (meta.question) {
          facts.push(
            `question: ${meta.question.text}${meta.question.context ? ` — ${meta.question.context}` : ""}`,
          );
        }
        if (meta.ai_review) {
          const rv = meta.ai_review;
          facts.push(
            `review ${rv.verdict}${rv.needs_human ? " · needs human" : ""}${rv.summary ? `: ${rv.summary}` : ""}${rv.note ? ` (note: ${rv.note})` : ""}`,
          );
        }
        if (meta.dispatch_blocked) facts.push(`dispatch_blocked: ${meta.dispatch_blocked.reason}`);
        if (meta.submitted_model) facts.push(`submitted_model ${meta.submitted_model}`);
        if (meta.ai_review?.reviewer_model) facts.push(`reviewer_model ${meta.ai_review.reviewer_model}`);
      }
      return `- ${w.itemId}${meta?.title ? ` "${meta.title}"` : ""} — ${w.kind}: ${w.detail}${facts.length ? ` · ${facts.join(" · ")}` : ""}`;
    });
    // TE-0679: held items are listed apart — the seat must not spend a
    // decision on them; they come back only when their board facts change
    const heldLines = held.map((h) => {
      const meta = ops.index.get(h.itemId)?.meta;
      return `- ${h.itemId}${meta?.title ? ` "${meta.title}"` : ""} — ${h.kind}: ${h.detail} · waits on the human (no progress under ${mandate.id})`;
    });
    // the report slice — the board's idle answer
    const rep = this.report();
    const wsQ = `ws=${encodeURIComponent(this.wsr.ws.name)}`;
    return [
      `You are the seat steward for TeamEngage workspace '${this.wsr.ws.name}' — under mandate ${mandate.id} you work through EVERY waiting item in scope, in dependency order, then exit. Follow the te-as-human skill's human-seat rules, scoped to this mandate only.`,
      ``,
      `TE_URL=${base} · TE_WS=${this.wsr.ws.name} · TE_MANDATE=${mandate.id} · TE_STEWARD_RUN=${runId}`,
      ``,
      `MANDATE ${mandate.id}: "${mandate.request}"`,
      `  scope '${mandate.scope}' · powers: ${mandate.powers.join(", ")} · escalate: ${mandate.escalate.length ? mandate.escalate.join(", ") : "—"}`,
      `  budget: runs ${mandate.runs}${mandate.budget.max_runs !== undefined ? `/${mandate.budget.max_runs}` : ""} · cost ${mandate.cost}${mandate.budget.max_cost !== undefined ? `/${mandate.budget.max_cost}` : ""}`,
      ``,
      `SCOPE — the open item ids the mandate scope selects; a decision on an id outside the scope is refused:`,
      "```",
      openScopeIds.join("\n"),
      "```",
      ...(closedScopeCount
        ? [`(${closedScopeCount} closed item${closedScopeCount === 1 ? "" : "s"} in scope not listed — the mandate still covers them)`]
        : []),
      ``,
      `WAITING — the in-scope items that need a human-seat decision:`,
      ...(waitingLines.length ? waitingLines : ["(none — only escalations or nothing remains)"]),
      ``,
      `HELD — in-scope items this mandate stopped waking for (no progress); each waits on the human until its board facts change:`,
      ...(heldLines.length ? heldLines : ["(none)"]),
      ``,
      `EARLIER DECISIONS under this mandate (newest first):`,
      ...(earlier.length
        ? earlier.map(
            (d) =>
              `- ${d.at} ${d.decision ?? "?"} ${d.item ?? "?"}${d.event ? ` (event ${d.event})` : ""}${d.recommendation ? ` — ${d.recommendation}` : ""}`,
          )
        : ["(none)"]),
      ``,
      `DISPATCH REPORT (the board's idle answer):`,
      "```json",
      JSON.stringify({ why_idle: rep.why_idle, paused: rep.paused }, null, 2),
      "```",
      ``,
      `HOW TO DECIDE:`,
      `1. Read a brief before each decision: curl "${base}/api/items/<ID>?${wsQ}" -s -H "authorization: Bearer $(cat ~/.teamengage/token)"`,
      `2. Post each decision — POST ${base}/api/steward/decision?${wsQ} with the daemon bearer token, same as every /api call: curl "${base}/api/steward/decision?${wsQ}" -s -X POST -H "authorization: Bearer $(cat ~/.teamengage/token)" -H "content-type: application/json" -d '{"run":"${runId}","mandate":"${mandate.id}","item":"<ID>","event":"<kind>","action":"<action>","text":"…","recommendation":"…","cost":0}'`,
      `   - a powered action: approve, answer, accept, reject or hold. The daemon checks the mandate (state, scope, powers, escalate, budget) and the steward rules — strict autonomy never accepts, and a steward whose model matches the item's coder or reviewer — or declares no model while the item names one — gets advice only. "text" carries the answer text, the reject reason or the hold reason.`,
      `   - "advice" or "escalate" records a recommendation for the human's inbox steward list — use it only for a real taste call, a power the mandate's escalate list names, or a refused action you cannot fix. "recommendation" is required there.`,
      `   - you may post MANY decisions in this one run, in dependency order — the one run id covers them all.`,
      `   Seat rules:`,
      `   - a review marked "needs human" is not an escalation by itself: when the action is in your powers and the mandate's escalate list does not name that power, decide it — write the reason in "text".`,
      `   - an accept refused because a dependency is not done, with that dependency in scope: settle the dependency first, then retry the accept.`,
      `   - a review or an earlier decision that asks for a check (for example a clean-worktree "npm run parity"): run it, put the result in "text", then decide.`,
      `   - "advice"/"escalate" is for a real taste call, an escalate-listed power, or a refused action you cannot fix — nothing else.`,
      `3. Exit when nothing in scope waits on the human or only escalations remain, and write one summary line. Never git push, never edit .teamengage/ or te: lines, never decide anything outside this mandate's scope.`,
      ``,
      `Final reply: exactly one line — "seat ${mandate.id}: <what you decided>".`,
    ].join("\n");
  }

  private clearReviewPush(itemId: string): void {
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    const it = ops.index.get(itemId);
    if (!it?.meta.dispatch_push) return;
    void ops.store
      .perform(it.meta.id, it.meta.version, this.daemonActor(), { type: "dispatch_unpush" })
      .catch(() => {});
  }

  /**
   * TE-0707: the real reason a run failed — the last line the agent itself
   * wrote, from its captured stdout/stderr tail (or the run log's tail when
   * nothing was captured), never a bare `exit N`. `[teamengage] …` log lines
   * are daemon noise, never the cause. Caps at ROLE_CAUSE_MAX characters.
   */
  private failureCause(entry: ActiveChild | undefined, logPath: string | undefined): string | undefined {
    const pick = (text: string): string | undefined =>
      text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("[teamengage]"))
        .at(-1);
    let cause = entry?.outTail ? pick(entry.outTail) : undefined;
    if (!cause && logPath && existsSync(logPath)) {
      try {
        cause = pick(tailLines(logPath, 40).join("\n"));
      } catch {
        // an unreadable log means no cause — the `exit N` alone names it
      }
    }
    return cause ? cause.slice(0, ROLE_CAUSE_MAX) : undefined;
  }

  /**
   * TEO-0005: the command-down map key. Reviewer keys keep the TE-0872
   * shape (the command itself) for state and API compatibility; coder keys
   * carry their role so the same command can serve both pools.
   */
  private commandStateKey(role: "coder" | "reviewer", command: string): string {
    return role === "coder" ? `coder:${command}` : command;
  }

  private downSubjectKey(role: "coder" | "reviewer", command?: string): string {
    return command ? `${role}:${command}` : role;
  }

  private commandLabel(command: string): string {
    const model = commandModel(command);
    return `${agentName(command)}${model ? ` --model ${model}` : ""}`;
  }

  /**
   * TE-0872/TEO-0005: one command's down answer. A due backoff window with
   * no probe in flight answers undefined — that command may run once.
   */
  private commandDownReason(role: "coder" | "reviewer", command: string): string | undefined {
    const down = this.commandDowns.get(this.commandStateKey(role, command));
    if (!down) return undefined;
    const retryAt = Date.parse(down.next_retry_at);
    const probeKey = this.downSubjectKey(role, command);
    if (!this.downProbing.has(probeKey) && Number.isFinite(retryAt) && this.clock.now() >= retryAt) {
      return undefined;
    }
    return `${role} command ${this.commandLabel(command)} down: ${down.cause}`;
  }

  /**
   * TE-0707/TE-0872/TEO-0005: while a role is down, picks for its items
   * refuse with this reason. The role answer exists only when every
   * configured command of the role is down; one due command probe still
   * lifts the gate.
   */
  private roleDownReason(role: "coder" | "reviewer", resolved?: ResolvedCommands): string | undefined {
    const commands = role === "reviewer"
      ? (resolved ?? this.resolveCommands()).reviewers
      : (resolved ?? this.resolveCommands()).coders;
    if (!commands.length) return undefined;
    if (!commands.every((entry) => this.commandDowns.has(this.commandStateKey(role, entry.command)))) {
      return undefined;
    }
    if (commands.some((entry) => this.commandDownReason(role, entry.command) === undefined)) {
      return undefined;
    }
    const down = this.roleDowns.get(role);
    return down
      ? `role ${role} down: ${down.cause}`
      : `role ${role} down: every ${role} command is down`;
  }

  /** TE-0707: which role a fresh pick on this item would spawn — only a review pick is a reviewer. */
  private itemPickRole(entry: RunItem): "coder" | "reviewer" {
    return entry.status === REVIEW_STATUS && !entry.ai_review ? "reviewer" : "coder";
  }

  /**
   * TE-0707: the board view pickNext sees — a down role's items are filtered
   * out so nothing starts for it, except when the backoff lets one probe run.
   */
  private gateDownRoleItems(
    items: RunItem[],
    ready: string[],
    resolved: ResolvedCommands,
  ): { items: RunItem[]; ready: string[] } {
    if (!this.roleDowns.size && !this.commandDowns.size) return { items, ready };
    const itemsById = new Map(items.map((entry) => [entry.id, entry]));
    const gated = (entry: RunItem | undefined) =>
      !!entry && this.roleDownReason(this.itemPickRole(entry), resolved) !== undefined;
    return {
      items: items.filter((entry) => !gated(entry)),
      ready: ready.filter((id) => !gated(itemsById.get(id))),
    };
  }

  /**
   * TE-0707: the board's view of the same gate — matched candidates keep
   * showing but carry the down reason so the item card names why it waits.
   */
  private applyRoleDownGate<T extends { mode?: string; admission?: { ok: boolean; reasons: string[] } }>(
    candidates: T[],
    resolved: ResolvedCommands,
  ): T[] {
    if (!this.roleDowns.size && !this.commandDowns.size) return candidates;
    return candidates.map((candidate) => {
      const reason = this.roleDownReason(candidate.mode === REVIEW_MODE ? "reviewer" : "coder", resolved);
      if (!reason) return candidate;
      return {
        ...candidate,
        admission: { ok: false, reasons: [reason, ...(candidate.admission?.reasons ?? [])] },
      };
    });
  }

  /**
   * TE-0707: three failed runs in a row mark the role down — dispatch stays
   * on and healthy roles keep working. The failures in that streak were the
   * role's fault: their per-item counts clear and an automatic breaker block
   * on one of them lifts with a Log line naming the fault.
   */
  private roleDown(role: "coder" | "reviewer", count: number, cause: string, offReason?: string): void {
    const nextRetryAt = new Date(this.clock.now() + this.roleDownBackoffMs[0]).toISOString();
    this.roleDowns.set(role, {
      role,
      cause,
      since: this.clock.iso(),
      retries: 0,
      next_retry_at: nextRetryAt,
    });
    this.emit("dispatch_role_down", { role, cause, retries: 0, next_retry_at: nextRetryAt });
    this.emit("dispatch_off", {
      role,
      reason: offReason ?? `${role} command failed ${count} times in a row — ${cause}`,
      cause,
    });
    this.clearStreakItems(role, cause, `role ${role}`);
  }

  private roleCommandPool(role: "coder" | "reviewer", resolved = this.resolveCommands()): ResolvedCommand[] {
    return role === "reviewer" ? resolved.reviewers : resolved.coders;
  }

  private allCommandsDown(role: "coder" | "reviewer"): boolean {
    const commands = this.roleCommandPool(role);
    return (
      commands.length > 0 &&
      commands.every((entry) => this.commandDowns.has(this.commandStateKey(role, entry.command)))
    );
  }

  private commandFailureCounts(role: "coder" | "reviewer"): number[] {
    const prefix = `${role}:`;
    return [...this.commandFailures]
      .filter(([key]) => (role === "coder" ? key.startsWith(prefix) : !key.startsWith("coder:")))
      .map(([, count]) => count);
  }

  /**
   * TE-0872/TEO-0005: one command goes down on its own failure streak. The
   * role-down marker appears only when every configured command of that
   * role is down.
   */
  private commandDown(role: "coder" | "reviewer", command: string, count: number, cause: string): void {
    const nextRetryAt = new Date(this.clock.now() + this.roleDownBackoffMs[0]).toISOString();
    this.commandDowns.set(this.commandStateKey(role, command), {
      role,
      command,
      cause,
      since: this.clock.iso(),
      retries: 0,
      next_retry_at: nextRetryAt,
    });
    const label = this.commandLabel(command);
    this.emit("dispatch_command_down", {
      role,
      command: label,
      cause,
      retries: 0,
      next_retry_at: nextRetryAt,
    });
    const commandCount = this.roleCommandPool(role).length;
    // TE-0707 compatibility: a single coder command was the role before
    // per-command state existed — its breaker Log line keeps the role label
    const streakLabel = role === "coder" && commandCount === 1 ? `role ${role}` : `${role} command ${label}`;
    this.clearStreakItems(this.downSubjectKey(role, command), cause, streakLabel, { role, command });
    if (this.allCommandsDown(role) && !this.roleDowns.has(role)) {
      const total = this.commandFailureCounts(role).reduce((sum, n) => sum + n, 0);
      this.roleDown(
        role,
        Math.max(count, total),
        cause,
        commandCount === 1 ? undefined : `every ${role} command is down — ${cause}`,
      );
    }
  }

  /**
   * TE-0707: the streak that took a role down was the role's fault — the
   * streak items' per-item failure counts clear, and a per-item breaker
   * block one of them earned lifts with a Log line naming the fault. A
   * block the human or an agent set by hand stays.
   */
  private clearStreakItems(
    subjectKey: string,
    cause: string,
    label: string,
    clearedCommand?: { role: "coder" | "reviewer"; command: string },
  ): void {
    const streak = this.roleStreakItems.get(subjectKey);
    this.roleStreakItems.delete(subjectKey);
    if (!streak?.size) return;
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    for (const itemId of streak) {
      this.itemFailures.delete(itemId);
      if (clearedCommand?.role === "reviewer") {
        const counts = this.reviewerItemFailures.get(itemId);
        counts?.delete(clearedCommand.command);
        if (counts && !counts.size) this.reviewerItemFailures.delete(itemId);
      }
      const it = ops.index.get(itemId);
      if (!it) continue;
      // lift the automatic breaker block — its perform from the streak's
      // own recordItemFailure can still be in flight, so wait briefly for
      // it to land (a missing one just means nothing to lift)
      void (async () => {
        let lifted = false;
        for (let tries = 0; tries < 30 && !lifted; tries++) {
          const cur = ops.index.get(itemId);
          const curBlock = cur?.meta.dispatch_blocked;
          // a block the human or an agent set by hand stays, including one
          // that lands while this automatic-block lift waits
          if (curBlock && !isAutomaticItemBlock(curBlock)) return;
          if (!curBlock || !cur) {
            if (tries >= 9) return;
            await new Promise((r) => setTimeout(r, 40));
            continue;
          }
          try {
            await ops.store.perform(cur.meta.id, cur.meta.version, this.daemonActor(), {
              type: "dispatch_unblock",
            });
            lifted = true;
          } catch {
            // the version raced — the next pass re-reads it
            await new Promise((r) => setTimeout(r, 40));
          }
        }
        if (!lifted) return;
        // the `log` op is holder-only — the Log line lands through the
        // record-stream append instead, same `- <ts> <who> <note>` layout
        for (let tries = 0; tries < 10; tries++) {
          if (!ops.index.get(itemId)) return;
          try {
            await this.wsr.store.annotate(itemId, {
              heading: "Log",
              lines: [`- ${this.clock.iso()} daemon unblocked — ${label} down: ${cause}`],
            });
            return;
          } catch {
            await new Promise((r) => setTimeout(r, 40));
          }
        }
      })();
    }
  }

  private syncCommandFailureCount(role: "coder" | "reviewer"): void {
    this.failures.set(role, Math.max(0, ...this.commandFailureCounts(role)));
  }

  private setRoleDownFromCommands(role: "coder" | "reviewer", commands: ResolvedCommand[]): void {
    const downs = commands
      .map((entry) => this.commandDowns.get(this.commandStateKey(role, entry.command)))
      .filter((down): down is CommandDown => !!down);
    const latest = downs.reduce<CommandDown | undefined>(
      (newest, down) =>
        newest === undefined || Date.parse(down.since) > Date.parse(newest.since) ? down : newest,
      undefined,
    );
    const cause = latest?.cause ?? `every ${role} command is down`;
    const retryTimes = downs
      .map((down) => Date.parse(down.next_retry_at))
      .filter(Number.isFinite);
    const nextRetryAt = retryTimes.length
      ? new Date(Math.min(...retryTimes)).toISOString()
      : new Date(this.clock.now() + this.roleDownBackoffMs[0]).toISOString();
    const since = latest?.since ?? this.clock.iso();
    this.roleDowns.set(role, {
      role,
      cause,
      since,
      retries: 0,
      next_retry_at: nextRetryAt,
    });
    this.emit("dispatch_role_down", {
      role,
      cause,
      retries: 0,
      next_retry_at: nextRetryAt,
    });
    this.emit("dispatch_off", {
      role,
      reason:
        commands.length === 1
          ? `${role} command failed — ${cause}`
          : `every ${role} command is down — ${cause}`,
      cause,
    });
  }

  private clearRoleDownMarker(role: "coder" | "reviewer"): boolean {
    if (!this.roleDowns.delete(role)) return false;
    this.emit("dispatch_role_up", { role });
    return true;
  }

  private reconcileRoleDown(role: "coder" | "reviewer", commands: ResolvedCommand[]): boolean {
    const allDown =
      commands.length > 0 &&
      commands.every((entry) => this.commandDowns.has(this.commandStateKey(role, entry.command)));
    if (!allDown) return this.clearRoleDownMarker(role);
    if (this.roleDowns.has(role)) return false;
    this.setRoleDownFromCommands(role, commands);
    return true;
  }

  private pruneCommandState(role: "coder" | "reviewer", commands: ResolvedCommand[]): void {
    const configured = new Set(commands.map((entry) => this.commandStateKey(role, entry.command)));
    const belongsToRole = (key: string) =>
      role === "coder" ? key.startsWith("coder:") : !key.startsWith("coder:");
    let changed = false;
    for (const [key, down] of [...this.commandDowns]) {
      if (down.role !== role || configured.has(key)) continue;
      this.commandDowns.delete(key);
      const subjectKey = this.downSubjectKey(role, down.command);
      this.downProbing.delete(subjectKey);
      this.roleStreakItems.delete(subjectKey);
      changed = true;
    }
    for (const key of [...this.commandFailures.keys()]) {
      if (!belongsToRole(key) || configured.has(key)) continue;
      this.commandFailures.delete(key);
      changed = true;
    }
    if (role === "reviewer") {
      for (const [itemId, counts] of [...this.reviewerItemFailures]) {
        for (const command of counts.keys()) {
          if (!configured.has(command)) {
            counts.delete(command);
            changed = true;
          }
        }
        if (!counts.size) this.reviewerItemFailures.delete(itemId);
      }
    }
    if (this.reconcileRoleDown(role, commands)) changed = true;
    if (!changed) return;
    this.syncCommandFailureCount(role);
    this.persist();
  }

  /** TE-0707/TE-0872/TEO-0005: a successful run clears its command's down state and its streak memory. */
  private recoverRole(role: "coder" | "reviewer", command?: string): void {
    if (command) {
      const stateKey = this.commandStateKey(role, command);
      this.roleStreakItems.delete(this.downSubjectKey(role, command));
      this.commandFailures.set(stateKey, 0);
      this.syncCommandFailureCount(role);
      const commandDown = this.commandDowns.delete(stateKey);
      const roleDown = this.roleDowns.delete(role);
      if (!commandDown && !roleDown) return;
      if (commandDown) {
        this.emit("dispatch_command_up", { role, command: this.commandLabel(command) });
      }
      if (roleDown) this.emit("dispatch_role_up", { role });
      this.persist();
      return;
    }
    this.roleStreakItems.delete(role);
    if (!this.roleDowns.delete(role)) return;
    this.persist();
    this.emit("dispatch_role_up", { role });
  }

  /**
   * TE-0707: `te dispatch reset-role` — the human clears a down state at
   * once; the next tick starts the role's items normally again.
   */
  resetRole(role: string): void {
    const normalized = role.trim().toLowerCase();
    if (normalized !== "coder" && normalized !== "reviewer") {
      throw new ValidationError("role must be 'coder' or 'reviewer'");
    }
    const down = this.roleDowns.get(normalized);
    const commandDowns = [...this.commandDowns.values()].filter((entry) => entry.role === normalized);
    if (!down && !commandDowns.length) throw new NotFoundError(`role '${normalized}' is not down`);
    this.roleDowns.delete(normalized);
    for (const [key, entry] of [...this.commandDowns]) {
      if (entry.role === normalized) this.commandDowns.delete(key);
    }
    for (const key of [...this.downProbing]) {
      if (key === normalized || key.startsWith(`${normalized}:`)) this.downProbing.delete(key);
    }
    for (const key of [...this.roleStreakItems.keys()]) {
      if (key === normalized || key.startsWith(`${normalized}:`)) this.roleStreakItems.delete(key);
    }
    for (const key of [...this.commandFailures.keys()]) {
      const belongs = normalized === "coder" ? key.startsWith("coder:") : !key.startsWith("coder:");
      if (belongs) this.commandFailures.delete(key);
    }
    this.failures.set(normalized, 0);
    this.persist();
    this.emit("dispatch_role_reset", { role: normalized });
    this.persistLever(
      "dispatch_role_reset",
      `role ${normalized} reset — was down: ${down?.cause ?? commandDowns[0]?.cause ?? "command down"}`,
    );
  }

  /** TE-0707: the down roles for status, report and the inbox payload. */
  roleDownsList(): RoleDown[] {
    return [...this.roleDowns.values()].map((down) => ({ ...down }));
  }

  /**
   * TE-0873: the grouped reviewer conflicts for the human inbox. The set is
   * derived on every read — a reviewer edit, a recovered command, a fresh
   * review or a live valid selection removes its entry without a
   * reconciliation sweep of its own.
   */
  reviewerConflicts(ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home)): ReviewerConflict[] {
    const resolved = this.resolveCommands();
    // The inbox badge polls this set — read only review-status items and
    // keep the dispatcher's own scope rule: an item the filter does not
    // admit for review waits by design, so it never asks this question.
    const needsAppScope = dispatchFilterNeedsAppScope(this.filter);
    const batchMemberships = ops.batchMemberships();
    const machine = this.wsr.store.machine;
    const scoped: RunItem[] = [];
    const filterItems: RunItem[] = [];
    for (const indexed of ops.index.items.values()) {
      const batch_membership = batchMemberships.get(indexed.meta.id.toUpperCase());
      const base: RunItem = {
        id: indexed.meta.id,
        status: indexed.meta.status,
        title: indexed.meta.title,
        ...(indexed.meta.type !== undefined ? { type: indexed.meta.type } : {}),
        ...(indexed.meta.parent !== undefined ? { parent: indexed.meta.parent } : {}),
        ...(indexed.meta.domains !== undefined ? { domains: indexed.meta.domains } : {}),
        ...(batch_membership ? { batch_membership } : {}),
      };
      filterItems.push(base);
      if (indexed.meta.archived || indexed.meta.status !== REVIEW_STATUS) continue;
      const policy = ops.dispatchPolicy(indexed);
      scoped.push({
        ...base,
        ...(policy.tier !== undefined ? { tier: policy.tier } : {}),
        ...(policy.review_depth !== undefined ? { review_depth: policy.review_depth } : {}),
        ...(indexed.meta.dispatch_push !== undefined ? { dispatch_push: indexed.meta.dispatch_push } : {}),
        claim: indexed.claim
          ? { ...indexed.claim, dead: ops.claimDead(indexed.claim) }
          : null,
        ...(indexed.meta.ai_review !== undefined ? { ai_review: indexed.meta.ai_review } : {}),
        ...(indexed.meta.submitted_model !== undefined ? { submitted_model: indexed.meta.submitted_model } : {}),
        ...(indexed.meta.reviewer_selection !== undefined ? { reviewer_selection: indexed.meta.reviewer_selection } : {}),
        ...(needsAppScope ? ops.appSelectorScope(indexed) : {}),
      });
    }
    const itemsById = new Map(filterItems.map((item) => [item.id.toUpperCase(), item]));
    const items = scoped.filter(
      (item) =>
        item.claim?.machine === machine &&
        matchesDispatchFilter(this.filter, item, REVIEW_MODE, itemsById),
    );
    return collectReviewerConflicts(
      items,
      resolved.reviewers.map((entry) => {
        const down = this.commandDowns.get(entry.command);
        return {
          command: entry.command,
          actor: entry.actor,
          ...(down ? { down: { cause: down.cause, retries: down.retries } } : {}),
        };
      }),
      this.wsr.ws.config.review_models,
      (itemId, command) => this.reviewerItemFailures.get(itemId)?.get(command) ?? 0,
    );
  }

  /** Apply the human's reviewer answer and give that command a fresh two-run item allowance. */
  async applyReviewerSelection(
    ops: WorkspaceOps,
    conflict: ReviewerConflict,
    choice: string,
  ): Promise<{ item_ids: string[]; selection: ReviewerSelection }> {
    const result = await ops.applyReviewerSelection(conflict, choice);
    this.noteReviewerSelection(result.item_ids, result.selection);
    return result;
  }

  private noteReviewerSelection(itemIds: string[], selection: ReviewerSelection): void {
    if (selection.kind !== "agent") return;
    const selected = this.resolveCommands().reviewers.find((entry) =>
      selectionMatchesCommandActor(selection, entry.actor),
    );
    if (!selected) return;
    let changed = false;
    for (const itemId of itemIds) {
      const counts = this.reviewerItemFailures.get(itemId);
      if (!counts?.delete(selected.command)) continue;
      changed = true;
      if (!counts.size) this.reviewerItemFailures.delete(itemId);
    }
    if (changed) this.persist();
  }

  private recordFailure(role: string, itemId: string, why: string, cause?: string, command?: string): void {
    const fault = (cause ?? why).slice(0, ROLE_CAUSE_MAX);
    const roleName = role === "reviewer" ? "reviewer" : "coder";
    if (command) {
      const stateKey = this.commandStateKey(roleName, command);
      const streakKey = this.downSubjectKey(roleName, command);
      const commandDown = this.commandDowns.get(stateKey);
      if (commandDown) {
        // a probe run failed — the command is still broken; push its retry out
        commandDown.retries += 1;
        commandDown.cause = fault;
        commandDown.next_retry_at = new Date(
          this.clock.now() +
            this.roleDownBackoffMs[Math.min(commandDown.retries, this.roleDownBackoffMs.length - 1)],
        ).toISOString();
        this.emit("dispatch_fail", {
          id: itemId,
          role: roleName,
          failures: (this.commandFailures.get(stateKey) ?? 0) + 1,
          error: why,
        });
        this.emit("dispatch_command_down", {
          role: roleName,
          command: this.commandLabel(command),
          cause: fault,
          retries: commandDown.retries,
          next_retry_at: commandDown.next_retry_at,
        });
        const aggregate = this.roleDowns.get(roleName);
        if (aggregate && this.allCommandsDown(roleName)) {
          aggregate.retries += 1;
          aggregate.cause = fault;
          const retryTimes = this.roleCommandPool(roleName)
            .map((entry) => this.commandDowns.get(this.commandStateKey(roleName, entry.command)))
            .filter((down): down is CommandDown => !!down)
            .map((down) => Date.parse(down.next_retry_at))
            .filter(Number.isFinite);
          if (retryTimes.length) aggregate.next_retry_at = new Date(Math.min(...retryTimes)).toISOString();
          this.emit("dispatch_role_down", {
            role: roleName,
            cause: fault,
            retries: aggregate.retries,
            next_retry_at: aggregate.next_retry_at,
          });
        }
        this.persist();
        return;
      }
      const count = (this.commandFailures.get(stateKey) ?? 0) + 1;
      this.commandFailures.set(stateKey, count);
      this.syncCommandFailureCount(roleName);
      const streak = this.roleStreakItems.get(streakKey) ?? new Set<string>();
      streak.add(itemId);
      this.roleStreakItems.set(streakKey, streak);
      this.emit("dispatch_fail", { id: itemId, role: roleName, failures: count, error: why });
      // TE-0872/TEO-0005: the third consecutive failure marks this command
      // down; other commands of the role stay available in their order
      if (count >= 3) this.commandDown(roleName, command, count, fault);
      this.persist();
      return;
    }
    if (this.roleDowns.has(roleName)) {
      // a probe run failed — the role is still broken; push the retry out
      const down = this.roleDowns.get(roleName)!;
      down.retries += 1;
      down.cause = fault;
      down.next_retry_at = new Date(
        this.clock.now() +
          this.roleDownBackoffMs[Math.min(down.retries, this.roleDownBackoffMs.length - 1)],
      ).toISOString();
      this.emit("dispatch_fail", {
        id: itemId,
        role: roleName,
        failures: (this.failures.get(roleName) ?? 0) + 1,
        error: why,
      });
      this.emit("dispatch_role_down", {
        role: roleName,
        cause: fault,
        retries: down.retries,
        next_retry_at: down.next_retry_at,
      });
      this.persist();
      return;
    }
    const count = (this.failures.get(roleName) ?? 0) + 1;
    this.failures.set(roleName, count);
    const streak = this.roleStreakItems.get(roleName) ?? new Set<string>();
    streak.add(itemId);
    this.roleStreakItems.set(roleName, streak);
    this.emit("dispatch_fail", { id: itemId, role: roleName, failures: count, error: why });
    // TE-0707: the third consecutive failure marks this role down — dispatch
    // itself stays enabled and the other role's items keep starting
    if (count >= 3) this.roleDown(roleName, count, fault);
    this.persist();
  }

  /**
   * TE-0208 per-item breaker: two failed runs on one item (nonzero exit or a
   * clean exit that left the item unsubmitted — TE-0245) write
   * dispatch_blocked on the item — admit refuses it until a human unblocks.
   * TE-0879: a reviewer failure waits while a permitted reviewer command can
   * still retry the item, even when that command is down. The Log line
   * names the last reason.
   */
  private recordItemFailure(itemId: string, why: string, waitForReviewerBackup = false): void {
    const count = (this.itemFailures.get(itemId) ?? 0) + 1;
    this.itemFailures.set(itemId, count);
    const ops = new WorkspaceOps(this.wsr, this.sessions, this.wsr.links, this.home);
    // TEO-0018: every failed run on an open batch's member counts toward the
    // night's max_failures end rule — the count survives restarts in the
    // persisted dispatcher state
    const nightBatch = ops.batches.open();
    if (nightBatch?.members.some((member) => member.id.toUpperCase() === itemId.toUpperCase())) {
      const batchCounts = this.batchFailures.get(nightBatch.id) ?? new Map<string, number>();
      const key = itemId.toUpperCase();
      batchCounts.set(key, (batchCounts.get(key) ?? 0) + 1);
      this.batchFailures.set(nightBatch.id, batchCounts);
    }
    if (count < 2 || waitForReviewerBackup) {
      this.persist();
      return;
    }
    this.itemFailures.delete(itemId);
    // The reviewer memory stays: the block is the item breaker's terminal
    // state, not proof that the reviewers never ran. A later unblock or a
    // mistaken down-backup block still needs it.
    const it = ops.index.get(itemId);
    if (!it || it.meta.dispatch_blocked) return;
    void ops.store
      .perform(it.meta.id, it.meta.version, this.daemonActor(), {
        type: "dispatch_block",
        reason: `${AUTO_ITEM_BLOCK} — last: ${why}`,
      })
      .catch(() => {});
  }

  private daemonActor() {
    return { kind: "daemon" as const, session: "daemon", machine: this.wsr.store.machine };
  }
}
