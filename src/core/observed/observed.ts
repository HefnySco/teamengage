import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { SYSTEM_CLOCK, type Clock } from "../clock/clock.js";
import { teHome } from "../config/config.js";
import { isLocalObserved, observedSpec, PackError, type Pack } from "../pack/load.js";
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
    const path = this.pathFor(name, key);
    if (!existsSync(path)) return undefined;
    try {
      const parsed = ObservedValue.safeParse(JSON.parse(readFileSync(path, "utf8")));
      return parsed.success ? (parsed.data as ObservedValue) : undefined;
    } catch {
      return undefined;
    }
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
}
