import { formatAppRef, tryParseAppRef } from "../../core/address/app-ref.js";
import type { Pack } from "../../core/pack/index.js";
import type { PackRelation } from "../../core/pack/index.js";
import { parseToType } from "../../core/pack/load.js";
import type { Index } from "../../core/index/index.js";
import { sameWorkspaceName } from "../../core/config/config.js";
import { appDocumentTypeIds } from "../../core/ops/apps.js";
import {
  AppDirectory,
  allAppsVisible,
  appItemsOf,
  type AppDirectoryEntry,
  type AppDirectorySource,
  type AppDirectoryVisibility,
} from "./app-directory.js";

/**
 * TE-0866 / E6-09: direct App consumers across workspace links
 * (docs/FEDERATED-APPS.md §2, §6). The apps pack's `uses` edge resolves
 * App keys — a local App id stays a local edge, a declared link name or a
 * qualified `ws:app` entry lands as the qualified producer ref — so every
 * registered workspace index already holds its own half of the federation
 * graph in `resolved`. This module joins those halves at read time:
 * nothing is persisted, no task dependency is created, and the local
 * `consumers` reverse facet is untouched.
 *
 * A link declaration alone never makes a consumer — only a `uses` edge
 * that resolves through it counts, so a holder that does not use the App
 * invents no dependency. Local keys still win inside their own workspace
 * (a name collision resolves locally, never to a foreign owner), and a
 * shared `repo` is never read here at all. The walk is one hop: a
 * consumer's own consumers are not the producer's consumers.
 *
 * Visibility applies in both directions through the directory's
 * predicate: `consumersOf` filters the consumer identities, `usesOf`
 * filters the producer identities, and a source that cannot be read —
 * or an edge whose far identity fails the filter — marks the answer
 * `partial`, so an empty list never claims "no consumers" when the
 * derivation could not see everything.
 */

/** One direct consumer edge — both ends qualified `<workspace>:<app>`. */
export interface AppConsumerEdge {
  consumer: string;
  producer: string;
  /** the stored key that resolved — the local link name or qualified ref spelling */
  key: string;
  /** the relation whose edge resolved — pack data, never a literal */
  relation: string;
  /** the consumer document's index path — a locator for the owning workspace only */
  consumerPath: string;
}

export interface AppConsumerList {
  /** the visible far-end identities, sorted by qualified name */
  entries: AppDirectoryEntry[];
  /**
   * true when at least one direct edge's far identity is not visible to
   * the caller — hidden identities, or a source index that could not be
   * read. `entries` is then a lower bound, never the whole set.
   */
  partial: boolean;
}

const keyOf = (qualified: string): string => qualified.trim().toLowerCase();

/**
 * The relations whose resolved edges name Apps — the pack data picks
 * them (a declared reverse facet over a `resolve` edge whose target is
 * an App document type), so no relation literal lives here. For the
 * apps pack that is the uses edge.
 */
export function consumerRelations(pack: Pack | undefined): PackRelation[] {
  if (!pack) return [];
  const appTypes = appDocumentTypeIds(pack);
  if (!appTypes.size) return [];
  return (pack.relations ?? []).filter((r) => {
    if (r.reverse === undefined || r.resolve === undefined) return false;
    return (r.to ?? []).some((to) => {
      const target = parseToType(to);
      return (target.pack === undefined || target.pack === pack.name) && appTypes.has(target.type);
    });
  });
}

/**
 * One resolved node → the qualified producer it names. A qualified
 * `ws:app` node keeps its stored spelling; a bare node id is an App of
 * the edge's own workspace — the index already resolved the key locally.
 */
function producerRef(workspace: string, node: string): string | undefined {
  const ref = tryParseAppRef(node);
  if (ref) return formatAppRef(ref);
  const id = node.trim();
  return id ? `${workspace}:${id}` : undefined;
}

/** Every direct consumer edge one workspace index declares. */
function edgesOfSource(workspace: string, index: Index): AppConsumerEdge[] {
  const out = new Map<string, AppConsumerEdge>();
  for (const it of appItemsOf(index)) {
    const consumer = `${workspace}:${it.meta.id}`;
    const cKey = keyOf(consumer);
    for (const rel of consumerRelations(index.packOf(it))) {
      for (const ref of it.resolved?.[rel.id] ?? []) {
        for (const node of ref.nodes) {
          const producer = producerRef(workspace, node);
          if (producer === undefined) continue;
          const dedupe = `${cKey}→${keyOf(producer)}→${ref.key.toLowerCase()}→${rel.id}`;
          if (!out.has(dedupe)) {
            out.set(dedupe, {
              consumer,
              producer,
              key: ref.key,
              relation: rel.id,
              consumerPath: it.path,
            });
          }
        }
      }
    }
  }
  return [...out.values()];
}

interface CachedEdges {
  index: Index;
  revision: number;
  edges: AppConsumerEdge[];
}

const compareQualified = (a: string, b: string) => {
  const ka = keyOf(a);
  const kb = keyOf(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
};

export class AppConsumers {
  private readonly cache = new Map<AppDirectorySource, CachedEdges>();
  private readonly directory: AppDirectory;

  constructor(
    private readonly sources: readonly AppDirectorySource[],
    directory?: AppDirectory,
  ) {
    this.directory = directory ?? new AppDirectory(sources);
  }

  /**
   * The direct consumers of one qualified App — every workspace's Apps
   * whose `uses` edge resolves to it, once each. `visible` decides which
   * consumer identities may be named; `partial` reports that the list is
   * incomplete rather than empty.
   */
  consumersOf(ref: string, visible: AppDirectoryVisibility = allAppsVisible): AppConsumerList {
    return this.farEnd(ref, "producer", visible);
  }

  /**
   * The direct Apps one qualified App uses — the same edges read from
   * the consumer's side, with the same visibility rule applied to the
   * producer identities.
   */
  usesOf(ref: string, visible: AppDirectoryVisibility = allAppsVisible): AppConsumerList {
    return this.farEnd(ref, "consumer", visible);
  }

  /**
   * The raw edges of one workspace, with the stored keys and locators. These
   * are consumer-owned facts: callers may read them only for a workspace
   * whose integration evidence this session is authorized to inspect.
   */
  localEdgesOf(workspace: string): AppConsumerEdge[] {
    const source = this.sources.find((s) => sameWorkspaceName(s.workspace, workspace));
    return source ? this.cached(source) : [];
  }

  private farEnd(
    ref: string,
    end: "producer" | "consumer",
    visible: AppDirectoryVisibility,
  ): AppConsumerList {
    const parsed = tryParseAppRef(ref);
    if (!parsed) return { entries: [], partial: false };
    const wanted = keyOf(`${parsed.workspace}:${parsed.app}`);
    const found = new Map<string, string>(); // qualified → stored spelling
    let partial = false;
    for (const source of this.sources) {
      let edges: AppConsumerEdge[];
      try {
        edges = this.cached(source);
      } catch {
        // an unreadable source can hide consumers — the answer is partial
        partial = true;
        continue;
      }
      for (const edge of edges) {
        const near = end === "producer" ? edge.consumer : edge.producer;
        const far = end === "producer" ? edge.producer : edge.consumer;
        if (keyOf(far) !== wanted) continue;
        if (!found.has(keyOf(near))) found.set(keyOf(near), near);
      }
    }
    // one visibility-filtered scan — a directory that cannot answer marks
    // every edge partial rather than dropping identities silently
    let visibleEntries: AppDirectoryEntry[] | undefined;
    try {
      visibleEntries = this.directory.entries(visible);
    } catch {
      partial = true;
    }
    const byKey = new Map((visibleEntries ?? []).map((e) => [keyOf(e.qualified), e]));
    const entries: AppDirectoryEntry[] = [];
    for (const qualified of [...found.values()].sort(compareQualified)) {
      const entry = byKey.get(keyOf(qualified));
      if (entry) entries.push(entry);
      else partial = true; // hidden or unverifiable — never a silent drop
    }
    return { entries, partial };
  }

  /** The source's edges, rebuilt only when its live index or revision moved. */
  private cached(source: AppDirectorySource): AppConsumerEdge[] {
    const index = source.index();
    const hit = this.cache.get(source);
    if (hit && hit.index === index && hit.revision === index.revision) return hit.edges;
    const edges = edgesOfSource(source.workspace, index);
    this.cache.set(source, { index, revision: index.revision, edges });
    return edges;
  }
}
