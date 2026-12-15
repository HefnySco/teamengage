import { z } from "zod";
import { Tier, tierRank } from "../model/item.js";
import { normalizeDomain } from "../domains/domains.js";

/**
 * Per-App and per-domain delegation policies (TE-0797, Stage 4 of the
 * App-as-focus roadmap — PHASE-101). The human declares them in
 * workspace.yaml — `app_policies` keyed by App id, alias or
 * `group:<name>`, `app_groups` naming member Apps, `domain_policies`
 * for cross-cutting domains. `effectivePolicy` is the pure fold the
 * daemon and `te policy show` read: the strictest value per field wins,
 * and every field records which App, group, domain or the workspace
 * default set it. Ops playbooks and targets never read this — deploy
 * autonomy stays with the machine and its target.
 */

/** How free an agent is on an item — least to most autonomous. */
export const AUTONOMY_LEVELS = [
  "human_only",
  "approve_each",
  "auto_approve",
  "auto_accept",
] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

/** The review depth a policy can force — `deep` is the stricter one. */
export const REVIEW_DEPTHS = ["quick", "deep"] as const;
export type ReviewDepth = (typeof REVIEW_DEPTHS)[number];

/** One `*_policies` value in workspace.yaml. `autonomy` is required — a
 *  policy always says how free the agent is; tier and review ride along. */
export const Policy = z.object({
  autonomy: z.enum(AUTONOMY_LEVELS),
  min_tier: Tier.optional(),
  review: z.enum(REVIEW_DEPTHS).optional(),
});
export type Policy = z.infer<typeof Policy>;

/** The workspace.yaml slices effectivePolicy reads — plain data so the
 *  function stays pure; WorkspaceConfig satisfies this shape. */
export interface PolicyWorkspace {
  /** strict maps to approve_each, solo to auto_accept — the default policy */
  autonomy: "strict" | "solo";
  app_policies?: Record<string, Policy>;
  app_groups?: Record<string, readonly string[]>;
  domain_policies?: Record<string, Policy>;
}

/** The item facts the fold reads — an IndexedItem maps onto this. */
export interface PolicyItem {
  /** resolved App node ids (a container's derived set) */
  apps?: readonly string[];
  /** the item's stored domain names */
  domains?: readonly string[];
  /** the cross-cutting mark is present */
  cross_cutting?: boolean;
}

/** What set a field's value — printed by `te policy show`. */
export interface PolicySource {
  kind: "app" | "group" | "domain" | "workspace";
  /** the workspace.yaml key as written — app id/alias, `group:<name>`,
   *  the domain name, or `default` for the workspace autonomy mapping */
  name: string;
}

export interface PolicyField<V> {
  value: V;
  /** every candidate that tied for the strictest value, in collect order */
  sources: PolicySource[];
}

export interface EffectivePolicy {
  autonomy: PolicyField<AutonomyLevel>;
  min_tier?: PolicyField<Tier>;
  review?: PolicyField<ReviewDepth>;
}

/** strict → approve_each, solo → auto_accept — today's two modes. */
export function defaultAutonomy(autonomy: "strict" | "solo"): AutonomyLevel {
  return autonomy === "solo" ? "auto_accept" : "approve_each";
}

const AUTONOMY_STRICTNESS: Record<AutonomyLevel, number> = {
  human_only: 0,
  approve_each: 1,
  auto_approve: 2,
  auto_accept: 3,
};
const REVIEW_STRICTNESS: Record<ReviewDepth, number> = { quick: 0, deep: 1 };

const lower = (s: string) => s.trim().toLowerCase();

/**
 * node id → every name the App answers to for policy keys (its id
 * first, then its declared aliases). The default is the id alone —
 * callers holding the index pass a lookup that adds the aliases.
 */
export type AppNameLookup = (nodeId: string) => readonly string[];

interface Candidate {
  policy: Policy;
  source: PolicySource;
}

/**
 * The strictest policy over an item: every App policy naming a resolved
 * App (by id or alias), every `group:<name>` policy whose group lists
 * one, and every domain policy on the item's domains. A cross-cutting
 * item or one with no resolved App skips the App side entirely and gets
 * the workspace default plus its domain policies; an item no policy
 * reaches at all gets the default too — a workspace with no policies
 * behaves exactly as before.
 */
export function effectivePolicy(
  item: PolicyItem,
  ws: PolicyWorkspace,
  appNames: AppNameLookup = (id) => [id],
): EffectivePolicy {
  const candidates: Candidate[] = [];
  const appIds = item.apps ?? [];
  const useApps = item.cross_cutting !== true && appIds.length > 0;

  if (useApps) {
    // lowercase name → the App node ids answering to it
    const byName = new Map<string, Set<string>>();
    for (const id of appIds) {
      for (const n of appNames(id)) {
        const k = lower(n);
        if (!k) continue;
        let set = byName.get(k);
        if (!set) byName.set(k, (set = new Set()));
        set.add(id);
      }
    }
    const appHit = (key: string): boolean => byName.has(lower(key));

    // app_groups keys lowercased — a `group:<name>` policy key matches its
    // group case-insensitively, like every other name in the file
    const groupsByLower = new Map<string, { name: string; members: readonly string[] }>();
    for (const [name, members] of Object.entries(ws.app_groups ?? {})) {
      groupsByLower.set(lower(name), { name, members });
    }

    for (const [key, policy] of Object.entries(ws.app_policies ?? {})) {
      const lowerKey = lower(key);
      if (lowerKey.startsWith("group:")) {
        const group = groupsByLower.get(lowerKey.slice("group:".length));
        if (group && group.members.some((m) => appHit(m))) {
          candidates.push({ policy, source: { kind: "group", name: key } });
        }
        continue;
      }
      if (appHit(key)) candidates.push({ policy, source: { kind: "app", name: key } });
    }
  }

  const domainKeys = new Map<string, string>();
  for (const key of Object.keys(ws.domain_policies ?? {})) {
    const n = normalizeDomain(key);
    if (n && !domainKeys.has(n)) domainKeys.set(n, key);
  }
  for (const d of item.domains ?? []) {
    const key = domainKeys.get(normalizeDomain(d));
    if (key !== undefined) {
      candidates.push({
        policy: ws.domain_policies![key]!,
        source: { kind: "domain", name: key },
      });
    }
  }

  if (!useApps || candidates.length === 0) {
    candidates.push({
      policy: { autonomy: defaultAutonomy(ws.autonomy) },
      source: { kind: "workspace", name: "default" },
    });
  }

  const pick = <V>(
    read: (p: Policy) => V | undefined,
    stricter: (a: V, b: V) => boolean,
    same: (a: V, b: V) => boolean,
  ): PolicyField<V> | undefined => {
    let best: V | undefined;
    const sources: PolicySource[] = [];
    for (const c of candidates) {
      const v = read(c.policy);
      if (v === undefined) continue;
      if (best === undefined || stricter(v, best)) {
        best = v;
        sources.length = 0;
        sources.push(c.source);
      } else if (
        same(v, best) &&
        !sources.some((s) => s.kind === c.source.kind && s.name === c.source.name)
      ) {
        sources.push(c.source);
      }
    }
    return best === undefined ? undefined : { value: best, sources };
  };

  const autonomy = pick<AutonomyLevel>(
    (p) => p.autonomy,
    (a, b) => AUTONOMY_STRICTNESS[a] < AUTONOMY_STRICTNESS[b],
    (a, b) => a === b,
  )!;
  const out: EffectivePolicy = { autonomy };
  const minTier = pick<Tier>(
    (p) => p.min_tier as Tier | undefined,
    (a, b) => tierRank(a) > tierRank(b),
    (a, b) => a === b,
  );
  if (minTier) out.min_tier = minTier;
  const review = pick<ReviewDepth>(
    (p) => p.review,
    (a, b) => REVIEW_STRICTNESS[a] > REVIEW_STRICTNESS[b],
    (a, b) => a === b,
  );
  if (review) out.review = review;
  return out;
}
