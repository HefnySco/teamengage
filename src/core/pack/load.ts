import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { KERNEL_PHASES, PackSpec, type PackFrom, type PackTransition } from "./schema.js";

/** The pack is missing, malformed or inconsistent — the daemon refuses to start. */
export class PackError extends Error {}

export interface Pack extends PackSpec {
  /** every declared status id, in pack order */
  statusIds: string[];
  /** statuses marked terminal */
  terminal: Set<string>;
}

/** Expand a `from` spec to the concrete status set it names. */
export function expandFrom(from: PackFrom, statusIds: string[], terminal: Set<string>): Set<string> {
  if (from === "any") return new Set(statusIds);
  if (from === "non_terminal") return new Set(statusIds.filter((s) => !terminal.has(s)));
  if (from === "terminal") return new Set(terminal);
  if (Array.isArray(from)) return new Set(from);
  return new Set(statusIds.filter((s) => !from.not.includes(s)));
}

/** Expand a `to` spec: absent means the status is untouched. */
export function expandTo(t: PackTransition): Set<string> | null {
  if (t.to === undefined) return null;
  return new Set(Array.isArray(t.to) ? t.to : [t.to]);
}

function fail(path: string, msg: string): never {
  throw new PackError(`pack ${path}: ${msg}`);
}

/** Zod parse + semantic checks. Returns the validated pack or throws PackError. */
export function validatePack(raw: unknown, path: string): Pack {
  const parsed = PackSpec.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    fail(path, `invalid — ${issue.path.join(".") || "<root>"}: ${issue.message}`);
  }
  const pack = parsed.data;

  // the phases are the kernel's fixed lifecycle — a phase outside it is unknown
  for (const p of pack.phases) {
    if (!(KERNEL_PHASES as readonly string[]).includes(p)) {
      fail(path, `unknown phase '${p}' — the kernel lifecycle is ${KERNEL_PHASES.join(", ")}`);
    }
  }
  const declaredPhases = new Set(pack.phases);

  const statusIds = pack.statuses.map((s) => s.id);
  const statusSet = new Set(statusIds);
  if (statusSet.size !== statusIds.length) fail(path, "duplicate status ids");
  for (const s of pack.statuses) {
    if (!declaredPhases.has(s.phase)) {
      fail(path, `status '${s.id}' sits on unknown phase '${s.phase}' — declare it under phases:`);
    }
    if (s.phase === "closed" && !s.closed_as) {
      fail(path, `status '${s.id}' is on the closed phase — it needs closed_as (dropped|archived|deleted)`);
    }
  }
  const terminal = new Set(pack.statuses.filter((s) => s.terminal).map((s) => s.id));

  const typeIds = pack.types.map((t) => t.id);
  const typeSet = new Set(typeIds);
  if (typeSet.size !== typeIds.length) fail(path, "duplicate type ids");

  for (const t of pack.transitions) {
    for (const s of expandFrom(t.from, statusIds, terminal)) {
      if (!statusSet.has(s)) fail(path, `transition '${t.action}' runs from undeclared status '${s}'`);
    }
    for (const s of expandTo(t) ?? []) {
      if (!statusSet.has(s)) fail(path, `transition '${t.action}' targets undeclared status '${s}'`);
    }
    for (const ty of t.types ?? []) {
      if (!typeSet.has(ty)) fail(path, `transition '${t.action}' names undeclared type '${ty}'`);
    }
  }

  const turnSets = [pack.turn.human, pack.turn.agent];
  const seen = new Set<string>();
  for (const list of turnSets) {
    for (const s of list) {
      if (!statusSet.has(s)) fail(path, `turn names undeclared status '${s}'`);
      if (seen.has(s)) fail(path, `turn lists status '${s}' twice`);
      seen.add(s);
    }
  }
  for (const s of statusIds) {
    if (!seen.has(s)) fail(path, `status '${s}' is in no turn list — human or agent?`);
  }

  for (const [fname, f] of Object.entries(pack.fields)) {
    if (f.values_ref === "statuses") {
      for (const v of f.values ?? []) {
        if (!statusSet.has(v)) fail(path, `field '${fname}' has value '${v}' outside statuses`);
      }
      if (f.default !== undefined && !statusSet.has(f.default as string)) {
        fail(path, `field '${fname}' default '${f.default}' is not a status`);
      }
    }
    if (f.values_ref === "types") {
      for (const v of f.values ?? []) {
        if (!typeSet.has(v)) fail(path, `field '${fname}' has value '${v}' outside types`);
      }
    }
  }

  return { ...pack, statusIds, terminal };
}

/**
 * Where the pack lives. `TE_PACK_PATH` wins (tests, fixtures); then the
 * source layout (vitest runs from src/) and the built layout (the daemon
 * runs dist/core/pack — the pack file stays in src/packs).
 */
export function packCandidates(name = "teamengage"): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const out: string[] = [];
  if (process.env.TE_PACK_PATH) out.push(process.env.TE_PACK_PATH);
  out.push(join(here, "..", "..", "packs", name, "pack.yaml")); // src/core/pack → src/packs
  out.push(join(here, "..", "..", "..", "src", "packs", name, "pack.yaml")); // dist/core/pack → src/packs
  return out;
}

export function resolvePackPath(name = "teamengage"): string {
  const candidates = packCandidates(name);
  for (const p of candidates) if (existsSync(p)) return p;
  throw new PackError(`pack '${name}' not found — tried: ${candidates.join(", ")}`);
}

/** Read, parse and validate a pack. `path` defaults to the resolved location. */
export function loadPack(path?: string, name = "teamengage"): Pack {
  const p = path ?? resolvePackPath(name);
  let raw: unknown;
  try {
    raw = YAML.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new PackError(`pack ${p}: unreadable — ${(e as Error).message}`);
  }
  return validatePack(raw, p);
}
