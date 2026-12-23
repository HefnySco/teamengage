import { hostname } from "node:os";
import { parseTargetRef } from "../../core/address/refs.js";
import {
  BATCH_KIND_GROWN,
  type Batch,
  type BatchMember,
} from "../../core/batch/batch.js";
import { parseDispatchFilter } from "../../core/dispatch/selector.js";
import {
  MANDATE_FIXED_POWERS,
  mandatePowerList,
  type MandatePower,
} from "../../core/mandate/mandate.js";
import type { TargetConfig } from "../../core/model/workspace.js";
import { kebab, loadMachines, type Machine } from "../../core/ops/machine.js";
import { currentEnv, loadEnvs, wifiName, type Env } from "../../core/ops/env.js";
import { runnerMachine } from "../../core/ops/runner.js";
import { reachEdgeKey, reachProbeEvidence, type ReachProbeResult } from "../../core/ops/probe.js";
import { ObservedStore, type Freshness } from "../../core/observed/observed.js";
import { loadPack, resolveWorkspacePackPath } from "../../core/pack/index.js";

/**
 * TEO-0018: the night-run record inside Batch.saved, plus the pure machine
 * and selector helpers the dispatcher's night sweep uses. The batch file is
 * the shared recovery record: a daemon restart reads the saved values here,
 * applies the still-open night again when the start was interrupted, and
 * restores them once at close.
 */

export const BATCH_NIGHT_SCOPE = "batch:";

export interface BatchNightSavedSteward {
  id: string;
  scope: string;
}

export interface BatchNightSaved {
  version: 1;
  /** starting = the swap may be incomplete; active = the night drives; restored = close put everything back */
  phase: "starting" | "active" | "restored";
  /** the first machine's pre-night filter — the single-machine answer, kept for the report */
  dispatch_filter: string;
  /**
   * machine → its own pre-night dispatch filter. The filter is machine-local
   * state, so every machine the night reaches saves and restores its own
   * value; the write lands before that machine's swap.
   */
  dispatch_filters?: Record<string, string>;
  custom: {
    id: string;
    scope: string;
    powers: MandatePower[];
  };
  stewards: Partial<Record<"light" | "full", BatchNightSavedSteward>>;
  /** uppercased item id → the first offline-machine wait the night recorded for it */
  offline?: Record<
    string,
    {
      machine: string;
      reason: string;
      parents: string[];
      at: string;
    }
  >;
  restored_at?: string;
}

/** The powers the batch chose for the night; absent means the full steward's autonomous set. */
export function batchNightPowers(batch: Batch): MandatePower[] {
  return mandatePowerList(batch.powers ?? MANDATE_FIXED_POWERS.full);
}

/** Read the typed night record out of the passthrough `saved` object. */
export function batchNightSavedOf(batch: Batch): BatchNightSaved | undefined {
  const saved = batch.saved;
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return undefined;
  const record = saved as Record<string, unknown>;
  const custom = record.custom as Record<string, unknown> | undefined;
  if (
    record.version !== 1 ||
    typeof record.phase !== "string" ||
    typeof record.dispatch_filter !== "string" ||
    !custom ||
    typeof custom.id !== "string" ||
    typeof custom.scope !== "string" ||
    !Array.isArray(custom.powers)
  ) {
    return undefined;
  }
  if (!["starting", "active", "restored"].includes(record.phase)) return undefined;
  return saved as unknown as BatchNightSaved;
}

/** True when a scope has a positive dynamic batch clause — batch:, batch:seed or batch:grown. */
export function batchNightScopeUsesOpenBatch(scope: string): boolean {
  try {
    return parseDispatchFilter(scope).clauses.some(
      (clause) =>
        !clause.negate &&
        clause.target.kind === "batch" &&
        clause.target.membership !== "id",
    );
  } catch {
    return false;
  }
}

function negativeExactClause(scope: string, id: string): boolean {
  try {
    const want = id.toUpperCase();
    return parseDispatchFilter(scope).clauses.some(
      (clause) =>
        clause.negate === true &&
        clause.status === undefined &&
        clause.target.kind === "id" &&
        clause.target.rawPattern.toUpperCase() === want,
    );
  } catch {
    return false;
  }
}

/**
 * Append exact negations for member ids a light/full scope still covers.
 * The restore write brings the pre-night scope back byte for byte, so the
 * night spelling itself only has to be stable and unambiguous.
 */
export function batchNightScopeWithExclusions(scope: string, ids: readonly string[]): string {
  let out = scope.trim();
  for (const id of ids) {
    if (negativeExactClause(out, id)) continue;
    out = out ? `${out}, -${id}` : `-${id}`;
  }
  return out;
}

export interface BatchNightMachineMember {
  member: BatchMember;
  id: string;
  meta: Record<string, unknown>;
}

export interface BatchNightMachineWait {
  item: string;
  machine: string;
  reason: string;
  parents: string[];
}

type ReachEvidence = Record<string, { result: ReachProbeResult; freshness?: Freshness }>;

/**
 * The machine ids one item needs, through its `@target` refs: a target
 * config entry's `machine` names the machine file id the target lives on
 * (DESIGN §14). A target without a machine pins nothing the night can
 * evaluate, so it never holds a member back.
 */
function targetMachineNeeds(meta: Record<string, unknown>, targets: Record<string, TargetConfig>): string[] {
  const out: string[] = [];
  const refs = Array.isArray(meta.targets) ? meta.targets : [];
  for (const ref of refs) {
    if (typeof ref !== "string") continue;
    try {
      const parsed = parseTargetRef(ref);
      const machine = targets[parsed.resource]?.machine;
      if (!machine) continue;
      const id = kebab(machine);
      if (id && !out.includes(id)) out.push(id);
    } catch {
      // a malformed target is the item writer's problem, never the night sweep's
    }
  }
  return out;
}

function reachEvidence(
  plansDir: string,
  workspace: string,
  home: string | undefined,
  env: Env,
  now: number,
): ReachEvidence | undefined {
  try {
    const pack = loadPack(resolveWorkspacePackPath(plansDir, "ops"), "ops");
    const store = new ObservedStore({ pack, workspace, plansDir, ...(home ? { home } : {}) });
    return reachProbeEvidence(store, env.id, now);
  } catch {
    return undefined;
  }
}

function offlineReason(input: {
  machine: string;
  machines: readonly Machine[];
  runner?: string;
  env?: Env;
  evidence?: ReachEvidence;
}): string | undefined {
  const machine = input.machines.find((entry) => entry.id === input.machine);
  if (!machine) return `machine ${input.machine} has no machine record`;
  if (!input.runner || !input.env || kebab(input.runner) === input.machine) return undefined;
  const env = input.env;
  const edge = env.reach.find((entry) => entry.from === kebab(input.runner!) && entry.to === input.machine);
  if (!edge || edge.expected === false) {
    return `machine ${input.machine} is offline in env ${env.id}`;
  }
  const evidence = input.evidence?.[reachEdgeKey({ env: env.id, from: edge.from, to: edge.to, via: edge.via })];
  const live =
    evidence !== undefined &&
    (evidence.freshness === undefined || evidence.freshness === "fresh");
  if (live && evidence.result.status === "fail") {
    return `machine ${input.machine} is offline in env ${env.id}${evidence.result.reason ? ` — ${evidence.result.reason}` : ""}`;
  }
  return undefined;
}

/**
 * The grown members that must wait for an offline machine. A machine need
 * comes from the item's `@target` refs — the target config's `machine`
 * field names the machine file id, the same join the deployed view uses.
 * Reach is environmental: with no runner or selected env the night keeps
 * today's behavior and does not invent an outage.
 */
export function batchNightMachineWaits(input: {
  members: BatchNightMachineMember[];
  root: string;
  plansDir: string;
  workspace: string;
  home?: string;
  targets: Record<string, TargetConfig>;
  now?: number;
}): Map<string, BatchNightMachineWait> {
  const out = new Map<string, BatchNightMachineWait>();
  const grown = input.members.filter((entry) => entry.member.kind === BATCH_KIND_GROWN);
  if (!grown.length) return out;
  const machines = loadMachines(input.root).flatMap((loaded) => (loaded.machine ? [loaded.machine] : []));
  const needed = new Map<string, string[]>();
  for (const entry of grown) {
    const targeted = targetMachineNeeds(entry.meta, input.targets);
    if (targeted.length) needed.set(entry.id, targeted);
  }
  if (!needed.size) return out;

  const now = input.now ?? Date.now();
  const runner = runnerMachine(input.root, hostname())?.id;
  const env = currentEnv(input.root, loadEnvs(input.root), wifiName() || undefined).env;
  const evidence = env ? reachEvidence(input.plansDir, input.workspace, input.home, env, now) : undefined;
  for (const entry of grown) {
    const machinesNeeded = needed.get(entry.id);
    if (!machinesNeeded) continue;
    for (const machine of machinesNeeded) {
      const reason = offlineReason({ machine, machines, ...(runner ? { runner } : {}), ...(env ? { env } : {}), ...(evidence ? { evidence } : {}) });
      if (!reason) continue;
      const parents: string[] = [];
      const parent = entry.meta.parent;
      if (typeof parent === "string" && parent.trim()) parents.push(parent.trim());
      if (entry.member.source && !parents.some((id) => id.toUpperCase() === entry.member.source!.toUpperCase())) {
        parents.push(entry.member.source);
      }
      out.set(entry.id.toUpperCase(), {
        item: entry.id,
        machine,
        reason,
        parents: parents.filter((id) => id.toUpperCase() !== entry.id.toUpperCase()),
      });
      break;
    }
  }
  return out;
}
