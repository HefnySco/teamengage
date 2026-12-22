import {
  appLinkEntries,
  appRefKey,
  formatAppRef,
  parseAppLinkPin,
  tryParseAppRef,
  type AppRevisionPin,
} from "../../core/address/app-ref.js";
import type { AppReadFailureCode, AppReadProjection, AppReadResult } from "./app-access.js";
import type { AppRevisionIdentity, LinkRevisionInput } from "./app-revisions.js";

/**
 * TE-0861 / E6-04: one linked App, composed at read time from two owners
 * (docs/FEDERATED-APPS.md §3). The consumer's link entry holds the local
 * facts; the producer's published projection holds the owner facts. The two
 * sides stay in two lists and every part names its source — nothing merges
 * field by field, so this is not the machine overlay (TE-0670).
 *
 * The composition is data for a reader. It stores nothing, it holds no
 * runtime of either workspace, and it activates nothing: a published skill
 * name, run command, permission or policy is text about the foreign App.
 */

/** The facts a consumer owns about a link — the keys a `links` entry may add. */
export const LOCAL_LINK_FACTS = [
  "purpose",
  "aliases",
  "domains",
  "rules",
  "tests",
  "deployment",
  "compatibility",
] as const;
export type LocalLinkFact = (typeof LOCAL_LINK_FACTS)[number];

/** Members that identify the link itself — neither a local fact nor a claim. */
const LINK_IDENTITY = new Set(["name", "target", "pin"]);

/** One link declaration with everything its consumer wrote on it. */
export interface AppLinkOverlay {
  /** the qualified consumer App that declares the link — the source of each local part */
  holder: string;
  /** the local link name */
  name: string;
  /** the qualified producer reference, stored spelling */
  target: string;
  facts: Partial<Record<LocalLinkFact, unknown>>;
  /** members outside the local set — statements about facts the producer owns */
  claims: Record<string, unknown>;
  /** the selected contract revision (TE-0865) — declaration data, never written mid-read */
  pin?: AppRevisionPin;
  /** a pin member that failed the shape — validate reports it; a read never falls back to it */
  pinMalformed?: string;
}

/** One composed value and the workspace document it came from. */
export interface SourcedPart {
  source: string;
  owner: "consumer" | "producer";
  part: "field" | "section";
  name: string;
  value: unknown;
}

/** A consumer statement about a producer-owned fact — reported, never applied. */
export interface LocalClaim {
  source: string;
  name: string;
  claimed: unknown;
  /**
   * `agrees`/`differs` compare against the owner value of this read;
   * `unverified` means no current owner value is readable.
   */
  state: "agrees" | "differs" | "unverified";
}

export type ProducerState =
  | { state: "current"; source: string; version?: unknown; parts: SourcedPart[] }
  /** no owner fact is known now — the parts list does not exist, so nothing stale can fill it */
  | { state: "unavailable"; source: string; code: AppReadFailureCode | "REVISION_UNAVAILABLE"; message: string };

/**
 * TE-0865 / E6-08: the revision view of one link. `selected` is the revision
 * the producer parts come from — the pin for a pinned link, the latest for a
 * live one. `latest` is the newest visible revision of the same document.
 * The two are shown separately and never merge: a newer publication moves
 * only `latest`, so `newer` is the review prompt — the selection, the local
 * facts and every deployment stay exactly as they were. Evidence binds the
 * selected revision: `coverage` says whether it reaches the latest, and old
 * proof never verifies a new revision by itself.
 */
export interface ComposedLinkRevisions {
  mode: "live" | "pinned";
  /** the declared pin, when the link is pinned and the pair is well-formed */
  pin?: AppRevisionPin;
  /** a present pin member that is not a usable {version, sha256} pair */
  pinMalformed?: string;
  /** the revision the producer parts were composed from */
  selected?: AppRevisionIdentity;
  /** the latest visible revision of the producer document, when it is readable */
  latest?: AppRevisionIdentity;
  /** a newer revision than the selection exists — review the impact; nothing moved */
  newer: boolean;
  /**
   * What the consumer's selection and integration evidence verify:
   * `current` — the selection is the latest revision; `selected-only` —
   * proof binds the selected revision and does not cover the latest;
   * `unknown` — no revision comparison is possible (unversioned or unreadable).
   */
  coverage: "current" | "selected-only" | "unknown";
}

export interface ComposedAppLink {
  holder: string;
  name: string;
  target: string;
  local: SourcedPart[];
  producer: ProducerState;
  claims: LocalClaim[];
  revisions: ComposedLinkRevisions;
}

/** The policy-checked producer read (E6-06) — the only thing this module may ask of an owner. */
export type ProducerRead = (ref: string) => AppReadResult;

const clone = <T>(v: T): T => structuredClone(v);

/** The local fact a member name spells — any case; undefined for a producer-owned name. */
const localFact = (key: string): LocalLinkFact | undefined =>
  LOCAL_LINK_FACTS.find((f) => f === key.trim().toLowerCase());

/** Key order never makes two equal values differ. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  ) ?? "undefined";

/**
 * Every well-formed link of one App document with its local record. A
 * malformed entry is skipped — `te validate` reports it (app_link).
 */
export function appLinkOverlays(holder: string, meta: unknown): AppLinkOverlay[] {
  const out: AppLinkOverlay[] = [];
  for (const entry of appLinkEntries(meta)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const m = entry as Record<string, unknown>;
    const name = typeof m.name === "string" ? m.name.trim() : "";
    const ref = typeof m.target === "string" ? tryParseAppRef(m.target) : undefined;
    if (!name || !ref) continue;
    const overlay: AppLinkOverlay = {
      holder,
      name,
      target: formatAppRef(ref),
      facts: {},
      claims: {},
    };
    const pin = parseAppLinkPin(m.pin);
    if (pin.state === "ok") overlay.pin = pin.pin;
    else if (pin.state === "malformed") overlay.pinMalformed = pin.reason;
    for (const [key, value] of Object.entries(m)) {
      if (LINK_IDENTITY.has(key.trim().toLowerCase()) || value === undefined || value === null)
        continue;
      const fact = localFact(key);
      if (fact) overlay.facts[fact] = clone(value);
      else overlay.claims[key] = clone(value);
    }
    out.push(overlay);
  }
  return out;
}

function producerParts(p: AppReadProjection): SourcedPart[] {
  const base = { source: p.qualified, owner: "producer" as const };
  return [
    ...Object.entries(p.fields).map(([name, value]) => ({
      ...base,
      part: "field" as const,
      name,
      value: clone(value),
    })),
    ...p.sections.map((s) => ({
      ...base,
      part: "section" as const,
      name: s.heading.trim(),
      value: s.body,
    })),
  ];
}

/**
 * Compose one link: the local record always, the owner facts only from this
 * read. TE-0865: a pinned link reads the pinned revision instead — the
 * caller pre-resolves it (`LinkRevisionInput`), because git objects are I/O.
 * The live read still runs: it is the permission gate, and its failure means
 * no grant verifies for any revision. When the pin cannot be read, the
 * producer state is the explicit pin gap — the latest revision is never
 * substituted — and a caller that resolves no pin gets the same gap rather
 * than a silent live read.
 */
export function composeAppLink(
  overlay: AppLinkOverlay,
  read: ProducerRead,
  revisions?: LinkRevisionInput,
): ComposedAppLink {
  const local = LOCAL_LINK_FACTS.filter((f) => overlay.facts[f] !== undefined).map((f) => ({
    source: overlay.holder,
    owner: "consumer" as const,
    part: "field" as const,
    name: f,
    value: clone(overlay.facts[f]),
  }));

  let result: AppReadResult;
  try {
    result = read(overlay.target);
  } catch {
    // the reason may name a producer path — the state is all a consumer needs
    result = { ok: false, code: "UNAVAILABLE", message: "app source unavailable" };
  }
  // a read that answers for a different App never fills this link
  const wanted = tryParseAppRef(overlay.target);
  if (
    result.ok &&
    (!wanted ||
      appRefKey(wanted) !==
        appRefKey({ workspace: result.projection.workspace, app: result.projection.id }))
  ) {
    result = { ok: false, code: "NOT_FOUND", message: "app reference not visible" };
  }

  const unavailable = (
    code: "USAGE" | "NOT_FOUND" | "FORBIDDEN" | "UNAVAILABLE" | "REVISION_UNAVAILABLE",
    message: string,
  ): ProducerState => ({ state: "unavailable", source: overlay.target, code, message });

  const pinned = overlay.pin !== undefined || overlay.pinMalformed !== undefined;
  let producer: ProducerState;
  let revisionsOut: ComposedLinkRevisions;
  const latest = revisions?.latest;

  if (!pinned) {
    // a live link follows the published revision — the selection IS the latest
    producer = result.ok
      ? {
          state: "current",
          source: result.projection.qualified,
          ...(result.projection.fields.version !== undefined
            ? { version: clone(result.projection.fields.version) }
            : {}),
          parts: producerParts(result.projection),
        }
      : unavailable(result.code, result.message);
    revisionsOut = {
      mode: "live",
      ...(result.ok && latest !== undefined ? { selected: clone(latest), latest: clone(latest) } : {}),
      newer: false,
      coverage: "unknown",
    };
  } else {
    const pin = overlay.pin;
    const pinGap = (message: string): ProducerState =>
      unavailable("REVISION_UNAVAILABLE", message);
    if (!result.ok) {
      // no live grant verifies — the pin cannot even ask its question
      producer = unavailable(result.code, result.message);
    } else if (overlay.pinMalformed !== undefined) {
      producer = pinGap(
        `the pin is malformed — ${overlay.pinMalformed}; the latest revision is never a substitute`,
      );
    } else if (pin === undefined || revisions?.pinned === undefined) {
      producer = pinGap("the pinned read did not run — the latest revision is never a substitute");
    } else if (!revisions.pinned.ok) {
      producer = pinGap(revisions.pinned.message);
    } else {
      const pr = revisions.pinned;
      producer = {
        state: "current",
        source: pr.projection.qualified,
        ...(pr.revision.version !== undefined ? { version: clone(pr.revision.version) } : {}),
        parts: producerParts(pr.projection),
      };
    }
    const selectedRevision =
      result.ok && revisions?.pinned !== undefined && revisions.pinned.ok
        ? clone(revisions.pinned.revision)
        : undefined;
    const visibleLatest = result.ok ? latest : undefined;
    const comparable =
      pin !== undefined && visibleLatest?.sha256 !== undefined && selectedRevision !== undefined;
    const newer = comparable && visibleLatest!.sha256!.toLowerCase() !== pin!.sha256.toLowerCase();
    revisionsOut = {
      mode: "pinned",
      ...(pin !== undefined ? { pin: { ...pin } } : {}),
      ...(overlay.pinMalformed !== undefined ? { pinMalformed: overlay.pinMalformed } : {}),
      ...(selectedRevision !== undefined ? { selected: selectedRevision } : {}),
      ...(visibleLatest !== undefined ? { latest: clone(visibleLatest) } : {}),
      newer,
      coverage: !comparable ? "unknown" : newer ? "selected-only" : "current",
    };
  }

  const ownerValue = (name: string): SourcedPart | undefined =>
    producer.state === "current"
      ? producer.parts.find((p) => p.name.toLowerCase() === name.trim().toLowerCase())
      : undefined;
  const same = (claimed: unknown, owner: SourcedPart) =>
    owner.part === "section"
      ? typeof claimed === "string" && claimed.trim() === String(owner.value).trim()
      : canonical(claimed) === canonical(owner.value);

  return {
    holder: overlay.holder,
    name: overlay.name,
    target: overlay.target,
    local,
    producer,
    claims: Object.entries(overlay.claims).map(([name, claimed]) => {
      const owner = ownerValue(name);
      return {
        source: overlay.holder,
        name,
        claimed: clone(claimed),
        state: !owner ? "unverified" : same(claimed, owner) ? "agrees" : "differs",
      };
    }),
    revisions: revisionsOut,
  };
}
