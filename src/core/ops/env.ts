import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import YAML from "yaml";
import type { Finding } from "../validate/validate.js";
import { documentBody, kebab, machineDocumentType, workspacePack } from "./machine.js";
import { scanDocumentFiles } from "../files/documents.js";
import { validationRuleFindings, type ValidationNode } from "../validate/rules.js";
import { runnerMachine } from "./runner.js";
import { cachedDocuments, documentTreeSignature } from "./doccache.js";

/**
 * Envs (DESIGN §14): one `envs/<id>.env.md` file per diagram — a group of
 * machines with positions, the reach edges that are true in that place,
 * and the expected network (wifi names). One machine can be in many
 * envs (ENV home, ENV work, ENV all). Env files carry no status and no
 * claim — they are documents, like task files.
 */

const envDocumentType = (pack: ReturnType<typeof workspacePack>) => {
  const type = pack.types.find((t) => t.files?.endsWith(".env.md"));
  if (!type) throw new Error("ops pack declares no env document type");
  return type;
};

export type ReachVia = string;

export const EnvMachine = z.object({
  id: z.string().min(1).transform(kebab),
  row: z.number().int().default(0),
  col: z.number().int().default(0),
});

export const EnvReach = z.object({
  from: z.string().min(1).transform(kebab),
  to: z.string().min(1).transform(kebab),
  via: z.string().min(1), // checked against the pack-declared member_in rule as a finding
  /** false = the edge is not expected in this env — the probe answers not_expected and runs nothing */
  expected: z.boolean().optional(),
  note: z.string().optional(),
});

export const Env = z.object({
  id: z.string().min(1).transform(kebab),
  title: z.string().optional(),
  /** wifi/network names where this env is the expected topology */
  network: z.array(z.string()).default([]),
  machines: z.array(EnvMachine).default([]),
  reach: z.array(EnvReach).default([]),
});
export type Env = z.infer<typeof Env>;

/** One `envs/*.env.md` — parsed env or its load error. */
export interface LoadedEnv {
  /** workspace-relative path, e.g. envs/home.env.md */
  file: string;
  /** the pack the document seam used — validation stays on the same pack */
  pack?: ReturnType<typeof workspacePack>;
  env?: Env;
  body?: string;
  error?: string;
}

/** Load every `<root>/envs/*.env.md`. Missing dir means no envs. */
export function loadEnvs(root: string): LoadedEnv[] {
  const pack = workspacePack(root, "ops");
  const type = envDocumentType(pack);
  return cachedDocuments(
    `envs:${root}`,
    pack,
    documentTreeSignature(root, type.files ?? ""),
    () => scanEnvs(root, pack, type),
  );
}

function scanEnvs(root: string, pack: ReturnType<typeof workspacePack>, type: ReturnType<typeof envDocumentType>): LoadedEnv[] {
  const out: LoadedEnv[] = [];
  for (const scanned of scanDocumentFiles(root, pack, type)) {
    const rel = scanned.file;
    try {
      if (!scanned.node) throw new Error(scanned.error ?? "document does not parse");
      const raw = { ...scanned.node.source };
      if (raw.id === undefined) raw.id = scanned.fileId;
      const parsed = Env.safeParse(raw);
      if (parsed.success)
        out.push({ file: rel, pack, env: parsed.data, body: documentBody(scanned.node) });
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
 * The semantic checks `te validate` runs on every env file (GL-0286):
 * load errors, duplicate ids, an unknown machine id in machines or
 * reach, a via outside the list. The checks are the ops pack's declared
 * validation rules over the kernel document data.
 */
export function envFindings(loaded: LoadedEnv[], machineIds: ReadonlySet<string>): Finding[] {
  const pack = loaded.find((l) => l.pack)?.pack ?? workspacePack(undefined, "ops");
  const envType = envDocumentType(pack);
  const machineType = machineDocumentType(pack);
  const nodes: ValidationNode[] = [
    ...[...machineIds].map((id) => ({
      id,
      type: machineType.id,
      pack: pack.name,
      path: `machines/${id}.machine.md`,
      fields: { id },
    })),
    ...loaded.flatMap((l) =>
      l.env
        ? [
            {
              id: l.env.id,
              type: envType.id,
              pack: pack.name,
              path: l.file,
              fields: l.env as unknown as Record<string, unknown>,
            },
          ]
        : [],
    ),
  ];
  return [
    ...loaded.flatMap((l) =>
      l.env
        ? []
        : [
            {
              severity: "error" as const,
              kind: "ops_env" as const,
              path: l.file,
              message: `env ${l.file} does not parse: ${l.error}`,
            },
          ],
    ),
    ...validationRuleFindings([pack], nodes).filter((finding) =>
      loaded.some((l) => l.env?.id === finding.item),
    ),
  ];
}

/**
 * The active env (GL-0288/0289): a manual `env:` pin in the runner
 * machine's .machine.local wins; else the env whose `network:` list holds
 * the current wifi name; else none. Shared by the CLI (te env) and the
 * daemon (the active flag on the machines API) — lives here so the
 * daemon never imports from cli/.
 */
export function wifiName(): string {
  try {
    return execFileSync("iwgetid", ["-r"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    }).trim();
  } catch {
    /* no iwgetid or not on wifi */
  }
  try {
    const out = execFileSync("nmcli", ["-t", "-f", "ACTIVE,SSID", "dev", "wifi"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    return (
      out
        .split("\n")
        .find((l) => l.startsWith("yes:"))
        ?.slice(4) ?? ""
    );
  } catch {
    return "";
  }
}

/** The `env:` pinned in the runner machine's .machine.local — raw read; the Machine schema strips it. */
export function runnerLocalFile(
  root: string,
): { file: string; data: Record<string, unknown> } | undefined {
  const m = runnerMachine(root, hostname());
  if (!m) return undefined;
  const file = join(root, "machines", `${m.id}.machine.local`);
  if (!existsSync(file)) return { file, data: {} };
  const data = (YAML.parse(readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>;
  return { file, data };
}

/** The active env: manual pin in the runner's .machine.local, else wifi-name match. */
export function currentEnv(
  root: string,
  envs: LoadedEnv[],
  wifi: string | undefined,
): { env?: Env; how: "manual" | "wifi" | "none" } {
  const pinned = runnerLocalFile(root)?.data.env;
  if (typeof pinned === "string") {
    return {
      env: envs.flatMap((l) => (l.env ? [l.env] : [])).find((e) => e.id === pinned),
      how: "manual",
    };
  }
  if (wifi) {
    const hit = envs.flatMap((l) => (l.env ? [l.env] : [])).find((e) => e.network.includes(wifi));
    if (hit) return { env: hit, how: "wifi" };
  }
  return { how: "none" };
}

/**
 * Can `from` reach `to` in this env (GL-0337)? Same machine or a target
 * with no machine is local; no runner or no selected env means there is
 * nothing to decide with — today's behaviour (the probe runs) stays.
 * Only expected edges count: an expected:false edge documents a link
 * that is down in this env.
 */
export function reachableFrom(
  env: Env | undefined,
  from: string | undefined,
  to: string | undefined,
): boolean {
  if (!to || !from || kebab(from) === to) return true;
  if (!env) return true;
  return env.reach.some((r) => r.from === kebab(from) && r.to === to && r.expected !== false);
}

/** Pin an env in the runner machine's .machine.local — returns the file written. */
export function setEnvPin(root: string, envId: string): string | undefined {
  const local = runnerLocalFile(root);
  if (!local) return undefined;
  local.data.env = kebab(envId);
  writeFileSync(local.file, YAML.stringify(local.data));
  return local.file;
}
