import { ValidationError } from "../model/errors.js";

/**
 * App references and link declarations (TE-0860 / E6-03, the
 * FEDERATED-APPS contract). A qualified `<workspace>:<app>` names an App
 * of another workspace — a reference, never a stored node id. The two
 * namespaces never merge: `parseItemRef` reads `ws:PREFIX-NNNN`, this
 * reads `ws:app-id`, and each parses in its own fields.
 *
 * The workspace part follows the workspace-name grammar but compares
 * case-insensitively (NAME_RE stores lowercase; a hand-written capital
 * is converted, never refused). The app part is the App's own id — App
 * ids are free strings (`IDE_ENV`, `Tasks`), so the grammar stays
 * permissive and the stored spelling is kept verbatim.
 */
const APP_REF_RE = /^([A-Za-z][A-Za-z0-9_-]*):([A-Za-z0-9][A-Za-z0-9_.-]*)$/;

export interface AppRef {
  workspace: string;
  app: string;
}

export function parseAppRef(ref: string): AppRef {
  const m = APP_REF_RE.exec(ref.trim());
  if (!m) throw new ValidationError(`bad app reference '${ref}'`);
  return { workspace: m[1], app: m[2] };
}

/** parseAppRef without the throw — undefined on a malformed reference. */
export function tryParseAppRef(ref: string): AppRef | undefined {
  try {
    return parseAppRef(ref);
  } catch {
    return undefined;
  }
}

export function formatAppRef(r: AppRef): string {
  return `${r.workspace}:${r.app}`;
}

/** The compare key — both parts case-insensitive (the sameApp precedent). */
export function appRefKey(r: AppRef): string {
  return `${r.workspace.toLowerCase()}:${r.app.toLowerCase()}`;
}

/**
 * The consumer-side link declaration: the apps pack's `links` field on
 * an App document — an array of `{name, target}` objects. `name` is the
 * local spelling a resolve edge (`uses`) may carry; `target` is the
 * qualified `<workspace>:<app>` reference it resolves to. The link is a
 * reference only — it grants no repository, hook or dependency access,
 * and a local App answering the same name always wins.
 */
export const APP_LINK_FIELD = "links";

export interface AppLink {
  name: string;
  target: string;
}

/** The raw `links` entries a node meta carries — objects and non-objects alike; validate reads the shape itself. */
export function appLinkEntries(meta: unknown): unknown[] {
  const v = (meta as Record<string, unknown> | null | undefined)?.[APP_LINK_FIELD];
  return Array.isArray(v) ? v : [];
}

/** The well-formed `{name, target}` pairs — blank or missing members skipped (validate reports them). */
export function appLinksOf(meta: unknown): AppLink[] {
  const out: AppLink[] = [];
  for (const e of appLinkEntries(meta)) {
    if (e === null || typeof e !== "object" || Array.isArray(e)) continue;
    const m = e as Record<string, unknown>;
    const name = typeof m.name === "string" ? m.name.trim() : "";
    const target = typeof m.target === "string" ? m.target.trim() : "";
    if (name && target) out.push({ name, target });
  }
  return out;
}

/**
 * The qualified target a declared link's local `name` answers to —
 * case-insensitive on the name, the target's stored spelling returned
 * verbatim. Undefined when no entry's name matches, and when the
 * matched target is not a qualified reference — a malformed target
 * resolves nothing (validate reports the declaration itself).
 */
export function appLinkTarget(meta: unknown, key: string): string | undefined {
  const k = key.trim().toLowerCase();
  for (const l of appLinksOf(meta)) {
    if (l.name.toLowerCase() === k && tryParseAppRef(l.target)) return l.target;
  }
  return undefined;
}

/**
 * TE-0865 / E6-08: the pin a `links` entry declares — the consumer's
 * selected contract revision of the target document
 * (docs/FEDERATED-APPS.md §5). The pin names the revision exactly:
 * `version` (the document's declared integer version) plus `sha256` (the
 * content hash the document contract derives). A branch name, a tag or a
 * bare version string is never immutable proof, so the shape is the pair
 * or nothing. The pin is declaration data — written when the human
 * declares or re-selects the link, never by an agent mid-read.
 */
export interface AppRevisionPin {
  version: number;
  /** normalized lowercase hex — case is converted on input, never refused */
  sha256: string;
}

export type AppLinkPinParse =
  | { state: "absent" }
  | { state: "ok"; pin: AppRevisionPin }
  | { state: "malformed"; reason: string };

const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Parse one entry's `pin` member. `absent` means no pin member at all —
 * the link is live. A present but unusable member is `malformed` with the
 * reason (validate reports it; a read treats the pin as unavailable,
 * never as absent).
 */
export function parseAppLinkPin(raw: unknown): AppLinkPinParse {
  if (raw === undefined || raw === null) return { state: "absent" };
  if (typeof raw === "string") {
    return {
      state: "malformed",
      reason:
        "a pin must be {version, sha256} — a branch name or bare version string is not immutable proof",
    };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "malformed", reason: "a pin must be a {version, sha256} object" };
  }
  const m = raw as Record<string, unknown>;
  const version = m.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    return { state: "malformed", reason: "a pin version must be a positive integer" };
  }
  const sha = typeof m.sha256 === "string" ? m.sha256.trim().toLowerCase() : "";
  if (!HEX64.test(sha)) {
    return { state: "malformed", reason: "a pin sha256 must be the content hash — 64 hex characters" };
  }
  return { state: "ok", pin: { version, sha256: sha } };
}

/** The pin of one already-parsed links entry object — absent, malformed or the pair. */
export function appLinkPinOf(entry: unknown): AppLinkPinParse {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return { state: "absent" };
  return parseAppLinkPin((entry as Record<string, unknown>).pin);
}
