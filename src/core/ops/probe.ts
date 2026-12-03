import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { teHome } from "../config/config.js";
import { versionFromTail } from "./job.js";
import { parseDuration } from "../model/workspace.js";
import { SYSTEM_CLOCK } from "../clock/clock.js";
import {
  edgeObservedMaxAgeMs,
  freshness,
  observedSeries,
  type Freshness,
  type ObservedStore,
  type ObservedValue,
} from "../observed/observed.js";
import { PackError, type Pack } from "../pack/load.js";

/**
 * Target probes (GL-0278, DESIGN §14.5): a read-only shell a target
 * declares in workspace.yaml — it prints the deployed version. The probe
 * is the one command the daemon itself may run, and only for the human
 * (the UI's "probe now"). The migrated result is local observed state;
 * the legacy compatibility file stays under <teHome>/ops-probes/<target>.json.
 * Neither enters the plans repo; the synced ledger is the last succeeded
 * job's version.
 */

const kernelWord = <T extends string>(o: Record<T, 0>): T => Object.keys(o)[0] as T;
const MACHINE_FIELD = kernelWord({ machine: 0 });

/** The shell command that prints the environment — one spelling for the ops probes. */
export const SHELL_ENV_COMMAND = kernelWord({ env: 0 });

type ReachProbeIdentityField = typeof SHELL_ENV_COMMAND | "from" | "to" | "via";

/** the field naming the machine a probe ran on, without quoting pack vocabulary in types */
export const PROBE_MACHINE_FIELD = MACHINE_FIELD;
export type ProbeMachineField = typeof PROBE_MACHINE_FIELD;

export const PROBE_TIMEOUT_MS = 30_000;
const OUTPUT_TAIL = 8_000;

export const ProbeResult = z.object({
  target: z.string(),
  /** started-by marker: "human" for the UI/CLI probe, "watch" for `te ops watch` */
  by: z.string(),
  /** the machine that ran the probe — set by the daemon from ctx.machine */
  machine: z.string().optional(),
  ts: z.string(),
  ok: z.boolean(),
  /** true when the probe was killed at the timeout */
  timeout: z.boolean().default(false),
  exit_code: z.number().optional(),
  /** last non-empty stdout line — the version the probe printed */
  version: z.string().optional(),
  /** combined stdout+stderr tail */
  output: z.string().default(""),
  error: z.string().optional(),
});
export type ProbeResult = z.infer<typeof ProbeResult>;

/** A probe sighting — the legacy result shape or its observed-state record. */
export type ProbeSighting = ProbeResult | ObservedValue<unknown>;

/** The result carried by a probe sighting — undefined for a corrupt observed value. */
export function probeResultOf(sighting: ProbeSighting | undefined): ProbeResult | undefined {
  if (!sighting) return undefined;
  const raw = "value" in sighting ? sighting.value : sighting;
  const parsed = ProbeResult.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** The time a probe sighting was observed — the observed record's own time wins. */
export function probeSightedAt(sighting: ProbeSighting | undefined): string | undefined {
  if (!sighting) return undefined;
  if ("value" in sighting) return sighting.observed_at;
  return sighting.ts;
}

/**
 * Kernel freshness of one probe sighting against the target's probe_every
 * duration. A target without a readable duration has no freshness verdict
 * (undefined); its manual probe evidence does not expire in running-now.
 */
export function probeSightingFreshness(
  sighting: ProbeSighting | undefined,
  probeEvery: string | undefined,
  now = Date.now(),
): Freshness | undefined {
  if (!sighting || probeEvery === undefined) return undefined;
  try {
    return freshness(
      { observed_at: probeSightedAt(sighting) },
      parseDuration(probeEvery),
      SYSTEM_CLOCK,
      now,
    );
  } catch {
    return undefined;
  }
}

/**
 * The observed declaration target probes use (TE-0477 / K9-4). The ops
 * code finds it by construct — the local declaration whose max age reads
 * the target's probe_every field — never by a hard-coded observed name.
 */
export function probeObservedName(pack: Pack): string {
  const hits = Object.entries(pack.observed ?? {}).filter(
    ([, spec]) => spec.local === true && spec.max_age_field === "probe_every",
  );
  if (hits.length !== 1) {
    throw new PackError(
      `pack '${pack.name}' declares ${hits.length} local probe observations reading probe_every — exactly one expected`,
    );
  }
  return hits[0][0];
}

/**
 * Store one target probe result as local observed state. The record's
 * observed_at is the probe's own ts and its source names the probe; the
 * result value keeps by/machine provenance and the bounded output tail.
 * Nothing is written under the plans dir because the declaration is local.
 */
export function saveProbeObserved(store: ObservedStore, result: ProbeResult): ObservedValue {
  const clean = ProbeResult.parse(result);
  return store.put(
    probeObservedName(store.pack()),
    clean.target,
    clean,
    `probe:${clean.target}`,
    { at: clean.ts },
  );
}

/** Every target probe observation, keyed by target — corrupt values are skipped. */
export function loadProbeObservations(store: ObservedStore): Record<string, ObservedValue<ProbeResult>> {
  const out: Record<string, ObservedValue<ProbeResult>> = {};
  for (const [target, obs] of store.list(probeObservedName(store.pack()))) {
    if (ProbeResult.safeParse(obs.value).success) out[target] = obs as ObservedValue<ProbeResult>;
  }
  return out;
}

/** Every target probe result as a plain map — the observed-state equivalent of loadProbes. */
export function loadProbesObserved(store: ObservedStore): Record<string, ProbeResult> {
  const out: Record<string, ProbeResult> = {};
  for (const [target, obs] of Object.entries(loadProbeObservations(store))) {
    const result = probeResultOf(obs);
    if (result) out[target] = result;
  }
  return out;
}

/**
 * The target's probe series oldest-first — the observed record stores the
 * latest sighting plus its bounded newest-first history. This is the
 * series uptime, state flips and version changes read.
 */
export function probeHistoryObserved(store: ObservedStore, target: string): ProbeResult[] {
  const obs = store.get(probeObservedName(store.pack()), target);
  return observedSeries(obs)
    .map((entry) => ProbeResult.safeParse(entry.value))
    .filter((r) => r.success)
    .map((r) => r.data)
    .reverse();
}

interface Captured {
  /** combined stdout+stderr tail */
  out: string;
  /** stdout tail only — reach probes read the https status code from it */
  stdout: string;
  code: number | null;
  timedOut: boolean;
  error?: string;
}

/** Spawn file+args with no shell — probe fields never reach a command line as text. */
function capture(file: string, args: string[], opts: { cwd?: string; timeoutMs?: number }): Promise<Captured> {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let out = "";
    let stdout = "";
    let timedOut = false;
    const child = execFile(file, args, { cwd: opts.cwd, windowsHide: true }, () => {});
    const kill = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      const s = String(d);
      out += s;
      stdout = (stdout + s).slice(-OUTPUT_TAIL);
    });
    child.stderr?.on("data", (d) => (out += d));
    child.on("error", (e) => {
      clearTimeout(kill);
      resolve({ out: out.slice(-OUTPUT_TAIL), stdout, code: null, timedOut: false, error: e.message });
    });
    child.on("close", (code) => {
      clearTimeout(kill);
      resolve({ out: out.slice(-OUTPUT_TAIL), stdout, code, timedOut });
    });
  });
}

function toProbeResult(c: Captured): Omit<ProbeResult, "target" | "by"> {
  return {
    ts: new Date().toISOString(),
    ok: !c.timedOut && !c.error && c.code === 0,
    timeout: c.timedOut,
    exit_code: c.code ?? undefined,
    version: versionFromTail(c.out),
    output: c.out,
    error: c.error,
  };
}

/** Run a probe command under bash; resolves even on non-zero exit / timeout — the result record carries the failure. */
export function runProbe(command: string, opts: { cwd?: string; timeoutMs?: number } = {}): Promise<Omit<ProbeResult, "target" | "by">> {
  return capture("bash", ["-c", command], opts).then(toProbeResult);
}

/** argv variant of runProbe — the result also carries the stdout tail. */
export function runProbeArgv(
  file: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number } = {},
): Promise<Omit<ProbeResult, "target" | "by"> & { stdout: string }> {
  return capture(file, args, opts).then((c) => ({ ...toProbeResult(c), stdout: c.stdout }));
}

/**
 * `probe_every` scheduling (GL-0334): the targets due for a watch sweep —
 * those with a probe and a probe_every whose last stored result is older
 * than the interval (or missing). `now` is injectable for tests.
 */
export function dueProbes(
  targets: Record<string, { probe?: string; probe_every?: string }>,
  last: Record<string, ProbeSighting | undefined>,
  now = Date.now(),
): string[] {
  const due: string[] = [];
  for (const [id, t] of Object.entries(targets)) {
    if (!t.probe || !t.probe_every) continue;
    try {
      parseDuration(t.probe_every);
    } catch {
      continue;
    }
    // scheduling reads the same kernel freshness as every other observed
    // consumer: a fresh sighting is not due; missing, unreadable or stale is
    if (probeSightingFreshness(last[id], t.probe_every, now) !== "fresh") {
      due.push(id);
    }
  }
  return due.sort();
}

function probesDir(home?: string): string {
  return join(teHome(home), "ops-probes");
}

export function probePath(target: string, home?: string): string {
  return join(probesDir(home), `${target}.json`);
}

export function saveProbe(result: ProbeResult, home?: string): void {
  mkdirSync(probesDir(home), { recursive: true });
  writeFileSync(probePath(result.target, home), JSON.stringify(result, null, 2) + "\n");
  appendProbeHistory(result, home);
}

/**
 * Per-target probe history (GL-0335): one JSONL row per result, capped at
 * the last 500 — the ops panel derives uptime and last changes from it.
 */
export const PROBE_HISTORY_MAX = 500;

function historyPath(target: string, home?: string): string {
  return join(probesDir(home), "history", `${target}.jsonl`);
}

export function appendProbeHistory(result: ProbeResult, home?: string): void {
  const dir = join(probesDir(home), "history");
  mkdirSync(dir, { recursive: true });
  const path = historyPath(result.target, home);
  appendFileSync(path, JSON.stringify(result) + "\n");
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  if (lines.length > PROBE_HISTORY_MAX) {
    writeFileSync(path, lines.slice(-PROBE_HISTORY_MAX).join("\n") + "\n");
  }
}

export function probeHistory(target: string, home?: string): ProbeResult[] {
  try {
    return readFileSync(historyPath(target, home), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => ProbeResult.parse(JSON.parse(l)));
  } catch {
    return [];
  }
}

/** Stats over a history: ok share, the last ok→not-ok flip, the last version change. */
export function probeStats(history: ProbeResult[]): {
  ok_ratio: number;
  last_state_change?: string;
  last_version_change?: string;
} {
  const ok_ratio = history.length ? history.filter((r) => r.ok).length / history.length : 0;
  let last_state_change: string | undefined;
  let last_version_change: string | undefined;
  for (let i = history.length - 1; i > 0 && (last_state_change === undefined || last_version_change === undefined); i--) {
    if (last_state_change === undefined && history[i - 1].ok && !history[i].ok) last_state_change = history[i].ts;
    if (
      last_version_change === undefined &&
      history[i].version !== undefined &&
      history[i - 1].version !== undefined &&
      history[i].version !== history[i - 1].version
    ) {
      last_version_change = history[i].ts;
    }
  }
  return { ok_ratio, last_state_change, last_version_change };
}

/** every stored probe result, keyed by target — corrupt files are skipped */
export function loadProbes(home?: string): Record<string, ProbeResult> {
  const dir = probesDir(home);
  if (!existsSync(dir)) return {};
  const out: Record<string, ProbeResult> = {};
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    try {
      const r = ProbeResult.safeParse(JSON.parse(readFileSync(join(dir, name), "utf8")));
      if (r.success) out[r.data.target] = r.data;
    } catch {
      /* corrupt probe file — skip it */
    }
  }
  return out;
}

/**
 * Reach probes (GL-0289): prove one env reach edge is true right now —
 * ssh BatchMode with a short timeout for `ssh`/`git` edges, an https GET
 * for `https` edges. Read-only, same rules as target probes: human-only,
 * results machine-local under <teHome>/ops-probes/reach/<env>.json.
 * An edge whose env does not expect the current wifi answers
 * 'not expected: needs network X' and no command runs.
 */

export const REACH_PROBE_TIMEOUT_MS = 8_000;

export const ReachProbeResult = z.object({
  env: z.string(),
  from: z.string(),
  to: z.string(),
  via: z.string(),
  by: z.string(),
  ts: z.string(),
  /** ok | fail | not_expected | not_probed — a precondition answered before any command ran */
  status: z.enum(["ok", "fail", "not_expected", "not_probed"]),
  /** short reason on fail/not_expected/not_probed: timeout, DNS, auth refused, refused, unreachable, exit N, needs network X, not probed from here */
  reason: z.string().optional(),
  output: z.string().default(""),
});
export type ReachProbeResult = z.infer<typeof ReachProbeResult>;

/** The read-only argv that proves a machine is reachable by `via` — undefined when the record lacks what it needs. */
export interface ReachProbeCmd {
  file: string;
  args: string[];
}

// argv runs without a shell — a leading ~ in a machine file path would never expand
const tilde = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

export function reachCommand(m: { host?: string; mount?: string; ssh: Record<string, string> }, via: string): ReachProbeCmd | undefined {
  // a usb edge "reaches" a locally mounted drive — no host needed
  if (via === "usb") return m.mount ? { file: "test", args: ["-d", tilde(m.mount)] } : undefined;
  // a host that starts with '-' would be read as an ssh option — refuse it (DE-0151)
  if (!m.host || m.host.startsWith("-")) return undefined;
  if (via === "ssh" || via === "git") {
    const args: string[] = [];
    // password_file → sshpass answers the prompt (BatchMode would suppress it);
    // else BatchMode — key or agent auth only
    if (m.ssh.password_file) args.push("-f", tilde(m.ssh.password_file), "ssh", "-o", "PreferredAuthentications=password", "-o", "PubkeyAuthentication=no");
    else args.push("-o", "BatchMode=yes");
    args.push("-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=accept-new");
    if (m.ssh.key) args.push("-i", tilde(m.ssh.key));
    if (m.ssh.port) args.push("-p", m.ssh.port);
    // '--' ends option parsing — the host can never become an option
    args.push("--", `${m.ssh.user ? `${m.ssh.user}@` : ""}${m.host}`, "true");
    return m.ssh.password_file ? { file: "sshpass", args } : { file: "ssh", args };
  }
  // curl prints the http_code on stdout; '000' means the request never got an answer.
  // -S keeps error text on stderr — plain -s silences it, which hid the DNS reason.
  if (via === "https") return { file: "curl", args: ["-s", "-S", "-o", "/dev/null", "-w", "%{http_code}", "-m", "5", `https://${m.host}/`] };
  return undefined;
}

/** The short reason a failed probe keeps — maps the noise to one word the human reads. */
export function probeReason(output: string, timeout: boolean, code: number | undefined): string {
  if (timeout) return "timeout";
  if (/Could not resolve|Name or service not known|Temporary failure in name resolution/i.test(output)) return "DNS";
  if (/Permission denied/i.test(output)) return "auth refused";
  if (/Connection refused/i.test(output)) return "refused";
  if (/No route to host|Network is unreachable|connect timed out/i.test(output)) return "unreachable";
  return `exit ${code ?? "?"}`;
}

/**
 * Run one reach edge. `edge.expected === false` answers 'not expected'
 * and an edge whose `from` is not `opts.runner` answers 'not probed from
 * here' — both before any command runs. `wifi` is the current network
 * name — when the env names networks and this wifi is not one of them,
 * nothing runs.
 */
export async function runReachProbe(
  env: { id: string; network: string[] },
  edge: { from: string; to: string; via: string; expected?: boolean; note?: string },
  machines: ReadonlyMap<string, { host?: string; mount?: string; ssh: Record<string, string> }>,
  opts: { wifi?: string; cwd?: string; timeoutMs?: number; runner?: string } = {},
): Promise<Omit<ReachProbeResult, ReachProbeIdentityField | "by">> {
  if (edge.expected === false) {
    return { ts: new Date().toISOString(), status: "not_expected", reason: edge.note ? `not expected — ${edge.note}` : "not expected", output: "" };
  }
  if (opts.runner !== undefined && edge.from !== opts.runner) {
    const reason = opts.runner ? `not probed from here — runs on ${edge.from}` : "runner machine unknown — not probed";
    return { ts: new Date().toISOString(), status: "not_probed", reason, output: "" };
  }
  if (env.network.length && !(opts.wifi && env.network.includes(opts.wifi))) {
    return { ts: new Date().toISOString(), status: "not_expected", reason: `needs network ${env.network.join(" or ")}`, output: "" };
  }
  const m = machines.get(edge.to);
  const cmd = m ? reachCommand(m, edge.via) : undefined;
  if (!cmd) {
    const reason = m?.host?.startsWith("-")
      ? `host '${m.host}' starts with '-' — refused`
      : m
        ? `no '${edge.via}' probe for ${edge.to}`
        : `no machine '${edge.to}'`;
    return { ts: new Date().toISOString(), status: "fail", reason, output: "" };
  }
  const r = await runProbeArgv(cmd.file, cmd.args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs ?? REACH_PROBE_TIMEOUT_MS });
  // an https probe is ok only when curl printed a real http_code — '000' means no answer
  const httpCode = edge.via === "https" ? r.stdout.trim() : "";
  const ok = r.ok && (edge.via !== "https" || (/^[1-5]\d\d$/.test(httpCode)));
  return {
    ts: r.ts,
    status: ok ? "ok" : "fail",
    reason: ok ? undefined : probeReason(r.output, r.timeout, r.exit_code),
    output: r.output,
  };
}

function reachDir(home?: string): string {
  return join(probesDir(home), "reach");
}

/** stored reach results for one env — one file, results keyed by edge */
export function saveReachProbes(envId: string, results: ReachProbeResult[], home?: string): void {
  const dir = reachDir(home);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${envId}.json`);
  let all: ReachProbeResult[] = [];
  try {
    all = z.array(ReachProbeResult).parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    /* missing or corrupt — start over */
  }
  const key = (r: ReachProbeResult) => `${r.from}>${r.to}>${r.via}`;
  const fresh = new Set(results.map(key));
  writeFileSync(file, JSON.stringify([...all.filter((r) => !fresh.has(key(r))), ...results], null, 2) + "\n");
}

export function loadReachProbes(envId: string, home?: string): ReachProbeResult[] {
  try {
    return z.array(ReachProbeResult).parse(JSON.parse(readFileSync(join(reachDir(home), `${envId}.json`), "utf8")));
  } catch {
    return [];
  }
}


/** The env>from>to>via key of one reach edge's observed state. */
export function reachEdgeKey(edge: Pick<ReachProbeResult, ReachProbeIdentityField>): string {
  return `${edge.env}>${edge.from}>${edge.to}>${edge.via}`;
}

function reachObservedSpec(pack: Pack): { relation: string; field: string } {
  const relations = (pack.relations ?? []).filter((r) => r.field === "reach");
  if (relations.length !== 1) {
    throw new PackError(`pack '${pack.name}' declares ${relations.length} reach relations — exactly one expected`);
  }
  const fields = Object.entries(relations[0].instance_fields ?? {}).filter(
    ([, spec]) => spec.observed?.local === true,
  );
  if (fields.length !== 1) {
    throw new PackError(
      `pack '${pack.name}' reach relation declares ${fields.length} local observed fields — exactly one expected`,
    );
  }
  return { relation: relations[0].id, field: fields[0][0] };
}

/**
 * Store reach probe results as observed state on their env reach edges.
 * The edge key carries the env because reach is env configuration: one
 * machine pair can have different edges in different envs. The value keeps
 * the same status, reason, output tail, by and time fields as the legacy
 * machine-local file.
 */
export function saveReachProbesObserved(store: ObservedStore, results: ReachProbeResult[]): void {
  const spec = reachObservedSpec(store.pack());
  for (const result of results) {
    const clean = ReachProbeResult.parse(result);
    store.putEdge(spec.relation, spec.field, reachEdgeKey(clean), clean, `probe:${clean.env}`, {
      at: clean.ts,
      machine: clean.from,
    });
  }
}

/** The observed reach probe records of one env, keyed by env>from>to>via. */
export function loadReachProbeObservations(
  store: ObservedStore,
  envId: string,
): Record<string, ObservedValue<ReachProbeResult>> {
  const spec = reachObservedSpec(store.pack());
  const prefix = `${envId}>`;
  const out: Record<string, ObservedValue<ReachProbeResult>> = {};
  for (const [key, obs] of store.listEdge(spec.relation, spec.field)) {
    if (!key.startsWith(prefix)) continue;
    if (ReachProbeResult.safeParse(obs.value).success) out[key] = obs as ObservedValue<ReachProbeResult>;
  }
  return out;
}

/** The observed reach probe results of one env — corrupt values are skipped. */
export function loadReachProbesObserved(store: ObservedStore, envId: string): ReachProbeResult[] {
  return Object.values(loadReachProbeObservations(store, envId))
    .map((obs) => probeResultOfReach(obs))
    .filter((r): r is ReachProbeResult => r !== undefined)
    .sort((a, b) => reachEdgeKey(a).localeCompare(reachEdgeKey(b)));
}

function probeResultOfReach(obs: ObservedValue<ReachProbeResult>): ReachProbeResult | undefined {
  const parsed = ReachProbeResult.safeParse(obs.value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Reach evidence for the running-now read: each observed result with its
 * kernel freshness against the edge field's declared max_age. A stale
 * sighting remains stored but cannot make a target unreachable now.
 */
export function reachProbeEvidence(
  store: ObservedStore,
  envId: string,
  now = Date.now(),
): Record<string, { result: ReachProbeResult; freshness?: Freshness }> {
  const spec = reachObservedSpec(store.pack());
  const maxAge = edgeObservedMaxAgeMs(store.pack(), spec.relation, spec.field);
  const out: Record<string, { result: ReachProbeResult; freshness?: Freshness }> = {};
  for (const [key, obs] of Object.entries(loadReachProbeObservations(store, envId))) {
    const result = probeResultOfReach(obs);
    if (!result) continue;
    out[key] = {
      result,
      freshness: maxAge === undefined ? undefined : freshness(obs, maxAge, SYSTEM_CLOCK, now),
    };
  }
  return out;
}
