import { z } from "zod";
import type { Finding } from "../validate/validate.js";
import { scanDocumentFiles } from "../files/documents.js";
import { workspacePack } from "./machine.js";
import { validationRuleFindings, type ValidationNode } from "../validate/rules.js";
import { cachedDocuments, documentTreeSignature } from "./doccache.js";

/**
 * Playbooks (DESIGN §14): permanent ordered step lists for repeatable
 * operations — deploys, syncs. `<root>/ops/<name>.playbook.yaml`, synced
 * with the plans repo. The daemon validates and records; `te ops exec`
 * runs the commands — it never executes playbook commands itself.
 */

const hookPhaseValues = (): [string, string, ...string[]] => {
  const pack = workspacePack(undefined, "ops");
  const values: string[] = [];
  for (const relation of pack.relations ?? []) {
    for (const value of relation.instance_fields?.phase?.values ?? []) {
      if (!values.includes(value)) values.push(value);
    }
  }
  if (values.length < 2) throw new Error("ops pack declares fewer than two hook phases");
  return values as [string, string, ...string[]];
};
export const StepKind = z.enum(["cmd", "check", "agent", "gate"]);
export type StepKind = z.infer<typeof StepKind>;

export const PlaybookStep = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  kind: StepKind.default("cmd"),
  /** shell — required on cmd/check, forbidden on agent/gate (checked as findings) */
  run: z.string().optional(),
  /** step working dir, resolved against the playbook cwd — hook steps carry their App's */
  cwd: z.string().optional(),
  expect_exit: z.number().int().default(0),
  /** duration string like 10m, 30s */
  timeout: z.string().default("10m"),
  /** fail: the job fails. stop: the job ends stopped — checked, nothing to do */
  on_fail: z.enum(["fail", "stop"]).default("fail"),
  /** an optional step may be skipped, with a recorded reason */
  optional: z.boolean().default(false),
  /** shell run by te ops rollback in reverse order */
  rollback: z.string().optional(),
  /** markdown for agent/gate steps */
  instruction: z.string().optional(),
});
export type PlaybookStep = z.infer<typeof PlaybookStep>;

export const PlaybookParam = z.object({
  name: z.string().min(1),
  default: z.string().optional(),
  required: z.boolean().default(false),
});
export type PlaybookParam = z.infer<typeof PlaybookParam>;

export const Playbook = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  /** default target id from workspace.yaml targets: */
  target: z.string().optional(),
  /** who may start a job — default human */
  start: z.enum(["human", "agent"]).default("human"),
  /** least agent tier that may start it (when start: agent) */
  min_tier: z.enum(["light", "standard", "heavy"]).optional(),
  /** step working directory — default the workspace root */
  cwd: z.string().optional(),
  params: z.array(PlaybookParam).default([]),
  /** env names whose values are masked in posted output */
  secret_env: z.array(z.string()).default([]),
  /** the repos the job deploys — paths (workspace-relative or absolute); the daemon records each HEAD+dirty at start */
  repos: z.array(z.string()).default([]),
  /** step id whose last non-empty output line becomes the deployed version */
  version_from: z.string().optional(),
  /** tool-App hooks — {to, phase} edge objects; the job expands each to a cmd step at start (TE-0332) */
  hooks: z
    .array(
      z.object({
        to: z.string().min(1),
        phase: z
          .string()
          .min(1)
          .refine((value) => hookPhaseValues().includes(value), { message: "unknown hook phase" }),
      }),
    )
    .default([]),
  steps: z.array(PlaybookStep).min(1),
});
export type Playbook = z.infer<typeof Playbook>;

/** One `ops/*.playbook.yaml` — either a parsed playbook or its load error. */
export interface LoadedPlaybook {
  /** workspace-relative path, e.g. ops/auth-shadow-deploy.playbook.yaml */
  file: string;
  /** the pack the document seam used — validation stays on the same pack */
  pack?: ReturnType<typeof workspacePack>;
  /** sha256 of the file text — the value a job pins at start */
  sha256: string;
  playbook?: Playbook;
  error?: string;
}

const playbookDocumentType = (pack: ReturnType<typeof workspacePack>) => {
  const type = pack.types.find(
    (t) => t.document?.sha256 !== undefined && t.files?.endsWith(".playbook.yaml"),
  );
  if (!type) throw new Error("ops pack declares no playbook document type");
  return type;
};

/** Load every `<root>/ops/*.playbook.yaml`. Missing dir means no playbooks. */
export function loadPlaybooks(root: string): LoadedPlaybook[] {
  const pack = workspacePack(root, "ops");
  const type = playbookDocumentType(pack);
  return cachedDocuments(
    `playbooks:${root}`,
    pack,
    documentTreeSignature(root, type.files ?? ""),
    () => scanPlaybooks(root, pack, type),
  );
}

function scanPlaybooks(
  root: string,
  pack: ReturnType<typeof workspacePack>,
  type: ReturnType<typeof playbookDocumentType>,
): LoadedPlaybook[] {
  const out: LoadedPlaybook[] = [];
  for (const scanned of scanDocumentFiles(root, pack, type)) {
    const rel = scanned.file;
    const sha256 = scanned.sha256 ?? "";
    try {
      if (!scanned.node) throw new Error(scanned.error ?? "document does not parse");
      const parsed = Playbook.safeParse(scanned.node.source);
      if (parsed.success) out.push({ file: rel, pack, sha256, playbook: parsed.data });
      else
        out.push({
          file: rel,
          sha256,
          error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        });
    } catch (e) {
      out.push({ file: rel, pack, sha256, error: (e as Error).message.split("\n")[0] });
    }
  }
  return out;
}

/**
 * The semantic checks `te validate` runs on every playbook (GL-0268): an
 * unknown target, duplicate step ids, a gate/agent step with run, a
 * cmd/check step without run, an unknown version_from. Load errors are
 * findings too — a playbook that does not parse can't produce a job. The
 * semantic checks are the ops pack's declared validation rules over the
 * normalized document nodes.
 */
export function playbookFindings(
  loaded: LoadedPlaybook[],
  targets: Readonly<Record<string, unknown>>,
): Finding[] {
  const pack = loaded.find((l) => l.pack)?.pack ?? workspacePack(undefined, "ops");
  const playbookType = playbookDocumentType(pack);
  const targetType = pack.types.find((t) => t.workspace_collection !== undefined);
  if (!targetType) throw new Error("ops pack declares no workspace collection type");
  const nodes: ValidationNode[] = [
    ...loaded.flatMap((l) =>
      l.playbook
        ? [
            {
              id: l.playbook.name,
              type: playbookType.id,
              pack: pack.name,
              path: l.file,
              fields: l.playbook as unknown as Record<string, unknown>,
            },
          ]
        : [],
    ),
    ...Object.entries(targets).map(([id, value]) => ({
      id,
      type: targetType!.id,
      pack: pack.name,
      path: "workspace.yaml",
      fields: (value !== null && typeof value === "object" && !Array.isArray(value)
        ? value
        : {}) as Record<string, unknown>,
    })),
  ];
  const playbookIds = new Set(loaded.flatMap((l) => (l.playbook ? [l.playbook.name] : [])));
  return [
    ...loaded.flatMap((l) =>
      l.playbook
        ? []
        : [
            {
              severity: "error" as const,
              kind: "ops_playbook" as const,
              path: l.file,
              message: `playbook ${l.file} does not parse: ${l.error}`,
            },
          ],
    ),
    ...validationRuleFindings([pack], nodes).filter(
      (finding) => finding.item !== undefined && playbookIds.has(finding.item),
    ),
  ];
}
