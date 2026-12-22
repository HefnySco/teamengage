import { searchDocs, type SearchDoc } from "../../core/index/search.js";
import { sameWorkspaceName } from "../../core/config/config.js";
import type { AppAccess, AppReadProjection, AppReadRequestContext } from "./app-access.js";

/**
 * TE-0863 / E6-05: App search over the workspaces a caller names. Every
 * document text comes from `AppAccess.read`, so the corpus holds what that
 * read may show: every stored part of an open workspace's App (TE-0875),
 * the granted parts of a private one, and the caller's own Apps in full.
 * An App the read refuses contributes nothing — no row, no count, no gap
 * line — because its content is not known to this search.
 */

/** One hit — `ref` is qualified, so equal local ids of two owners never collide. */
export interface AppSearchHit {
  ref: string;
  title: string;
  section?: string;
  snippet: string;
}

export interface AppSearchResult {
  hits: AppSearchHit[];
  /** every match before the limit */
  total: number;
  /** the named workspaces and Apps this search could not read, one line each */
  gaps: string[];
}

export const ALL_WORKSPACES = "*";

/** A field value as one line of text. */
export function appValueText(value: unknown): string {
  return (typeof value === "string" ? value : (JSON.stringify(value) ?? "")).trim();
}

/** One line, also when the stored title holds line breaks. */
export const appTitle = (p: AppReadProjection): string =>
  (typeof p.fields.title === "string" ? p.fields.title.replace(/\s+/g, " ").trim() : "") || p.id;

function docsOf(p: AppReadProjection): SearchDoc[] {
  const base = {
    kind: "item" as const,
    id: p.qualified,
    title: appTitle(p),
    domains: [],
    date: "",
  };
  return [
    {
      ...base,
      text: [...p.aliases, ...Object.values(p.fields).map(appValueText)].join("\n"),
    },
    ...p.sections.map((s) => ({ ...base, text: s.body, section: s.heading.trim() })),
  ];
}

export function searchApps(
  access: AppAccess,
  request: AppReadRequestContext,
  q: {
    text: string;
    workspaces: readonly string[];
    registered: readonly string[];
    failedWorkspaces?: readonly string[];
    limit?: number;
  },
): AppSearchResult {
  const gaps: string[] = [];
  const names = [...new Set(q.workspaces.map((w) => w.trim()).filter(Boolean))];
  const all = names.includes(ALL_WORKSPACES);
  const failedWorkspaces = q.failedWorkspaces ?? [];
  const failedGapKeys = new Set<string>();
  const failedGap = (workspace: string) => {
    const key = workspace.trim().toLowerCase();
    if (failedGapKeys.has(key)) return;
    failedGapKeys.add(key);
    gaps.push(`workspace '${workspace}': did not load`);
  };
  for (const n of names) {
    if (n !== ALL_WORKSPACES && !q.registered.some((r) => sameWorkspaceName(r, n))) {
      const failed = failedWorkspaces.find((f) => sameWorkspaceName(f, n));
      if (failed !== undefined) failedGap(failed);
      else gaps.push(`workspace '${n}': not registered`);
    }
  }
  if (all) {
    for (const failed of failedWorkspaces) {
      if (!q.registered.some((r) => sameWorkspaceName(r, failed))) failedGap(failed);
    }
  }
  const docs: SearchDoc[] = [];
  for (const entry of access.entries(request)) {
    if (!all && !names.some((n) => sameWorkspaceName(n, entry.workspace))) continue;
    const read = access.read(entry.qualified, request);
    if (read.ok) docs.push(...docsOf(read.projection));
    else if (read.code === "UNAVAILABLE") gaps.push(`${entry.qualified}: unavailable`);
  }
  const matches = searchDocs(docs, q.text, { limit: Infinity });
  return {
    hits: matches.slice(0, q.limit ?? 10).map((h) => ({
      ref: h.id,
      title: h.title,
      ...(h.section !== undefined ? { section: h.section } : {}),
      snippet: h.snippet,
    })),
    total: matches.length,
    gaps,
  };
}
