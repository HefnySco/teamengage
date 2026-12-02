import { homedir, hostname } from "node:os";
import { join, posix } from "node:path";
import { scanSecrets } from "../files/secrets.js";
import type { ObservedStore } from "../observed/observed.js";
import { kebab, loadMachines, sameApp, type Machine } from "./machine.js";
import { loadApps, type LoadedApp } from "./apps.js";
import { SHELL_ENV_COMMAND, runProbeArgv } from "./probe.js";
import { hostKey } from "./runner.js";

/**
 * App facts probe (TE-0442): read the facts of one App install on one
 * machine — binary hash, reported version, linked libraries, sanitized
 * config and the machine's system facts — and write the sightings to the
 * observed store. The scan is read-only. It runs locally when the machine
 * is this runner, otherwise over the machine's ssh reference. A machine
 * that does not answer writes only `state=not_reachable`; the older fact
 * sightings stay untouched.
 */

export interface FactsCommandResult {
  code: number | null;
  stdout: string;
  output: string;
  timedOut?: boolean;
  error?: string;
}

export type FactsCommandRunner = (command: string, timeoutMs?: number) => Promise<FactsCommandResult>;

export interface MachineFacts {
  os?: string;
  kernel?: string;
  arch?: string;
  model?: string;
  cpu?: string;
  cores?: number;
  mem?: string;
}

export type ConfigSnapshot =
  | {
      state: "ok";
      path: string;
      format: string;
      entries: Record<string, string>;
      removed: number;
    }
  | {
      state: "refused";
      path: string;
      format: string;
      hits: string[];
    };

export interface AppFactsProbeResult {
  machine: string;
  app: string;
  state: "ok" | "not_reachable";
  at: string;
  facts?: MachineFacts;
  artifact_hash?: string;
  version?: string;
  libs?: Record<string, string>;
  config?: ConfigSnapshot;
  errors: string[];
}

export interface AppFactsPlan {
  base?: string;
  binary?: string;
  config?: string;
  errors: string[];
}

const COMMAND_TIMEOUT_MS = 12_000;
const VERSION_TIMEOUT_MS = 8_000;
const CONFIG_MAX_BYTES = 256 * 1024;

/** Split one shell-ish command line into words — enough for the App `run` declarations (quotes, backslash escapes). */
export function shellWords(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | undefined;
  let esc = false;
  const push = () => {
    if (cur !== "") out.push(cur);
    cur = "";
  };
  for (const ch of text) {
    if (esc) {
      cur += ch;
      esc = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      esc = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = undefined;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) push();
    else cur += ch;
  }
  push();
  return out;
}

/** Quote one word for a POSIX shell command. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A shell path word; a leading ~/ expands on the machine that runs the command. */
function shellPath(p: string): string {
  if (p === "~") return `"$HOME"`;
  if (p.startsWith("~/")) return p.length === 2 ? `"$HOME"/` : `"$HOME"/${shellQuote(p.slice(2))}`;
  return shellQuote(p);
}

/** Resolve a remote POSIX path against the install base — no local filesystem meaning. */
function remoteResolve(base: string, p: string): string {
  if (p.startsWith("/") || p === "~" || p.startsWith("~/")) return posix.normalize(p);
  return posix.normalize(`${base.replace(/\/+$/, "")}/${p}`);
}

/**
 * The binary and config paths an App run declaration implies. The first
 * word is the artifact for a direct binary; for a runtime (`node`,
 * `python`, …) the artifact is its first non-option argument. `-c`,
 * `--config` and `--config=<path>` name the config file.
 */
export function planAppFacts(
  app: Pick<LoadedApp, "run" | "cwd" | "args"> | undefined,
  entry: { path?: string; paths?: Record<string, string> },
  runner?: string,
): AppFactsPlan {
  const errors: string[] = [];
  const base = (runner ? entry.paths?.[runner] : undefined) ?? entry.path;
  if (!base) return { errors: ["the machine apps entry has no path"] };
  const run = [app?.run?.trim(), ...(app?.args ?? [])].filter(Boolean).join(" ");
  if (!run) return { base, errors: ["the App has no run declaration"] };
  let words = shellWords(run);
  let cwd = base;
  if (words[0] === "cd" && words.length >= 4 && words[2] === "&&") {
    cwd = remoteResolve(base, words[1]);
    words = words.slice(3);
  } else if (app?.cwd) {
    cwd = remoteResolve(base, app.cwd);
  }
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[0])) words = words.slice(1);
  if (words[0] === SHELL_ENV_COMMAND) {
    words = words.slice(1);
    while (words.length && (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(words[0]) || words[0].startsWith("-"))) words = words.slice(1);
  }
  if (!words.length) return { base, errors: ["the App run declaration has no executable"] };
  let artifactIndex = 0;
  if (/^(node|python|python3|ruby|perl|bash|sh)$/.test(words[0])) {
    artifactIndex = words.findIndex((w, i) => i > 0 && !w.startsWith("-"));
    if (artifactIndex === -1) return { base, errors: [`${words[0]} run declaration names no script`] };
  }
  const binary = remoteResolve(cwd, words[artifactIndex]);
  let config: string | undefined;
  for (let i = 0; i < words.length; i++) {
    if ((words[i] === "-c" || words[i] === "--config") && words[i + 1]) {
      config = remoteResolve(cwd, words[i + 1]);
      break;
    }
    const eq = /^--config=(.+)$/.exec(words[i]);
    if (eq) {
      config = remoteResolve(cwd, eq[1]);
      break;
    }
  }
  return { base: cwd, binary, config, errors };
}

/** Strip JSONC comments and trailing commas outside strings — enough for module config files. */
export function stripJsonComments(text: string): string {
  let out = "";
  let quote: "'" | '"' | undefined;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (esc) {
      out += ch;
      esc = false;
      continue;
    }
    if (ch === "\\" && quote) {
      out += ch;
      esc = true;
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function flattenConfig(value: unknown, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (value === null || typeof value !== "object") {
    if (prefix) out[prefix] = value === null ? "null" : String(value);
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => Object.assign(out, flattenConfig(v, prefix ? `${prefix}.${i}` : String(i))));
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    Object.assign(out, flattenConfig(v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

function configFormat(path: string, text: string): string {
  if (/\.jsonc?$/i.test(path)) return "json";
  const t = text.trimStart();
  return t.startsWith("{") || t.startsWith("[") ? "json" : "lines";
}

function redactedValue(key: string, value: string): { value: string; hits: string[] } {
  // scan the key with its value too — the credential detector often needs
  // the key half (`password: …`) while a bare token value matches alone
  const hits = [...scanSecrets(`${key}: ${value}`), ...scanSecrets(value)];
  if (!hits.length) return { value, hits: [] };
  const kinds = [...new Set(hits.map((h) => h.kind))];
  return { value: `<redacted:${kinds[0]}>`, hits: kinds };
}

/**
 * Turn raw config text into the sanitized map the observed store may
 * carry. Every entry value is isolated by its key, so a detected secret
 * is replaced whole as `<redacted:kind>`; line text with a hit and no
 * key=value shape cannot be isolated and refuses the whole snapshot. A
 * final scan of the stored entries is the gate — a hit means no entries
 * are written.
 */
export function sanitizeConfigSnapshot(text: string, path: string): ConfigSnapshot {
  const format = configFormat(path, text);
  const refused = (hits: string[]): ConfigSnapshot => ({
    state: "refused",
    path,
    format,
    hits: [...new Set(hits)].sort(),
  });
  let entries: Record<string, string> = {};
  const unstructuredHits: string[] = [];
  if (format === "json") {
    try {
      entries = flattenConfig(JSON.parse(stripJsonComments(text)));
    } catch {
      entries = {};
    }
  }
  if (format !== "json" || !Object.keys(entries).length) {
    entries = {};
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*["']?([A-Za-z0-9_.-]+)["']?\s*[:=]\s*(.*?)\s*,?\s*$/.exec(line);
      if (!m) {
        unstructuredHits.push(...scanSecrets(line).map((h) => h.kind));
        continue;
      }
      let value = m[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      entries[m[1]] = value;
    }
  }
  if (unstructuredHits.length) return refused(unstructuredHits);

  const kinds: string[] = [];
  let removed = 0;
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(entries)) {
    const r = redactedValue(k, v);
    clean[k] = r.value;
    if (r.hits.length) {
      removed++;
      kinds.push(...r.hits);
    }
  }
  const remaining = scanSecrets(JSON.stringify(clean));
  if (remaining.length) return refused(remaining.map((h) => h.kind));
  return { state: "ok", path, format, entries: clean, removed };
}

/** Parse `ldd` output into a library-name → version map. Missing libraries stay visible as `not found`. */
export function parseLddLibs(output: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("linux-vdso")) continue;
    const m = /^(\S+)(?:\s+=>\s+(\S+))?/.exec(line);
    if (!m) continue;
    const lib = m[1];
    if (lib === "statically" || lib === "not") continue;
    const target = m[2] && m[2] !== "not" ? m[2] : undefined;
    const base = (target && target !== "found" ? target : lib).split("/").pop()!;
    if (!base.includes(".so")) continue;
    const name = base.split(".so")[0];
    if (!name) continue;
    const version = target === "not found" || /=> not found/.test(line)
      ? "not found"
      : (/(?:\.so\.)([0-9][A-Za-z0-9._-]*)$/.exec(base)?.[1] ?? (/\.so$/.test(base) ? "unversioned" : undefined));
    if (version) out[name] = version;
  }
  return out;
}

const SYSTEM_FACTS_COMMAND = String.raw`
os=$(awk -F= '$1=="PRETTY_NAME" {v=$2; gsub(/^"|"$/, "", v); print v; exit}' /etc/os-release 2>/dev/null)
[ -n "$os" ] || os=$(uname -s 2>/dev/null)
kernel=$(uname -r 2>/dev/null)
arch=$(uname -m 2>/dev/null)
model=$(tr -d '\0' </proc/device-tree/model 2>/dev/null || true)
[ -n "$model" ] || model=$(cat /sys/devices/virtual/dmi/id/product_name 2>/dev/null || true)
cpu=$(awk -F: '/^(model name|Hardware)[[:space:]]*:/ {sub(/^[[:space:]]+/, "", $2); print $2; exit}' /proc/cpuinfo 2>/dev/null)
cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 0)
mem_kb=$(awk '$1=="MemTotal:" {print $2; exit}' /proc/meminfo 2>/dev/null)
printf 'os=%s\nkernel=%s\narch=%s\nmodel=%s\ncpu=%s\ncores=%s\nmem_kb=%s\n' "$os" "$kernel" "$arch" "$model" "$cpu" "$cores" "$mem_kb"
`;

function parseSystemFacts(output: string): MachineFacts {
  const rows = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const i = line.indexOf("=");
    if (i > 0) rows.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const memKb = Number(rows.get("mem_kb"));
  const cores = Number(rows.get("cores"));
  const out: MachineFacts = {};
  for (const k of ["os", "kernel", "arch", "model", "cpu"] as const) {
    const v = rows.get(k);
    if (v) out[k] = v;
  }
  if (Number.isFinite(cores) && cores > 0) out.cores = Math.trunc(cores);
  if (Number.isFinite(memKb) && memKb > 0) out.mem = `${(memKb / 1024 / 1024).toFixed(1)} GiB`;
  return out;
}

const tilde = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p);

function sshTransport(m: Machine): { file: string; args: string[] } | undefined {
  if (!m.host || m.host.startsWith("-")) return undefined;
  const args: string[] = [];
  if (m.ssh.password_file) {
    args.push("-f", tilde(m.ssh.password_file), "ssh", "-o", "PreferredAuthentications=password", "-o", "PubkeyAuthentication=no");
  } else {
    args.push("-o", "BatchMode=yes");
  }
  args.push("-o", "ConnectTimeout=5", "-o", "StrictHostKeyChecking=accept-new");
  if (m.ssh.key) args.push("-i", tilde(m.ssh.key));
  if (m.ssh.port) args.push("-p", m.ssh.port);
  args.push("--", `${m.ssh.user ? `${m.ssh.user}@` : ""}${m.host}`);
  return { file: m.ssh.password_file ? "sshpass" : "ssh", args };
}

async function runLocal(command: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<FactsCommandResult> {
  const r = await runProbeArgv("bash", ["-lc", command], { timeoutMs });
  return {
    code: r.exit_code ?? null,
    stdout: r.stdout,
    output: r.output,
    timedOut: r.timeout,
    error: r.error,
  };
}

async function runRemote(machine: Machine, command: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<FactsCommandResult> {
  const t = sshTransport(machine);
  if (!t) {
    return { code: null, stdout: "", output: "", error: `machine '${machine.id}' has no usable ssh host` };
  }
  const remote = `bash -lc ${shellQuote(command)}`;
  const r = await runProbeArgv(t.file, [...t.args, remote], { timeoutMs: timeoutMs + 3_000 });
  return {
    code: r.exit_code ?? null,
    stdout: r.stdout,
    output: r.output,
    timedOut: r.timeout,
    error: r.error,
  };
}

function commandOk(r: FactsCommandResult): boolean {
  return !r.error && !r.timedOut && r.code === 0;
}

function isLocalMachine(machine: Machine, runner: string | undefined, host = hostname()): boolean {
  if (machine.runner || (runner !== undefined && kebab(runner) === machine.id)) return true;
  if (machine.host && ["localhost", "127.0.0.1", "::1"].includes(machine.host)) return true;
  if (machine.host && hostKey(machine.host) === hostKey(host)) return true;
  return machine.hostnames.some((n) => hostKey(n) === hostKey(host));
}

/** Resolve an App document by id, repo or alias, case-insensitively. */
export function resolveAppDoc(apps: LoadedApp[], name: string): LoadedApp | undefined {
  const want = name.trim().toLowerCase();
  return apps.find((a) =>
    [a.id, a.repo, ...(a.aliases ?? [])].filter((v): v is string => typeof v === "string").some((v) => v.toLowerCase() === want),
  );
}

/**
 * Run the facts probe for one machine apps[] entry and write every value
 * that was read. `opts.exec` is the test seam; production callers use the
 * local/ssh runner chosen from the machine record.
 */
export async function probeAppFacts(opts: {
  root: string;
  store: ObservedStore;
  machine: string;
  app: string;
  runner?: string;
  /** the machine → App edge relation the pack declares for install sightings */
  edgeRelation: string;
  exec?: FactsCommandRunner;
  at?: string;
  source?: string;
}): Promise<AppFactsProbeResult> {
  const machines = loadMachines(opts.root).flatMap((l) => (l.machine ? [l.machine] : []));
  const machine = machines.find((m) => m.id === kebab(opts.machine));
  if (!machine) throw new Error(`no machine '${kebab(opts.machine)}' under machines/`);
  const entry = machine.apps.find((a) => sameApp(a.name, opts.app));
  if (!entry) throw new Error(`app '${opts.app}' is not in machine ${machine.id}'s apps list`);
  const appDoc = resolveAppDoc(loadApps(opts.root), entry.name) ?? resolveAppDoc(loadApps(opts.root), opts.app);
  const runner = opts.runner ?? machine.id;
  const runnerKey = kebab(runner);
  // SC-16: the installed_on edge belongs to the probed machine's node —
  // its sightings write under that machine's key, never the runner's, so
  // one runner probing several machines keeps their facts apart
  const writer = machine.id;
  const local = isLocalMachine(machine, runner);
  const exec = opts.exec ?? ((command: string, timeoutMs?: number) => (local ? runLocal(command, timeoutMs) : runRemote(machine, command, timeoutMs)));
  const at = opts.at ?? new Date().toISOString();
  const source = opts.source ?? `probe:facts:${machine.id}/${entry.name}`;
  const errors: string[] = [];
  const result: AppFactsProbeResult = { machine: machine.id, app: entry.name, state: "not_reachable", at, errors };

  const putState = (state: "ok" | "not_reachable") =>
    opts.store.putEdge(opts.edgeRelation, "state", entry.name, state, source, { at, machine: writer });

  const sys = await exec(SYSTEM_FACTS_COMMAND, COMMAND_TIMEOUT_MS);
  if (!commandOk(sys) || !sys.stdout.trim()) {
    putState("not_reachable");
    result.errors.push(sys.timedOut ? "machine facts command timed out" : sys.error ?? "machine did not answer over ssh");
    return result;
  }

  result.state = "ok";
  result.facts = parseSystemFacts(sys.stdout);
  opts.store.put("facts", machine.id, result.facts, source);
  putState("ok");

  const plan = planAppFacts(appDoc, entry, runnerKey);
  errors.push(...plan.errors);
  if (!plan.binary) return result;
  const binary = shellPath(plan.binary);

  const hash = await exec(`test -f ${binary} && sha256sum ${binary} | awk 'NR==1{print $1}'`, COMMAND_TIMEOUT_MS);
  if (commandOk(hash) && /^[0-9a-f]{64}\s*$/.test(hash.stdout.trim())) {
    result.artifact_hash = hash.stdout.trim();
    opts.store.putEdge(opts.edgeRelation, "artifact_hash", entry.name, result.artifact_hash, source, { at, machine: writer });
  } else {
    errors.push(`binary not readable at ${plan.binary}`);
  }

  let versionText: string | undefined;
  for (const flag of ["--version", "-v"]) {
    const v = await exec(`timeout ${Math.ceil(VERSION_TIMEOUT_MS / 1000)}s ${binary} ${flag} 2>&1`, VERSION_TIMEOUT_MS + 2_000);
    versionText = (v.stdout || v.output).split(/\r?\n/).find((line) => line.trim() !== "")?.trim();
    if (commandOk(v) && versionText) break;
    versionText = undefined;
  }
  if (versionText) {
    result.version = versionText;
    opts.store.putEdge(opts.edgeRelation, "version", entry.name, versionText, source, { at, machine: writer });
  } else {
    errors.push(`binary at ${plan.binary} reports no version`);
  }

  const ldd = await exec(`ldd ${binary} 2>&1`, COMMAND_TIMEOUT_MS);
  const libs = parseLddLibs(ldd.stdout || ldd.output);
  if (Object.keys(libs).length) {
    result.libs = libs;
    opts.store.putEdge(opts.edgeRelation, "libs", entry.name, libs, source, { at, machine: writer });
  }

  if (plan.config) {
    const configPath = shellPath(plan.config);
    const raw = await exec(`test -f ${configPath} && cat ${configPath} | head -c ${CONFIG_MAX_BYTES}`, COMMAND_TIMEOUT_MS);
    if (commandOk(raw)) {
      const config = sanitizeConfigSnapshot(raw.stdout, plan.config);
      result.config = config;
      opts.store.putEdge(opts.edgeRelation, "config", entry.name, config, source, { at, machine: writer });
    } else {
      errors.push(`config not readable at ${plan.config}`);
    }
  }

  return result;
}
