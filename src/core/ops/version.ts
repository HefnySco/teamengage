import type { ObservedStore } from "../observed/observed.js";
import { PackError, type Pack } from "../pack/load.js";
import { kebab, sameApp, type Machine } from "./machine.js";
import { saveProbeObserved, type ProbeResult } from "./probe.js";

/**
 * Installed-version sightings (TE-0331): an ops probe prints
 * "<runtime> <version>" as its last line — that line is the observed
 * `version` on the machine→App `installed_on` edge (K-a). It lands in
 * the observed store under the machine's writer key (SC-16) with the
 * probe's own ts as observed_at; the stored edge object is never
 * touched and freshness derives off the declared max_age. The ops pack
 * bounds the series (G3, SC-17) — the last sightings stay in the same
 * record, so a version change is visible on the context lines.
 *
 * A target whose app is not in its machine's apps list has no
 * installed_on edge: nothing is written and the caller's log gets one
 * line. An App no target names stays unknown — it has no sighting
 * source.
 */

/**
 * The installed-on relation is found by construct, never by id: it is the
 * member-resolved machine edge relation carrying an observed `version`
 * instance field. A pack that declares zero or several is inconsistent.
 */
function installedOnSpec(pack: Pack): { relation: string; field: string } {
  const hits = (pack.relations ?? [])
    .map((r) => ({
      relation: r.id,
      fields: Object.entries(r.instance_fields ?? {}).filter(
        ([name, spec]) => name === "version" && spec.observed !== undefined,
      ),
      resolved: typeof r.resolve === "object" && r.resolve.member !== undefined,
    }))
    .filter((r) => r.resolved && r.fields.length === 1);
  if (hits.length !== 1) {
    throw new PackError(
      `pack '${pack.name}' declares ${hits.length} member-resolved observed installed-version relations — exactly one expected`,
    );
  }
  return { relation: hits[0].relation, field: hits[0].fields[0][0] };
}

/** What a probe run knows about its target — the edge ends it joins. */
export interface ProbeTargetRef {
  /** the target id — the sighting's source and the log line's subject */
  id: string;
  machine?: string;
  app?: string;
}

/**
 * Record one stored probe result as the version observation on the
 * matching installed_on edge — the machine the target names, the
 * apps[] entry whose `name` member matches the target's app (K-b
 * resolve.member — the entry name is the edge key). Only an ok probe
 * with a version line writes: a failed probe's last line is noise, a
 * target that names no app intends no edge and skips silently, and a
 * probe with no App match changes nothing and logs one line.
 * Returns true when an observation was written.
 */
export function observeInstalledVersion(
  store: ObservedStore,
  machines: ReadonlyMap<string, Pick<Machine, "id" | "apps">>,
  target: ProbeTargetRef,
  result: ProbeResult,
  log: (line: string) => void = () => {},
): boolean {
  const version = result.ok ? result.version : undefined;
  // a target that names no app is a pipeline target (build, git, unit) — no edge intent, no noise
  if (version === undefined || target.app === undefined) return false;
  const m = target.machine !== undefined ? machines.get(kebab(target.machine)) : undefined;
  const entry = m?.apps.find((a) => sameApp(a.name, target.app!));
  if (!m || !entry) {
    log(
      `probe ${target.id}: no installed_on edge for app '${target.app ?? "?"}' on machine '${target.machine ?? "?"}' — version not recorded`,
    );
    return false;
  }
  try {
    const spec = installedOnSpec(store.pack());
    store.putEdge(spec.relation, spec.field, entry.name, version, `probe:${target.id}`, {
      at: result.ts,
      machine: m.id,
    });
  } catch (e) {
    log(`probe ${target.id}: version not recorded — ${(e as Error).message.split("\n")[0]}`);
    return false;
  }
  return true;
}


/**
 * Record one finished target probe in the observed model (TE-0477):
 * the result itself always lands on the target node's local probe
 * observation; a successful App target also writes its installed-version
 * edge observation. Returns which halves were written — the probe half
 * is true unless its observed-store write throws.
 */
export function observeProbeResult(
  store: ObservedStore,
  machines: ReadonlyMap<string, Pick<Machine, "id" | "apps">>,
  target: ProbeTargetRef,
  result: ProbeResult,
  log: (line: string) => void = () => {},
): { probe: boolean; installed_version: boolean } {
  saveProbeObserved(store, result);
  return {
    probe: true,
    installed_version: observeInstalledVersion(store, machines, target, result, log),
  };
}
