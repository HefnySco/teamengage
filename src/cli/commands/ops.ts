import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { daemonApi, type ApiError } from "../client.js";
import { printUsage } from "../usage.js";
import { resolveWorkspace, teHome } from "../../core/config/config.js";
import { deployGuard, execJob, jobRepoDirs, runnerMachine, type ExecOutcome } from "../../core/ops/runner.js";
import { jobPlaybook, type Job } from "../../core/ops/job.js";
import type { LoadedPlaybook } from "../../core/ops/playbook.js";
import { runProbe, type ProbeResult } from "../../core/ops/probe.js";
import { runProbeWatch } from "../../core/ops/watch.js";
import type { TargetConfig } from "../../core/model/workspace.js";
import { ObservedStore } from "../../core/observed/observed.js";
import { loadPack, resolveWorkspacePackPath } from "../../core/pack/index.js";
import { probeAppFacts, type AppFactsProbeResult } from "../../core/ops/facts.js";

/**
 * `te ops` — the ops runner's human surface. It talks to the daemon's
 * /api/ops/* routes; `exec` is the command that actually runs playbook
 * steps (bash, in the playbook cwd) and posts each result back.
 *
 * Exit codes (CI): 0 succeeded/stopped — 1 failed — 2 waiting on an
 * agent or a gate — 3 refused/locked — 4 usage or not found.
 */

const opsWord = <T extends string>(o: Record<T, 0>): T => Object.keys(o)[0] as T;
const WAITING_STATUS = opsWord({ waiting: 0 });
const FAILED_STATUS = opsWord({ failed: 0 });
const SUCCEEDED_STATUS = opsWord({ succeeded: 0 });
const STOPPED_STATUS = opsWord({ stopped: 0 });
const INSTALLED_ON_REL = opsWord({ installed_on: 0 });

const flag = (args: string[], n: string) => args.includes(n);
const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const opts = (args: string[], n: string) => args.flatMap((a, i) => (a === n ? [args[i + 1]] : []));
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `?ws=${encodeURIComponent(w)}` : "";
};

const USAGE =
  "usage: te ops <cmd>\n" +
  "  list     [--ws w] [--json]                      playbooks\n" +
  "  targets  [--ws w] [--json]                      workspace targets\n" +
  "  jobs     [--ws w] [--json]                      ops jobs\n" +
  "  probe [<target>] [--ws w] [--json]              run the target probe now (human)\n" +
  "  probe <machine>/<app> [--ws w] [--json]         read app install facts into the observed store\n" +
  "  probe --machine <m> --app <a> [--ws w] [--json] same facts probe, explicit flags\n" +
  "  probe --history <target> [--ws w] [--json]      the stored probe rows of one target\n" +
  "  watch    [--ws w]                                run due probes on probe_every forever\n" +
  "  start <playbook> [--target t] [--param k=v]…                 start a job\n" +
  "  exec <job> [--step id] [--ws w] [--json]        run the cursor steps\n" +
  "  status <job> [--ws w] [--json]                  job + step states\n" +
  '  note <playbook> "text" [--ws w]                 add a human note; a ready task asks an agent to apply it\n' +
  "  approve <job> [--ws w]                          approve the gate step\n" +
  "  abort <job> [--ws w]                            abort a live job\n" +
  "  resume <job> [--ws w]                           retry a failed job\n" +
  "  rollback <job> [--ws w]                         start a rollback job for a failed/finished job\n" +
  "exit: 0 done · 1 failed · 2 waiting · 3 refused/locked · 4 usage\n";

function printJob(j: Job): void {
  console.log(`${j.id}  ${j.playbook}${j.target ? ` on ${j.target}` : ""}  ${j.status}  cursor ${j.cursor}${j.version ? `  version ${j.version}` : ""}`);
  for (const s of j.steps) {
    const mark = { pending: "·", running: "▸", passed: "✓", failed: "✗", skipped: "—" }[s.status];
    console.log(`  ${mark} ${s.id}: ${s.status}${s.exit_code !== undefined ? ` (exit ${s.exit_code})` : ""}${s.reason ? ` — ${s.reason}` : ""}`);
  }
}

async function api<T>(method: string, path: string, body: unknown, home?: string): Promise<T> {
  return (await daemonApi(method, path, body, home)) as T;
}

/**
 * Deploy guard (GL-0287, GL-0296): a refusal message when this runner may
 * not work on the target's machine and app, or deploys from the wrong
 * local repo. `job` gives the playbook name and the resolved params.
 */
async function guardDeploy(
  target: string | undefined,
  ws: string,
  home: string | undefined,
  job: { playbook: string; params: Record<string, string> },
): Promise<string | undefined> {
  if (!target) return undefined;
  const targets = await api<Record<string, TargetConfig>>("GET", `/api/ops/targets${ws}`, undefined, home);
  const cfg = targets[target];
  if (!cfg?.machine) return undefined;
  const wsc = await api<{ root: string }>("GET", `/api/workspace${ws}`, undefined, home);
  const loaded = await api<LoadedPlaybook[]>("GET", `/api/ops/playbooks${ws}`, undefined, home);
  const pb = loaded.find((l) => l.playbook?.name === job.playbook)?.playbook;
  const cwd = pb?.cwd ? resolve(wsc.root, pb.cwd) : wsc.root;
  const params = { ...Object.fromEntries((pb?.params ?? []).flatMap((p) => (p.default !== undefined ? [[p.name, p.default]] : []))), ...job.params };
  return deployGuard(wsc.root, cfg, hostname(), target, jobRepoDirs(cwd, params));
}

/** Run the App facts probe and print what landed in the observed store. */
async function factsProbeCli(
  machine: string,
  app: string,
  ws: string,
  json: boolean,
  home?: string,
): Promise<number> {
  const wsc = await api<{ root: string }>("GET", `/api/workspace${ws}`, undefined, home);
  const workspace = resolveWorkspace(wsc.root, { home });
  const store = new ObservedStore({
    pack: loadPack(resolveWorkspacePackPath(workspace.plansDir, "ops"), "ops"),
    workspace: workspace.name,
    plansDir: workspace.plansDir,
    home,
  });
  const runner = runnerMachine(workspace.root, hostname())?.id ?? hostname();
  const r: AppFactsProbeResult = await probeAppFacts({
    root: workspace.root,
    store,
    machine,
    app,
    runner,
    edgeRelation: INSTALLED_ON_REL,
  });
  if (json) {
    console.log(JSON.stringify(r, null, 2));
  } else if (r.state === "not_reachable") {
    console.log(`${r.machine}/${r.app}: not_reachable — last sightings kept`);
  } else {
    console.log(`${r.machine}/${r.app}: ok`);
    if (r.version) console.log(`  version ${r.version}`);
    if (r.artifact_hash) console.log(`  artifact_hash ${r.artifact_hash}`);
    if (r.libs) console.log(`  libs ${Object.keys(r.libs).length} entries`);
    if (r.config) {
      console.log(
        r.config.state === "ok"
          ? `  config ${Object.keys(r.config.entries).length} entries${r.config.removed ? ` — ${r.config.removed} redacted` : ""}`
          : `  config refused — unredactable secret hit: ${r.config.hits.join(", ")}`,
      );
    }
    if (r.facts) console.log(`  facts ${r.facts.os ?? "?"} · ${r.facts.kernel ?? "?"} · ${r.facts.model ?? r.facts.arch ?? "?"}`);
  }
  if (!json) for (const e of r.errors) console.log(`  warning: ${e}`);
  return r.state === "ok" && !r.errors.length ? 0 : 1;
}

/** The target a playbook deploys to, when --target did not say. */
async function playbookTarget(name: string, ws: string, home?: string): Promise<string | undefined> {
  const loaded = await api<LoadedPlaybook[]>("GET", `/api/ops/playbooks${ws}`, undefined, home);
  return loaded.find((l) => l.playbook?.name === name)?.playbook?.target;
}

/** Load the playbook a job was started from; rollback jobs run their frozen step_specs. */
async function playbookOf(job: Job, ws: string, home?: string) {
  const loaded = await api<LoadedPlaybook[]>("GET", `/api/ops/playbooks${ws}`, undefined, home);
  const hit = loaded.find((l) => l.playbook?.name === job.playbook);
  if (!hit?.playbook) throw Object.assign(new Error(`playbook '${job.playbook}' is not under ops/ anymore`), { code: "NOT_FOUND" });
  return jobPlaybook(job, hit.playbook);
}

export async function opsCmd(args: string[], home?: string): Promise<number> {
  const sub = args[0];
  const json = flag(args, "--json");
  const ws = wsQ(args);
  try {
    switch (sub) {
      case "list": {
        const loaded = await api<LoadedPlaybook[]>("GET", `/api/ops/playbooks${ws}`, undefined, home);
        if (json) return console.log(JSON.stringify(loaded, null, 2)), 0;
        if (!loaded.length) return console.log("no playbooks under ops/"), 0;
        for (const l of loaded) {
          if (l.error) console.log(`${l.file}: bad — ${l.error}`);
          else console.log(`${l.playbook!.name}  ${l.playbook!.title ?? ""}  ${l.playbook!.steps.length} steps  start:${l.playbook!.start}${l.playbook!.target ? `  target:${l.playbook!.target}` : ""}`);
        }
        return 0;
      }
      case "targets": {
        const t = await api<unknown>("GET", `/api/ops/targets${ws}`, undefined, home);
        return console.log(json ? JSON.stringify(t, null, 2) : formatTargets(t)), 0;
      }
      case "probe": {
        const machineFlag = opt(args, "--machine");
        const appFlag = opt(args, "--app");
        const first = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
        const slash = first?.includes("/") ? first.split("/", 2) : undefined;
        if (machineFlag !== undefined || appFlag !== undefined || slash) {
          const machine = machineFlag ?? slash?.[0];
          const app = appFlag ?? slash?.[1];
          if (!machine || !app) return printUsage("usage: te ops probe <machine>/<app>  (or --machine <m> --app <a>)"), 4;
          return await factsProbeCli(machine, app, ws, json, home);
        }
        const histOf = opt(args, "--history");
        if (histOf) {
          const r = await api<{ history: ProbeResult[]; stats: { ok_ratio: number; last_state_change?: string; last_version_change?: string } }>(
            "GET", `/api/ops/targets/${encodeURIComponent(histOf)}/probes${ws}`, undefined, home);
          if (json) return console.log(JSON.stringify(r, null, 2)), 0;
          for (const h of r.history) {
            console.log(`${h.ts}  ${h.ok ? "ok" : "FAIL"}${h.version ? `  ${h.version}` : ""}${h.timeout ? "  (timeout)" : ""}  by ${h.by}`);
          }
          console.log(`${r.history.length} rows — ok ${(r.stats.ok_ratio * 100).toFixed(0)}%${r.stats.last_state_change ? ` — last ok→fail ${r.stats.last_state_change}` : ""}${r.stats.last_version_change ? ` — last version change ${r.stats.last_version_change}` : ""}`);
          return 0;
        }
        const targets = await api<Record<string, { probe?: string }>>("GET", `/api/ops/targets${ws}`, undefined, home);
        const one = args[1] && !args[1].startsWith("--") ? args[1] : undefined;
        const ids = one ? [one] : Object.keys(targets).filter((k) => targets[k].probe).sort();
        if (!ids.length) return console.log(one ? `target '${one}' has no probe command` : "no targets with a probe command"), 4;
        const results: Array<ProbeResult | { target: string; not_reachable: string }> = [];
        let bad = 0;
        for (const t of ids) {
          const r = await api<ProbeResult | { target: string; not_reachable: string }>("POST", `/api/ops/probe/${encodeURIComponent(t)}${ws}`, {}, home);
          results.push(r);
          if (!json) {
            const what =
              "not_reachable" in r
                ? `not reachable in env '${r.not_reachable}'`
                : r.timeout
                  ? "timeout"
                  : r.ok
                    ? `ok — ${r.version ?? "no version line"}`
                    : `exit ${r.exit_code ?? "?"}${r.error ? ` — ${r.error}` : ""}`;
            console.log(`${t}: ${what}`);
          }
          if (!("ok" in r) || !r.ok) bad = 1;
        }
        if (json) console.log(JSON.stringify(one ? results[0] : results, null, 2));
        return bad;
      }
      case "watch": {
        // `te ops watch` (GL-0334): run due probes here, post results to the daemon.
        console.log("watching targets with probe_every — Ctrl+C to stop");
        await runProbeWatch({
          targets: () => api("GET", `/api/ops/targets${ws}`, undefined, home),
          last: () => api("GET", "/api/ops/probes", undefined, home),
          unreachable: () =>
            api<{ env?: string; unreachable: string[] }>("GET", `/api/ops/reach${ws}`, undefined, home).then((r) => ({
              env: r.env,
              targets: r.unreachable,
            })),
          run: (command) => runProbe(command),
          post: (t, r) => api("POST", `/api/ops/probe/${encodeURIComponent(t)}/result${ws}`, r, home),
          log: (l) => console.log(`${new Date().toISOString().slice(11, 19)} ${l}`),
        });
        return 0;
      }
      case "jobs": {
        const jobs = await api<Job[]>("GET", `/api/ops/jobs${ws}`, undefined, home);
        if (json) return console.log(JSON.stringify(jobs, null, 2)), 0;
        if (!jobs.length) return console.log("no jobs"), 0;
        for (const j of jobs) console.log(`${j.id}  ${j.playbook}${j.target ? ` on ${j.target}` : ""}  ${j.status}`);
        return 0;
      }
      case "start": {
        const name = args[1];
        if (!name || name.startsWith("--")) return printUsage("usage: te ops start <playbook> [--target t] [--param k=v]…"), 4;
        const params: Record<string, string> = {};
        for (const kv of opts(args, "--param")) {
          const eq = kv.indexOf("=");
          if (eq === -1) return console.log(`bad --param '${kv}' — want k=v`), 4;
          params[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
        const wanted = opt(args, "--target");
        const refused = await guardDeploy(wanted ?? (await playbookTarget(name, ws, home)), ws, home, { playbook: name, params });
        if (refused) return console.log(`refused: ${refused}`), 3;
        const job = await api<Job>("POST", `/api/ops/start${ws}`, {
          playbook: name,
          target: opt(args, "--target"),
          params,
        }, home);
        if (json) return console.log(JSON.stringify(job, null, 2)), 0;
        console.log(`started ${job.id} — run it with: te ops exec ${job.id}`);
        return 0;
      }
      case "exec": {
        const id = args[1];
        if (!id || id.startsWith("--")) return printUsage("usage: te ops exec <job> [--step id] [--json]"), 4;
        const job = await api<Job>("GET", `/api/ops/job/${id}${ws}`, undefined, home);
        const refused = await guardDeploy(job.target, ws, home, job);
        if (refused) return console.log(`refused: ${refused}`), 3;
        const playbook = await playbookOf(job, ws, home);
        const wsc = await api<{ root: string }>("GET", `/api/workspace${ws}`, undefined, home);
        const outcome = await execJob({
          playbook,
          getJob: () => api<Job>("GET", `/api/ops/job/${id}${ws}`, undefined, home),
          postStart: (step_id) =>
            api<Job>("POST", `/api/ops/step-start/${id}${ws}`, { step: step_id }, home),
          postResult: (step_id, r) =>
            api<Job>("POST", `/api/ops/step/${id}${ws}`, { step: step_id, ...r }, home),
          cwd: playbook.cwd ? resolve(wsc.root, playbook.cwd) : wsc.root,
          logsDir: join(teHome(home), "ops-logs"),
          out: json ? undefined : (chunk) => process.stdout.write(chunk),
          onlyStep: opt(args, "--step"),
        });
        return reportExec(outcome, json);
      }
      case "note": {
        // GL-0297: the words go into ops/<playbook>.notes.md — the playbook
        // YAML (and the sha256 jobs pin) does not change
        const name = args[1];
        const words: string[] = [];
        for (let i = 2; i < args.length; i++) {
          if (args[i] === "--ws") i++; // skip the flag and its value
          else if (args[i] !== "--json") words.push(args[i]);
        }
        const text = words.join(" ").trim();
        if (!name || name.startsWith("--") || !text) return console.log('usage: te ops note <playbook> "text"'), 4;
        const r = await api<{ file: string; item: string }>("POST", `/api/ops/playbooks/${encodeURIComponent(name)}/notes${ws}`, { text }, home);
        if (json) return console.log(JSON.stringify(r, null, 2)), 0;
        console.log(`note added to ${r.file} — ${r.item} asks an agent to apply it (you accept the change)`);
        return 0;
      }
      case "status": {
        const id = args[1];
        if (!id || id.startsWith("--")) return printUsage("usage: te ops status <job> [--json]"), 4;
        const job = await api<Job>("GET", `/api/ops/job/${id}${ws}`, undefined, home);
        if (json) return console.log(JSON.stringify(job, null, 2)), 0;
        printJob(job);
        return statusCode(job);
      }
      case "approve": {
        const id = args[1];
        if (!id || id.startsWith("--")) return printUsage("usage: te ops approve <job>"), 4;
        const cur = await api<Job>("GET", `/api/ops/job/${id}${ws}`, undefined, home);
        const step = opt(args, "--step") ?? cur.steps[cur.cursor]?.id;
        const job = await api<Job>("POST", `/api/ops/approve/${id}${ws}`, { step }, home);
        if (json) return console.log(JSON.stringify(job, null, 2)), 0;
        console.log(`${job.id}: approved — ${job.status}`);
        return statusCode(job);
      }
      case "abort": {
        const id = args[1];
        if (!id || id.startsWith("--")) return printUsage("usage: te ops abort <job>"), 4;
        const job = await api<Job>("POST", `/api/ops/abort/${id}${ws}`, {}, home);
        if (json) return console.log(JSON.stringify(job, null, 2)), 0;
        console.log(`${job.id}: ${job.status}`);
        return 0;
      }
      case "resume": {
        const id = args[1];
        if (!id || id.startsWith("--")) return printUsage("usage: te ops resume <job>"), 4;
        const job = await api<Job>("POST", `/api/ops/resume/${id}${ws}`, {}, home);
        if (json) return console.log(JSON.stringify(job, null, 2)), 0;
        console.log(`${job.id}: ${job.status} — continue with: te ops exec ${job.id}`);
        return 0;
      }
      case "rollback": {
        const id = args[1];
        if (!id || id.startsWith("--")) return printUsage("usage: te ops rollback <job>"), 4;
        const job = await api<Job>("POST", `/api/ops/rollback/${id}${ws}`, {}, home);
        if (json) return console.log(JSON.stringify(job, null, 2)), 0;
        console.log(`rollback job ${job.id} started for ${id} — run it with: te ops exec ${job.id}`);
        return 0;
      }
      default:
        printUsage(USAGE);
        return sub ? 4 : 0;
    }
  } catch (e) {
    const err = e as ApiError & { code?: string };
    if (json) return console.log(JSON.stringify({ error: err.code ?? "ERROR", message: err.message }, null, 2)), 3;
    console.log(`ERROR ${err.code ?? "ERROR"}: ${err.message}`);
    return 3;
  }
}

function reportExec(o: ExecOutcome, json: boolean): number {
  if (json) {
    console.log(JSON.stringify({ state: o.state, job: o.job, waiting_on: o.waiting_on, error: o.error }, null, 2));
  } else {
    switch (o.state) {
      case WAITING_STATUS:
        console.log(`job ${o.job.id} waits on ${o.waiting_on!.kind} step '${o.waiting_on!.step}'`);
        if (o.waiting_on!.instruction) console.log(o.waiting_on!.instruction);
        if (o.waiting_on!.kind === "gate") console.log(`approve it with: te ops approve ${o.job.id}`);
        else console.log("an agent picks this step up — post its result with ops_step");
        break;
      case "paused":
        printJob(o.job);
        break;
      case "refused":
        console.log(`refused: ${o.error}`);
        break;
      default:
        console.log(`job ${o.job.id}: ${o.job.status}${o.job.version ? ` — version ${o.job.version}` : ""}`);
    }
  }
  return { succeeded: 0, stopped: 0, paused: 0, failed: 1, waiting: 2, aborted: 3, refused: 3 }[o.state];
}

function statusCode(j: Job): number {
  return j.status === SUCCEEDED_STATUS || j.status === STOPPED_STATUS ? 0 : j.status === FAILED_STATUS ? 1 : j.status === WAITING_STATUS ? 2 : 3;
}

function formatTargets(t: unknown): string {
  const entries = Object.entries((t ?? {}) as Record<string, { title?: string; service?: string; env?: string; probe?: string }>);
  if (!entries.length) return "no targets in workspace.yaml";
  return entries
    .map(([id, v]) => `${id}  ${v.title ?? ""}${v.service ? `  ${v.service}` : ""}${v.env ? `  env:${v.env}` : ""}${v.probe ? `  probe:${v.probe}` : ""}`)
    .join("\n");
}
