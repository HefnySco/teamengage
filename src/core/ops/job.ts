import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import { TeError, ValidationError } from "../model/errors.js";
import { EventLog } from "../events/log.js";
import { LIVE_LOCK_JOB, locksDirOf, readLockFiles, removeLockFile, writeLockFile } from "./lock.js";
import { kebab } from "./machine.js";
import { hookSteps } from "./apps.js";
import { PlaybookStep, type Playbook } from "./playbook.js";
import { appendTrans, transFile } from "./trans.js";
import { loadWorkspaceConfig } from "../config/config.js";
import { parseDuration } from "../model/workspace.js";
import { loadPack } from "../pack/index.js";
import { SYSTEM_CLOCK, type Clock } from "../clock/clock.js";
import { YamlWorkNodeStore } from "../files/worknodes.js";
import { WorkNodeEffects, type WorkNode } from "../state/work.js";

/**
 * Jobs (DESIGN §14.3, §14.4): one execution of a playbook against a
 * target, recorded step by step under
 * `.teamengage/ops/jobs/<machine>/<job-id>.yaml`. Each machine writes
 * only its own folder, so plans-git convergence never conflicts. Every
 * change also goes to the event log so the UI updates live.
 */

/** Ops refusals carry their own codes — OPS_ORDER and friends are part of the agent protocol. */
export type OpsErrorCode =
  | "OPS_ORDER"
  | "OPS_PLAYBOOK_CHANGED"
  | "OPS_NOT_OPTIONAL"
  | "OPS_TARGET_BUSY"
  | "OPS_STATE";

export class OpsError extends TeError {
  constructor(code: OpsErrorCode, message: string, details?: Record<string, unknown>) {
    super("VALIDATION", message, details);
    (this as { code: string }).code = code;
  }
}

const kernelWord = <T extends string>(o: Record<T, 0>): T => Object.keys(o)[0] as T;
const DRAFT = kernelWord({ draft: 0 });
const RUNNING = kernelWord({ running: 0 });
const WAITING = kernelWord({ waiting: 0 });
const FAILED = kernelWord({ failed: 0 });
const STOPPED = kernelWord({ stopped: 0 });
const SUCCEEDED = kernelWord({ succeeded: 0 });
const ABORTED = kernelWord({ aborted: 0 });
const PENDING = kernelWord({ pending: 0 });
const PASSED = kernelWord({ passed: 0 });
const SKIPPED = kernelWord({ skipped: 0 });
const JOB_TYPE = kernelWord({ job: 0 });
const STEP_TYPE = kernelWord({ step: 0 });
const HAS_STEPS_REL = kernelWord({ has_steps: 0 });
const INSTANCE_OF_REL = kernelWord({ instance_of: 0 });

export const JobState = z.enum([RUNNING, WAITING, FAILED, STOPPED, SUCCEEDED, ABORTED]);
export type JobState = z.infer<typeof JobState>;

export const JobStepState = z.enum([PENDING, RUNNING, PASSED, FAILED, SKIPPED]);
export type JobStepState = z.infer<typeof JobStepState>;

export const JobStepRecord = z.object({
  id: z.string(),
  status: JobStepState.default(PENDING),
  exit_code: z.number().int().optional(),
  /** last 100 lines, secrets masked by the caller */
  output_tail: z.string().optional(),
  output_sha256: z.string().optional(),
  /** agent steps write their evidence here */
  evidence: z.string().optional(),
  /** why an optional step was skipped */
  reason: z.string().optional(),
  session: z.string().optional(),
  started: z.string().optional(),
  ended: z.string().optional(),
  /** the deadline written when the step started — timed_out derives from it */
  timeout_at: z.string().optional(),
});
export type JobStepRecord = z.infer<typeof JobStepRecord>;

/** The HEAD commit + dirty flag of one playbook repo, recorded at job start (GL-0340). */
export const JobRepoState = z.object({
  path: z.string(),
  commit: z.string().optional(),
  dirty: z.boolean().optional(),
  /** set when the path is missing or not a git repo */
  error: z.string().optional(),
});
export type JobRepoState = z.infer<typeof JobRepoState>;

export const Job = z.object({
  /** <machine>-<NNNN> — also the file name */
  id: z.string(),
  machine: z.string(),
  /** playbook name — the file basename under <root>/ops/ */
  playbook: z.string(),
  /** sha256 of the playbook file, pinned at start */
  playbook_sha256: z.string(),
  target: z.string().optional(),
  kind: z.enum(["run", "rollback"]).default("run"),
  status: JobState.default(RUNNING),
  params: z.record(z.string(), z.string()).default({}),
  started: z.object({ ts: z.string(), by: z.string() }),
  /** index into steps — only the step at the cursor may start or take a result */
  cursor: z.number().int().default(0),
  /** on success: last non-empty output line of the version_from step */
  version: z.string().optional(),
  /** the playbook repos' HEAD/dirty at job start (GL-0340) */
  repos: z.array(JobRepoState).optional(),
  /** rollback jobs: the job they roll back; source jobs: the rollback job id */
  rollback_of: z.string().optional(),
  rollback_job: z.string().optional(),
  /** frozen spec list replacing playbook.steps — rollback jobs: reversed rollback commands; hooked playbooks: hook steps + own steps (TE-0332) */
  step_specs: z.array(PlaybookStep).optional(),
  steps: z.array(JobStepRecord),
});
export type Job = z.infer<typeof Job>;

export interface StepResult {
  exit_code?: number;
  /** full step output — the tail and the sha256 are stored */
  output?: string;
  evidence?: string;
  session?: string;
  /** explicit pass/fail — cmd/check derive it from exit_code when absent */
  ok?: boolean;
  /** the runner-measured start and deadline — present when the runner started the step */
  started?: string;
  timeout_at?: string;
}

export interface JobStoreOpts {
  /** daemon passes its own log so seq stays single-writer; default opens one on <teDir>/events */
  events?: EventLog;
  /** notify the watcher about daemon writes (see PlansStore.onFileWrite) */
  onFileWrite?: (absPath: string, content: string | null) => void;
  /** Clock for deadlines and mutation stamps — tests inject FakeClock */
  clock?: Clock;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const OUTPUT_TAIL_LINES = 100;

const OPS_PACK = loadPack(undefined, "ops");


function outputTail(output: string): string {
  const lines = output.split("\n");
  return lines.length <= OUTPUT_TAIL_LINES ? output : lines.slice(-OUTPUT_TAIL_LINES).join("\n");
}

/** last non-empty line of a step's stored tail — the deployed version */
/**
 * The spec list a job actually runs: rollback jobs carry their own frozen
 * `step_specs` (reversed rollback commands); a hooked playbook's job
 * carries the expanded list (prebuild + own + postbuild, TE-0332);
 * normal jobs run the playbook. `version_from` only makes sense against
 * the source playbook — it is dropped for rollback jobs so a rollback
 * never sets a deployed version.
 */
export function jobPlaybook(job: Job, playbook: Playbook): Playbook {
  if (!job.step_specs) return playbook;
  return { ...playbook, steps: job.step_specs, version_from: job.kind === "rollback" ? undefined : playbook.version_from };
}

export function versionFromTail(tail: string | undefined): string | undefined {
  if (!tail) return undefined;
  for (const line of tail.split("\n").reverse()) {
    if (line.trim() !== "") return line;
  }
  return undefined;
}

function edgeTarget(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object" && typeof (value as { to?: unknown }).to === "string") {
    return (value as { to: string }).to;
  }
  return undefined;
}

function edgePin(value: unknown, field: string): string | undefined {
  if (value !== null && typeof value === "object" && typeof (value as Record<string, unknown>)[field] === "string") {
    return (value as Record<string, unknown>)[field] as string;
  }
  return undefined;
}

/** the cursor is derived — the first step node still pending or running */
function cursorOfSteps(steps: JobStepRecord[]): number {
  const index = steps.findIndex((s) => s.status === PENDING || s.status === RUNNING);
  return index === -1 ? steps.length : index;
}

function stepNodeId(jobId: string, stepId: string): string {
  return `${jobId}-${stepId}`;
}

const STEP_SPEC_FIELDS = [
  "title",
  "kind",
  "run",
  "cwd",
  "expect_exit",
  "timeout",
  "on_fail",
  "optional",
  "rollback",
  "instruction",
] as const;

function stepSpecFields(spec: PlaybookStep | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!spec) return out;
  for (const key of STEP_SPEC_FIELDS) {
    if (spec[key] !== undefined) out[key] = spec[key];
  }
  return out;
}

/**
 * One writer per machine. Job files live at
 * `<teDir>/ops/jobs/<machine>/<job-id>.yaml`; playbooks are re-hashed at
 * `<root>/ops/<playbook>.playbook.yaml` on every step change.
 */
export class JobStore {
  private events: EventLog;

  constructor(
    /** workspace root — playbook files are read under <root>/ops/ */
    private root: string,
    /** the .teamengage dir — jobs and events live under it */
    private teDir: string,
    private machine: string,
    opts: JobStoreOpts = {},
  ) {
    this.events = opts.events ?? new EventLog(join(teDir, "events"), machine);
    this.onFileWrite = opts.onFileWrite;
    this.clock = opts.clock ?? SYSTEM_CLOCK;
    this.workNodes = new YamlWorkNodeStore(root, OPS_PACK);
    this.workEffects = new WorkNodeEffects(OPS_PACK, this.workNodes, this.clock);
  }

  private readonly clock: Clock;
  private readonly workNodes: YamlWorkNodeStore;
  private readonly workEffects: WorkNodeEffects;

  private onFileWrite?: (absPath: string, content: string | null) => void;

  private dir(): string {
    return join(this.teDir, "ops", "jobs", this.machine);
  }

  private locksDir(): string {
    return locksDirOf(this.teDir);
  }

  private path(id: string, machine = this.machine): string {
    return join(this.teDir, "ops", "jobs", machine, `${id}.yaml`);
  }

  private playbookSha(playbook: string): string {
    const file = join(this.root, "ops", `${playbook}.playbook.yaml`);
    return sha256Text(existsSync(file) ? readFileSync(file, "utf8") : "");
  }

  private stepPath(jobId: string, stepId: string, machine = this.machine): string {
    return join(this.teDir, "ops", "jobs", machine, jobId, `${stepId}.step.yaml`);
  }

  /** Persist one mutable node through the generic work-node effects executor. */
  private writeWorkNode(type: string, data: Record<string, unknown>): void {
    const id = String(data.id);
    const status = String(data.status);
    const fields = { ...data };
    delete fields.id;
    delete fields.type;
    delete fields.status;
    const existing = this.workNodes.read(id);
    if (existing === undefined) {
      this.workEffects.createNode({ type, id, status, fields });
      return;
    }
    const base: WorkNode = { ...existing, type, status };
    this.workEffects.writeFields(base, fields);
  }

  /** Write the job node and its ordered step child nodes. The compatibility Job
   *  still carries embedded steps; the stored graph never does. */
  private save(job: Job, playbook?: Playbook): void {
    mkdirSync(this.dir(), { recursive: true });
    const refs = job.steps.map((step) => stepNodeId(job.id, step.id));
    const {
      cursor: _cursor,
      playbook_sha256: pin,
      steps: _steps,
      playbook: playbookName,
      ...rest
    } = job;
    const node: Record<string, unknown> = {
      ...rest,
      playbook: { to: playbookName, sha256: pin },
      steps: refs,
    };
    const effective = playbook === undefined ? undefined : jobPlaybook(job, playbook);
    const children = job.steps.map((step, index) => {
      const stepPath = this.stepPath(job.id, step.id);
      let prior: Record<string, unknown> = {};
      try {
        prior = YAML.parse(readFileSync(stepPath, "utf8")) as Record<string, unknown>;
      } catch {
        /* a new child node has no prior file */
      }
      const spec = effective?.steps[index];
      const child: Record<string, unknown> = {
        ...prior,
        ...stepSpecFields(spec),
        id: stepNodeId(job.id, step.id),
        job: job.id,
        machine: job.machine,
        step: step.id,
        status: step.status,
      };
      for (const key of [
        "exit_code",
        "output_tail",
        "output_sha256",
        "evidence",
        "reason",
        "session",
        "started",
        "ended",
        "timeout_at",
      ] as const) {
        if (step[key] !== undefined) child[key] = step[key];
        else delete child[key];
      }
      return child;
    });

    const existed = this.workNodes.read(job.id) !== undefined;
    if (!existed) {
      // creation goes through the generic ordered-child and relation-edge
      // effects; updates below write fields on the same nodes
      const { steps: _refs, playbook: _edge, id: _nodeId, status: _nodeStatus, ...base } = node;
      const entering = job.status === RUNNING || job.status === WAITING;
      let parent = this.workEffects.createNode({
        type: JOB_TYPE,
        id: job.id,
        status: entering ? DRAFT : job.status,
        fields: base,
      });
      this.workEffects.createOrderedChildren(
        parent,
        HAS_STEPS_REL,
        STEP_TYPE,
        children.map((child) => {
          const { id: childId, status: childStatus, ...fields } = child;
          return { id: String(childId), status: String(childStatus), fields };
        }),
      );
      parent = { ...parent, steps: refs };
      try {
        parent = this.workEffects.writeRelationEdge({
          node: parent,
          relation: INSTANCE_OF_REL,
          to: playbookName,
          instance: { sha256: pin },
        });
      } catch {
        parent = this.workEffects.writeFields(parent, { playbook: { to: playbookName, sha256: pin } });
      }
      if (entering) {
        this.workEffects.fire({
          node: parent,
          action: "start",
          target: job.status,
          actor: { kind: job.started.by === "human" ? "human" : "agent", session: job.started.by, machine: job.machine },
        });
      }
    } else {
      this.writeWorkNode(JOB_TYPE, { ...node, type: JOB_TYPE });
      for (const child of children) this.writeWorkNode(STEP_TYPE, { ...child, type: STEP_TYPE });
    }

    const p = this.path(job.id);
    this.onFileWrite?.(p, YAML.stringify(node));
    job.steps.forEach((step, index) => {
      this.onFileWrite?.(this.stepPath(job.id, step.id), YAML.stringify(children[index]));
    });
  }

  load(id: string): Job | undefined {
    return this.loadFrom(this.machine, id);
  }

  private stepRecordFromNode(raw: Record<string, unknown>, fallbackId: string): JobStepRecord | undefined {
    const stepId = typeof raw.step === "string" ? raw.step : fallbackId;
    const parsed = JobStepRecord.safeParse({ ...raw, id: stepId });
    return parsed.success ? parsed.data : undefined;
  }

  /** Load both layouts: a legacy job with embedded step records, and a work-node
   *  job whose ordered refs point at child step files. Old files are never rewritten. */
  private parseJobNode(raw: unknown, machine: string, id: string): Job | undefined {
    if (raw === null || typeof raw !== "object") return undefined;
    const data = { ...(raw as Record<string, unknown>) };
    const playbookEdge = data.playbook;
    const playbook = edgeTarget(playbookEdge);
    if (playbook !== undefined) {
      data.playbook = playbook;
      data.playbook_sha256 ??= edgePin(playbookEdge, "sha256");
    }
    const target = edgeTarget(data.target);
    if (target !== undefined) data.target = target;
    const rawSteps = Array.isArray(data.steps) ? data.steps : [];
    const embedded = rawSteps.some((s) => s !== null && typeof s === "object");
    let steps: unknown[] = rawSteps;
    if (!embedded) {
      steps = [];
      for (const ref of rawSteps) {
        if (typeof ref !== "string") return undefined;
        const simple = ref.startsWith(`${id}-`) ? ref.slice(id.length + 1) : ref;
        const stepPath = this.stepPath(id, simple, machine);
        if (!existsSync(stepPath)) return undefined;
        const child = YAML.parse(readFileSync(stepPath, "utf8")) as Record<string, unknown>;
        const record = this.stepRecordFromNode(child, simple);
        if (!record) return undefined;
        steps.push(record);
      }
    }
    const stepRecords: JobStepRecord[] = [];
    for (const entry of steps) {
      const parsed = JobStepRecord.safeParse(entry);
      if (!parsed.success) return undefined;
      stepRecords.push(parsed.data);
    }
    data.steps = stepRecords;
    data.cursor = cursorOfSteps(stepRecords);
    const parsed = Job.safeParse(data);
    return parsed.success ? parsed.data : undefined;
  }

  private loadFrom(machine: string, id: string): Job | undefined {
    const p = this.path(id, machine);
    if (!existsSync(p)) return undefined;
    try {
      return this.parseJobNode(YAML.parse(readFileSync(p, "utf8")), machine, id);
    } catch {
      return undefined;
    }
  }

  private jobStatus(machine: string, id: string): JobState | undefined {
    return this.loadFrom(machine, id)?.status;
  }

  /** a job record from another machine is read-only here — its own machine changes it */
  private checkOwn(job: Job): void {
    if (job.machine !== this.machine) {
      throw new OpsError(
        "OPS_STATE",
        `job ${job.id} belongs to ${job.machine} — only that machine may change it`,
      );
    }
  }

  /**
   * Machine activity log: a job that reaches a terminal state appends one
   * line to the target machine's `machines/<id>.machine.trans.md` — the
   * file is the readable ledger; the job record keeps the step detail.
   * Best-effort: a logging failure never changes a job.
   */
  private logJobTrans(job: Job): void {
    try {
      if (!job.target) return;
      const machine = loadWorkspaceConfig(this.teDir).targets[job.target]?.machine;
      if (!machine) return;
      appendTrans(this.root, kebab(machine), {
        kind: JOB_TYPE,
        actor: job.machine,
        job: job.id,
        text:
          `${job.playbook}${job.kind === "rollback" ? " (rollback)" : ""} on ${job.target} — ${job.status}` +
          (job.version ? ` · version ${job.version}` : ""),
      });
      const p = join(this.root, transFile(kebab(machine)));
      this.onFileWrite?.(p, readFileSync(p, "utf8"));
    } catch {
      // logging must never break a job mutation
    }
  }

  /**
   * Remove dead lock records this machine owns on a target — a per-job
   * path means a new take no longer reuses an old record's file, so dead
   * records (holder job finished or missing) are swept here. A record
   * another machine owns, or one whose holder job is still live — a
   * gated loser counts — is never touched (SC-08).
   */
  private sweepDeadLocks(target: string): void {
    for (const e of readLockFiles(this.locksDir(), target)) {
      if (e.lock.machine !== this.machine) continue;
      if (LIVE_LOCK_JOB.has(this.jobStatus(e.lock.machine, e.lock.job) ?? "")) continue;
      unlinkSync(e.path);
      this.onFileWrite?.(e.path, null);
    }
  }

  /** terminal states release the target lock; failed keeps it (resume or abort later) */
  private releaseLock(job: Job): void {
    if (!job.target) return;
    const p = removeLockFile(this.locksDir(), job.target, job.id);
    if (p) this.onFileWrite?.(p, null);
  }

  list(): Job[] {
    return this.listDir(this.dir());
  }

  /** jobs of every machine — for the Ops screen; writes stay per-machine */
  listAll(): Job[] {
    const jobsRoot = join(this.teDir, "ops", "jobs");
    if (!existsSync(jobsRoot)) return [];
    const out: Job[] = [];
    for (const machine of readdirSync(jobsRoot)) {
      out.push(...this.listDir(join(jobsRoot, machine)));
    }
    return out;
  }

  private listDir(dir: string): Job[] {
    if (!existsSync(dir)) return [];
    const out: Job[] = [];
    const machine = dir.split(/[\\/]/).pop() ?? this.machine;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".yaml")).sort()) {
      try {
        const id = f.replace(/\.yaml$/, "");
        const job = this.parseJobNode(YAML.parse(readFileSync(join(dir, f), "utf8")), machine, id);
        if (job) out.push(job);
      } catch {
        /* malformed job files never break a listing */
      }
    }
    return out;
  }

  private nextId(): string {
    const dir = this.dir();
    let max = 0;
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        const m = /-(\d+)\.yaml$/.exec(f);
        if (m) max = Math.max(max, parseInt(m[1], 10));
      }
    }
    return `${this.machine}-${String(max + 1).padStart(4, "0")}`;
  }

  /**
   * SC-10: a lock this job lost to an earlier take (marked `conflicted`
   * by the post-pull reconcile) gates every next step — the human decides:
   * abort this job, or release the winning lock and run the step again.
   * When no live rival record remains, the mark clears itself: the record
   * is this machine's own (SC-08), so the job holds the target again.
   */
  private checkLockLost(job: Job): void {
    if (!job.target) return;
    const entries = readLockFiles(this.locksDir(), job.target);
    const mine = entries.find((e) => e.lock.job === job.id);
    if (!mine?.lock.conflicted) return;
    const rival = entries.find(
      (e) =>
        e.lock.job !== job.id &&
        !e.lock.conflicted &&
        LIVE_LOCK_JOB.has(this.jobStatus(e.lock.machine, e.lock.job) ?? ""),
    )?.lock;
    if (rival) {
      throw new OpsError(
        "OPS_STATE",
        `job ${job.id} lost the lock on ${job.target} to ${rival.job} on ${rival.machine} — the human decides: abort it, or release the winning lock and run the step again`,
      );
    }
    const { conflicted: _conflicted, ...unmarked } = mine.lock;
    const p = writeLockFile(this.locksDir(), unmarked);
    if (mine.path !== p) {
      unlinkSync(mine.path);
      this.onFileWrite?.(mine.path, null);
    }
    this.onFileWrite?.(p, YAML.stringify(unmarked));
  }

  /** guards shared by every step mutation: live job, unchanged playbook, cursor step */
  private guard(job: Job, step_id: string): { step: JobStepRecord; index: number } {
    this.checkOwn(job);
    if (job.status !== RUNNING && job.status !== WAITING) {
      throw new OpsError("OPS_STATE", `job ${job.id} is ${job.status} — no step may change`);
    }
    this.checkLockLost(job);
    if (this.playbookSha(job.playbook) !== job.playbook_sha256) {
      throw new OpsError(
        "OPS_PLAYBOOK_CHANGED",
        `playbook ${job.playbook} changed since job ${job.id} started — abort and start a new job`,
      );
    }
    const index = job.cursor;
    const step = job.steps[index];
    if (!step || step.id !== step_id) {
      throw new OpsError(
        "OPS_ORDER",
        `job ${job.id} cursor is at step '${step?.id}' — a result for '${step_id}' is out of order`,
      );
    }
    return { step, index };
  }

  private nowIso(): string {
    return this.clock.iso();
  }

  private deadlineIso(timeout: string | undefined, startMs = this.clock.now()): string | undefined {
    if (!timeout) return undefined;
    return new Date(startMs + parseDuration(timeout)).toISOString();
  }

  private mutationActor(job: Job, by: string) {
    return { kind: by === "human" ? "human" : "agent", session: by, machine: job.machine };
  }

  /** Fire the pack transition on a stored node when the node exists. Legacy
   *  embedded-step jobs have no child files yet; save converts them below. */
  private fireStored(id: string, action: string, actor: { kind: string; session: string; machine: string }, target?: string): void {
    const node = this.workNodes.read(id);
    if (node === undefined) return;
    this.workEffects.fire({ node, action, actor, ...(target === undefined ? {} : { target }) });
  }

  private async emit(action: string, by: string, job: Job, data: Record<string, unknown> = {}): Promise<void> {
    await this.events.append({
      ts: this.nowIso(),
      actor: by,
      action,
      data: { job: job.id, playbook: job.playbook, status: job.status, ...data },
    });
  }

  /** After the cursor moves: a waiting step kind parks the job, past the end completes it. */
  private settle(job: Job, playbook: Playbook): void {
    // pre-skipped steps (a rollback's steps without rollback commands) sit in
    // the record for the audit trail but never take the cursor
    while (
      job.cursor < job.steps.length &&
      job.steps[job.cursor].status !== PENDING &&
      job.steps[job.cursor].status !== RUNNING
    ) {
      job.cursor += 1;
    }
    if (job.cursor >= job.steps.length) {
      job.status = SUCCEEDED;
      if (job.kind !== "rollback" && playbook.version_from) {
        const vs = job.steps.find((s) => s.id === playbook.version_from);
        job.version = versionFromTail(vs?.output_tail);
      }
      this.logJobTrans(job);
      return;
    }
    const kind = jobPlaybook(job, playbook).steps[job.cursor]?.kind;
    job.status = kind === "agent" || kind === "gate" ? WAITING : RUNNING;
  }

  /**
   * Start a job. Stores the playbook sha256 and the resolved params
   * (defaults applied, required params must be given or defaulted).
   */
  async start(
    playbook: Playbook,
    args: {
      params?: Record<string, string>;
      target?: string;
      by: string;
      session?: string;
      /** set when the plans remote could not be fetched — the lock is marked unsynced */
      unsynced?: boolean;
      /** the playbook repos' HEAD+dirty, resolved by the caller (GL-0340) */
      repos?: JobRepoState[];
    },
  ): Promise<Job> {
    const params: Record<string, string> = {};
    for (const p of playbook.params) {
      const v = args.params?.[p.name] ?? p.default;
      if (v === undefined) {
        if (p.required) throw new ValidationError(`playbook ${playbook.name}: param '${p.name}' is required`);
        continue;
      }
      params[p.name] = v;
    }
    // hook expansion (TE-0332): each tool-App hook becomes an ordinary
    // cmd step — prebuild before, postbuild after the playbook's own —
    // and the frozen spec list pins the App's run spec like the sha256
    const specs = hookSteps(this.root, playbook);
    const run = specs ?? playbook.steps;
    const job: Job = Job.parse({
      id: this.nextId(),
      machine: this.machine,
      playbook: playbook.name,
      playbook_sha256: this.playbookSha(playbook.name),
      target: args.target ?? playbook.target,
      status: RUNNING,
      params,
      started: { ts: this.nowIso(), by: args.by },
      cursor: 0,
      steps: run.map((s) => ({ id: s.id, status: PENDING })),
      ...(specs ? { step_specs: specs } : {}),
      ...(args.repos?.length ? { repos: args.repos } : {}),
    });
    this.settle(job, playbook);
    // one live job per target: a live lock — running, waiting or failed
    // — refuses the start; a stale lock (finished or missing job) is
    // simply overwritten. Every lock record for the target decides
    // (SC-10); a conflicted one is dead and cannot refuse.
    if (job.target) {
      for (const { lock: existing } of readLockFiles(this.locksDir(), job.target)) {
        if (existing.conflicted) continue;
        const st = this.jobStatus(existing.machine, existing.job);
        if (LIVE_LOCK_JOB.has(st ?? "")) {
          throw new OpsError(
            "OPS_TARGET_BUSY",
            `target busy: job ${existing.job} on ${existing.machine}`,
            { job: existing.job, machine: existing.machine },
          );
        }
      }
      this.sweepDeadLocks(job.target);
    }
    this.save(job, playbook);
    if (job.target) {
      const lock = {
        target: job.target,
        job: job.id,
        machine: this.machine,
        session: args.session,
        ts: this.nowIso(),
        unsynced: args.unsynced || undefined,
      };
      const p = writeLockFile(this.locksDir(), lock);
      this.onFileWrite?.(p, YAML.stringify(lock));
    }
    await this.emit("ops.job.start", args.by, job, { target: job.target, params: job.params });
    return job;
  }

  /** Mark the cursor step running — agent/gate steps park the job as waiting. */
  async startStep(job: Job, playbook: Playbook, step_id: string, by: string): Promise<Job> {
    const { step, index } = this.guard(job, step_id);
    if (step.status !== PENDING) {
      throw new OpsError("OPS_STATE", `step '${step_id}' of job ${job.id} is ${step.status} — it cannot start`);
    }
    const actor = this.mutationActor(job, by);
    this.fireStored(stepNodeId(job.id, step.id), "run", actor);
    step.status = RUNNING;
    step.started = this.nowIso();
    const startSpec = jobPlaybook(job, playbook).steps[index];
    step.timeout_at = startSpec?.kind === "cmd" || startSpec?.kind === "check" ? this.deadlineIso(startSpec.timeout) : undefined;
    const kind = startSpec?.kind;
    job.status = kind === "agent" || kind === "gate" ? WAITING : RUNNING;
    this.fireStored(job.id, "start_step", actor, job.status);
    this.save(job, playbook);
    await this.emit("ops.step.start", by, job, { step: step_id });
    return job;
  }

  /**
   * Fail every own live cursor step whose Clock deadline has passed. The
   * step move goes through the pack's daemon-only automatic transition;
   * the job move through its declared daemon transition. The failed job
   * keeps its target lease exactly like any other failed job, so a late
   * runner post is out of order and refused by the ordinary state guard.
   */
  async sweepTimeouts(): Promise<Job[]> {
    const timed: Job[] = [];
    for (const current of this.list()) {
      if (current.status !== RUNNING && current.status !== WAITING) continue;
      const job = Job.parse(JSON.parse(JSON.stringify(current)));
      const step = job.steps[job.cursor];
      if (!step || step.status !== RUNNING || step.timeout_at === undefined) continue;
      if (Date.parse(step.timeout_at) > this.clock.now()) continue;
      const actor = { kind: "daemon", session: "daemon", machine: job.machine };
      this.fireStored(stepNodeId(job.id, step.id), "timeout", actor);
      step.status = FAILED;
      step.ended = this.nowIso();
      job.status = FAILED;
      this.fireStored(job.id, "timeout", actor, FAILED);
      this.logJobTrans(job);
      this.save(job);
      await this.emit("ops.step.timeout", "daemon", job, { step: step.id, timeout_at: step.timeout_at });
      timed.push(job);
    }
    return timed;
  }

  /** Post a result for the cursor step — exit code, output, evidence. */
  async stepResult(job: Job, playbook: Playbook, step_id: string, result: StepResult, by: string): Promise<Job> {
    const { step, index } = this.guard(job, step_id);
    if (step.status !== PENDING && step.status !== RUNNING) {
      throw new OpsError("OPS_STATE", `step '${step_id}' of job ${job.id} already ${step.status}`);
    }
    const now = this.nowIso();
    step.status = RUNNING;
    step.started ??= result.started ?? now;
    const timeoutSpec = jobPlaybook(job, playbook).steps[index];
    step.timeout_at ??= result.timeout_at ?? (timeoutSpec?.kind === "cmd" || timeoutSpec?.kind === "check"
      ? this.deadlineIso(timeoutSpec.timeout, Date.parse(step.started))
      : undefined);
    step.ended = now;
    if (result.exit_code !== undefined) step.exit_code = result.exit_code;
    if (result.output !== undefined) {
      step.output_tail = outputTail(result.output);
      step.output_sha256 = sha256Text(result.output);
    }
    if (result.evidence !== undefined) step.evidence = result.evidence;
    if (result.session !== undefined) step.session = result.session;

    const spec = jobPlaybook(job, playbook).steps[index];
    const ok = result.ok ?? (spec.kind === "cmd" || spec.kind === "check"
      ? result.exit_code !== undefined && result.exit_code === spec.expect_exit
      : true);

    if (ok) {
      step.status = PASSED;
      job.cursor += 1;
      this.settle(job, playbook);
    } else {
      step.status = FAILED;
      job.status = spec.on_fail === "stop" ? STOPPED : FAILED;
      this.logJobTrans(job);
    }
    const actor = this.mutationActor(job, by);
    this.fireStored(stepNodeId(job.id, step.id), "finish", actor, step.status);
    this.fireStored(job.id, "post_result", actor, job.status);
    if (job.status === SUCCEEDED || job.status === STOPPED) this.releaseLock(job);
    this.save(job, playbook);
    await this.emit("ops.step.result", by, job, { step: step_id, step_status: step.status, ok });
    return job;
  }

  /** Skip the cursor step — only an optional step, and only with a recorded reason. */
  async skipStep(job: Job, playbook: Playbook, step_id: string, reason: string | undefined, by: string): Promise<Job> {
    const { step, index } = this.guard(job, step_id);
    const spec = jobPlaybook(job, playbook).steps[index];
    if (!spec.optional) {
      throw new OpsError("OPS_NOT_OPTIONAL", `step '${step_id}' of playbook ${playbook.name} is not optional — it cannot be skipped`);
    }
    if (!reason?.trim()) throw new ValidationError(`skip of step '${step_id}' needs a reason`);
    if (step.status !== PENDING && step.status !== RUNNING) {
      throw new OpsError("OPS_STATE", `step '${step_id}' of job ${job.id} already ${step.status}`);
    }
    const now = this.nowIso();
    this.fireStored(stepNodeId(job.id, step.id), "skip", this.mutationActor(job, by));
    step.status = SKIPPED;
    step.reason = reason;
    step.started ??= now;
    step.ended = now;
    job.cursor += 1;
    this.settle(job, playbook);
    if (job.status === SUCCEEDED) this.releaseLock(job);
    this.save(job, playbook);
    await this.emit("ops.step.skip", by, job, { step: step_id, reason });
    return job;
  }

  /** Abort a live job — running, waiting or failed. */
  async abort(job: Job, by: string): Promise<Job> {
    this.checkOwn(job);
    if (job.status !== RUNNING && job.status !== WAITING && job.status !== FAILED) {
      throw new OpsError("OPS_STATE", `job ${job.id} is ${job.status} — it cannot abort`);
    }
    const from = job.status;
    this.fireStored(job.id, "abort", this.mutationActor(job, by), ABORTED);
    job.status = ABORTED;
    this.logJobTrans(job);
    this.releaseLock(job);
    this.save(job);
    await this.events.append({
      ts: this.nowIso(),
      actor: by,
      action: "ops.job.abort",
      from,
      to: ABORTED,
      data: { job: job.id, playbook: job.playbook },
    });
    return job;
  }

  /**
   * Resume a failed job — back to running at the same cursor (same
   * machine only: its file lives here). The failed cursor step goes
   * back to pending so it can take a new result.
   */
  async resume(job: Job, by: string): Promise<Job> {
    this.checkOwn(job);
    if (job.status !== FAILED) {
      throw new OpsError("OPS_STATE", `job ${job.id} is ${job.status} — only a failed job resumes`);
    }
    this.checkLockLost(job);
    const actor = this.mutationActor(job, by);
    this.fireStored(job.id, "resume", actor, RUNNING);
    job.status = RUNNING;
    const step = job.steps[job.cursor];
    if (step && step.status === FAILED) {
      this.fireStored(stepNodeId(job.id, step.id), "reset", actor, PENDING);
      job.steps[job.cursor] = { id: step.id, status: PENDING };
    }
    // the lock stays with the job — refresh who holds it now; a record at
    // the pre-SC-10 single-file path moves to this machine's own path
    if (job.target) {
      const mine = readLockFiles(this.locksDir(), job.target).find((e) => e.lock.job === job.id);
      if (mine && mine.lock.session !== by) {
        const next = { ...mine.lock, session: by };
        const p = writeLockFile(this.locksDir(), next);
        if (mine.path !== p) unlinkSync(mine.path);
        this.onFileWrite?.(p, YAML.stringify(next));
      }
    }
    this.save(job);
    await this.events.append({
      ts: this.nowIso(),
      actor: by,
      action: "ops.job.resume",
      from: FAILED,
      to: RUNNING,
      data: { job: job.id, playbook: job.playbook },
    });
    return job;
  }

  /**
   * Start a rollback job for a failed or finished job. The rollback job
   * kind is "rollback", links back to the source (rollback_of), and its
   * steps are the source's passed steps in reverse: each step with a
   * `rollback` command becomes a pending cmd step (spec frozen in
   * step_specs), each without is recorded as skipped. The same target
   * lock applies — a lock the source still holds moves to the rollback.
   */
  async startRollback(
    sourceJob: Job,
    sourcePlaybook: Playbook,
    args: { by: string; session?: string; unsynced?: boolean },
  ): Promise<Job> {
    this.checkOwn(sourceJob);
    if (
      sourceJob.status !== FAILED &&
      sourceJob.status !== STOPPED &&
      sourceJob.status !== SUCCEEDED &&
      sourceJob.status !== ABORTED
    ) {
      throw new OpsError(
        "OPS_STATE",
        `job ${sourceJob.id} is ${sourceJob.status} — only a failed, stopped, succeeded or aborted job rolls back`,
      );
    }
    if (sourceJob.rollback_job) {
      throw new OpsError("OPS_STATE", `job ${sourceJob.id} already has rollback job ${sourceJob.rollback_job}`);
    }
    const specById = new Map(sourcePlaybook.steps.map((s) => [s.id, s]));
    const passed = sourceJob.steps.filter((s) => s.status === PASSED).reverse();
    const step_specs = passed.map((s) => {
      const spec = specById.get(s.id);
      return PlaybookStep.parse({
        id: s.id,
        title: `rollback ${s.id}`,
        kind: "cmd",
        run: spec?.rollback ?? "true",
        timeout: spec?.timeout,
      });
    });
    const job: Job = Job.parse({
      id: this.nextId(),
      machine: this.machine,
      playbook: sourceJob.playbook,
      playbook_sha256: this.playbookSha(sourceJob.playbook),
      target: sourceJob.target,
      kind: "rollback",
      status: RUNNING,
      params: sourceJob.params,
      started: { ts: this.nowIso(), by: args.by },
      cursor: 0,
      rollback_of: sourceJob.id,
      step_specs,
      steps: passed.map((s) => {
        const spec = specById.get(s.id);
        return spec?.rollback
          ? { id: s.id, status: PENDING }
          : { id: s.id, status: SKIPPED, reason: "no rollback command" };
      }),
    });
    this.settle(job, sourcePlaybook);
    // the target lock: a live lock the source still holds moves to the
    // rollback job; a live lock of any other job refuses the start —
    // conflicted records are dead and decide nothing (SC-10)
    if (job.target) {
      for (const { lock: existing } of readLockFiles(this.locksDir(), job.target)) {
        if (existing.conflicted || existing.job === sourceJob.id) continue;
        const st = this.jobStatus(existing.machine, existing.job);
        if (LIVE_LOCK_JOB.has(st ?? "")) {
          throw new OpsError(
            "OPS_TARGET_BUSY",
            `target busy: job ${existing.job} on ${existing.machine}`,
            { job: existing.job, machine: existing.machine },
          );
        }
      }
      this.sweepDeadLocks(job.target);
    }
    this.save(job, sourcePlaybook);
    if (job.target) {
      const lock = {
        target: job.target,
        job: job.id,
        machine: this.machine,
        session: args.session,
        ts: this.nowIso(),
        unsynced: args.unsynced || undefined,
      };
      const p = writeLockFile(this.locksDir(), lock);
      this.onFileWrite?.(p, YAML.stringify(lock));
      // the source's record moves to the rollback job — a per-job path
      // does not overwrite it, so remove it here. A conflicted record
      // stays: it still gates the source job (SC-10).
      for (const e of readLockFiles(this.locksDir(), job.target)) {
        if (e.lock.job !== sourceJob.id || e.lock.conflicted) continue;
        unlinkSync(e.path);
        this.onFileWrite?.(e.path, null);
      }
    }
    // the source names its rollback
    sourceJob.rollback_job = job.id;
    this.save(sourceJob);
    await this.emit("ops.job.rollback", args.by, job, { of: sourceJob.id, target: job.target });
    return job;
  }
}
