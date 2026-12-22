import { APPS_PACK } from "../../core/pack/load.js";
import { appDocumentTypeIds } from "../../core/ops/apps.js";
import type { Index, IndexedItem } from "../../core/index/index.js";
import { sameWorkspaceName } from "../../core/config/config.js";

/**
 * TE-0859 / E6-02: the derived directory of visible Apps (docs/FEDERATED-APPS.md
 * §6). It is a read-only aggregate of the registered workspace indexes —
 * never a stored copy and never a disk scan of its own. Each entry carries
 * only the discovery set the design grants before any read policy: the
 * qualified name, the local id, the declared aliases, the kind and the
 * owning workspace. Producer records (`repo`, `run`, `cwd`, sections,
 * record streams) stay out of the projection until E6-06 gates reads.
 *
 * The directory is internal until E6-06: callers pass a visibility
 * predicate and it is applied before any count, sort or lookup, so an
 * unauthorized entry can never leak through a count or a ranking.
 */

/** One visible App — the E6-01 discovery set, nothing more. */
export interface AppDirectoryEntry {
  /** the owning workspace's registry name — stored spelling */
  workspace: string;
  /** the App's canonical id — stored spelling */
  id: string;
  /** `<workspace>:<app>` — the qualified reference of E6-01 */
  qualified: string;
  /** the operational kind the document declares, when it does */
  kind?: string;
  /** the declared aliases — resolution names, never identity */
  aliases: string[];
}

/** Decides whether an entry may be seen — applied before count/sort/lookup. */
export type AppDirectoryVisibility = (entry: AppDirectoryEntry) => boolean;

/** The pre-E6-06 default: every entry visible. Access checks land later. */
export const allAppsVisible: AppDirectoryVisibility = () => true;

/** A workspace's live index — a getter so a store reindex swaps in the fresh Index. */
export interface AppDirectorySource {
  /** the workspace's registry name — the qualified-id owner */
  workspace: string;
  index: () => Index;
}

interface CachedSource {
  index?: Index;
  revision: number;
  entries: AppDirectoryEntry[];
  /** the source's live index threw — the workspace is unavailable, not empty */
  failed: boolean;
  /** one more every time a different index or revision builds the entries */
  generation: number;
}

/** What one workspace contributes right now — missing, down, or readable. */
export type AppDirectorySourceState =
  | { status: "missing" }
  | { status: "unavailable" }
  | { status: "available"; index: Index; hasAppsPack: boolean; generation: number };

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v : undefined;

const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/**
 * The App document nodes one index contributes — items first, then
 * overwritten duplicates, deduped by id like the directory itself. TE-0866
 * shares this scan: consumer edges come from the same nodes the directory
 * names, so an App the directory hides never feeds a consumer list.
 */
export function appItemsOf(index: Index): IndexedItem[] {
  const appsPack = index.loadedPacks().find((p) => p.name === APPS_PACK);
  if (!appsPack) return [];
  const typeIds = appDocumentTypeIds(appsPack);
  if (!typeIds.size) return [];
  const out: IndexedItem[] = [];
  const seen = new Set<string>();
  const consider = (it: IndexedItem) => {
    if (index.packOf(it) !== appsPack || !typeIds.has(it.meta.type)) return;
    const id = it.meta.id;
    if (!id) return;
    const key = id.trim().toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(it);
  };
  for (const it of index.items.values()) consider(it);
  for (const it of index.duplicateNodes) consider(it);
  return out;
}

/** The App nodes one index contributes — items first, then overwritten duplicates. */
function entriesOf(workspace: string, index: Index): AppDirectoryEntry[] {
  return appItemsOf(index).map((it) => {
    const meta = it.meta as unknown as Record<string, unknown>;
    return {
      workspace,
      id: it.meta.id,
      qualified: `${workspace}:${it.meta.id}`,
      kind: text(meta.kind),
      aliases: list(meta.aliases),
    };
  });
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const compareEntries = (a: AppDirectoryEntry, b: AppDirectoryEntry) =>
  cmp(a.workspace.toLowerCase(), b.workspace.toLowerCase()) ||
  cmp(a.id.toLowerCase(), b.id.toLowerCase());

export class AppDirectory {
  private readonly cache = new Map<AppDirectorySource, CachedSource>();

  constructor(private readonly sources: readonly AppDirectorySource[]) {}

  /** Every visible entry, sorted — the filter runs before the sort. */
  entries(visible: AppDirectoryVisibility = allAppsVisible): AppDirectoryEntry[] {
    const out: AppDirectoryEntry[] = [];
    for (const source of this.sources) {
      for (const entry of this.cached(source).entries) {
        if (visible(entry)) out.push(entry);
      }
    }
    return out.sort(compareEntries);
  }

  /** The visible count — unauthorized entries are removed before it is taken. */
  count(visible: AppDirectoryVisibility = allAppsVisible): number {
    return this.entries(visible).length;
  }

  /** One qualified `<workspace>:<app>` lookup; owner and id compare case-insensitively. */
  get(qualified: string, visible: AppDirectoryVisibility = allAppsVisible): AppDirectoryEntry | undefined {
    const i = qualified.indexOf(":");
    if (i <= 0) return undefined;
    const owner = qualified.slice(0, i).trim().toLowerCase();
    const id = qualified.slice(i + 1).trim().toLowerCase();
    if (!owner || !id) return undefined;
    return this.entries(visible).find(
      (e) => e.workspace.toLowerCase() === owner && e.id.trim().toLowerCase() === id,
    );
  }

  /** Every visible entry a bare name answers — id or declared alias, case-insensitive. */
  match(name: string, visible: AppDirectoryVisibility = allAppsVisible): AppDirectoryEntry[] {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return [];
    return this.entries(visible).filter(
      (e) =>
        e.id.trim().toLowerCase() === wanted ||
        e.aliases.some((a) => a.trim().toLowerCase() === wanted),
    );
  }

  /** The source a workspace name maps to — case-insensitive, stored spelling kept. */
  sourceFor(workspace: string): AppDirectorySource | undefined {
    return this.sources.find((s) => sameWorkspaceName(s.workspace, workspace));
  }

  /**
   * The source's current availability for health checks. A missing source is
   * not the same as a source whose index cannot be read, and neither is the
   * same as a ready workspace that simply has no Apps pack.
   */
  sourceState(workspace: string): AppDirectorySourceState {
    const source = this.sourceFor(workspace);
    if (!source) return { status: "missing" };
    const cached = this.cached(source);
    if (cached.failed || cached.index === undefined) return { status: "unavailable" };
    try {
      const appsPack = cached.index.loadedPacks().find((p) => p.name === APPS_PACK);
      const hasAppsPack = appsPack !== undefined && appDocumentTypeIds(appsPack).size > 0;
      return {
        status: "available",
        index: cached.index,
        hasAppsPack,
        generation: cached.generation,
      };
    } catch {
      return { status: "unavailable" };
    }
  }

  /**
   * The source's entries, rebuilt only when its live index or revision moved.
   * A failed source keeps its last readable discovery rows: they resolve the
   * qualified name only while sourceState/read answer UNAVAILABLE, so no
   * stale producer fact reads as current. A source that was never read has
   * no rows to keep.
   */
  private cached(source: AppDirectorySource): CachedSource {
    let index: Index | undefined;
    let failed = false;
    try {
      index = source.index();
    } catch {
      failed = true;
    }
    const hit = this.cache.get(source);
    if (failed) {
      if (hit) {
        const next: CachedSource = { ...hit, failed: true };
        this.cache.set(source, next);
        return next;
      }
      const empty: CachedSource = {
        index: undefined,
        revision: -1,
        entries: [],
        failed: true,
        generation: 0,
      };
      this.cache.set(source, empty);
      return empty;
    }
    if (hit && hit.index === index && hit.revision === index!.revision) {
      if (!hit.failed) return hit;
      const recovered: CachedSource = { ...hit, failed: false };
      this.cache.set(source, recovered);
      return recovered;
    }
    const next: CachedSource = {
      index,
      revision: index?.revision ?? -1,
      entries: index === undefined ? [] : entriesOf(source.workspace, index),
      failed: false,
      generation: (hit?.generation ?? 0) + 1,
    };
    this.cache.set(source, next);
    return next;
  }
}
