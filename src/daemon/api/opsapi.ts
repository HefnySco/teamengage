import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { readFileSync, existsSync } from "node:fs";
import YAML from "yaml";
import type { FastifyInstance, FastifyReply } from "fastify";
import { JobStore, jobPlaybook, type Job, type JobRepoState, type StepResult } from "../../core/ops/job.js";
import { EventLog } from "../../core/events/log.js";
import { UNBLOCK_DONE, type MachineField } from "../pack.js";
import type { EventBus } from "./events.js";
import type { Event } from "../../core/model/event.js";
import { loadPlaybooks, Playbook, type LoadedPlaybook } from "../../core/ops/playbook.js";
import {
  ProbeResult,
  loadProbes,
  probeHistory,
  probeStats,
  runProbe,
  saveProbe,
  loadReachProbes,
  saveReachProbes,
  runReachProbe,
  PROBE_TIMEOUT_MS,
  loadProbeObservations,
  probeHistoryObserved,
  loadReachProbesObserved,
  saveReachProbesObserved,
  reachProbeEvidence,
  probeResultOf,
  reachEdgeKey,
  type ProbeSighting,
  type ReachProbeResult,
} from "../../core/ops/probe.js";
import { edgeTarget, kebab, loadMachines, sameApp, type Machine } from "../../core/ops/machine.js";
import { loadUnits } from "../../core/ops/unit.js";
import { observeProbeResult } from "../../core/ops/version.js";
import { deployedForMachine, type DeployedApp, type DeployedState, type DeployedTarget } from "../../core/ops/deployed.js";
import { loadApps } from "../../core/ops/apps.js";
import { resolveAppDoc, type ConfigSnapshot, type MachineFacts } from "../../core/ops/facts.js";
import { appendNote, bodyWithoutNotes, linkNote, noteFile, noteTaskDraft, parseNotes, readNotes } from "../../core/ops/notes.js";
import { loadTrans } from "../../core/ops/trans.js";
import { WorkspaceOps } from "./ops.js";
import { basename } from "node:path";
import { currentEnv, loadEnvs, reachableFrom, wifiName, type Env } from "../../core/ops/env.js";
import { runnerMachine } from "../../core/ops/runner.js";
import { renameMachine } from "../../core/ops/rename.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { hostname } from "node:os";
import { checkRemoteTargetLock, commitPlans } from "../sync/sync.js";
import { fireNotify, gateWait } from "../effects/notify.js";
import { ForbiddenError, NotFoundError, ParseError, ValidationError } from "../../core/model/errors.js";
import { ObservedStore, edgeObservedMaxAgeMs, freshness, observedAgeMs, observedMaxAgeMs, type Freshness, type ObservedValue } from "../../core/observed/observed.js";
import { loadPack, loadWorkspacePacks, resolveWorkspacePackPath, workspacePackNames } from "../../core/pack/index.js";
import { APPS_PACK } from "../../core/pack/load.js";
import { tierRank } from "../../core/model/item.js";
import type { DaemonCtx } from "../server/context.js";
import type { WorkspaceRuntime } from "../server/context.js";
import { workspaceSelectError } from "../server/context.js";
import type { Session } from "../../core/model/session.js";
import { lastGoodBuild, readResultRecords, resultNode } from "../../core/verify/results.js";

/**
 * Ops API (GL-0271): the daemon side of playbooks and jobs — shared by the
 * human REST routes (/api/ops/*) and the agent tools (ops_*). The daemon
 * validates, locks, stores and accepts step results in order; it never
 * executes playbook commands (DESIGN §14.5).
 */

/** Ops-pack wire words this compatibility surface still prints. They use object keys, with the kernel guard's ALLOW map recording the K9 exception. */
const opsWord = <T extends string>(o: Record<T, 0>): T => Object.keys(o)[0] as T;
const MACHINE_TYPE = opsWord({ machine: 0 });
const PLAYBOOK_TYPE = opsWord({ playbook: 0 });
const WAITING_STATUS = opsWord({ waiting: 0 });
const PASSED_STATUS = opsWord({ passed: 0 });
const FAILED_STATUS = opsWord({ failed: 0 });
const INSTALLED_ON_REL = opsWord({ installed_on: 0 });
type OpsNoteKind = keyof { machine: 0; playbook: 0 };

/** EventLog that also pushes each committed event to the SSE bus — ops changes reach the UI live, same as store events. */
class PublishingEventLog extends EventLog {
  constructor(
    dir: string,
    machine: string,
    private bus: EventBus,
    /** LC1: the {ws, version, ids} envelope stamped on each published event */
    private extra?: (e: Event) => Record<string, unknown>,
  ) {
    super(dir, machine);
  }
  override async append(ev: Omit<Event, "seq" | MachineField> & { ts?: string }): Promise<Event> {
    const full = await super.append(ev);
    this.bus.publish(full, this.extra?.(full));
    return full;
  }
}

/** A fresh JobStore per call: its EventLog reads the current seq from the file, so ops events never collide with the store's own writer. */
export function jobStore(wsr: WorkspaceRuntime, ctx: DaemonCtx): JobStore {
  return new JobStore(wsr.ws.root, wsr.ws.plansDir, wsr.store.machine, {
    events: new PublishingEventLog(
      join(wsr.ws.plansDir, "events"),
      wsr.store.machine,
      ctx.bus,
      // LC1: ops events carry the workspace version too — ids names the
      // event's own item when it has one
      (e) => ({
        ws: wsr.ws.name,
        version: wsr.store.changes.current,
        ids: e.item ? [e.item] : [],
      }),
    ),
    onFileWrite: wsr.store.onFileWrite,
    clock: wsr.store.clock,
  });
}

export function opsPlaybooks(wsr: WorkspaceRuntime): LoadedPlaybook[] {
  return loadPlaybooks(wsr.ws.root);
}

export function opsTargets(wsr: WorkspaceRuntime) {
  return wsr.ws.config.targets;
}

export function opsJobs(wsr: WorkspaceRuntime, ctx: DaemonCtx, f: { playbook?: string; target?: string; status?: string; machine?: string } = {}): Job[] {
  return jobStore(wsr, ctx)
    .listAll()
    .filter(
      (j) =>
        (!f.playbook || j.playbook === f.playbook) &&
        (!f.target || j.target === f.target) &&
        (!f.status || j.status === f.status) &&
        (!f.machine || j.machine === f.machine),
    );
}

function mustJob(store: JobStore, id: string): Job {
  const job = store.listAll().find((j) => j.id === id);
  if (!job) throw new NotFoundError(`job ${id} not found`);
  return job;
}

export function opsJob(wsr: WorkspaceRuntime, ctx: DaemonCtx, id: string): Job {
  return mustJob(jobStore(wsr, ctx), id);
}

/** Every probe sighting the running-now view reads — observed state first, legacy files as the compatibility fallback. */
function probeSightings(wsr: WorkspaceRuntime, ctx: DaemonCtx): Record<string, ProbeSighting> {
  const legacy = loadProbes(ctx.home);
  const out: Record<string, ProbeSighting> = { ...legacy };
  const observed = loadProbeObservations(matrixStore(wsr, ctx).store);
  for (const [target, obs] of Object.entries(observed)) {
    const seen = probeResultOf(obs);
    const old = probeResultOf(legacy[target]);
    if (seen && (!old || seen.ts >= old.ts)) out[target] = obs;
  }
  return out;
}

/** Stored probe results in the one-release wire shape — the same keys the legacy files returned. */
export function opsProbes(wsr: WorkspaceRuntime, ctx: DaemonCtx): Record<string, ProbeResult> {
  const out: Record<string, ProbeResult> = {};
  for (const [target, sighting] of Object.entries(probeSightings(wsr, ctx))) {
    const result = probeResultOf(sighting);
    if (result) out[target] = result;
  }
  return out;
}

/**
 * Write a stored probe's version as the installed_on edge observation
 * (TE-0331 / K-a): the ops pack resolves workspace-dir-then-tool, so a
 * workspace's own ops pack.yaml wins and the probe still feeds edges on
 * a workspace that names no packs:. A failure logs and moves on — the
 * probe result itself is already stored.
 */
function recordInstalledVersion(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  target: string,
  t: { machine?: string; app?: string },
  result: ProbeResult,
): void {
  const log = (line: string) => process.stderr.write(`teamengaged: ${line}\n`);
  try {
    const store = new ObservedStore({
      pack: loadPack(resolveWorkspacePackPath(wsr.ws.plansDir, "ops"), "ops"),
      workspace: wsr.ws.name,
      plansDir: wsr.ws.plansDir,
      home: ctx.home,
    });
    const machines = new Map(
      loadMachines(wsr.ws.root).flatMap((l) => (l.machine ? [[l.machine.id, l.machine] as const] : [])),
    );
    observeProbeResult(store, machines, { id: target, machine: t.machine, app: t.app }, result, log);
  } catch (e) {
    log(`probe ${target}: version not recorded — ${(e as Error).message.split("\n")[0]}`);
  }
}

/**
 * Run a target's probe — the one command the daemon itself executes
 * (DESIGN §14.5): read-only, killed at 30 s (or the target's
 * probe_timeout_ms). Human-only: a session identity refuses.
 */
export async function opsProbe(wsr: WorkspaceRuntime, ctx: DaemonCtx, target: string, session?: Session): Promise<ProbeResult | { target: string; not_reachable: string }> {
  if (session) throw new ForbiddenError("probes are human-only — an agent session cannot start one");
  const t = wsr.ws.config.targets[target];
  if (!t) throw new NotFoundError(`target '${target}' not in workspace.yaml targets:`);
  if (!t.probe) throw new ValidationError(`target '${target}' has no probe command in workspace.yaml`);
  // GL-0337: no reach edge in the selected env — answer, run nothing, store nothing
  const { runner, env } = reachContext(wsr);
  if (!reachableFrom(env, runner, t.machine)) return { target, not_reachable: env!.id };
  const run = await runProbe(t.probe, { cwd: wsr.ws.root, timeoutMs: (t.probe_timeout_ms as number | undefined) ?? PROBE_TIMEOUT_MS });
  const result: ProbeResult = { target, by: "human", ...run };
  saveProbe(result, ctx.home); // one-release compatibility file; the observed write is the authoritative read
  recordInstalledVersion(wsr, ctx, target, t, result);
  return result;
}

/**
 * Record a probe result posted by `te ops watch` (GL-0334): the runner
 * executes the probe, the daemon only stores it — by: "watch" and the
 * daemon's machine name are stamped here so a post cannot fake them.
 */
export function opsProbeResult(wsr: WorkspaceRuntime, ctx: DaemonCtx, target: string, body: unknown): ProbeResult {
  const t = wsr.ws.config.targets[target];
  if (!t) throw new NotFoundError(`target '${target}' not in workspace.yaml targets:`);
  if (!t.probe) throw new ValidationError(`target '${target}' has no probe command in workspace.yaml`);
  const run = ProbeResult.omit({ target: true, by: true, machine: true }).parse(body ?? {});
  const result: ProbeResult = { target, by: "watch", machine: ctx.machine, ...run };
  saveProbe(result, ctx.home); // one-release compatibility file; the observed write is the authoritative read
  recordInstalledVersion(wsr, ctx, target, t, result);
  return result;
}

/**
 * Machines + envs over the GL-0286 files (GL-0289): the UI's Machines
 * view reads these. `active` marks the env select (manual pin or wifi
 * match) — the same select `te env` prints.
 */
export function opsMachines(wsr: WorkspaceRuntime) {
  const runner = runnerMachine(wsr.ws.root, hostname())?.id;
  const loaded = loadMachines(wsr.ws.root);
  return {
    runner,
    machines: loaded.flatMap((l) => (l.machine ? [{ ...l.machine, file: l.file }] : [])),
    errors: loaded.flatMap((l) => (l.error ? [{ file: l.file, error: l.error }] : [])),
  };
}

export interface OpsAppMachine {
  id: string;
  port?: number;
  env?: string;
  path?: string;
  paths?: Record<string, string>;
  state?: DeployedState;
  targets?: DeployedTarget[];
}

export interface OpsApp {
  name: string;
  declared: boolean;
  doc?: { file: string; id: string; title?: string; error?: string };
  machines: OpsAppMachine[];
  targets: { id: string; machine?: string; env?: string; service?: string; title?: string }[];
  edges: { from: string; to: string; kind: string }[];
  jobs: { id: string; playbook: string; target?: string; machine: string; status: string; version?: string; started: { ts: string; by: string } }[];
}

/** Whether the workspace loads the pack that owns the App documents, and the packs: line that adds it. */
export interface OpsAppsDocPack {
  loaded: boolean;
  /** the owning pack's name — the name a packs: line adds when not loaded */
  pack?: string;
  /** the packs: line workspace.yaml needs so App documents load — a restart is required */
  packs_line?: string;
}

export interface OpsAppsResult {
  apps: OpsApp[];
  doc_pack: OpsAppsDocPack;
}

/**
 * The pack that owns the App documents is the loaded pack whose type's
 * `files:` glob ends `.app.md` — named by its file convention, never by
 * its id (TE-0826). When no loaded pack claims it, the packs: line adds
 * the shipped owner so the page can say exactly what to write.
 */
function appsDocPack(wsr: WorkspaceRuntime): OpsAppsDocPack {
  let names: string[] = [];
  try {
    names = workspacePackNames(wsr.ws.plansDir);
    const { packs } = loadWorkspacePacks(wsr.ws.plansDir);
    for (const p of packs.values()) {
      if (p.types.some((t) => t.files?.endsWith(".app.md"))) return { loaded: true, pack: p.name };
    }
  } catch {
    /* an unreadable registry still answers the owner name below */
  }
  return { loaded: false, pack: APPS_PACK, packs_line: `packs: [${[...new Set([...names, APPS_PACK])].join(", ")}]` };
}

export function opsApps(wsr: WorkspaceRuntime, ctx: DaemonCtx): OpsAppsResult {
  const machines = loadMachines(wsr.ws.root).flatMap((l) => (l.machine ? [l.machine] : []));
  const { targets, jobs, probes, reach } = deployedInputs(wsr, ctx);
  const docs = loadApps(wsr.ws.root);
  const byKey = new Map<string, OpsApp>();
  // a written name lands on its App document's record when one resolves —
  // id, repo or alias, case-insensitive — so an alias, a repo name and the
  // id are one App, and every App file gets a record even when no machine,
  // target or edge names it (TE-0826)
  const rec = (name: string): OpsApp => {
    const doc = resolveAppDoc(docs, name);
    const key = (doc?.id ?? name).trim().toLowerCase();
    let app = byKey.get(key);
    if (!app) {
      app = { name: doc?.id ?? name, declared: false, machines: [], targets: [], edges: [], jobs: [] };
      byKey.set(key, app);
    }
    return app;
  };

  for (const m of machines) {
    const deployed = deployedForMachine(m, targets, jobs, probes, reach);
    deployed.forEach((d, i) => {
      const src = m.apps[i];
      const app = rec(d.name);
      app.declared = true;
      app.machines.push({
        id: m.id,
        port: src?.port ?? d.port,
        env: src?.env ?? d.env,
        path: src?.path,
        paths: src?.paths,
        state: d.state,
        targets: d.targets,
      });
    });
  }

  for (const [id, cfg] of Object.entries(targets)) {
    if (!cfg.app) continue;
    rec(cfg.app).targets.push({ id, machine: cfg.machine, env: cfg.env, service: cfg.service, title: cfg.title });
  }
  for (const m of machines) {
    for (const e of m.edges) {
      const { app } = edgeTarget(e.to);
      if (app !== undefined) rec(app).edges.push({ from: m.id, to: e.to, kind: e.kind });
    }
  }
  for (const doc of docs) {
    const key = doc.id.trim().toLowerCase();
    let app = byKey.get(key);
    if (!app) {
      app = { name: doc.id, declared: false, machines: [], targets: [], edges: [], jobs: [] };
      byKey.set(key, app);
    }
    app.doc = { file: doc.file, id: doc.id, title: doc.title, error: doc.error };
  }

  const appOfTarget = new Map<string, OpsApp>();
  for (const [id, cfg] of Object.entries(targets)) {
    if (!cfg.app) continue;
    const doc = resolveAppDoc(docs, cfg.app);
    const app = byKey.get((doc?.id ?? cfg.app).trim().toLowerCase());
    if (app) appOfTarget.set(id, app);
  }
  for (const job of jobs) {
    const app = job.target ? appOfTarget.get(job.target) : undefined;
    if (!app) continue;
    app.jobs.push({
      id: job.id,
      playbook: job.playbook,
      target: job.target,
      machine: job.machine,
      status: job.status,
      version: job.version,
      started: job.started,
    });
  }
  for (const app of byKey.values()) {
    app.machines.sort((a, b) => a.id.localeCompare(b.id));
    app.targets.sort((a, b) => a.id.localeCompare(b.id));
    app.jobs.sort((a, b) => b.started.ts.localeCompare(a.started.ts) || b.id.localeCompare(a.id));
    app.jobs = app.jobs.slice(0, 8);
  }
  const apps = [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { apps, doc_pack: appsDocPack(wsr) };
}

/** One observed fact as the matrix JSON carries it — value plus derived freshness. */
export interface AppObservedFact<T = unknown> {
  value?: T;
  observed_at?: string;
  source?: string;
  freshness: Freshness;
  age_ms?: number;
  max_age_ms?: number;
}

/** The build record line the matrix shows for the installed artifact hash. */
export interface AppBuildFact {
  artifact_hash: string;
  commit?: string;
  machine?: string;
  toolchain?: string;
  flags?: string;
  at?: string;
}

/** The newest live result for one machine. */
export interface AppResultFact {
  verdict: "works" | "fails";
  machine: string;
  artifact_hash: string;
  proof: string;
  at: string;
}

export interface AppMatrixMachine {
  machine: string;
  role?: string;
  install: string;
  build?: AppBuildFact;
  version: AppObservedFact<string>;
  artifact_hash: AppObservedFact<string>;
  libs: AppObservedFact<Record<string, string>>;
  config: AppObservedFact<ConfigSnapshot>;
  state: AppObservedFact<string>;
  system: AppObservedFact<MachineFacts>;
  result?: AppResultFact;
  last_good_build?: string;
  facts_age_ms?: number;
  stale_facts: string[];
}

export interface AppMatrix {
  app: string;
  generated_at: string;
  machines: AppMatrixMachine[];
}

export interface AppDiffEntry {
  a?: unknown;
  b?: unknown;
  a_stale?: boolean;
  b_stale?: boolean;
}

export interface AppDiff {
  app: string;
  a: string;
  b: string;
  generated_at: string;
  equal: boolean;
  groups: {
    system: Record<string, AppDiffEntry>;
    libs: Record<string, AppDiffEntry>;
    config: Record<string, AppDiffEntry>;
    binary: Record<string, AppDiffEntry>;
    result: Record<string, AppDiffEntry>;
  };
}

type ResultRecord = Awaited<ReturnType<typeof readResultRecords>>[number];

function observedFact<T>(
  obs: ObservedValue | undefined,
  maxAgeMs: number | undefined,
): AppObservedFact<T> {
  return {
    ...(obs?.value !== undefined ? { value: obs.value as T } : {}),
    ...(obs?.observed_at ? { observed_at: obs.observed_at } : {}),
    ...(obs?.source ? { source: obs.source } : {}),
    freshness: obs && maxAgeMs !== undefined ? freshness(obs, maxAgeMs) : "unknown",
    ...(obs ? { age_ms: observedAgeMs(obs) } : {}),
    ...(maxAgeMs !== undefined ? { max_age_ms: maxAgeMs } : {}),
  };
}

function matrixStore(wsr: WorkspaceRuntime, ctx: DaemonCtx) {
  const pack = loadPack(resolveWorkspacePackPath(wsr.ws.plansDir, "ops"), "ops");
  return {
    pack,
    store: new ObservedStore({
      pack,
      workspace: wsr.ws.name,
      plansDir: wsr.ws.plansDir,
      home: ctx.home,
    }),
  };
}

function recordFilePath(raw: string | undefined, node: string, stream: string): string {
  if (!raw) throw new ValidationError(`record '${stream}' declares no file path`);
  const rel = raw.replaceAll("{node}", node).replaceAll("\\", "/");
  const parts = rel.split("/");
  if (rel.startsWith("/") || parts.includes("..") || parts.some((p) => !p)) {
    throw new ValidationError(`record '${stream}' path escapes the plans dir: ${rel}`);
  }
  return rel;
}

/** Read and fold the build stream — the newest line for one artifact hash wins. */
function readAppBuilds(wsr: WorkspaceRuntime, nodeId: string): Map<string, AppBuildFact> {
  const node = wsr.store.idx.get(nodeId);
  const pack = node ? wsr.store.idx.packOf(node) : undefined;
  const spec = (pack?.records ?? []).find(
    (r) =>
      r.storage?.kind === "file" &&
      r.fields?.includes("artifact_hash") &&
      r.fields?.includes("commit"),
  );
  const out = new Map<string, AppBuildFact>();
  if (!spec) return out;
  const abs = join(wsr.ws.plansDir, recordFilePath(spec.storage?.path, nodeId, spec.id));
  if (!existsSync(abs)) return out;
  readFileSync(abs, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .forEach((line, n) => {
      try {
        const r = JSON.parse(line) as Partial<AppBuildFact> & { at?: string };
        if (typeof r.artifact_hash !== "string" || !r.artifact_hash) return;
        const cur = out.get(r.artifact_hash);
        const stamp = r.at ?? "";
        const curStamp = cur?.at ?? "";
        if (!cur || stamp > curStamp || (stamp === curStamp && n >= 0)) {
          out.set(r.artifact_hash, {
            artifact_hash: r.artifact_hash,
            ...(typeof r.commit === "string" ? { commit: r.commit } : {}),
            ...(typeof r.machine === "string" ? { machine: r.machine } : {}),
            ...(typeof r.toolchain === "string" ? { toolchain: r.toolchain } : {}),
            ...(typeof r.flags === "string" ? { flags: r.flags } : {}),
            ...(r.at ? { at: r.at } : {}),
          });
        }
      } catch {
        // malformed lines stay on disk and are skipped on read
      }
    });
  return out;
}

function latestLiveResult(records: ResultRecord[], machine: string): ResultRecord | undefined {
  return records
    .filter((r) => r.fields.superseded !== true && sameApp(String(r.fields.machine ?? ""), machine))
    .sort(
      (a, b) => a.at.localeCompare(b.at) || Number(a.fields.line ?? 0) - Number(b.fields.line ?? 0),
    )
    .at(-1);
}

function resultFact(r: ResultRecord | undefined): AppResultFact | undefined {
  if (!r) return undefined;
  return {
    verdict: r.fields.verdict === "works" ? "works" : "fails",
    machine: String(r.fields.machine ?? ""),
    artifact_hash: String(r.fields.artifact_hash ?? ""),
    proof: String(r.fields.proof ?? ""),
    at: r.at,
  };
}

/** Resolve the App document/node and choose the machine apps entries that mean it. */
function appMatrixResolution(wsr: WorkspaceRuntime, appRef: string) {
  const docs = loadApps(wsr.ws.root);
  const doc = resolveAppDoc(docs, appRef);
  let node = resultNode(wsr.store.idx, appRef);
  if (!node && doc) node = wsr.store.idx.get(doc.id);
  if (!node && !doc) throw new NotFoundError(`no app '${appRef}' under apps/`);
  const id = node?.meta.id ?? doc!.id;
  const matchesEntry = (name: string): boolean => {
    const entryDoc = resolveAppDoc(docs, name);
    if (entryDoc && sameApp(entryDoc.id, id)) return true;
    if (sameApp(name, id) || sameApp(name, appRef)) return true;
    return Boolean(
      doc &&
      [doc.repo, ...(doc.aliases ?? [])]
        .filter((v): v is string => typeof v === "string")
        .some((key) => sameApp(key, name)),
    );
  };
  return { id, docs, matchesEntry, node };
}

/**
 * TE-0444: the App matrix — one row for every machine whose apps list
 * resolves to this App. Observed install facts carry freshness derived
 * from their pack max_age; build and result come from the App's record
 * streams. No probe runs here — this is a read of stored facts only.
 */
export async function appMatrix(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  appRef: string,
): Promise<AppMatrix> {
  const { id, matchesEntry, node } = appMatrixResolution(wsr, appRef);
  const { pack, store } = matrixStore(wsr, ctx);
  const maxAge = (field: string) => edgeObservedMaxAgeMs(pack, INSTALLED_ON_REL, field);
  const factsMaxAge = observedMaxAgeMs(pack, "facts");
  const records = node ? await readResultRecords(wsr.ws.plansDir, wsr.store.idx, node) : [];
  const builds = readAppBuilds(wsr, id);
  const rows: AppMatrixMachine[] = [];

  for (const m of loadMachines(wsr.ws.root).flatMap((l) => (l.machine ? [l.machine] : []))) {
    const entries = m.apps.filter((entry) => matchesEntry(entry.name));
    if (!entries.length) continue;
    const entry = entries[0];
    const edge = entry.name;
    const edgeObs = (field: string) =>
      // the owning machine's writer key is the exact read (SC-16); the
      // folded read is the compatibility fallback for sightings an older
      // probe wrote under the runner's key
      store.getEdge(INSTALLED_ON_REL, field, edge, m.id) ??
      store.getEdgeFolded(INSTALLED_ON_REL, field, edge);
    const artifact_hash = observedFact<string>(edgeObs("artifact_hash"), maxAge("artifact_hash"));
    const version = observedFact<string>(edgeObs("version"), maxAge("version"));
    const libs = observedFact<Record<string, string>>(edgeObs("libs"), maxAge("libs"));
    const config = observedFact<ConfigSnapshot>(edgeObs("config"), maxAge("config"));
    const state = observedFact<string>(edgeObs("state"), maxAge("state"));
    const system = observedFact<MachineFacts>(store.get("facts", m.id), factsMaxAge);
    const roles = [...new Set(entries.flatMap((e) => (e.role ? [e.role] : [])))];
    const facts = [artifact_hash, version, libs, config, state, system] as Array<
      AppObservedFact<unknown>
    >;
    const ages = facts.flatMap((f) => (typeof f.age_ms === "number" ? [f.age_ms] : []));
    const result = resultFact(latestLiveResult(records, m.id));
    rows.push({
      machine: m.id,
      ...(roles.length ? { role: roles.join(",") } : {}),
      install: edge,
      ...(artifact_hash.value ? { build: builds.get(artifact_hash.value) } : {}),
      version,
      artifact_hash,
      libs,
      config,
      state,
      system,
      ...(result ? { result } : {}),
      ...(node ? { last_good_build: lastGoodBuild(records, m.id) } : {}),
      ...(ages.length ? { facts_age_ms: Math.max(...ages) } : {}),
      stale_facts: [
        ["artifact_hash", artifact_hash],
        ["version", version],
        ["libs", libs],
        ["config", config],
        ["state", state],
        ["system", system],
      ].flatMap(([name, fact]) =>
        (fact as AppObservedFact).freshness === "stale" ? [String(name)] : [],
      ),
    });
  }
  rows.sort((a, b) => a.machine.localeCompare(b.machine));
  return { app: id, generated_at: new Date().toISOString(), machines: rows };
}

const diffPut = (
  group: Record<string, AppDiffEntry>,
  key: string,
  a: unknown,
  b: unknown,
  marks: { a_stale?: boolean; b_stale?: boolean } = {},
) => {
  if (!isDeepStrictEqual(a ?? null, b ?? null)) group[key] = { a, b, ...marks };
};

const scalar = (v: unknown): unknown => (v === undefined ? undefined : v);

function diffFacts(
  group: Record<string, AppDiffEntry>,
  key: string,
  a: AppObservedFact<unknown>,
  b: AppObservedFact<unknown>,
): void {
  diffPut(group, key, a.value, b.value, {
    ...(a.freshness === "stale" ? { a_stale: true } : {}),
    ...(b.freshness === "stale" ? { b_stale: true } : {}),
  });
}

/**
 * TE-0444: compare two matrix rows. Values differ, never observation
 * timestamps — the same facts seen at different times are no difference.
 */
export async function appDiff(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  appRef: string,
  machineA: string,
  machineB: string,
): Promise<AppDiff> {
  const matrix = await appMatrix(wsr, ctx, appRef);
  const aId = kebab(machineA);
  const bId = kebab(machineB);
  const rowA = matrix.machines.find((r) => r.machine === aId);
  const rowB = matrix.machines.find((r) => r.machine === bId);
  if (!rowA) throw new NotFoundError(`app '${matrix.app}' is not installed on machine '${aId}'`);
  if (!rowB) throw new NotFoundError(`app '${matrix.app}' is not installed on machine '${bId}'`);

  const system: Record<string, AppDiffEntry> = {};
  const sysA = (rowA.system.value ?? {}) as Record<string, unknown>;
  const sysB = (rowB.system.value ?? {}) as Record<string, unknown>;
  for (const key of [...new Set([...Object.keys(sysA), ...Object.keys(sysB)])].sort()) {
    diffPut(system, key, scalar(sysA[key]), scalar(sysB[key]), {
      ...(rowA.system.freshness === "stale" ? { a_stale: true } : {}),
      ...(rowB.system.freshness === "stale" ? { b_stale: true } : {}),
    });
  }

  const libs: Record<string, AppDiffEntry> = {};
  const libKeys = [
    ...new Set([...Object.keys(rowA.libs.value ?? {}), ...Object.keys(rowB.libs.value ?? {})]),
  ].sort();
  for (const key of libKeys) {
    diffPut(libs, key, rowA.libs.value?.[key], rowB.libs.value?.[key], {
      ...(rowA.libs.freshness === "stale" ? { a_stale: true } : {}),
      ...(rowB.libs.freshness === "stale" ? { b_stale: true } : {}),
    });
  }

  const config: Record<string, AppDiffEntry> = {};
  const confA = rowA.config.value;
  const confB = rowB.config.value;
  diffFacts(
    config,
    "state",
    { ...rowA.config, value: confA?.state },
    { ...rowB.config, value: confB?.state },
  );
  diffFacts(
    config,
    "path",
    { ...rowA.config, value: confA?.path },
    { ...rowB.config, value: confB?.path },
  );
  const entriesA = confA?.state === "ok" ? confA.entries : {};
  const entriesB = confB?.state === "ok" ? confB.entries : {};
  for (const key of [...new Set([...Object.keys(entriesA), ...Object.keys(entriesB)])].sort()) {
    diffPut(config, key, entriesA[key], entriesB[key], {
      ...(rowA.config.freshness === "stale" ? { a_stale: true } : {}),
      ...(rowB.config.freshness === "stale" ? { b_stale: true } : {}),
    });
  }

  const binary: Record<string, AppDiffEntry> = {};
  diffFacts(binary, "artifact_hash", rowA.artifact_hash, rowB.artifact_hash);
  diffFacts(binary, "version", rowA.version, rowB.version);
  for (const [key, pick] of [
    ["build_commit", (x: AppBuildFact | undefined) => x?.commit],
    ["build_machine", (x: AppBuildFact | undefined) => x?.machine],
    ["build_toolchain", (x: AppBuildFact | undefined) => x?.toolchain],
    ["build_flags", (x: AppBuildFact | undefined) => x?.flags],
  ] as const) {
    diffPut(binary, key, pick(rowA.build), pick(rowB.build));
  }

  const result: Record<string, AppDiffEntry> = {};
  diffPut(result, "verdict", rowA.result?.verdict, rowB.result?.verdict);
  diffPut(result, "artifact_hash", rowA.result?.artifact_hash, rowB.result?.artifact_hash);
  diffPut(result, "last_good_build", rowA.last_good_build, rowB.last_good_build);

  const groups = { system, libs, config, binary, result };
  const equal = Object.values(groups).every((g) => Object.keys(g).length === 0);
  return { app: matrix.app, a: aId, b: bId, generated_at: matrix.generated_at, equal, groups };
}

/**
 * The deployed join's inputs (GL-0305): workspace targets, every job of
 * every runner and the stored probes — read-only, no probe runs.
 * `reach` is the runner machine and the selected env (GL-0337): a
 * target with no reach edge from the runner is not_reachable.
 */
function deployedInputs(wsr: WorkspaceRuntime, ctx: DaemonCtx) {
  const base = reachContext(wsr);
  const store = matrixStore(wsr, ctx).store;
  return {
    targets: opsTargets(wsr),
    jobs: jobStore(wsr, ctx).listAll(),
    probes: probeSightings(wsr, ctx),
    reach: {
      ...base,
      probes: base.env ? reachProbeEvidence(store, base.env.id) : undefined,
    },
  };
}

/** The runner machine id and the selected env — reach edges decide not_reachable (GL-0337). */
function reachContext(wsr: WorkspaceRuntime): { runner?: string; env?: Env } {
  return {
    runner: runnerMachine(wsr.ws.root, hostname())?.id,
    env: currentEnv(wsr.ws.root, loadEnvs(wsr.ws.root), wifiName() || undefined).env,
  };
}

/** Which targets the runner cannot reach in the selected env — `te ops watch` skips them (GL-0337). */
export function opsReach(wsr: WorkspaceRuntime) {
  const { runner, env } = reachContext(wsr);
  return {
    runner,
    env: env?.id,
    unreachable: Object.entries(wsr.ws.config.targets)
      .filter(([, t]) => !reachableFrom(env, runner, t.machine))
      .map(([id]) => id),
  };
}

function deployedOf(machine: Machine, wsr: WorkspaceRuntime, ctx: DaemonCtx): DeployedApp[] {
  const { targets, jobs, probes, reach } = deployedInputs(wsr, ctx);
  return deployedForMachine(machine, targets, jobs, probes, reach);
}

export function opsMachine(wsr: WorkspaceRuntime, ctx: DaemonCtx, id: string) {
  const l = loadMachines(wsr.ws.root).find((x) => x.machine?.id === id);
  if (!l?.machine) throw new NotFoundError(`machine '${id}' not under machines/`);
  return {
    ...l.machine,
    file: l.file,
    notes: bodyWithoutNotes(l.body ?? ""),
    human_notes: parseNotes(l.body ?? ""),
    deployed: deployedOf(l.machine, wsr, ctx),
    trans: loadTrans(wsr.ws.root, id),
  };
}

/**
 * Human notes (GL-0297): keep the human's words in the file, then open a
 * ready task for an agent to turn the note into a YAML change. Human
 * only — an agent session is refused. A playbook note task is a key task
 * (unblocks_on: done), so solo auto-accept never takes it: the human
 * accepts every playbook change.
 */
export async function opsAddNote(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  kind: OpsNoteKind,
  id: string,
  text: string,
  session?: Session,
): Promise<{ file: string; ts: string; item: string }> {
  if (session) throw new ForbiddenError("notes are the human's — an agent session cannot add one");
  if (!text?.trim()) throw new ValidationError("a note needs {text}");
  const root = wsr.ws.root;
  if (kind === MACHINE_TYPE) {
    if (!loadMachines(root).some((x) => x.machine?.id === id)) throw new NotFoundError(`machine '${id}' not under machines/`);
  } else if (!loadPlaybooks(root).some((x) => x.playbook?.name === id)) {
    throw new NotFoundError(`playbook '${id}' not under ops/`);
  }
  const file = noteFile(kind, id);
  let ts: string;
  try {
    ts = appendNote(root, kind, id, text);
  } catch (e) {
    throw new ValidationError((e as Error).message);
  }
  const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
  const r = await ops.propose([noteTaskDraft(kind, id, ts, text, basename(root))], "human");
  const item = r.ids[0];
  linkNote(root, kind, id, ts, item);
  await ops.approve(item);
  if (kind === PLAYBOOK_TYPE) await ops.setUnblocksOn(item, UNBLOCK_DONE);
  return { file, ts, item };
}

/**
 * GL-0358: post one `te verify` result for an item. Shared by the REST route
 * (CLI `te verify`, actor "human" unless the body names a live session) and
 * the agent tool `verify_result` (actor = the session). The daemon records
 * only — it never runs the check.
 */
export async function postVerifyResult(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  id: string,
  args: {
    check: string;
    exit_code: number;
    passed: boolean;
    commit?: string;
    output_tail?: string;
    output_sha256?: string;
    session?: string;
  },
  session?: Session,
) {
  const resolved = session ?? (args.session ? ctx.sessions.get(args.session) : undefined);
  const ops = new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
  return ops.verifyResult(id, args, resolved ?? "human");
}

/** Reach probe rows in the legacy wire shape, read from observed edge state with legacy files as fallback. */
function reachProbesForEnv(wsr: WorkspaceRuntime, ctx: DaemonCtx, envId: string): ReachProbeResult[] {
  const byEdge = new Map<string, ReachProbeResult>();
  for (const row of loadReachProbes(envId, ctx.home)) byEdge.set(reachEdgeKey(row), row);
  for (const row of loadReachProbesObserved(matrixStore(wsr, ctx).store, envId)) {
    const old = byEdge.get(reachEdgeKey(row));
    if (!old || row.ts >= old.ts) byEdge.set(reachEdgeKey(row), row);
  }
  // Legacy file order is the wire order; observed replacements keep their slot and newly-seen edges append.
  return [...byEdge.values()];
}

/** Companion id → display name/kind, resolved against the machine and App documents. */
function unitCompanionNames(wsr: WorkspaceRuntime): Map<string, { name?: string; kind?: string }> {
  const names = new Map<string, { name?: string; kind?: string }>();
  for (const l of loadMachines(wsr.ws.root))
    if (l.machine) names.set(l.machine.id, { name: l.machine.title ?? l.machine.id, kind: "machine" });
  for (const a of loadApps(wsr.ws.root))
    if (!a.error && !names.has(a.id)) names.set(a.id, { name: a.title ?? a.id, kind: "app" });
  return names;
}

/**
 * Units over the TE-0657 `units/*.unit.md` files: the UI's Units view
 * reads these. `companion_name`/`companion_kind` resolve the stored
 * companion id against the machine and App documents so the card can
 * label it without a second fetch.
 */
export function opsUnits(wsr: WorkspaceRuntime) {
  const loaded = loadUnits(wsr.ws.root);
  const names = unitCompanionNames(wsr);
  return {
    units: loaded.flatMap((l) =>
      l.unit
        ? [
            {
              ...l.unit,
              file: l.file,
              companion_name: l.unit.companion ? names.get(l.unit.companion)?.name : undefined,
              companion_kind: l.unit.companion ? names.get(l.unit.companion)?.kind : undefined,
            },
          ]
        : [],
    ),
    errors: loaded.flatMap((l) => (l.error ? [{ file: l.file, error: l.error }] : [])),
  };
}

export function opsUnit(wsr: WorkspaceRuntime, id: string) {
  const l = loadUnits(wsr.ws.root).find((x) => x.unit?.id === id);
  if (!l?.unit) throw new NotFoundError(`unit '${id}' not under units/`);
  const companion = l.unit.companion ? unitCompanionNames(wsr).get(l.unit.companion) : undefined;
  return {
    ...l.unit,
    file: l.file,
    companion_name: companion?.name,
    companion_kind: companion?.kind,
    notes: bodyWithoutNotes(l.body ?? ""),
    human_notes: parseNotes(l.body ?? ""),
  };
}

export function opsEnvs(wsr: WorkspaceRuntime) {
  const loaded = loadEnvs(wsr.ws.root);
  const active = currentEnv(wsr.ws.root, loaded, wifiName() || undefined).env?.id;
  return {
    active,
    envs: loaded.flatMap((l) => (l.env ? [{ ...l.env, file: l.file, active: l.env.id === active }] : [])),
    errors: loaded.flatMap((l) => (l.error ? [{ file: l.file, error: l.error }] : [])),
  };
}

export function opsEnv(wsr: WorkspaceRuntime, ctx: DaemonCtx, id: string) {
  const loaded = loadEnvs(wsr.ws.root);
  const l = loaded.find((x) => x.env?.id === id);
  if (!l?.env) throw new NotFoundError(`env '${id}' not under envs/`);
  const machines = new Map(
    loadMachines(wsr.ws.root).flatMap((x) =>
      x.machine ? [[x.machine.id, { ...x.machine, notes: bodyWithoutNotes(x.body ?? ""), human_notes: parseNotes(x.body ?? "") }] as const] : [],
    ),
  );
  const active = currentEnv(wsr.ws.root, loaded, wifiName() || undefined).env?.id === l.env.id;
  const { targets, jobs, probes, reach } = deployedInputs(wsr, ctx);
  return {
    ...l.env,
    file: l.file,
    active,
    notes: l.body ?? "",
    machines: l.env.machines.map((p) => {
      const m = machines.get(p.id);
      return { ...p, machine: m ? { ...m, deployed: deployedForMachine(m, targets, jobs, probes, reach), trans: loadTrans(wsr.ws.root, m.id) } : undefined };
    }),
    probes: reachProbesForEnv(wsr, ctx, l.env.id),
  };
}

/**
 * Run the reach probes of one env — human-only like target probes. Each
 * reach edge becomes one ReachProbeResult; the wifi precondition inside
 * runReachProbe answers 'not expected' without running anything.
 */
export async function opsReachProbes(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  envId: string,
  session?: Session,
  /** probe only the reach edges into this machine — one node's signal */
  to?: string,
): Promise<ReachProbeResult[]> {
  if (session) throw new ForbiddenError("probes are human-only — an agent session cannot start one");
  const l = loadEnvs(wsr.ws.root).find((x) => x.env?.id === envId);
  if (!l?.env) throw new NotFoundError(`env '${envId}' not under envs/`);
  const machines = new Map(loadMachines(wsr.ws.root).flatMap((x) => (x.machine ? [[x.machine.id, x.machine] as const] : [])));
  const wifi = wifiName() || undefined;
  // only edges whose `from` is this machine run here — the rest answer 'not probed from here'
  const runner = runnerMachine(wsr.ws.root, hostname())?.id ?? "";
  const results: ReachProbeResult[] = [];
  for (const r of l.env.reach.filter((r) => !to || r.to === to)) {
    const run = await runReachProbe(l.env, r, machines, { wifi, cwd: wsr.ws.root, runner });
    results.push({ env: l.env.id, from: r.from, to: r.to, via: r.via, by: "human", ...run });
  }
  saveReachProbes(l.env.id, results, ctx.home); // one-release compatibility file
  saveReachProbesObserved(matrixStore(wsr, ctx).store, results);
  return results;
}

function playbookByName(wsr: WorkspaceRuntime, name: string): Playbook {
  const l = loadPlaybooks(wsr.ws.root).find((x) => x.playbook?.name === name || x.file === `ops/${name}.playbook.yaml`);
  if (!l) throw new NotFoundError(`playbook ${name} not found under ops/`);
  if (!l.playbook) throw new ParseError(`playbook ${l.file} does not parse: ${l.error}`, l.file);
  return l.playbook;
}

/** the playbook a job was started from — by its pinned name */
function playbookOf(wsr: WorkspaceRuntime, job: Job): Playbook {
  const file = join(wsr.ws.root, "ops", `${job.playbook}.playbook.yaml`);
  if (!existsSync(file)) throw new ParseError(`playbook file gone: ops/${job.playbook}.playbook.yaml`, file);
  return jobPlaybook(job, Playbook.parse(YAML.parse(readFileSync(file, "utf8"))));
}

/**
 * Serialize the mutation with the store's own write queue, then commit the
 * plans repo — job, lock and event files ride the same channel as claims.
 */
async function mutate<T>(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  fn: (store: JobStore) => Promise<T>,
  message: (out: T) => string,
): Promise<T> {
  const store = jobStore(wsr, ctx);
  const out = await wsr.store.enqueue(() => fn(store));
  await commitPlans(wsr, message(out));
  // GL-0327: a job that just parked on a gate step is a decision for the human
  if (out && typeof out === "object" && "status" in out) {
    const job = out as unknown as Job;
    if (job.status === WAITING_STATUS) {
      try {
        const gate = gateWait(job, playbookOf(wsr, job));
        if (gate)
          void fireNotify(wsr.ws, "ops_gate", { job: job.id, ...gate }).catch((e: Error) =>
            ctx.bus.notify("notify", { workspace: wsr.ws.config.name, message: `notify failed: ${e.message}` }),
          );
      } catch {
        /* a missing playbook never blocks the mutation — findings report it */
      }
    }
  }
  return out;
}

/** an agent session may start only `start: agent` playbooks, and only at min_tier or higher */
function startPolicy(pb: Playbook, session?: Session): void {
  if (!session) return; // human — no policy
  if (pb.start !== "agent") {
    throw new ForbiddenError(`playbook ${pb.name} is start: human — the human starts it (Ops page or te ops run)`);
  }
  if (pb.min_tier && session.tier && tierRank(session.tier) < tierRank(pb.min_tier)) {
    throw new ForbiddenError(`playbook ${pb.name} needs ${pb.min_tier} tier — this session is ${session.tier}`);
  }
}

/**
 * The playbook repos' HEAD commit + dirty flag at job start (GL-0340).
 * git reads only — same class as the plans-repo commits the daemon makes;
 * the job record keeps them so the job page shows exactly what code it ran.
 */
function repoStates(wsr: WorkspaceRuntime, pb: Playbook): JobRepoState[] {
  const out: JobRepoState[] = [];
  for (const p of pb.repos) {
    const dir = resolve(wsr.ws.root, p);
    try {
      const commit = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim();
      const dirty = execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8", windowsHide: true }).trim().length > 0;
      out.push({ path: p, commit, dirty });
    } catch (e) {
      out.push({ path: p, error: e instanceof Error ? e.message.split("\n")[0] : String(e) });
    }
  }
  return out;
}

export async function opsStart(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  args: { playbook: string; target?: string; params?: Record<string, string>; session?: Session },
): Promise<Job> {
  const pb = playbookByName(wsr, args.playbook);
  startPolicy(pb, args.session);
  const target = args.target ?? pb.target;
  let unsynced = false;
  if (target) ({ unsynced } = await checkRemoteTargetLock(wsr, target));
  const by = args.session?.id ?? "human";
  const repos = repoStates(wsr, pb);
  return mutate(
    wsr,
    ctx,
    (s) => s.start(pb, { params: args.params, target, by, session: args.session?.id, unsynced, repos }),
    (j) => `ops: job ${j.id} started — ${pb.name}${target ? ` on ${target}` : ""} by ${by}`,
  );
}

/**
 * The ops jobs that deployed one of an item's Evidence commits (GL-0340):
 * for each `commit <repo>@<sha>` line, a job matches when its recorded
 * repo path resolves to the resource's path and the sha is an ancestor
 * of the recorded HEAD.
 */
export function opsJobsForItem(wsr: WorkspaceRuntime, ctx: DaemonCtx, commits: { repo: string; sha: string }[]): Job[] {
  if (!commits.length) return [];
  const jobs: Job[] = [];
  const seen = new Set<string>();
  for (const c of commits) {
    const res = wsr.ws.resources.get(c.repo);
    if (!res?.path) continue;
    const dir = resolve(res.path);
    for (const job of jobStore(wsr, ctx).listAll()) {
      if (seen.has(job.id) || !job.repos) continue;
      for (const r of job.repos) {
        if (!r.commit || resolve(wsr.ws.root, r.path) !== dir) continue;
        try {
          execFileSync("git", ["-C", dir, "merge-base", "--is-ancestor", c.sha, r.commit], { windowsHide: true });
          jobs.push(job);
          seen.add(job.id);
        } catch {
          /* sha not in this job's recorded HEAD */
        }
        break;
      }
    }
  }
  return jobs;
}

export interface OpsStepArgs {
  step: string;
  /** "passed" | "failed" — cmd/check derive it from exit_code when absent */
  status?: string;
  exit_code?: number;
  /** the step output — the daemon keeps the tail and the sha256 */
  output?: string;
  /** runner-posted tail — treated as output when output is absent */
  output_tail?: string;
  /** runner-measured step start and Clock deadline */
  started?: string;
  timeout_at?: string;
  output_sha256?: string;
  evidence?: string;
}

function stepRefusal(pb: Playbook, job: Job, session?: Session): void {
  const spec = pb.steps[job.cursor];
  if (spec?.kind === "gate" && session) {
    throw new ForbiddenError(`gate step '${spec.id}' is human-only — the human approves it (Ops page)`);
  }
}

export async function opsStartStep(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  id: string,
  args: { step: string },
  session?: Session,
): Promise<Job> {
  const by = session?.id ?? "human";
  return mutate(
    wsr,
    ctx,
    (s) => {
      const job = mustJob(s, id);
      const pb = playbookOf(wsr, job);
      const spec = jobPlaybook(job, pb).steps[job.cursor];
      if (spec?.kind !== "cmd" && spec?.kind !== "check") {
        throw new ForbiddenError(`step '${args.step}' is not a command step — the runner never starts it`);
      }
      return s.startStep(job, pb, args.step, by);
    },
    (j) => `ops: job ${j.id} step ${args.step} started`,
  );
}

export async function opsStep(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  id: string,
  args: OpsStepArgs,
  session?: Session,
): Promise<Job> {
  const by = session?.id ?? "human";
  return mutate(
    wsr,
    ctx,
    (s) => {
      const job = mustJob(s, id);
      const pb = playbookOf(wsr, job);
      stepRefusal(pb, job, session);
      if (args.status !== undefined && args.status !== PASSED_STATUS && args.status !== FAILED_STATUS) {
        throw new ValidationError(`step status must be "${PASSED_STATUS}" or "${FAILED_STATUS}", got '${args.status}'`);
      }
      const result: StepResult = {
        ok: args.status === undefined ? undefined : args.status === PASSED_STATUS,
        exit_code: args.exit_code,
        output: args.output ?? args.output_tail,
        evidence: args.evidence,
        started: args.started,
        timeout_at: args.timeout_at,
        session: session?.id,
      };
      return s.stepResult(job, pb, args.step, result, by);
    },
    (j) => `ops: job ${j.id} step ${args.step} — status ${j.status}`,
  );
}

export async function opsSkip(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  id: string,
  args: { step: string; reason?: string },
  session?: Session,
): Promise<Job> {
  const by = session?.id ?? "human";
  return mutate(
    wsr,
    ctx,
    (s) => {
      const job = mustJob(s, id);
      const pb = playbookOf(wsr, job);
      stepRefusal(pb, job, session);
      return s.skipStep(job, pb, args.step, args.reason, by);
    },
    (j) => `ops: job ${j.id} step ${args.step} skipped — status ${j.status}`,
  );
}

/** human-only: approve the gate step at the cursor. */
export async function opsApprove(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  id: string,
  args: { step: string },
  session?: Session,
): Promise<Job> {
  if (session) throw new ForbiddenError("gate steps are human-only — the human approves on the Ops page");
  return mutate(
    wsr,
    ctx,
    (s) => {
      const job = mustJob(s, id);
      return s.stepResult(job, playbookOf(wsr, job), args.step, { ok: true }, "human");
    },
    (j) => `ops: job ${j.id} step ${args.step} approved — status ${j.status}`,
  );
}

export async function opsAbort(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  id: string,
  session?: Session,
): Promise<Job> {
  const by = session?.id ?? "human";
  return mutate(
    wsr,
    ctx,
    (s) => s.abort(mustJob(s, id), by),
    (j) => `ops: job ${j.id} aborted by ${by}`,
  );
}

/**
 * Start a rollback job for a failed or finished job — same start policy
 * and target lock as the source playbook; the two jobs name each other.
 */
export async function opsRollback(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  id: string,
  session?: Session,
): Promise<Job> {
  return mutate(
    wsr,
    ctx,
    (s) => {
      const source = mustJob(s, id);
      const pb = playbookOf(wsr, source);
      startPolicy(pb, session);
      return s.startRollback(source, pb, { by: session?.id ?? "human", session: session?.id });
    },
    (j) => `ops: rollback job ${j.id} started for ${id}`,
  );
}

export async function opsResume(
  wsr: WorkspaceRuntime,
  ctx: DaemonCtx,
  id: string,
  session?: Session,
): Promise<Job> {
  const by = session?.id ?? "human";
  return mutate(
    wsr,
    ctx,
    (s) => s.resume(mustJob(s, id), by),
    (j) => `ops: job ${j.id} resumed by ${by} — status ${j.status}`,
  );
}

// ---- REST routes (/api/ops/*) — the human's half, no session -------------

const wsOf = (q: unknown) => (q as { ws?: string }).ws;

function opsWsr(ctx: DaemonCtx, ws?: string): WorkspaceRuntime {
  const wsr = ws ? ctx.workspaces.get(ws) : ctx.workspaces.size === 1 ? ctx.workspaces.values().next().value : undefined;
  if (!wsr) throw workspaceSelectError(ctx, ws);
  return wsr;
}

export function registerOpsApiRoutes(app: FastifyInstance, ctx: DaemonCtx): void {
  // TE-0476: the daemon-side recovery fence for crashed runners. The sweep
  // fires the ops pack's daemon timeout transition once a step's Clock
  // deadline has passed; it never executes a command itself.
  const timeoutTimer = setInterval(() => {
    for (const [workspace, wsr] of ctx.workspaces) {
      void wsr.store
        .enqueue(() => jobStore(wsr, ctx).sweepTimeouts())
        .then(async (timed) => {
          if (timed.length) await commitPlans(wsr, `ops: timeout sweep failed ${timed.map((j) => j.id).join(", ")}`);
        })
        .catch((e: Error) =>
          ctx.bus.notify("ops_timeout", { workspace, message: `timeout sweep failed: ${e.message}` }),
        );
    }
  }, 10_000);
  timeoutTimer.unref();
  app.addHook("onClose", async () => clearInterval(timeoutTimer));

  app.get("/api/ops/playbooks", async (req, reply) => {
    try {
      return opsPlaybooks(opsWsr(ctx, wsOf(req.query)));
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/targets", async (req, reply) => {
    try {
      return opsTargets(opsWsr(ctx, wsOf(req.query)));
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/jobs", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      return opsJobs(opsWsr(ctx, q.ws), ctx, {
        playbook: q.playbook,
        target: q.target,
        status: q.status,
        machine: q.machine,
      });
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/job/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      return opsJob(opsWsr(ctx, wsOf(req.query)), ctx, id);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/probes", async (req, reply) => {
    try {
      return opsProbes(opsWsr(ctx, wsOf(req.query)), ctx);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/probe/:target", async (req, reply) => {
    try {
      const { target } = req.params as { target: string };
      // an agent session identity on the human API refuses — probes are human-only
      const session = req.headers["x-te-session"] ? ({ id: String(req.headers["x-te-session"]) } as Session) : undefined;
      return await opsProbe(opsWsr(ctx, wsOf(req.query)), ctx, target, session);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/reach", async (req, reply) => {
    try {
      return opsReach(opsWsr(ctx, wsOf(req.query)));
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/targets/:id/probes", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const wsr = opsWsr(ctx, wsOf(req.query));
      if (!wsr.ws.config.targets[id]) throw new NotFoundError(`target '${id}' not in workspace.yaml targets:`);
      const observed = probeHistoryObserved(matrixStore(wsr, ctx).store, id);
      const history = observed.length ? observed : probeHistory(id, ctx.home);
      return { history, stats: probeStats(history) };
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/probe/:target/result", async (req, reply) => {
    try {
      const { target } = req.params as { target: string };
      return opsProbeResult(opsWsr(ctx, wsOf(req.query)), ctx, target, req.body);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/apps", async (req, reply) => {
    try {
      return opsApps(opsWsr(ctx, wsOf(req.query)), ctx);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/apps/:id/matrix", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      return await appMatrix(opsWsr(ctx, wsOf(req.query)), ctx, id);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/apps/:id/diff", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const q = req.query as { ws?: string; a?: string; b?: string };
      if (!q.a || !q.b) throw new ValidationError("diff needs query args a and b");
      return await appDiff(opsWsr(ctx, q.ws), ctx, id, q.a, q.b);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/machines", async (req, reply) => {
    try {
      return opsMachines(opsWsr(ctx, wsOf(req.query)));
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/machines/:id", async (req, reply) => {
    try {
      return opsMachine(opsWsr(ctx, wsOf(req.query)), ctx, (req.params as { id: string }).id);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/machines/:id/rename", async (req, reply) => {
    try {
      // human-only — an agent session cannot rename a machine record
      const session = req.headers["x-te-session"] ? ({ id: String(req.headers["x-te-session"]) } as Session) : undefined;
      if (session) throw new ForbiddenError("machine rename is human-only");
      const wsr = opsWsr(ctx, wsOf(req.query));
      const to = String(((req.body ?? {}) as { to?: unknown }).to ?? "");
      const rep = renameMachine(wsr.ws.root, wsr.ws.plansDir, ctx.home, (req.params as { id: string }).id, to);
      // workspace.yaml just changed — reload so cached targets resolve under the new id
      wsr.ws = resolveWorkspace(wsr.ws.root, { home: ctx.home });
      return rep;
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/units", async (req, reply) => {
    try {
      return opsUnits(opsWsr(ctx, wsOf(req.query)));
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/units/:id", async (req, reply) => {
    try {
      return opsUnit(opsWsr(ctx, wsOf(req.query)), (req.params as { id: string }).id);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/envs", async (req, reply) => {
    try {
      return opsEnvs(opsWsr(ctx, wsOf(req.query)));
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.get("/api/ops/envs/:id", async (req, reply) => {
    try {
      return opsEnv(opsWsr(ctx, wsOf(req.query)), ctx, (req.params as { id: string }).id);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  for (const kind of [MACHINE_TYPE, PLAYBOOK_TYPE] as const) {
    const base = kind === MACHINE_TYPE ? "/api/ops/machines/:id/notes" : "/api/ops/playbooks/:id/notes";
    app.get(base, async (req, reply) => {
      try {
        return readNotes(opsWsr(ctx, wsOf(req.query)).ws.root, kind, (req.params as { id: string }).id);
      } catch (e) {
        return sendOpsErr(reply, e);
      }
    });
    app.post(base, async (req, reply) => {
      try {
        // an agent session identity on the human API refuses — notes are the human's
        const session = req.headers["x-te-session"] ? ({ id: String(req.headers["x-te-session"]) } as Session) : undefined;
        const text = String(((req.body ?? {}) as { text?: unknown }).text ?? "");
        return await opsAddNote(opsWsr(ctx, wsOf(req.query)), ctx, kind, (req.params as { id: string }).id, text, session);
      } catch (e) {
        return sendOpsErr(reply, e);
      }
    });
  }
  app.post("/api/ops/envs/:id/probe", async (req, reply) => {
    try {
      // an agent session identity on the human API refuses — probes are human-only
      const session = req.headers["x-te-session"] ? ({ id: String(req.headers["x-te-session"]) } as Session) : undefined;
      const to = ((req.body ?? {}) as { to?: unknown }).to;
      return await opsReachProbes(opsWsr(ctx, wsOf(req.query)), ctx, (req.params as { id: string }).id, session, typeof to === "string" && to ? to : undefined);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/start", async (req, reply) => {
    try {
      const q = req.query as Record<string, string>;
      const b = (req.body ?? {}) as { playbook?: string; target?: string; params?: Record<string, string> };
      if (!b.playbook) throw new ValidationError("start needs {playbook}");
      return await opsStart(opsWsr(ctx, q.ws), ctx, { playbook: b.playbook, target: b.target, params: b.params });
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/step-start/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const b = (req.body ?? {}) as { step?: string };
      if (!b.step) throw new ValidationError("step start needs {step}");
      const session = req.headers["x-te-session"]
        ? ctx.sessions.get(String(req.headers["x-te-session"]))
        : undefined;
      return await opsStartStep(opsWsr(ctx, wsOf(req.query)), ctx, id, { step: b.step }, session);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/step/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      // GL-0339: an agent's `te ops exec` carries its session — it becomes the
      // step actor; an unknown or absent id stays "human"
      const session = req.headers["x-te-session"]
        ? ctx.sessions.get(String(req.headers["x-te-session"]))
        : undefined;
      return await opsStep(opsWsr(ctx, wsOf(req.query)), ctx, id, (req.body ?? {}) as OpsStepArgs, session);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/skip/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const b = (req.body ?? {}) as { step?: string; reason?: string };
      if (!b.step) throw new ValidationError("skip needs {step}");
      const session = req.headers["x-te-session"]
        ? ctx.sessions.get(String(req.headers["x-te-session"]))
        : undefined;
      return await opsSkip(opsWsr(ctx, wsOf(req.query)), ctx, id, { step: b.step, reason: b.reason }, session);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/approve/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      const b = (req.body ?? {}) as { step?: string };
      if (!b.step) throw new ValidationError("approve needs {step}");
      return await opsApprove(opsWsr(ctx, wsOf(req.query)), ctx, id, { step: b.step });
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/abort/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      return await opsAbort(opsWsr(ctx, wsOf(req.query)), ctx, id);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/rollback/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      return await opsRollback(opsWsr(ctx, wsOf(req.query)), ctx, id);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
  app.post("/api/ops/resume/:id", async (req, reply) => {
    try {
      const { id } = req.params as { id: string };
      return await opsResume(opsWsr(ctx, wsOf(req.query)), ctx, id);
    } catch (e) {
      return sendOpsErr(reply, e);
    }
  });
}

function sendOpsErr(reply: FastifyReply, e: unknown) {
  const err = e as { code?: string; message: string };
  if (typeof err.code === "string" && err.code) {
    const status =
      err.code === "NOT_FOUND" ? 404
      : err.code === "FORBIDDEN" ? 403
      : err.code === "CONFLICT" || err.code === "CLAIM_REFUSED" || err.code.startsWith("OPS_") ? 409
      : 400;
    return reply.code(status).send({ error: err.code, message: err.message });
  }
  return reply.code(500).send({ error: "INTERNAL", message: (e as Error).message });
}
