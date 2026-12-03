import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { TargetConfig } from "../model/workspace.js";
import type { Job } from "./job.js";
import type { Playbook, PlaybookStep } from "./playbook.js";
import { edgeTarget, kebab, loadMachines, sameApp, type Machine } from "./machine.js";
import { maskSecretValues, runProcessCommand } from "../workflow/process.js";

/**
 * The ops runner — the only process that ever executes playbook commands.
 * `te ops exec` (CLI) and tests drive it; the daemon never runs steps
 * itself. Each cmd/check step runs under `bash -c` in the playbook cwd —
 * a step's own `cwd` (a hook step's App dir) resolves against it —
 * output streams to the terminal and to a full local log under
 * `~/.teamengage/ops-logs/<job>/<step>.log` (never synced). The posted
 * output is masked for the values of the playbook's secret_env names —
 * the job record that other machines see never carries a secret.
 */

export interface ExecStepResult {
  exit_code: number;
  /** full step output, masked for secret_env values — safe to post */
  output: string;
  log_file: string;
  /** the runner-measured start, and the Clock deadline when the step declares a timeout */
  started: string;
  timeout_at?: string;
  /** the step was killed on its timeout */
  timed_out?: boolean;
}

const kernelWord = <T extends string>(o: Record<T, 0>): T => Object.keys(o)[0] as T;
const SUCCEEDED = kernelWord({ succeeded: 0 });
const STOPPED = kernelWord({ stopped: 0 });
const FAILED = kernelWord({ failed: 0 });
const WAITING = kernelWord({ waiting: 0 });
const ABORTED = kernelWord({ aborted: 0 });
const PAUSED = kernelWord({ paused: 0 });
const REFUSED = kernelWord({ refused: 0 });
const AGENT_STEP = kernelWord({ agent: 0 });
const GATE_STEP = kernelWord({ gate: 0 });

export type ExecState =
  | typeof SUCCEEDED
  | typeof STOPPED
  | typeof FAILED
  | typeof WAITING
  | typeof PAUSED
  | typeof ABORTED
  | typeof REFUSED;

export interface ExecOutcome {
  state: ExecState;
  job: Job;
  /** set when the cursor sits on an agent or gate step */
  waiting_on?: { step: string; kind: typeof AGENT_STEP | typeof GATE_STEP; instruction?: string };
  /** set when the daemon refused a post (OPS_* or another error) */
  error?: string;
}

export interface ExecJobOptions {
  playbook: Playbook;
  /** reload the job record */
  getJob: () => Promise<Job>;
  /** mark the cursor step started — resolves with the updated job */
  postStart?: (step_id: string) => Promise<Job>;
  /** post a step result — resolves with the updated job */
  postResult: (
    step_id: string,
    r: { exit_code: number; output: string; started?: string; timeout_at?: string },
  ) => Promise<Job>;
  /** step working directory — the resolved playbook cwd */
  cwd: string;
  env?: Record<string, string | undefined>;
  /** e.g. <teHome>/ops-logs */
  logsDir: string;
  /** terminal stream — raw output, not masked */
  out?: (chunk: string) => void;
  /** run only this step (it must sit at the cursor), then stop */
  onlyStep?: string;
  bash?: string;
}

/** Replace every non-empty secret value in `text` with `***`. */
export function maskSecrets(text: string, values: (string | undefined)[]): string {
  return maskSecretValues(text, values);
}

function secretValues(playbook: Pick<Playbook, "secret_env">, env: Record<string, string | undefined>): (string | undefined)[] {
  return playbook.secret_env.map((name) => env[name]);
}

/** Run one cmd/check step under bash, stream + log its output, mask secrets. */
export async function execStep(
  step: PlaybookStep,
  job: Pick<Job, "id" | "params">,
  opts: {
    /** only secret_env is read — callers may pass a partial playbook */
    playbook: Pick<Playbook, "secret_env">;
    cwd: string;
    env?: Record<string, string | undefined>;
    logsDir: string;
    out?: (chunk: string) => void;
    bash?: string;
  },
): Promise<ExecStepResult> {
  const env = { ...opts.env, ...job.params };
  const ran = await runProcessCommand(
    {
      id: step.id,
      command: step.run ?? "",
      ...(step.cwd === undefined ? {} : { cwd: step.cwd }),
      ...(step.timeout === undefined
        ? {}
        : { timeout: step.timeout, timeout_note: `\n[te ops] step timed out after ${step.timeout}\n` }),
    },
    {
      owner: job.id,
      cwd: opts.cwd,
      env,
      logsRoot: opts.logsDir,
      ...(opts.out === undefined ? {} : { out: opts.out }),
      ...(opts.bash === undefined ? {} : { shell: opts.bash }),
      secretValues: secretValues(opts.playbook, { ...process.env, ...env }),
    },
  );
  return {
    exit_code: ran.exit_code,
    output: ran.output,
    log_file: ran.log_file,
    started: ran.started,
    ...(ran.deadline === undefined ? {} : { timeout_at: ran.deadline }),
    ...(ran.timed_out === undefined ? {} : { timed_out: ran.timed_out }),
  };
}

/**
 * Drive a job forward: run every cmd/check step at the cursor, post each
 * result, and stop at the first agent/gate step or terminal state.
 */
export async function execJob(opts: ExecJobOptions): Promise<ExecOutcome> {
  let job = await opts.getJob();
  for (;;) {
    if (job.status === ABORTED) return { state: ABORTED, job };
    if (job.status === FAILED) return { state: FAILED, job };
    if (job.status === STOPPED) return { state: STOPPED, job };
    const spec = opts.playbook.steps[job.cursor];
    if (!spec || job.status === SUCCEEDED) return { state: SUCCEEDED, job };
    if (opts.onlyStep && spec.id !== opts.onlyStep) {
      return {
        state: REFUSED,
        job,
        error: `step '${opts.onlyStep}' is not the cursor step — the cursor is at '${spec.id}'`,
      };
    }
    if (spec.kind === AGENT_STEP || spec.kind === GATE_STEP) {
      return {
        state: WAITING,
        job,
        waiting_on: { step: spec.id, kind: spec.kind, instruction: spec.instruction },
      };
    }
    if (opts.postStart) {
      try {
        job = await opts.postStart(spec.id);
      } catch (e) {
        return { state: REFUSED, job, error: e instanceof Error ? e.message : String(e) };
      }
    }
    const r = await execStep(spec, job, opts);
    try {
      job = await opts.postResult(spec.id, {
        exit_code: r.exit_code,
        output: r.output,
        started: r.started,
        ...(r.timeout_at === undefined ? {} : { timeout_at: r.timeout_at }),
      });
    } catch (e) {
      return { state: REFUSED, job, error: e instanceof Error ? e.message : String(e) };
    }
    if (opts.onlyStep) {
      if (job.status === FAILED) return { state: FAILED, job };
      if (job.status === STOPPED) return { state: STOPPED, job };
      if (job.status === SUCCEEDED) return { state: SUCCEEDED, job };
      const next = opts.playbook.steps[job.cursor];
      if (next?.kind === AGENT_STEP || next?.kind === GATE_STEP) {
        return {
          state: WAITING,
          job,
          waiting_on: { step: next.id, kind: next.kind, instruction: next.instruction },
        };
      }
      return { state: PAUSED, job };
    }
  }
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * The DNS short name, kebab-cased — `mhefnyDT.local` and `mhefnyDT` are
 * the same machine. Only the first label counts: the domain suffix
 * (.local, .lan, …) differs between the machine file and the hostname.
 * An IPv4 literal keeps every label — "15.235.101.105" is not "15" (DE-0152).
 */
export const hostKey = (name: string) => {
  const n = name.trim();
  return IPV4.test(n) ? kebab(n) : kebab(n.split(".")[0] ?? "");
};

/**
 * Deploy guard (GL-0287): a target that names a `machine:` may only be
 * worked on from machines that hold a `deploy` edge to it. The runner
 * resolves the machine record of the current computer — the record with
 * `runner: true` in its .machine.local file, else a `host` or `hostnames`
 * entry equal to the hostname. Returns the refusal message, or undefined
 * when the run may proceed (no target machine, no deploy edges, or this
 * runner is allowed).
 */
export function runnerMachine(root: string, hostname: string): Machine | undefined {
  const machines = loadMachines(root).flatMap((l) => (l.machine ? [l.machine] : []));
  const want = hostKey(hostname);
  const named = (m: Machine) =>
    (m.host !== undefined && hostKey(m.host) === want) || m.hostnames.some((n) => hostKey(n) === want);
  return machines.find((m) => m.runner) ?? machines.find(named);
}

/** Expand a leading `~` and resolve symlinks when the path exists — two spellings of one folder compare equal. */
export function canonicalDir(p: string, base = process.cwd()): string {
  const expanded = p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
  const abs = resolve(base, expanded);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * The local repo folders a job deploys from (GL-0296): every `*_dir`
 * param, resolved against the playbook cwd, that is a local git work
 * tree. A `*_dir` that names a path on the remote server (auth-cutover's
 * scripts_dir, bin_dir) does not exist here and is skipped. With no such
 * param, the playbook cwd counts when it is a git work tree itself.
 */
export function jobRepoDirs(cwd: string, params: Readonly<Record<string, string>>): string[] {
  const dirs = Object.entries(params)
    .filter(([k, v]) => k.endsWith("_dir") && v)
    .map(([, v]) => canonicalDir(v, cwd))
    .filter((d) => existsSync(join(d, ".git")));
  if (dirs.length) return [...new Set(dirs)];
  return existsSync(join(cwd, ".git")) ? [canonicalDir(cwd)] : [];
}

/**
 * Deploy guard (GL-0287, GL-0296). The target's machine and app pick the
 * deploy edges that allow it: an edge to `machine/app` allows only the
 * target with that app; an edge to `machine` alone allows every target on
 * the machine (te validate warns about it). The runner must hold one of
 * the allowing edges. When that edge names a `repo:` and the job has
 * local repo folders (`repoDirs`), one of them must be the edge's repo.
 */
export function deployGuard(
  root: string,
  target: TargetConfig | undefined,
  hostname: string,
  targetName = "the target",
  repoDirs: readonly string[] = [],
): string | undefined {
  const tm = target?.machine;
  if (!tm) return undefined;
  const machine = kebab(tm);
  const machines = loadMachines(root).flatMap((l) => (l.machine ? [l.machine] : []));
  const toMachine = machines.flatMap((m) =>
    m.edges
      .filter((e) => e.kind === "deploy" && edgeTarget(e.to).machine === machine)
      .map((e) => ({ m, e, app: edgeTarget(e.to).app })),
  );
  if (!toMachine.length) return undefined;
  const allowed = toMachine.filter((a) => a.app === undefined || (target?.app !== undefined && sameApp(a.app, target.app)));
  const what = `${targetName} (machine ${machine}${target?.app ? `, app ${target.app}` : ""})`;
  const describe = (xs: typeof toMachine) =>
    xs.map((a) => `${a.m.id}${a.app ? ` → ${a.app}` : ""}${a.e.repo ? ` (${a.e.repo})` : ""}`).join(", ");
  if (!allowed.length) {
    return `${what} has no deploy edge — the deploy edges to ${machine} allow only: ${describe(toMachine)}`;
  }
  const runner = runnerMachine(root, hostname);
  const mine = runner ? allowed.filter((a) => a.m.id === runner.id) : [];
  if (!mine.length) {
    return `${what} is deployed from ${describe(allowed)}; this runner is ${runner?.id ?? kebab(hostname)}`;
  }
  if (!repoDirs.length || mine.some((a) => !a.e.repo)) return undefined;
  const local = new Set(repoDirs.map((d) => canonicalDir(d)));
  if (mine.some((a) => local.has(canonicalDir(a.e.repo!)))) return undefined;
  return `${what} deploys from ${mine.map((a) => a.e.repo).join(" or ")} on ${runner!.id}, but this job uses ${repoDirs.join(", ")}`;
}
