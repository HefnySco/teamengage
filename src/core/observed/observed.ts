import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SYSTEM_CLOCK, type Clock } from "../clock/clock.js";
import { teHome } from "../config/config.js";
import {
  edgeObservedSpec,
  isLocalObserved,
  observedSpec,
  PackError,
  type Pack,
} from "../pack/load.js";
import type { ObservedSpec } from "../pack/schema.js";
import { parseDuration } from "../model/workspace.js";

/**
 * Observed state (TE-0311 / K3, SE-0073): a value the daemon saw at a
 * time — a check result, a heartbeat, a probe answer. The record carries
 * the value, when it was seen (`observed_at`) and who saw it (`source`);
 * the pack declares its `max_age` under `observed:`.
 *
 * Freshness is a derived facet, never stored: `fresh` while the
 * observation is younger than max_age, `stale` past it, `unknown` when
 * there is no observation at all (or one whose timestamp does not parse).
 * Every freshness read goes through the Clock so tests move time instead
 * of patching globals.
 */
export const ObservedValue = z.object({
  value: z.unknown(),
  /** ISO timestamp of the observation */
  observed_at: z.string(),
  /** who observed it — a probe name, a session id, a command */
  source: z.string().optional(),
});
export interface ObservedValue<T = unknown> {
  value: T;
  observed_at: string;
  source?: string;
}

export type Freshness = "fresh" | "stale" | "unknown";

/** Build an observation stamped now or at a caller-supplied time. */
export function observe<T>(value: T, observed_at: string, source?: string): ObservedValue<T> {
  return { value, observed_at, ...(source !== undefined ? { source } : {}) };
}

/**
 * How current an observation is against `maxAgeMs`, read off `clock` —
 * `unknown` when there is nothing to read or the timestamp does not
 * parse, `stale` once it is older than max_age, `fresh` otherwise.
 */
export function freshness(
  obs: { observed_at?: string } | undefined | null,
  maxAgeMs: number,
  clock: Clock = SYSTEM_CLOCK,
  now = clock.now(),
): Freshness {
  const at = obs?.observed_at;
  if (!at) return "unknown";
  const t = Date.parse(at);
  if (Number.isNaN(t)) return "unknown";
  return now - t <= maxAgeMs ? "fresh" : "stale";
}

/** The observation's age in ms — undefined when it has no readable time. */
export function observedAgeMs(
  obs: { observed_at?: string } | undefined | null,
  clock: Clock = SYSTEM_CLOCK,
  now = clock.now(),
): number | undefined {
  const at = obs?.observed_at;
  if (!at) return undefined;
  const t = Date.parse(at);
  return Number.isNaN(t) ? undefined : Math.max(0, now - t);
}

/** The declared max_age of an observed value in ms — undefined when undeclared. */
export function observedMaxAgeMs(pack: Pack, name: string): number | undefined {
  const s = observedSpec(pack, name);
  return s ? parseDuration(s.max_age) : undefined;
}

/**
 * The declared max_age of an observed edge field in ms (TE-0326 / K-a) —
 * undefined when the relation's instance field declares no `observed`.
 */
export function edgeObservedMaxAgeMs(
  pack: Pack,
  relation: string,
  field: string,
): number | undefined {
  const s = edgeObservedSpec(pack, relation, field);
  return s ? parseDuration(s.max_age) : undefined;
}

/** Read one observation file — undefined when absent or corrupt. */
function readObsFile(path: string): ObservedValue | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = ObservedValue.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? (parsed.data as ObservedValue) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Storage for declared observed values (SC-13): an entry the pack marks
 * `local` persists under `<home>/.teamengage/observed/<workspace>/<name>/`
 * — never under the plans dir, so a pull can never carry a local
 * observation into another machine's tree. An unmarked (synced) entry
 * persists under `<plansDir>/observed/<name>/`.
 */
export class ObservedStore {
  constructor(
    private opts: {
      pack: Pack;
      /** workspace name — scopes the local dir */
      workspace: string;
      plansDir: string;
      home?: string;
      clock?: Clock;
      /** this machine's name — the writer key of synced edge observations (SC-16) */
      machine?: string;
    },
  ) {}

  private clock(): Clock {
    return this.opts.clock ?? SYSTEM_CLOCK;
  }

  /**
   * The directory a declared observed value persists to. An undeclared
   * name is refused — the pack owns the vocabulary.
   */
  dirFor(name: string): string {
    if (!observedSpec(this.opts.pack, name)) {
      throw new PackError(`observed '${name}' is not declared in pack '${this.opts.pack.name}'`);
    }
    return isLocalObserved(this.opts.pack, name)
      ? join(teHome(this.opts.home), "observed", this.opts.workspace, name)
      : join(this.opts.plansDir, "observed", name);
  }

  private pathFor(name: string, key: string): string {
    return join(this.dirFor(name), `${key}.json`);
  }

  /** Record an observation — stamped by the store's clock. */
  put(name: string, key: string, value: unknown, source?: string): ObservedValue {
    const obs = observe(value, this.clock().iso(), source);
    const path = this.pathFor(name, key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(obs, null, 2) + "\n");
    return obs;
  }

  /** The stored observation for a key — undefined when absent or corrupt. */
  get(name: string, key: string): ObservedValue | undefined {
    return readObsFile(this.pathFor(name, key));
  }

  /** Every stored observation under a declared name, keyed by key. */
  list(name: string): Map<string, ObservedValue> {
    const out = new Map<string, ObservedValue>();
    const dir = this.dirFor(name);
    if (!existsSync(dir)) return out;
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const obs = this.get(name, f.slice(0, -5));
      if (obs) out.set(f.slice(0, -5), obs);
    }
    return out;
  }

  /** Freshness + age of a stored observation, against the declared max_age. */
  freshnessOf(
    name: string,
    key: string,
    now = this.clock().now(),
  ): { freshness: Freshness; age_ms?: number } {
    const obs = this.get(name, key);
    const maxAge = observedMaxAgeMs(this.opts.pack, name)!;
    return {
      freshness: freshness(obs, maxAge, this.clock(), now),
      age_ms: observedAgeMs(obs, this.clock(), now),
    };
  }

  /**
   * The observed spec a relation's instance field declares (TE-0326 /
   * K-a) — the pack owns the vocabulary; an undeclared one is refused.
   */
  private edgeSpec(relation: string, field: string): ObservedSpec {
    const spec = edgeObservedSpec(this.opts.pack, relation, field);
    if (!spec) {
      throw new PackError(
        `edge field '${relation}.${field}' is not declared observed in pack '${this.opts.pack.name}'`,
      );
    }
    return spec;
  }

  /**
   * The directory edge observations on `relation.field` persist to
   * (SC-16). A synced entry names the writer machine — one machine
   * writes the observations on its own edges under its own path, so a
   * plans merge never meets two writers on one file; `machine` defaults
   * to the store's own. A `local` entry stays under
   * `~/.teamengage/observed/<workspace>/edges/` (SC-07) and needs no
   * machine — the local side is already single-machine.
   */
  edgeDirFor(relation: string, field: string, machine = this.opts.machine): string {
    const spec = this.edgeSpec(relation, field);
    if (spec.local) {
      return join(
        teHome(this.opts.home),
        "observed",
        this.opts.workspace,
        "edges",
        `${relation}.${field}`,
      );
    }
    if (!machine) {
      throw new PackError(
        `a synced edge observation on '${relation}.${field}' needs a machine — its path is single-writer (SC-16)`,
      );
    }
    return join(this.opts.plansDir, "observed", "edges", machine, `${relation}.${field}`);
  }

  private edgePathFor(relation: string, field: string, key: string, machine?: string): string {
    return join(this.edgeDirFor(relation, field, machine), `${key}.json`);
  }

  /**
   * Record an observation on one edge — `key` names the edge (its target
   * ref or member name). The record lives beside the edge in the
   * observed store; the node file is never touched. `opts.at` overrides
   * the store clock's stamp (a probe's own ts is the honest
   * observed_at); `opts.machine` names a writer machine other than the
   * store's — the machine whose node owns the edge (SC-16).
   */
  putEdge(
    relation: string,
    field: string,
    key: string,
    value: unknown,
    source?: string,
    opts?: { at?: string; machine?: string },
  ): ObservedValue {
    const obs = observe(value, opts?.at ?? this.clock().iso(), source);
    const path = this.edgePathFor(relation, field, key, opts?.machine);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(obs, null, 2) + "\n");
    return obs;
  }

  /**
   * The stored observation on one edge — undefined when absent or
   * corrupt. `machine` names the synced writer (default: this store's).
   */
  getEdge(
    relation: string,
    field: string,
    key: string,
    machine?: string,
  ): ObservedValue | undefined {
    return readObsFile(this.edgePathFor(relation, field, key, machine));
  }

  /**
   * Every stored observation on the edge field — a synced field scans
   * every writer machine's dir and keys the result `<machine>/<edgeKey>`;
   * a local one scans the local dir and keys it `<edgeKey>`.
   */
  listEdge(relation: string, field: string): Map<string, ObservedValue> {
    const spec = this.edgeSpec(relation, field);
    const out = new Map<string, ObservedValue>();
    const readDir = (dir: string, prefix = "") => {
      if (!existsSync(dir)) return;
      for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
        const obs = readObsFile(join(dir, f));
        if (obs) out.set(prefix + f.slice(0, -5), obs);
      }
    };
    if (spec.local) {
      readDir(this.edgeDirFor(relation, field));
    } else {
      const base = join(this.opts.plansDir, "observed", "edges");
      if (existsSync(base)) {
        for (const m of readdirSync(base)) {
          readDir(join(base, m, `${relation}.${field}`), `${m}/`);
        }
      }
    }
    return out;
  }

  /** Freshness + age of an edge observation, against the declared max_age. */
  freshnessOfEdge(
    relation: string,
    field: string,
    key: string,
    machine?: string,
    now = this.clock().now(),
  ): { freshness: Freshness; age_ms?: number } {
    const obs = this.getEdge(relation, field, key, machine);
    const maxAge = parseDuration(this.edgeSpec(relation, field).max_age);
    return {
      freshness: freshness(obs, maxAge, this.clock(), now),
      age_ms: observedAgeMs(obs, this.clock(), now),
    };
  }
}
