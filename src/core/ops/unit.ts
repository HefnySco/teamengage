import { z } from "zod";
import type { Finding } from "../validate/validate.js";
import { scanDocumentFiles } from "../files/documents.js";
import type { Pack } from "../pack/index.js";
import { cachedDocuments, documentTreeSignature } from "./doccache.js";
import { validationRuleFindings, type ValidationNode } from "../validate/rules.js";
import {
  documentBody,
  loadMachines,
  machineNodes,
  workspacePack,
  type LoadedMachine,
} from "./machine.js";
import { loadApps, type LoadedApp } from "./apps.js";

/**
 * Units (TE-0657): one `units/<id>.unit.md` file per drone, rover, boat,
 * plane or sitl vehicle that carries DroneEngage — the DroneEngage
 * identity (`de`), the flight-controller facts (`fc`), the machine or
 * App that hosts it (`companion`), the DE modules and peripherals on
 * board, and the rules agents read before touching it. The id keeps the
 * item-ref shape (`DRONE-01`) with no kebab fold so a task can name the
 * unit in `uses:`; the DroneEngage identity lives in `de.unit_id`, not
 * in the id. The markdown body is free notes for the human.
 */

/** The unit document type, found by its declared file form rather than by name. */
export function unitDocumentType(pack: Pack): Pack["types"][number] {
  const type = pack.types.find((t) => t.files?.endsWith(".unit.md"));
  if (!type) throw new Error("ops pack declares no unit document type");
  return type;
}

/** The apps document type, found by its declared file form — companion refs resolve against it. */
function appDocumentType(pack: Pack): Pack["types"][number] | undefined {
  return pack.types.find((t) => t.files?.endsWith(".app.md"));
}

/**
 * `de` is the DroneEngage identity — unitID/groupID/auth_ip/userName from
 * de_comm.config.module.json. `account` is a reference only, never an
 * email or a secret (the ops pack's de.account rule enforces it). The
 * object is passthrough so the pack's object_keys rule still sees — and
 * reports — any undeclared member.
 */
export const UnitDe = z
  .object({
    unit_id: z.string().min(1),
    group_id: z.string().optional(),
    server: z.string().optional(),
    account: z.string().optional(),
  })
  .passthrough();

/** `fc` is the flight-controller side — board, firmware, version. */
export const UnitFc = z
  .object({
    board: z.string().optional(),
    firmware: z.string().optional(),
    version: z.string().optional(),
  })
  .passthrough();

/** One DE module App on the unit — `on` says whether it runs. */
export const UnitModule = z
  .object({
    name: z.string().min(1),
    on: z.boolean().optional(),
  })
  .passthrough();

/** One peripheral on the unit — a camera, SDR, companion computer. */
export const UnitPeripheral = z
  .object({
    name: z.string().min(1),
    detail: z.string().optional(),
  })
  .passthrough();

export const Unit = z.object({
  /** item-ref shape kept — `DRONE-01`, `ROVER-02`; `uses:` stores it verbatim */
  id: z.string().min(1),
  title: z.string().optional(),
  /** standing state — active|grounded|repair|retired (the ops pack's field_in rule checks it) */
  status: z.string().optional(),
  /** drone|rover|boat|plane|sitl — the pack's field_in rule checks it */
  kind: z.string().min(1),
  de: UnitDe,
  fc: UnitFc.optional(),
  /** the machine node id or App node id that carries the unit */
  companion: z.string().optional(),
  companion_note: z.string().optional(),
  modules: z.array(UnitModule).default([]),
  peripherals: z.array(UnitPeripheral).default([]),
  rules: z.array(z.string()).default([]),
});
export type Unit = z.infer<typeof Unit>;

/** One `units/*.unit.md` — parsed unit or its load error. */
export interface LoadedUnit {
  /** workspace-relative path, e.g. units/DRONE-01.unit.md */
  file: string;
  /** the pack the document seam used — validation stays on the same pack */
  pack?: Pack;
  unit?: Unit;
  /** markdown body — free notes for the human */
  body?: string;
  error?: string;
}

/** Load every `<root>/units/*.unit.md`. */
export function loadUnits(root: string): LoadedUnit[] {
  const pack = workspacePack(root, "ops");
  const type = unitDocumentType(pack);
  const sig = documentTreeSignature(root, type.files ?? "");
  return cachedDocuments(`units:${root}`, pack, sig, () => scanUnits(root, pack, type));
}

function scanUnits(root: string, pack: Pack, type: Pack["types"][number]): LoadedUnit[] {
  const out: LoadedUnit[] = [];
  for (const scanned of scanDocumentFiles(root, pack, type)) {
    const rel = scanned.file;
    try {
      if (!scanned.node) throw new Error(scanned.error ?? "document does not parse");
      const merged = scanned.node.source as Record<string, unknown>;
      if (merged.id === undefined) merged.id = scanned.fileId;
      const parsed = Unit.safeParse(merged);
      if (parsed.success)
        out.push({ file: rel, pack, unit: parsed.data, body: documentBody(scanned.node) });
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

function unitNodes(units: LoadedUnit[], pack: Pack): ValidationNode[] {
  const type = unitDocumentType(pack);
  return units.flatMap((l) =>
    l.unit
      ? [
          {
            id: l.unit.id,
            type: type.id,
            pack: pack.name,
            path: l.file,
            fields: l.unit as unknown as Record<string, unknown>,
          },
        ]
      : [],
  );
}

/** App document nodes for companion/`field_ref` resolution — id and type only; the rules read no App field. */
function appNodes(apps: LoadedApp[], pack: Pack): ValidationNode[] {
  const type = appDocumentType(pack);
  if (!type) return [];
  return apps.flatMap((a) =>
    a.error
      ? []
      : [{ id: a.id, type: type.id, pack: pack.name, path: a.file, fields: { id: a.id } }],
  );
}

function parseErrorFindings(
  units: LoadedUnit[],
  kind: Finding["kind"],
): Finding[] {
  return units.flatMap((l) =>
    l.unit
      ? []
      : [
          {
            severity: "error" as const,
            kind,
            path: l.file,
            message: `unit ${l.file} does not parse: ${l.error}`,
          },
        ],
  );
}

/**
 * The semantic checks `te validate` runs on every unit file (TE-0657):
 * load errors, plus the ops pack's declared unit rules — duplicate ids,
 * an unknown companion (a machine or App node id), two active units on
 * one DroneEngage identity (`de.unit_id`), one machine companioned by
 * two active units, and a secret in `de.account`. The checks are the
 * ops pack's declared validation rules; this adapter supplies the
 * normalized document nodes plus the machine and App nodes the
 * companion rules resolve against.
 */
export function unitFindings(
  root: string,
  units: LoadedUnit[],
  machines: LoadedMachine[] = loadMachines(root),
  apps: LoadedApp[] = loadApps(root),
): Finding[] {
  const pack = units.find((l) => l.pack)?.pack ?? workspacePack(root, "ops");
  const type = unitDocumentType(pack);
  const unitTypeNodes = unitNodes(units, pack);
  const unitIds = new Map(unitTypeNodes.map((n) => [n.id, n.type]));
  const appsPack = workspacePack(root, "apps");
  const nodes = [
    ...unitTypeNodes,
    ...machineNodes(machines, pack),
    ...appNodes(apps, appsPack),
  ];
  return [
    ...parseErrorFindings(units, "ops_unit"),
    ...validationRuleFindings([pack], nodes).filter(
      (finding) => finding.item !== undefined && unitIds.get(finding.item) === type.id,
    ),
  ];
}
