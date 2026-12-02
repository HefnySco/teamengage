import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { Finding } from "../validate/validate.js";

/**
 * Machines (DESIGN §14): one `machines/<id>.machine.md` file per machine
 * that ops work touches — host, tier, ssh references (never secrets),
 * apps, folders, databases, rules and fixed edges. The markdown body is
 * free notes for the human. A `<id>.machine.local` file next to it is
 * git-ignored (`*.local`) and holds per-runner overrides — paths and
 * key paths differ between the laptop and the desktop.
 */

/** Lowercase kebab — ids are converted, never refused for case. */
export const kebab = (s: string) =>
  s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Split an edge `to:` — `machine` or `machine/app`. The machine part is
 * kebab-converted; the app part keeps its spelling (app names hold
 * underscores) and compares case-insensitively.
 */
export function edgeTarget(to: string): { machine: string; app?: string } {
  const i = to.indexOf("/");
  if (i === -1) return { machine: kebab(to) };
  const app = to.slice(i + 1).trim();
  return { machine: kebab(to.slice(0, i)), app: app || undefined };
}

export const sameApp = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export const EDGE_KINDS = ["deploy", "sync", "shadow_of", "talks_to"] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

/** The node icons the Ops machines view can draw — `kind:` in a .machine.md picks one. */
export const MACHINE_KINDS = ["laptop", "desktop", "server", "vps", "sbc", "mcu", "git", "usb", "router", "generic"] as const;
export type MachineKind = (typeof MACHINE_KINDS)[number];

export const MachineApp = z.object({
  name: z.string().min(1),
  port: z.number().int().optional(),
  env: z.enum(["prod", "shadow"]).optional(),
  /** the deploy intent the install record stores (TE-0441) */
  role: z.preprocess((v) => (typeof v === "string" ? v.toLowerCase() : v), z.enum(["build", "test", "run"]).optional()),
  path: z.string().optional(),
  /** per-runner path overrides keyed by runner machine id */
  paths: z.record(z.string()).optional(),
});

export const MachineEdge = z.object({
  kind: z.string().min(1), // checked against EDGE_KINDS as a finding — a bad kind keeps a clear message
  to: z.string().min(1),
  /** deploy edges may name the repo path the deploy runs from */
  repo: z.string().optional(),
  note: z.string().optional(),
});

export const PathPurpose = z.object({
  path: z.string().min(1),
  purpose: z.string().optional(),
});

/** a port something listens on that is not a tracked app — sshd, cockpit, dnsmasq, dashboards */
export const MachineListener = z.object({
  name: z.string().min(1),
  port: z.number().int().optional(),
  note: z.string().optional(),
});

/** a piece of hardware the ops view should know — NPU, AI camera, SSD */
export const MachineHardware = z.object({
  name: z.string().min(1),
  detail: z.string().optional(),
});

/** Hardware/OS facts from a live scan (or a board doc — `scanned` says which). */
export const MachineSys = z.object({
  os: z.string().optional(),
  kernel: z.string().optional(),
  arch: z.string().optional(),
  model: z.string().optional(),
  cpu: z.string().optional(),
  cores: z.number().int().optional(),
  mem: z.string().optional(),
  storage: z.string().optional(),
  /** when the facts were verified — a date, or a note like "offline — from board doc" */
  scanned: z.string().optional(),
});

/**
 * ssh is a record of references — the only allowed keys are user, key,
 * port and password_file (a path, probed through sshpass); anything else
 * (a password, key text) is a secret and is a
 * validate finding, not a schema error, so the message names the field.
 */
export const Machine = z.object({
  id: z.string().min(1).transform(kebab),
  title: z.string().optional(),
  host: z.string().optional(),
  /** local mount point for reach via usb — "reachable" means the path exists */
  mount: z.string().optional(),
  /** other DNS names this machine answers to — the runner match checks them like host */
  hostnames: z.array(z.string()).default([]),
  ip: z.string().optional(),
  tier: z.enum(["dev", "test", "prod"]).optional(),
  /** icon for the ops diagram — checked against MACHINE_KINDS as a finding; the view falls back to a name heuristic */
  kind: z.string().optional(),
  /** OS/CPU/RAM/disk facts — fills the machine tab on the ops card */
  sys: MachineSys.optional(),
  /** set true in a .machine.local file — this record IS the runner machine */
  runner: z.boolean().optional(),
  ssh: z.record(z.string()).default({}),
  roles: z.array(z.string()).default([]),
  apps: z.array(MachineApp).default([]),
  listeners: z.array(MachineListener).default([]),
  hardware: z.array(MachineHardware).default([]),
  folders: z.array(PathPurpose).default([]),
  databases: z.array(PathPurpose).default([]),
  handled_by: z
    .object({
      agents: z.array(z.string()).default([]),
      skills: z.array(z.string()).default([]),
    })
    .default({ agents: [], skills: [] }),
  rules: z.array(z.string()).default([]),
  edges: z.array(MachineEdge).default([]),
});
export type Machine = z.infer<typeof Machine>;

/** One `machines/*.machine.md` — parsed machine or its load error. */
export interface LoadedMachine {
  /** workspace-relative path, e.g. machines/cloud.machine.md */
  file: string;
  machine?: Machine;
  /** markdown body — free notes for the human */
  body?: string;
  error?: string;
}

const SSH_KEYS = new Set(["user", "key", "port", "password_file"]);
const SECRET_RE = /PRIVATE KEY|BEGIN [A-Z ]*KEY/i;

/** Split `---\n<yaml>\n---\n<body>` — the shape every .machine.md/.env.md file has. */
export function splitFrontmatter(text: string, file: string): { fm: unknown; body: string } {
  const m = /^---\r?\n/.exec(text);
  if (!m) throw new Error(`${file}: missing frontmatter (expected leading '---')`);
  const rest = text.slice(m[0].length);
  const end = /^---[ \t]*\r?\n/m.exec(rest) ?? /^---[ \t]*$/m.exec(rest);
  if (!end) throw new Error(`${file}: unterminated frontmatter`);
  return { fm: YAML.parse(rest.slice(0, end.index)) ?? {}, body: rest.slice(end.index + end[0].length) };
}

/** Recursive merge — override object values replace the shared file's; arrays replace whole. */
function deepMerge(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (Array.isArray(over) || typeof over !== "object" || over === null) return over;
  if (typeof base !== "object" || base === null || Array.isArray(base)) return over;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) out[k] = deepMerge(out[k], v);
  return out;
}

/** Load every `<root>/machines/*.machine.md`, with `<id>.machine.local` overrides merged. */
export function loadMachines(root: string): LoadedMachine[] {
  const dir = join(root, "machines");
  if (!existsSync(dir)) return [];
  const out: LoadedMachine[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".machine.md")).sort()) {
    const rel = `machines/${name}`;
    try {
      const { fm, body } = splitFrontmatter(readFileSync(join(dir, name), "utf8"), rel);
      const localFile = join(dir, name.replace(/\.machine\.md$/, ".machine.local"));
      const over = existsSync(localFile) ? (YAML.parse(readFileSync(localFile, "utf8")) ?? {}) : undefined;
      const merged = deepMerge(fm, over) as Record<string, unknown>;
      if (merged.id === undefined && typeof name === "string") merged.id = name.replace(/\.machine\.md$/, "");
      const parsed = Machine.safeParse(merged);
      if (parsed.success) out.push({ file: rel, machine: parsed.data, body });
      else out.push({ file: rel, error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    } catch (e) {
      out.push({ file: rel, error: (e as Error).message.split("\n")[0] });
    }
  }
  return out;
}

/**
 * The semantic checks `te validate` runs on every machine file (GL-0286):
 * load errors, duplicate ids, an ssh field that is not a reference (a
 * password or private key text), an edge kind outside the list, an edge
 * to an unknown machine.
 */
export function machineFindings(loaded: LoadedMachine[]): Finding[] {
  const out: Finding[] = [];
  const f = (file: string, message: string) => out.push({ severity: "error", kind: "ops_machine", path: file, message });
  const seen = new Map<string, string>();
  const ids = new Set(loaded.flatMap((l) => (l.machine ? [l.machine.id] : [])));
  const byId = new Map(loaded.flatMap((l) => (l.machine ? [[l.machine.id, l.machine] as const] : [])));
  for (const l of loaded) {
    if (!l.machine) {
      f(l.file, `machine ${l.file} does not parse: ${l.error}`);
      continue;
    }
    const m = l.machine;
    if (m.kind !== undefined && !(MACHINE_KINDS as readonly string[]).includes(m.kind)) {
      f(l.file, `machine ${m.id}: kind '${m.kind}' is not in ${MACHINE_KINDS.join("|")}`);
    }
    const dup = seen.get(m.id);
    if (dup) f(l.file, `machine id '${m.id}' is also declared in ${dup}`);
    seen.set(m.id, l.file);
    for (const [k, v] of Object.entries(m.ssh)) {
      if (!SSH_KEYS.has(k)) f(l.file, `machine ${m.id}: ssh field '${k}' is not allowed — only user, key, port and password_file (references, never secrets)`);
      else if (SECRET_RE.test(v)) f(l.file, `machine ${m.id}: ssh.${k} holds key text — keep a key path, never the key itself`);
    }
    for (const e of m.edges) {
      if (!(EDGE_KINDS as readonly string[]).includes(e.kind)) {
        f(l.file, `machine ${m.id}: edge kind '${e.kind}' is not in ${EDGE_KINDS.join("|")}`);
      }
      const { machine: to, app } = edgeTarget(e.to);
      if (!ids.has(to)) {
        f(l.file, `machine ${m.id}: edge to unknown machine '${to}'`);
        continue;
      }
      const target = byId.get(to)!;
      if (app !== undefined && !target.apps.some((a) => sameApp(a.name, app))) {
        f(l.file, `machine ${m.id}: edge to '${e.to}' names app '${app}', which is not in the apps of ${to}`);
      }
      if (e.kind === "deploy" && app === undefined && target.apps.length) {
        out.push({
          severity: "warning",
          kind: "ops_machine",
          path: l.file,
          message: `machine ${m.id}: deploy edge to '${to}' names no app — it allows every target on ${to}; write '${to}/<app>'`,
        });
      }
    }
  }
  return out;
}

/**
 * te validate check (GL-0287): a target's machine must exist in
 * machines/ and its app must be in that machine's apps list.
 */
export function targetMachineFindings(
  targets: Readonly<Record<string, { machine?: string; app?: string; version_match?: string }>>,
  loaded: LoadedMachine[],
): Finding[] {
  const out: Finding[] = [];
  const f = (t: string, message: string) => out.push({ severity: "error", kind: "ops_machine", path: "workspace.yaml", message: `target '${t}': ${message}` });
  const machines = new Map(loaded.flatMap((l) => (l.machine ? [[l.machine.id, l.machine] as const] : [])));
  for (const [t, cfg] of Object.entries(targets)) {
    if (cfg.version_match !== undefined) {
      try {
        // one capture group exactly: "|()" makes the re always match, the
        // last group is the appended one — match.length - 2 is the count
        const re = new RegExp(`(?:${cfg.version_match})|()`);
        const groups = (re.exec("")?.length ?? 2) - 2;
        if (groups !== 1) f(t, `version_match '${cfg.version_match}' must have exactly one capture group (has ${groups})`);
      } catch (e) {
        f(t, `version_match '${cfg.version_match}' is not a valid regular expression: ${(e as Error).message}`);
      }
    }
    if (!cfg.machine) continue;
    const m = machines.get(kebab(cfg.machine));
    if (!m) {
      f(t, `machine '${cfg.machine}' has no machines/${kebab(cfg.machine)}.machine.md`);
      continue;
    }
    if (cfg.app && !m.apps.some((a) => a.name === cfg.app)) {
      f(t, `app '${cfg.app}' is not in machine ${m.id}'s apps list`);
    }
  }
  return out;
}
