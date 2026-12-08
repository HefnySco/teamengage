import YAML from "yaml";
import { printUsage } from "../usage.js";
import { hostname } from "node:os";
import { daemonApi } from "../client.js";
import { kebab, loadMachines, type LoadedMachine } from "../../core/ops/machine.js";
import { currentEnv, loadEnvs, setEnvPin, wifiName, type Env } from "../../core/ops/env.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { JobStore } from "../../core/ops/job.js";
import { loadProbes, loadProbeObservations, probeResultOf, type ProbeSighting } from "../../core/ops/probe.js";
import { deployedAppLine, deployedForMachine, type DeployedApp } from "../../core/ops/deployed.js";
import { runnerMachine } from "../../core/ops/runner.js";
import { renameMachine } from "../../core/ops/rename.js";
import { appendTrans, loadTrans, type TransEntry } from "../../core/ops/trans.js";
import { ObservedStore } from "../../core/observed/observed.js";
import { loadPack, resolveWorkspacePackPath } from "../../core/pack/index.js";

/**
 * `te machines` / `te env` (GL-0288) — the human/agent window onto the
 * machine + env files from GL-0286. Reads the files straight from the
 * workspace root (the daemon only resolves where that root is).
 *
 *   te machines                    list id, tier, host, roles
 *   te machines show <id>          rules first, then fields, then the notes body
 *   te machines graph [--env <id>] machines in dev/test/prod rows, one line per edge
 *   te machines note <id> "text"   add a human note; a ready task asks an agent to apply it (GL-0297)
 *   te machines trans <id> "text"  append an ad-hoc entry to the machine's activity log
 *   te machines rename <old> <new> atomic rename — file, id, every env/edge/target/probe reference
 *   te env                         the active env and how it was picked
 *   te env use <id>                pin an env in the runner's .machine.local
 *
 * `--ws <name>` picks the workspace on a multi-workspace machine — the
 * daemon's workspace routes need it; without it they answer "no workspace
 * registered" when more than one is registered.
 *
 * Env select order: the manual `env:` in the runner machine's
 * .machine.local wins; else the env whose `network:` list holds the
 * current wifi name; else none.
 */

const opt = (args: string[], n: string) => {
  const i = args.indexOf(n);
  return i === -1 ? undefined : args[i + 1];
};
const wsQ = (args: string[]) => {
  const w = opt(args, "--ws");
  return w ? `?ws=${encodeURIComponent(w)}` : "";
};

/** Drop `--ws` and its value so positional parsing (note/trans text) stays clean. */
function words(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--ws") {
      i += 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

async function root(args: string[], home?: string): Promise<string> {
  try {
    const wsc = (await daemonApi("GET", `/api/workspace${wsQ(args)}`, undefined, home)) as { root: string };
    return wsc.root;
  } catch (e) {
    // several workspaces and no --ws: name them so the user can pick one
    if (opt(args, "--ws") !== undefined || !(e instanceof Error) || !e.message.includes("no workspace registered")) throw e;
    const list = (await daemonApi("GET", "/api/workspaces", undefined, home)) as { workspaces: { name: string }[] };
    const names = list.workspaces.map((w) => w.name);
    if (names.length < 2) throw e;
    throw new Error(`${names.length} workspaces registered (${names.join(", ")}) — add --ws <name> to pick one`);
  }
}

export { currentEnv, wifiName };

const opsWord = <T extends string>(o: Record<T, 0>): T => Object.keys(o)[0] as T;
const JOB_KIND = opsWord({ job: 0 });

/** The `te env` command word — the ops pack's env type's spelling (K9 scope). */
export const ENV_COMMAND = opsWord({ env: 0 });

/** Probe sightings for the running-now join — observed state first, legacy files as the compatibility fallback. */
function probeSightings(ws: ReturnType<typeof resolveWorkspace>, home?: string): Record<string, ProbeSighting> {
  const legacy = loadProbes(home);
  const out: Record<string, ProbeSighting> = { ...legacy };
  const store = new ObservedStore({
    pack: loadPack(resolveWorkspacePackPath(ws.plansDir, "ops"), "ops"),
    workspace: ws.name,
    plansDir: ws.plansDir,
    home,
  });
  for (const [target, obs] of Object.entries(loadProbeObservations(store))) {
    const seen = probeResultOf(obs);
    const old = probeResultOf(legacy[target]);
    if (seen && (!old || seen.ts >= old.ts)) out[target] = obs;
  }
  return out;
}

function transLine(e: TransEntry): string {
  return `  ${e.ts}  ${e.kind === JOB_KIND ? `job ${e.job}` : "adhoc"}  ${e.actor}  ${e.text.split("\n")[0]}`;
}

function showMachine(l: LoadedMachine, root_: string, deployed?: DeployedApp[]): void {
  const m = l.machine!;
  if (m.rules.length) {
    console.log("rules:");
    for (const r of m.rules) console.log(`  - ${r}`);
  }
  // GL-0305: what runs on the machine now — the same join the Ops panel shows
  if (deployed?.length) {
    console.log("running now:");
    for (const a of deployed) console.log(`  ${deployedAppLine(a)}`);
  }
  const trans = loadTrans(root_, m.id);
  if (trans.length) {
    console.log("log:");
    for (const e of trans.slice(-5)) console.log(transLine(e));
  }
  const { rules: _rules, runner: _runner, ...rest } = m;
  const fm = Object.fromEntries(Object.entries(rest).filter(([, v]) => !(Array.isArray(v) && !v.length) && !(typeof v === "object" && v !== null && !Array.isArray(v) && !Object.keys(v).length)));
  console.log(YAML.stringify(fm).trim());
  const body = l.body?.trim();
  if (body) console.log(`\n${body}`);
}

function graph(machines: LoadedMachine[], env: Env | undefined): void {
  const ok = machines.flatMap((l) => (l.machine ? [l.machine] : []));
  for (const tier of ["dev", "test", "prod"] as const) {
    const ids = ok.filter((m) => (m.tier ?? "dev") === tier).map((m) => m.id);
    console.log(`${tier}: ${ids.join("  ") || "—"}`);
  }
  for (const m of ok) {
    for (const e of m.edges) {
      console.log(`${m.id} --${e.kind}--> ${e.to}${e.repo ? ` (${e.repo})` : ""}${e.note ? ` — ${e.note}` : ""}`);
    }
  }
  if (env) {
    console.log(`env ${env.id}${env.network.length ? ` (wifi: ${env.network.join(", ")})` : ""}`);
    for (const r of env.reach) console.log(`${r.from} --${r.via}--> ${r.to}${r.note ? ` — ${r.note}` : ""}`);
  }
}

export async function machinesCmd(args: string[], home?: string): Promise<number> {
  const argv = words(args);
  const sub = argv[0];
  const root_ = await root(args, home);
  if (sub === undefined || sub === "list") {
    for (const l of loadMachines(root_)) {
      if (!l.machine) {
        console.log(`${l.file}: ERROR ${l.error}`);
        continue;
      }
      const m = l.machine;
      console.log(`${m.id}  ${m.tier ?? "dev"}  ${m.host ?? "—"}  ${m.roles.join(",") || "—"}`);
    }
    return 0;
  }
  if (sub === "show") {
    const id = argv[1];
    if (!id) return printUsage("usage: te machines show <id>"), 4;
    const l = loadMachines(root_).find((x) => x.machine?.id === kebab(id));
    if (!l?.machine) return console.log(`no machine '${id}' under machines/`), 4;
    // the deployed join reads job files and stored probes — never runs a probe
    const ws = resolveWorkspace(root_, { home });
    const jobs = new JobStore(root_, ws.plansDir, runnerMachine(root_, hostname())?.id ?? hostname()).listAll();
    const deployed = deployedForMachine(l.machine, ws.config.targets, jobs, probeSightings(ws, home));
    showMachine(l, root_, deployed);
    return 0;
  }
  if (sub === "trans") {
    // te machines trans <id> "text" — an ad-hoc entry in the machine's
    // activity log. Convention: log a manual change on a tier prod
    // machine; local/dev machines do not need it.
    const id = argv[1];
    const text = argv.slice(2).join(" ").trim();
    if (!id || !text) return console.log('usage: te machines trans <id> "text"'), 4;
    if (!loadMachines(root_).some((x) => x.machine?.id === kebab(id))) {
      return console.log(`no machine '${id}' under machines/`), 4;
    }
    const actor = runnerMachine(root_, hostname())?.id ?? hostname();
    appendTrans(root_, kebab(id), { kind: "adhoc", actor, text });
    console.log(`logged on ${kebab(id)} — see machines/${kebab(id)}.machine.trans.md`);
    return 0;
  }
  if (sub === "probe") {
    const i = argv.indexOf("--env");
    let envId = i === -1 ? undefined : kebab(argv[i + 1]);
    const envs = loadEnvs(root_);
    if (!envId) envId = currentEnv(root_, envs, wifiName() || undefined).env?.id;
    if (!envId) return console.log("no env selected — te machines probe --env <id>"), 4;
    const results = await daemonApi("POST", `/api/ops/envs/${envId}/probe${wsQ(args)}`, {}, home) as { from: string; to: string; via: string; status: string; reason?: string }[];
    for (const r of results) console.log(`${r.from} --${r.via}--> ${r.to}  ${r.status}${r.reason ? ` (${r.reason})` : ""}`);
    return 0;
  }
  if (sub === "note") {
    // te machines note <id> "text" (GL-0297) — the human's words go into the
    // machine file; a ready task asks an agent to turn them into YAML
    const id = argv[1];
    const text = argv.slice(2).join(" ").trim();
    if (!id || !text) return console.log('usage: te machines note <id> "text"'), 4;
    const r = (await daemonApi("POST", `/api/ops/machines/${encodeURIComponent(kebab(id))}/notes${wsQ(args)}`, { text }, home)) as { file: string; item: string };
    console.log(`note added to ${r.file} — ${r.item} asks an agent to apply it`);
    return 0;
  }
  if (sub === "rename") {
    const oldId = argv[1];
    const newId = argv[2];
    if (!oldId || !newId) return printUsage("usage: te machines rename <old> <new>"), 4;
    const ws = resolveWorkspace(root_, { home });
    const rep = renameMachine(root_, ws.plansDir, home, oldId, newId);
    console.log(`${rep.old} → ${rep.renamed_to}`);
    for (const r of rep.renamed) console.log(`  renamed ${r.from} → ${r.to}`);
    for (const e of rep.edited) console.log(`  edited  ${e.file} (${e.refs} ref${e.refs === 1 ? "" : "s"})`);
    console.log("note: the daemon caches workspace.yaml — restart it so targets resolve under the new id");
    return 0;
  }
  if (sub === "graph") {
    const envId = (() => {
      const i = argv.indexOf("--env");
      return i === -1 ? undefined : argv[i + 1];
    })();
    const env = envId ? loadEnvs(root_).find((l) => l.env?.id === kebab(envId))?.env : undefined;
    if (envId && !env) return console.log(`no env '${envId}' under envs/`), 4;
    graph(loadMachines(root_), env);
    return 0;
  }
  console.log('usage: te machines [--ws <name>] [show <id> | graph [--env <id>] | probe [--env <id>] | note <id> "text" | trans <id> "text" | rename <old> <new>]');
  return 4;
}

export async function envCmd(args: string[], home?: string): Promise<number> {
  const root_ = await root(args, home);
  const argv = words(args);
  const envs = loadEnvs(root_);
  if (argv[0] === "use") {
    const id = argv[1];
    if (!id) return printUsage("usage: te env use <id>"), 4;
    const env = envs.find((l) => l.env?.id === kebab(id));
    if (!env?.env) return console.log(`no env '${id}' under envs/`), 4;
    const file = setEnvPin(root_, env.env.id);
    if (!file) return console.log("no runner machine record — mark this computer with runner: true in a machines/<id>.machine.local first"), 4;
    console.log(`env ${env.env.id} — manual select stored in ${file.replace(`${root_}/`, "")}`);
    return 0;
  }
  const { env, how } = currentEnv(root_, envs, wifiName() || undefined);
  if (!env) return console.log(how === "manual" ? "manual env points at a missing env file" : "no env selected — te env use <id>, or no env matches this wifi"), 0;
  console.log(`${env.id}  (${how})`);
  return 0;
}
