import YAML from "yaml";
import { Claim } from "../model/claim.js";
import { ParseError } from "../model/errors.js";
import { parseTargetRef, normPath, type ParsedTarget } from "../address/refs.js";

export { normPath };

/**
 * Claims model (DESIGN §6.2, §6.3, §6.5): claim files, target overlap,
 * staleness, double-claim resolution.
 */

export function parseClaimFile(text: string, path?: string): Claim {
  try {
    return Claim.parse(YAML.parse(text));
  } catch (e) {
    throw new ParseError(`invalid claim file: ${(e as Error).message}`, path);
  }
}

export function claimToYaml(claim: Claim): string {
  return YAML.stringify(claim);
}

/** True when `pattern` is undefined (whole resource) or a bare absolute path. */
export function staticBase(t: ParsedTarget): string {
  if (t.pattern === undefined) return "";
  const m = /[*?[\]{}]/.exec(t.pattern);
  if (!m) return t.pattern; // exact path — base is the path itself
  const raw = t.pattern.slice(0, m.index);
  // keep whole path segments only
  return raw.endsWith("/") ? raw : raw.slice(0, raw.lastIndexOf("/") + 1);
}

/** Segment-aware prefix check: does path `p` start with base `b`? */
function underPrefix(p: string, b: string): boolean {
  if (b === "") return true;
  return p === b.replace(/\/$/, "") || p.startsWith(b.endsWith("/") ? b : `${b}/`);
}

/**
 * Normalize a target pattern for comparison (CR-0008). Absolute patterns are
 * relativized against the resource root when one is known — `@rpi:config/**`
 * and `@rpi:/home/pi/drone_engage/config` mean the same thing when the rpi
 * resource is rooted at /home/pi/drone_engage.
 */
function normPattern(t: ParsedTarget, roots?: Roots): string | undefined {
  if (t.pattern === undefined) return undefined;
  let s = t.pattern;
  const root = roots?.[t.resource];
  if (t.absolute && root) {
    const rr = normPath(root);
    const abs = normPath(s);
    if (abs === rr) return undefined; // resource root == whole resource
    if (abs.startsWith(`${rr}/`)) s = abs.slice(rr.length + 1);
  }
  return normPath(s);
}

/** resource name → absolute root (local path for git/folder, remote path for ssh). */
export type Roots = Record<string, string>;

function targetsOverlapOne(a: ParsedTarget, b: ParsedTarget, roots?: Roots): boolean {
  if (a.resource !== b.resource) return false;
  const pa = normPattern(a, roots);
  const pb = normPattern(b, roots);
  if (pa === undefined || pb === undefined) return true; // whole resource
  const baseA = staticBase({ ...a, pattern: pa });
  const baseB = staticBase({ ...b, pattern: pb });
  // conservative: overlap when either static base contains the other
  return underPrefix(baseA, baseB) || underPrefix(baseB, baseA);
}

export interface OverlapResult {
  overlap: boolean;
  /** The pair that collided: [mine, theirs]. */
  via?: [string, string];
}

/**
 * Do two target lists collide? Conservative: false positives acceptable,
 * false negatives are bugs (DESIGN CR-0008).
 */
export function targetsOverlap(
  mine: string[],
  theirs: string[],
  roots?: Roots,
): OverlapResult {
  for (const m of mine) {
    for (const t of theirs) {
      try {
        if (targetsOverlapOne(parseTargetRef(m), parseTargetRef(t), roots)) {
          return { overlap: true, via: [m, t] };
        }
      } catch {
        return { overlap: true, via: [m, t] }; // unparseable → assume overlap
      }
    }
  }
  return { overlap: false };
}

/**
 * Earlier-wins ordering (DESIGN §6.5): earliest `at` wins; ties break on
 * machine name then holder. One ordering shared by double claims (SC-06)
 * and double target locks (SC-10) — deterministic regardless of input
 * order, so every machine resolves the same winner.
 */
export interface EarlierWinsKey {
  /** the record's own timestamp — claimed_at on a claim, ts on a lock */
  at: string;
  machine: string;
  /** the holder name — the session on a claim, the job id on a lock */
  holder: string;
}

export function resolveEarlierWins<T>(
  records: T[],
  key: (r: T) => EarlierWinsKey,
): { winner: T; losers: T[] } {
  const sorted = [...records].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return (
      ka.at.localeCompare(kb.at) ||
      ka.machine.localeCompare(kb.machine) ||
      ka.holder.localeCompare(kb.holder)
    );
  });
  return { winner: sorted[0], losers: sorted.slice(1) };
}

/**
 * Double-claim resolution (DESIGN §6.5): earliest claimed_at wins; ties break
 * on machine name then holder — the shared earlier-wins ordering.
 */
export function resolveDoubleClaim(claims: Claim[]): { winner: Claim; losers: Claim[] } {
  return resolveEarlierWins(claims, (c) => ({
    at: c.claimed_at,
    machine: c.machine,
    holder: c.holder,
  }));
}
