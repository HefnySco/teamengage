import { tryParseAppRef } from "../../core/address/app-ref.js";
import type { Section } from "../../core/model/item.js";
import {
  AppPublication,
  workspacePrivacy,
  type AppPublicationGrant,
} from "../../core/model/workspace.js";
import { APPS_PACK } from "../../core/pack/load.js";
import { appDocumentTypeIds } from "../../core/ops/apps.js";
import type { Index, IndexedItem } from "../../core/index/index.js";
import { loadWorkspaceConfig, sameWorkspaceName } from "../../core/config/config.js";
import { NotFoundError } from "../../core/model/errors.js";
import { AppDirectory, type AppDirectoryEntry, type AppDirectorySource } from "./app-directory.js";

/**
 * TE-0862 / E6-06: the federated App read policy. This class is the read-only
 * boundary beside the write path: it gets live indexes, never WorkspaceRuntime
 * or WorkspaceOps, and it returns discovery data or a read projection.
 * The active write workspace stays outside the object.
 *
 * TE-0875: foreign reads are open by default. An open workspace answers a
 * foreign read with every stored field and section of the App document,
 * except `links` (the producer's own consumer notes) and `publishes` (the
 * owner's publication policy). A `publishes:` grant no longer limits the
 * read there — it marks the parts the owner calls stable for that consumer.
 *
 * A workspace with `private: true` in its workspace.yaml keeps the TE-0862
 * rule: a foreign document's fields and sections move only when the producer
 * App's `publishes:` grant names the consumer workspace (or `*`). No grant,
 * a malformed grant, `links:` and `memory_from:` all mean the same thing for
 * content there: deny. A private value that is not a boolean fails closed.
 * A local read is the owner reading its own workspace and may see the local
 * projection; it grants nothing across a workspace boundary.
 */

/** The read-only facts a request carries — never a workspace runtime or ops object. */
export interface AppReadRequestContext {
  /** the workspace whose consumer rights the read uses — stored spelling */
  consumerWorkspace: string;
  /** the workspace the session can write in — evidence that read and write authority differ */
  writeWorkspace: string;
  sessionId?: string;
  role?: string;
  focus?: {
    workspace: string;
    apps: string[];
    locked?: boolean;
  };
}

/** The parts of one App a matching publishes grant names — stored spellings. */
export interface AppPublishedParts {
  fields: string[];
  sections: string[];
}

/** The read projection of one App document. Discovery facts sit outside `fields`. */
export interface AppReadProjection {
  workspace: string;
  id: string;
  qualified: string;
  kind?: string;
  aliases: string[];
  /** visible frontmatter fields, keyed by their stored spelling */
  fields: Record<string, unknown>;
  /** visible document sections, in document order */
  sections: Section[];
  /**
   * TE-0875: set on a foreign read of an open workspace — every stored part
   * is visible there, so the reader cannot tell a missing part from an
   * unshared one. The publishes grants then only mark stable parts.
   */
  workspaceOpen?: boolean;
  /** TE-0875: the parts a publishes grant names for this reader, in an open workspace */
  published?: AppPublishedParts;
}

export type AppReadFailureCode = "USAGE" | "NOT_FOUND" | "FORBIDDEN" | "UNAVAILABLE";

export interface AppReadFailure {
  ok: false;
  code: AppReadFailureCode;
  message: string;
}

export type AppDiscoveryResult = { ok: true; entry: AppDirectoryEntry } | AppReadFailure;

export type AppReadResult = { ok: true; projection: AppReadProjection } | AppReadFailure;

const failure = (code: AppReadFailureCode, message: string): AppReadFailure => ({
  ok: false,
  code,
  message,
});

const clone = <T>(value: T): T => structuredClone(value);

const cloneEntry = (entry: AppDirectoryEntry): AppDirectoryEntry => ({
  ...entry,
  aliases: [...entry.aliases],
});

export const nameList = (value: unknown): string[] => {
  const one = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  return one
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.trim())
    .filter(Boolean);
};

/** Parse the open `publishes` metadata. Anything malformed fails closed. */
export function publicationGrants(meta: Record<string, unknown>): AppPublicationGrant[] {
  if (meta.publishes === undefined) return [];
  const parsed = AppPublication.safeParse(meta.publishes);
  if (!parsed.success) return [];
  return Array.isArray(parsed.data) ? parsed.data : [parsed.data];
}

export function grantMatches(grant: AppPublicationGrant, consumerWorkspace: string): boolean {
  return nameList(grant.to).some((to) => to === "*" || sameWorkspaceName(to, consumerWorkspace));
}

/**
 * The values the document itself holds. The index fills schema defaults
 * (`version: 1`), and a default is not a fact the owner published.
 */
function indexedValues(item: IndexedItem): Record<string, unknown> {
  const meta = item.meta as unknown as Record<string, unknown>;
  const stored = item.stored_fields;
  return stored ? Object.fromEntries(Object.entries(meta).filter(([k]) => stored.has(k))) : meta;
}

/** Select granted frontmatter fields by exact name first, then case-insensitively. */
export function selectedFields(
  meta: Record<string, unknown>,
  wanted: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keys = Object.keys(meta);
  for (const raw of wanted) {
    const wantedKey = raw.trim();
    if (!wantedKey || wantedKey.toLowerCase() === "publishes") continue;
    const key = Object.hasOwn(meta, wantedKey)
      ? wantedKey
      : keys.find((k) => k.toLowerCase() === wantedKey.toLowerCase());
    if (key !== undefined && key.toLowerCase() !== "publishes" && meta[key] !== undefined) {
      out[key] = clone(meta[key]);
    }
  }
  return out;
}

/**
 * The projection body is content, not file layout: blank lines directly after
 * the heading and before the next heading are dropped. Inner blank lines and
 * the final newline stay, so a contract quote keeps its markdown shape.
 */
export function projectionBody(body: string): string {
  const lines = body.split("\n");
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/**
 * Select granted sections, keeping document order. Exact spelling wins first;
 * the case-insensitive fallback runs only when no section has the exact
 * spelling. When the fallback has to choose between different spellings, it
 * takes the first spelling in document order; it never merges the spellings.
 */
export function selectedSections(item: Pick<IndexedItem, "sections">, wanted: readonly string[]): Section[] {
  const selected = new Set<number>();
  for (const raw of wanted) {
    const name = raw.trim();
    if (!name) continue;
    let indexes = item.sections.flatMap((s, i) => (s.heading.trim() === name ? [i] : []));
    if (!indexes.length) {
      const lower = name.toLowerCase();
      const first = item.sections
        .find((s) => s.heading.trim().toLowerCase() === lower)
        ?.heading.trim();
      if (first !== undefined) {
        indexes = item.sections.flatMap((s, i) => (s.heading.trim() === first ? [i] : []));
      }
    }
    for (const i of indexes) selected.add(i);
  }
  return item.sections
    .filter((_, i) => selected.has(i))
    .map((s) => ({ heading: s.heading, body: projectionBody(s.body) }));
}

export function projection(
  entry: AppDirectoryEntry,
  fields: Record<string, unknown>,
  sections: Section[],
): AppReadProjection {
  return {
    workspace: entry.workspace,
    id: entry.id,
    qualified: entry.qualified,
    ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
    aliases: [...entry.aliases],
    fields,
    sections,
  };
}

/**
 * The App document one id names. Document types may share an id (an App, a
 * skill and a machine named alike), and the index keeps the losers in
 * `duplicateNodes` — so a plain `index.get` can answer with a different
 * document. Only an App node may leave this boundary.
 */
export function appNode(index: Index, id: string): IndexedItem | undefined {
  const pack = index.loadedPacks().find((p) => p.name === APPS_PACK);
  if (!pack) return undefined;
  const types = appDocumentTypeIds(pack);
  const wanted = id.trim().toLowerCase();
  const named = [...index.items.values(), ...index.duplicateNodes].filter(
    (it) =>
      types.has(it.meta.type) &&
      index.packOf(it) === pack &&
      it.meta.id.trim().toLowerCase() === wanted,
  );
  return named.find((it) => it.meta.id === id) ?? named[0];
}

export class AppAccess {
  private readonly directory: AppDirectory;
  private readonly sources: readonly AppDirectorySource[];

  constructor(sources: readonly AppDirectorySource[], directory?: AppDirectory) {
    this.sources = [...sources];
    this.directory = directory ?? new AppDirectory(this.sources);
  }

  /** Every discoverable name. Publication rights do not narrow discovery. */
  entries(_request: AppReadRequestContext): AppDirectoryEntry[] {
    return this.directory.entries().map(cloneEntry);
  }

  /** The discoverable count — counts never include records or projections. */
  count(_request: AppReadRequestContext): number {
    return this.directory.count();
  }

  /** Resolve one qualified name to its discovery entry — never to its document. */
  discover(ref: string, _request: AppReadRequestContext): AppDiscoveryResult {
    const parsed = tryParseAppRef(ref);
    if (!parsed) return failure("USAGE", `bad app reference '${ref}'`);
    const entry = this.directory.get(`${parsed.workspace}:${parsed.app}`);
    if (!entry) return failure("NOT_FOUND", "app reference not visible");
    return { ok: true, entry: cloneEntry(entry) };
  }

  /**
   * Read one qualified App. Foreign reads re-check the producer workspace's
   * privacy and its current publication grants on every call; no projection
   * is cached here, so a changed flag, a revoked grant or a narrowed grant
   * takes effect on the next read.
   */
  read(ref: string, request: AppReadRequestContext): AppReadResult {
    const parsed = tryParseAppRef(ref);
    if (!parsed) return failure("USAGE", `bad app reference '${ref}'`);
    const entry = this.directory.get(`${parsed.workspace}:${parsed.app}`);
    if (!entry) {
      // A source that failed before its first discovery scan cannot name the
      // App, but the caller must still hear availability — not absence.
      const sourceState = (this.directory as Partial<AppDirectory>).sourceState;
      if (sourceState?.call(this.directory, parsed.workspace).status === "unavailable") {
        return failure("UNAVAILABLE", "app source unavailable");
      }
      return failure("NOT_FOUND", "app reference not visible");
    }

    let node: { item: IndexedItem; index: Index } | undefined;
    try {
      node = this.nodeOf(entry);
    } catch {
      return failure("UNAVAILABLE", "app source unavailable");
    }
    if (!node) return failure("NOT_FOUND", "app reference not visible");
    const { item, index } = node;

    // A live read may consume only as the workspace whose write authority the
    // session already holds. A mismatch is a confused-deputy attempt: fail
    // closed rather than let a caller borrow another consumer's grant.
    if (!sameWorkspaceName(request.consumerWorkspace, request.writeWorkspace)) {
      return failure("FORBIDDEN", "app read context does not match the active write workspace");
    }

    const meta = indexedValues(item);
    if (sameWorkspaceName(entry.workspace, request.consumerWorkspace)) {
      const fields = selectedFields(
        meta,
        Object.keys(meta).filter((k) => k.toLowerCase() !== "publishes"),
      );
      return {
        ok: true,
        projection: projection(
          entry,
          fields,
          item.sections.map((s) => ({ heading: s.heading, body: projectionBody(s.body) })),
        ),
      };
    }

    // every grant that reaches the consumer counts: a wide `*` grant never
    // hides a wider one that names the workspace, whatever their order
    const grants = publicationGrants(meta).filter((g) =>
      grantMatches(g, request.consumerWorkspace),
    );

    // TE-0875: an open workspace answers with every stored part except links
    // (the producer's own consumer notes) and publishes (the owner's policy).
    // The grants no longer narrow the read — they mark the stable parts. A
    // missing workspace.yaml holds no private key, so the workspace is open;
    // a present file that cannot be read or validated fails closed.
    if (!producerWorkspaceClosed(index)) {
      const fields = selectedFields(
        meta,
        Object.keys(meta).filter((k) => !["links", "publishes"].includes(k.toLowerCase())),
      );
      const out = projection(
        entry,
        fields,
        item.sections.map((s) => ({ heading: s.heading, body: projectionBody(s.body) })),
      );
      out.workspaceOpen = true;
      const published = publishedParts(meta, item, grants);
      if (published) out.published = published;
      return { ok: true, projection: out };
    }

    // a private workspace keeps the grant gate: no matching grant, no content
    if (!grants.length) {
      return failure(
        "FORBIDDEN",
        `app '${entry.qualified}' is not published to workspace '${request.consumerWorkspace}'`,
      );
    }
    const fields = selectedFields(
      meta,
      grants.flatMap((g) => nameList(g.fields)),
    );
    const sections = selectedSections(
      item,
      grants.flatMap((g) => nameList(g.sections)),
    );
    return { ok: true, projection: projection(entry, fields, sections) };
  }

  /** The live indexed node for a directory entry, resolved inside the boundary. */
  private nodeOf(entry: AppDirectoryEntry): { item: IndexedItem; index: Index } | undefined {
    // Prefer the directory's own source: LinkedWorkspaces wraps it with the
    // availability probe, while a caller-built source list can be a bare
    // store getter that would answer stale bytes during a filesystem outage.
    const sourceFor = (this.directory as Partial<AppDirectory>).sourceFor;
    const source =
      sourceFor?.call(this.directory, entry.workspace) ??
      this.sources.find((s) => sameWorkspaceName(s.workspace, entry.workspace));
    if (!source) return undefined;
    const index = source.index();
    const item = appNode(index, entry.id);
    return item ? { item, index } : undefined;
  }
}

/**
 * TE-0875: the producer workspace's privacy, re-read on every foreign read so
 * a changed flag takes effect like a changed grant. A missing workspace.yaml
 * holds no private key — the open default applies. A file that exists but
 * cannot be read or validated fails closed: it may carry `private: true`,
 * and a broken file must never open what the owner closed. A present
 * non-boolean value fails closed.
 */
export function producerWorkspaceClosed(index: Index): boolean {
  try {
    return workspacePrivacy(loadWorkspaceConfig(index.plansDir).private).closed;
  } catch (error) {
    return !(error instanceof NotFoundError);
  }
}

/**
 * TE-0875: the parts the matching grants name, in stored spellings — the
 * stability marks of an open read. Only parts the document really holds can
 * be marked; a grant that names a missing part marks nothing there.
 */
export function publishedParts(
  meta: Record<string, unknown>,
  item: Pick<IndexedItem, "sections">,
  grants: AppPublicationGrant[],
): AppPublishedParts | undefined {
  if (!grants.length) return undefined;
  const fields = Object.keys(
    selectedFields(meta, grants.flatMap((g) => nameList(g.fields))),
  ).filter((k) => k.toLowerCase() !== "links");
  const sections = selectedSections(item, grants.flatMap((g) => nameList(g.sections))).map(
    (s) => s.heading,
  );
  if (!fields.length && !sections.length) return undefined;
  return { fields, sections };
}
