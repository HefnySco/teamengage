import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { Finding } from "../validate/validate.js";
import { scanDocumentFiles } from "../files/documents.js";
import { findPlansDir } from "../config/config.js";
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
export function loadMachines(root: string): LoadedMachine[] {
  const pack = workspacePack(root, "ops");
  const type = machineDocumentType(pack);
  // the .machine.local overrides live in machines/ next to the glob — their
  // stats join the signature even though the document glob does not match them
  const sig = [
    documentTreeSignature(root, type.files ?? ""),
    directorySignature(root, join(root, "machines")),
  ].join(";");
  return cachedDocuments(`machines:${root}`, pack, sig, () => scanMachines(root, pack, type));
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
  return loaded.flatMap((l) =>
    l.machine
      ? []
      : [
          {
            severity: "error" as const,
            kind,
            path: l.file,
            message: `${label} ${l.file} does not parse: ${l.error}`,
          },
        ],
  );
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
