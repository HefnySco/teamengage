import { APPS_PACK } from "../../core/pack/load.js";
import { appDocumentTypeIds } from "../../core/ops/apps.js";
import type { Index, IndexedItem } from "../../core/index/index.js";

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
  index: Index;
  revision: number;
  entries: AppDirectoryEntry[];
}

const text = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v : undefined;

const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** The App nodes one index contributes — items first, then overwritten duplicates. */
function entriesOf(workspace: string, index: Index): AppDirectoryEntry[] {
  const appsPack = index.loadedPacks().find((p) => p.name === APPS_PACK);
  if (!appsPack) return [];
  const typeIds = appDocumentTypeIds(appsPack);
  if (!typeIds.size) return [];
  const out: AppDirectoryEntry[] = [];
  const seen = new Set<string>();
  const consider = (it: IndexedItem) => {
    if (index.packOf(it) !== appsPack || !typeIds.has(it.meta.type)) return;
    const id = it.meta.id;
    if (!id) return;
    const key = id.trim().toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const meta = it.meta as unknown as Record<string, unknown>;
    out.push({
      workspace,
      id,
      qualified: `${workspace}:${id}`,
      kind: text(meta.kind),
      aliases: list(meta.aliases),
    });
  };
  for (const it of index.items.values()) consider(it);
  for (const it of index.duplicateNodes) consider(it);
  return out;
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
      for (const entry of this.cached(source)) {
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

  /** The source's entries, rebuilt only when its live index or revision moved. */
  private cached(source: AppDirectorySource): AppDirectoryEntry[] {
    const index = source.index();
    const hit = this.cache.get(source);
    if (hit && hit.index === index && hit.revision === index.revision) return hit.entries;
    const entries = entriesOf(source.workspace, index);
    this.cache.set(source, { index, revision: index.revision, entries });
    return entries;
  }
}
