import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { Finding } from "../validate/validate.js";
import { scanDocumentFiles, type DocumentNodeData } from "../files/documents.js";
import {
  expandTilde,
  findPlansDir,
  loadRegistry,
  loadWorkspaceConfig,
  superglobalEntry,
} from "../config/config.js";
import type { WorkspaceRegistryEntry } from "../model/workspace.js";
import type { Section } from "../model/index.js";
import { loadPack, loadWorkspacePacks, type Pack } from "../pack/index.js";
import { cachedDocuments, directorySignature, documentTreeSignature } from "./doccache.js";
import { validationRuleFindings, type ValidationNode } from "../validate/rules.js";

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
  s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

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

/** Load a named pack through the workspace registry when the root has one, else the tool's shipped pack. */
export function workspacePack(root: string | undefined, name: string): Pack {
  if (root !== undefined) {
    try {
      const registry = loadWorkspacePacks(findPlansDir(root));
      const found = registry.packs.get(name);
      if (found) return found;
    } catch {
      /* fixtures and bare document trees fall back to the shipped pack */
    }
  }
  return loadPack(undefined, name);
}

const typeWithSuffix = (pack: Pack, suffix: string) =>
  pack.types.find((t) => t.files?.endsWith(suffix));

/** The machine document type, found by its declared file form rather than by name. */
export function machineDocumentType(pack: Pack): Pack["types"][number] {
  const type = typeWithSuffix(pack, ".machine.md");
  if (!type) throw new Error("ops pack declares no machine document type");
  return type;
}

const targetCollectionType = (pack: Pack) =>
  pack.types.find((t) => t.workspace_collection !== undefined);

export type EdgeKind = string;

export type MachineKind = string;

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
  /** the pack the document seam used — validation stays on the same pack */
  pack?: Pack;
  machine?: Machine;
  /** markdown body — free notes for the human */
  body?: string;
  error?: string;
  /** TE-0670: findings the superglobal merge collected for this file */
  findings?: Finding[];
}

/** Split `---\n<yaml>\n---\n<body>` — the shape every .machine.md/.env.md file has. */
export function splitFrontmatter(text: string, file: string): { fm: unknown; body: string } {
  const m = /^---\r?\n/.exec(text);
  if (!m) throw new Error(`${file}: missing frontmatter (expected leading '---')`);
  const rest = text.slice(m[0].length);
  const end = /^---[ \t]*\r?\n/m.exec(rest) ?? /^---[ \t]*$/m.exec(rest);
  if (!end) throw new Error(`${file}: unterminated frontmatter`);
  return {
    fm: YAML.parse(rest.slice(0, end.index)) ?? {},
    body: rest.slice(end.index + end[0].length),
  };
}

/** Recursive merge — override object values replace the shared file's; arrays replace whole. */
function deepMerge(base: unknown, over: unknown): unknown {
  if (over === undefined) return base;
  if (Array.isArray(over) || typeof over !== "object" || over === null) return over;
  if (typeof base !== "object" || base === null || Array.isArray(base)) return over;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>))
    out[k] = deepMerge(out[k], v);
  return out;
}

/** Rebuild the markdown body the document parser split into preamble and sections. */
export function documentBody(node: {
  preamble: string;
  sections: { heading: string; body: string }[];
}): string {
  return (
    node.preamble +
    node.sections
      .map(
        (section) => `## ${section.heading}
${section.body}`,
      )
      .join("")
  );
}

/** Load every `<root>/machines/*.machine.md`, with `<id>.machine.local` overrides merged. */
export function loadMachines(root: string, opts: { home?: string } = {}): LoadedMachine[] {
  const pack = workspacePack(root, "ops");
  const type = machineDocumentType(pack);
  const ctx = machineMergeContext(root, opts.home);
  // the .machine.local overrides live in machines/ next to the glob — their
  // stats join the signature even though the document glob does not match them;
  // under the merge the superglobal machines/ tree is part of the signature too
  const sigParts = [
    documentTreeSignature(root, type.files ?? ""),
    directorySignature(root, join(root, "machines")),
  ];
  if (ctx.merge && ctx.superRoot !== undefined) {
    sigParts.push(
      documentTreeSignature(ctx.superRoot, type.files ?? ""),
      directorySignature(ctx.superRoot, join(ctx.superRoot, "machines")),
    );
  }
  return cachedDocuments(`machines:${root}`, pack, sigParts.join(";"), () =>
    scanMachinesMerged(root, pack, type, ctx),
  );
}

function scanMachinesMerged(
  root: string,
  pack: Pack,
  type: Pack["types"][number],
  ctx: MachineMergeContext,
): LoadedMachine[] {
  if (ctx.merge && ctx.superRoot !== undefined) {
    return scanMergedMachines(root, ctx.superRoot, pack, type);
  }
  const out = scanMachines(root, pack, type);
  if (ctx.isSuper) {
    // the superglobal workspace's own validate: workspace fields sitting in
    // a base file are reported here — every project merge ignores them (3c)
    for (const f of superglobalBaseFindings(root, out)) {
      const l = out.find((x) => x.file === f.path);
      if (l) (l.findings ??= []).push(f);
      else out.push({ file: f.path ?? "machines/", pack, findings: [f] });
    }
  }
  return out;
}

function scanMachines(root: string, pack: Pack, type: Pack["types"][number]): LoadedMachine[] {
  const out: LoadedMachine[] = [];
  for (const scanned of scanDocumentFiles(root, pack, type)) {
    const rel = scanned.file;
    try {
      if (!scanned.node) throw new Error(scanned.error ?? "document does not parse");
      const localFile = join(root, "machines", `${scanned.fileId}.machine.local`);
      const over = existsSync(localFile)
        ? (YAML.parse(readFileSync(localFile, "utf8")) ?? {})
        : undefined;
      const merged = deepMerge(scanned.node.source, over) as Record<string, unknown>;
      if (merged.id === undefined) merged.id = scanned.fileId;
      const parsed = Machine.safeParse(merged);
      if (parsed.success)
        out.push({ file: rel, pack, machine: parsed.data, body: documentBody(scanned.node) });
      else
        out.push({
          file: rel,
          error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        });
    } catch (e) {
      out.push({ file: rel, pack, error: (e as Error).message.split("\n")[0] });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * TE-0670 / GLOBAL-WORKSPACE §3 — the superglobal machine merge.       *
 * A `machine_merge: true` project reads machines/<id>.machine.md as an  *
 * overlay: the superglobal base supplies the shared facts, the overlay  *
 * supplies apps, deploy edges, folders, databases, project rules and    *
 * tier/roles overrides. Every caller of loadMachines sees the merged    *
 * node; the merge never runs without both the registry entry and the   *
 * project flag, so unmigrated workspaces keep self-contained machines.  *
 * ------------------------------------------------------------------ */

/** home resolution shared with the registry readers: explicit, TEAMENGAGE_HOME, OS home. */
const opsBaseHome = (home?: string) => home ?? process.env.TEAMENGAGE_HOME ?? homedir();

export interface MachineMergeContext {
  /** task root of the registered superglobal workspace — its machines/ dir holds the bases */
  superRoot?: string;
  /** the project machine_merge flag AND a registered superglobal entry — section 3 applies */
  merge: boolean;
  /** this root IS the registered superglobal workspace — its files are bases, never overlays */
  isSuper: boolean;
}

function plansDirOf(root: string): string | undefined {
  try {
    return findPlansDir(root);
  } catch {
    return undefined;
  }
}

/**
 * Where the superglobal merge stands for `root` (a workspace/task root):
 * the one registered superglobal entry, this workspace's machine_merge
 * flag, and whether root is the superglobal workspace itself. No
 * registry entry or no flag → today's self-contained machines (3c).
 */
export function machineMergeContext(root: string, home?: string): MachineMergeContext {
  const base = opsBaseHome(home);
  let sg: [string, WorkspaceRegistryEntry] | undefined;
  try {
    sg = superglobalEntry(loadRegistry(base));
  } catch {
    return { merge: false, isSuper: false };
  }
  if (!sg) return { merge: false, isSuper: false };
  const superRoot = resolve(expandTilde(sg[1].root, base));
  const absRoot = resolve(root);
  const sgPlans = plansDirOf(superRoot);
  if (absRoot === superRoot || (sgPlans !== undefined && absRoot === sgPlans)) {
    return { superRoot, merge: false, isSuper: true };
  }
  let merge = false;
  const plans = plansDirOf(absRoot);
  if (plans !== undefined) {
    try {
      merge = loadWorkspaceConfig(plans).machine_merge === true;
    } catch {
      /* an unreadable workspace.yaml never turns the merge on */
    }
  }
  return { superRoot, merge, isSuper: false };
}

/** fields only the superglobal side may hold — an overlay copy is ignored with a warning (3a) */
const SUPERGLOBAL_FIELDS = new Set([
  "aliases",
  "title",
  "host",
  "mount",
  "hostnames",
  "ip",
  "kind",
  "sys",
  "runner",
  "ssh",
  "listeners",
  "hardware",
  "handled_by",
]);

/** fields a project overlay may hold — tier/roles ride along as base defaults the overlay may override (3a) */
const OVERLAY_FIELDS = new Set(["id", "apps", "folders", "databases", "rules", "tier", "roles"]);

const edgeKindOf = (e: unknown): string =>
  e !== null && typeof e === "object" ? String((e as Record<string, unknown>).kind ?? "") : "";
const edgeToOf = (e: unknown): string =>
  e !== null && typeof e === "object" ? String((e as Record<string, unknown>).to ?? "") : "";

const overlayFinding = (path: string, message: string, severity: Finding["severity"] = "warning"): Finding => ({
  severity,
  kind: "ops_machine_overlay",
  path,
  message,
});

/** One side of the merge — a .machine.md plus its .machine.local, raw frontmatter kept. */
interface MachineSideDoc {
  /** task-folder-relative path, e.g. machines/rpi5.machine.md */
  file: string;
  fileId: string;
  /** the .machine.local's task-folder-relative path — for finding paths */
  localFile: string;
  /** frontmatter fields; undefined when the document does not parse */
  source?: Record<string, unknown>;
  node?: DocumentNodeData;
  error?: string;
  /** raw .machine.local yaml */
  local?: Record<string, unknown>;
}

function scanMachineSide(root: string, pack: Pack, type: Pack["types"][number]): MachineSideDoc[] {
  const out: MachineSideDoc[] = [];
  for (const scanned of scanDocumentFiles(root, pack, type)) {
    const localFile = join(root, "machines", `${scanned.fileId}.machine.local`);
    let local: Record<string, unknown> | undefined;
    try {
      if (existsSync(localFile)) local = (YAML.parse(readFileSync(localFile, "utf8")) ?? {}) as Record<string, unknown>;
    } catch {
      /* an unreadable .machine.local merges nothing */
    }
    out.push({
      file: scanned.file,
      fileId: scanned.fileId,
      localFile: `machines/${scanned.fileId}.machine.local`,
      source: scanned.node?.source as Record<string, unknown> | undefined,
      node: scanned.node,
      error: scanned.error,
      local,
    });
  }
  return out;
}

const sideId = (s: MachineSideDoc) => kebab(String(s.source?.id ?? s.fileId));

/**
 * The base side as a project sees it: overlay-only fields drop silently
 * (they are ignored in every project — 3c), deploy edges drop, `runner`
 * drops (it lives only in the superglobal .machine.local). The local
 * file keeps `runner` — that is its one legal home.
 */
function baseFieldsForProject(source: Record<string, unknown> | undefined, isLocal: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(source ?? {}) };
  for (const k of ["apps", "folders", "databases"]) delete out[k];
  if (!isLocal) delete out.runner;
  if (Array.isArray(out.edges)) out.edges = out.edges.filter((e) => edgeKindOf(e) !== "deploy");
  return out;
}

/**
 * The overlay side: only the overlay fields survive. Every other key is
 * ignored and reported — a known superglobal field gets the spec's
 * message, anything else is "not an overlay field". `env` is the
 * .machine.local pin env.ts reads raw — dropped silently, never a
 * machine field.
 */
function overlayFieldsForProject(
  source: Record<string, unknown> | undefined,
  path: string,
  findings: Finding[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source ?? {})) {
    if (k === "edges" && Array.isArray(v)) {
      const deploy: unknown[] = [];
      for (const e of v) {
        if (edgeKindOf(e) === "deploy") deploy.push(e);
        else
          findings.push(
            overlayFinding(
              path,
              `edge '${edgeToOf(e) || "?"}' of kind '${edgeKindOf(e) || "?"}' is a superglobal edge — set it in the superglobal workspace`,
            ),
          );
      }
      if (deploy.length) out.edges = deploy;
      continue;
    }
    if (OVERLAY_FIELDS.has(k)) {
      out[k] = v;
      continue;
    }
    if (k === "env") continue;
    findings.push(
      overlayFinding(
        path,
        SUPERGLOBAL_FIELDS.has(k)
          ? `'${k}' is a superglobal field — set it in the superglobal workspace`
          : `'${k}' is not an overlay field — move it to the superglobal workspace`,
      ),
    );
  }
  return out;
}

/** One merged machine — the fields the project Index and loadMachines share. */
export interface MergedMachineDoc {
  /** resolved kebab id */
  id: string;
  /** project-relative path — the overlay file, else the base's machines/ path */
  path: string;
  /** merged frontmatter fields, pre-schema */
  fields: Record<string, unknown>;
  /** keys stored across the base and overlay documents */
  storedFields: Set<string>;
  preamble: string;
  sections: Section[];
  /** validate findings the merge collected for this node */
  findings: Finding[];
  /** true when no usable superglobal base exists — not a machine node (3c) */
  orphan?: boolean;
}

/** rules concatenate base-first with exact duplicates dropped (3d). */
function mergeRuleLists(base: unknown, over: unknown): unknown[] {
  const out: unknown[] = Array.isArray(base) ? [...base] : [];
  for (const r of Array.isArray(over) ? over : []) if (!out.includes(r)) out.push(r);
  return out;
}

function mergeMachineDoc(base: MachineSideDoc, overlay: MachineSideDoc | undefined): MergedMachineDoc {
  const findings: Finding[] = [];
  if (overlay?.error !== undefined)
    findings.push(overlayFinding(overlay.file, `overlay does not parse: ${overlay.error}`, "error"));
  const baseFm = deepMerge(
    baseFieldsForProject(base.source, false),
    baseFieldsForProject(base.local, true),
  ) as Record<string, unknown>;
  const overFm = overlay
    ? (deepMerge(
        overlayFieldsForProject(overlay.source, overlay.file, findings),
        overlayFieldsForProject(overlay.local, overlay.localFile, findings),
      ) as Record<string, unknown>)
    : {};
  const fields: Record<string, unknown> = { ...baseFm };
  for (const [k, v] of Object.entries(overFm)) {
    if (k === "edges" || k === "rules") continue;
    fields[k] = v;
  }
  fields.edges = [
    ...(Array.isArray(baseFm.edges) ? baseFm.edges : []),
    ...(Array.isArray(overFm.edges) ? overFm.edges : []),
  ];
  fields.rules = mergeRuleLists(baseFm.rules, overFm.rules);
  if (fields.id === undefined) fields.id = base.fileId;
  const storedFields = new Set<string>([
    ...Object.keys(base.source ?? {}),
    ...Object.keys(base.local ?? {}),
    ...Object.keys(overlay?.source ?? {}),
    ...Object.keys(overlay?.local ?? {}),
  ]);
  return {
    id: sideId(base),
    path: overlay?.file ?? base.file,
    fields,
    storedFields,
    preamble: (base.node?.preamble ?? "") + (overlay?.node?.preamble ?? ""),
    sections: [...(base.node?.sections ?? []), ...(overlay?.node?.sections ?? [])],
    findings,
  };
}

function orphanMachineDoc(overlay: MachineSideDoc): MergedMachineDoc {
  const id = sideId(overlay);
  return {
    id,
    path: overlay.file,
    fields: {},
    storedFields: new Set(Object.keys(overlay.source ?? {})),
    preamble: overlay.node?.preamble ?? "",
    sections: overlay.node?.sections ?? [],
    findings: [
      ...(overlay.error !== undefined
        ? [overlayFinding(overlay.file, `overlay does not parse: ${overlay.error}`, "error" as const)]
        : []),
      overlayFinding(
        overlay.file,
        `overlay for '${id}' has no superglobal machine — run te superglobal import, or add ${id} to the superglobal workspace`,
        "error",
      ),
    ],
    orphan: true,
  };
}

/**
 * The merged machine set of a `machine_merge: true` project: every
 * superglobal base (with its overlay when the project has one) plus an
 * orphan entry per overlay that has no base. Overlay duplicates for one
 * id each merge with the base, so the pack's unique_node rule still
 * reports them.
 */
function mergeMachineSet(
  root: string,
  superRoot: string,
  pack: Pack,
  type: Pack["types"][number],
): MergedMachineDoc[] {
  const bases = scanMachineSide(superRoot, pack, type);
  const overlays = scanMachineSide(root, pack, type);
  const baseById = new Map<string, MachineSideDoc[]>();
  for (const b of bases) {
    if (b.source === undefined) continue; // an unparseable base reads as absent — the superglobal validate reports it
    const id = sideId(b);
    baseById.set(id, [...(baseById.get(id) ?? []), b]);
  }
  const overById = new Map<string, MachineSideDoc[]>();
  for (const o of overlays) {
    const id = sideId(o);
    overById.set(id, [...(overById.get(id) ?? []), o]);
  }
  const out: MergedMachineDoc[] = [];
  for (const [id, bs] of baseById) {
    const ovs = overById.get(id) ?? [];
    overById.delete(id);
    for (const b of bs) for (const o of ovs.length ? ovs : [undefined]) out.push(mergeMachineDoc(b, o));
  }
  for (const ovs of overById.values()) for (const o of ovs) out.push(orphanMachineDoc(o));
  return out.sort((a, b) => a.id.localeCompare(b.id) || a.path.localeCompare(b.path));
}

function scanMergedMachines(
  root: string,
  superRoot: string,
  pack: Pack,
  type: Pack["types"][number],
): LoadedMachine[] {
  const out: LoadedMachine[] = [];
  for (const doc of mergeMachineSet(root, superRoot, pack, type)) {
    if (doc.orphan) {
      out.push({ file: doc.path, pack, findings: doc.findings });
      continue;
    }
    const parsed = Machine.safeParse(doc.fields);
    const body = documentBody({ preamble: doc.preamble, sections: doc.sections });
    if (parsed.success)
      out.push({ file: doc.path, pack, machine: parsed.data, body, findings: doc.findings });
    else
      out.push({
        file: doc.path,
        pack,
        error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        findings: doc.findings,
      });
  }
  return out;
}

/**
 * The superglobal workspace's own validate (3c): a base file holding a
 * workspace field — apps, folders, databases, a deploy edge, `runner` in
 * the shared file — is reported here; every project merge ignores it.
 */
function superglobalBaseFindings(root: string, loaded: LoadedMachine[]): Finding[] {
  const findings: Finding[] = [];
  const dir = join(root, "machines");
  for (const l of loaded) {
    const m = l.machine;
    if (!m) continue;
    for (const f of ["apps", "folders", "databases"] as const) {
      if (m[f].length)
        findings.push(
          overlayFinding(l.file, `'${f}' is a workspace field — move it to a project overlay`),
        );
    }
    for (const e of m.edges.filter((x) => edgeKindOf(x) === "deploy")) {
      findings.push(
        overlayFinding(l.file, `deploy edge '${edgeToOf(e) || "?"}' is a workspace edge — move it to a project overlay`),
      );
    }
    // `runner` is legal in .machine.local — the merged doc cannot tell
    // where it came from, so check the shared file's own frontmatter
    let fmRunner = false;
    try {
      const fm = splitFrontmatter(readFileSync(join(root, l.file), "utf8"), l.file).fm;
      fmRunner = (fm as Record<string, unknown> | undefined)?.runner === true;
    } catch {
      /* an unreadable file already has a parse finding */
    }
    if (fmRunner)
      findings.push(
        overlayFinding(l.file, `'runner' is per-computer — set it in machines/${m.id}.machine.local, not the shared file`),
      );
  }
  // .machine.local files are not documents — scan them raw for the same
  // workspace fields; `runner` is their one legal overlay-side addition
  let names: string[] = [];
  try {
    names = readdirSyncSafe(dir).filter((n) => n.endsWith(".machine.local"));
  } catch {
    /* no machines dir */
  }
  for (const name of names) {
    const path = `machines/${name}`;
    let data: Record<string, unknown>;
    try {
      data = (YAML.parse(readFileSync(join(dir, name), "utf8")) ?? {}) as Record<string, unknown>;
    } catch {
      continue;
    }
    for (const f of ["apps", "folders", "databases"] as const) {
      if (data[f] !== undefined)
        findings.push(overlayFinding(path, `'${f}' is a workspace field — move it to a project overlay`));
    }
    if (Array.isArray(data.edges)) {
      for (const e of data.edges) {
        if (edgeKindOf(e) === "deploy")
          findings.push(overlayFinding(path, `deploy edge '${edgeToOf(e) || "?"}' is a workspace edge — move it to a project overlay`));
      }
    }
  }
  return findings;
}

function readdirSyncSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The merged machine nodes a `machine_merge: true` project Index holds
 * (GLOBAL-WORKSPACE 3f): every superglobal base becomes a node — a
 * base-only machine shows with no apps — and each overlay merges into
 * its base's node. Returns undefined when the merge does not apply, so
 * the caller falls back to the plain document scan.
 */
export function mergedScopeDocuments(
  taskFolder: string,
  pack: Pack,
  type: Pack["types"][number],
  home?: string,
): MergedMachineDoc[] | undefined {
  let machineType: Pack["types"][number];
  try {
    machineType = machineDocumentType(pack);
  } catch {
    return undefined;
  }
  if (type.id !== machineType.id) return undefined;
  const ctx = machineMergeContext(taskFolder, home);
  if (!ctx.merge || ctx.superRoot === undefined) return undefined;
  return mergeMachineSet(taskFolder, ctx.superRoot, pack, type).filter((d) => !d.orphan);
}

/**
 * Validation nodes for the pack-rule evaluator. Normalized zod output is
 * deliberate: the legacy defaults are part of the ops document semantics,
 * while the rule mechanics and vocabulary stay pack-owned.
 */
function validationNode(
  id: string,
  type: string,
  pack: Pack,
  path: string,
  fields: Record<string, unknown>,
): ValidationNode {
  return { id, type, pack: pack.name, path, fields };
}

export function machineNodes(loaded: LoadedMachine[], pack: Pack): ValidationNode[] {
  const type = machineDocumentType(pack);
  return loaded.flatMap((l) =>
    l.machine
      ? [
          validationNode(
            l.machine.id,
            type.id,
            pack,
            l.file,
            l.machine as unknown as Record<string, unknown>,
          ),
        ]
      : [],
  );
}

function parseErrorFindings(
  loaded: LoadedMachine[],
  label: string,
  kind: Finding["kind"],
): Finding[] {
  return loaded.flatMap((l) => {
    // an orphan overlay carries merge findings but no parse error (TE-0670)
    if (l.machine || l.error === undefined) return [];
    return [
      {
        severity: "error" as const,
        kind,
        path: l.file,
        message: `${label} ${l.file} does not parse: ${l.error}`,
      },
    ];
  });
}

/**
 * The semantic checks `te validate` runs on every machine file (GL-0286):
 * load errors, duplicate ids, an ssh field that is not a reference (a
 * password or private key text), an edge kind outside the list, an edge
 * to an unknown machine. The checks are the ops pack's declared validation
 * rules; this adapter supplies the normalized document nodes.
 */
export function machineFindings(loaded: LoadedMachine[]): Finding[] {
  const pack = loaded.find((l) => l.pack)?.pack ?? workspacePack(undefined, "ops");
  const nodes = machineNodes(loaded, pack);
  const type = machineDocumentType(pack);
  return [
    ...loaded.flatMap((l) => l.findings ?? []),
    ...parseErrorFindings(loaded, machineDocumentType(pack).id, "ops_machine"),
    ...validationRuleFindings([pack], nodes).filter((finding) => {
      const node = nodes.find((x) => x.id === finding.item);
      return node?.type === type.id;
    }),
  ];
}

/**
 * te validate check (GL-0287): a target's machine must exist in
 * machines/ and its app must be in that machine's apps list.
 */
export function targetMachineFindings(
  targets: Readonly<Record<string, { machine?: string; app?: string; version_match?: string }>>,
  loaded: LoadedMachine[],
): Finding[] {
  const pack = loaded.find((l) => l.pack)?.pack ?? workspacePack(undefined, "ops");
  const targetType = targetCollectionType(pack);
  if (!targetType) return [];
  const machines = machineNodes(loaded, pack);
  const nodes = [
    ...machines,
    ...Object.entries(targets).map(([id, value]) =>
      validationNode(id, targetType.id, pack, "workspace.yaml", value as Record<string, unknown>),
    ),
  ];
  const targetIds = new Set(Object.keys(targets));
  return validationRuleFindings([pack], nodes).filter(
    (finding) => finding.item !== undefined && targetIds.has(finding.item),
  );
}
