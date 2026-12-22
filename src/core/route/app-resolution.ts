/**
 * TE-0864 / E6-07: resolve one App name to its owner (docs/FEDERATED-APPS.md
 * §2, "Resolution order"). Pure: the caller hands over the names it may see,
 * and the answer is a qualified `<workspace>:<app>` reference or a choice. It
 * selects no workspace, moves no focus and reads no document — unlike
 * `routeChat`, whose scores are only a hint for a new chat.
 *
 * The first step that answers wins:
 *   1. a qualified reference — it never falls back to another step;
 *   2. an App of the active workspace (id, repo or alias);
 *   3. a link name or link alias the active workspace declares;
 *   4. exactly one visible App elsewhere.
 * Owners that differ are never ranked against each other: two of them make a
 * choice for the caller.
 */

/** The names one App answers to. `repo` is present for local Apps only. */
export interface AppNameEntry {
  workspace: string;
  /** canonical id, stored spelling */
  id: string;
  aliases: readonly string[];
  repo?: string;
}

/** One declared link of the active workspace. */
export interface AppNameLink {
  name: string;
  aliases?: readonly string[];
  /** qualified `<workspace>:<app>` */
  target: string;
}

export interface AppNameScope {
  /** the active workspace — its Apps win over every other match */
  workspace: string;
  /** every entry the caller may see, the local ones included */
  entries: readonly AppNameEntry[];
  links: readonly AppNameLink[];
}

export type AppNameVia = "qualified" | "local" | "link" | "global";

export type AppNameResolution =
  | { status: "resolved"; ref: string; workspace: string; id: string; via: AppNameVia }
  | { status: "ambiguous"; via: AppNameVia; choices: string[] }
  | { status: "not_found"; message: string };

const fold = (s: string) => s.trim().toLowerCase();
const same = (a: string, b: string) => fold(a) === fold(b);
const refOf = (e: AppNameEntry) => `${e.workspace}:${e.id}`;
const byRef = (a: AppNameEntry, b: AppNameEntry) => {
  const [x, y] = [refOf(a).toLowerCase(), refOf(b).toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
};

/**
 * The entries a name fits best: exact spellings before other cases, and in
 * each group the id before the repo before an alias.
 */
function bestMatches(entries: readonly AppNameEntry[], name: string): AppNameEntry[] {
  const exact = (a: string) => a.trim() === name;
  const anyCase = (a: string) => same(a, name);
  for (const eq of [exact, anyCase]) {
    for (const names of [
      (e: AppNameEntry) => [e.id],
      (e: AppNameEntry) => (e.repo ? [e.repo] : []),
      (e: AppNameEntry) => e.aliases,
    ]) {
      const hit = entries.filter((e) => names(e).some(eq));
      if (hit.length) return hit;
    }
  }
  return [];
}

function answer(hits: readonly AppNameEntry[], via: AppNameVia): AppNameResolution | undefined {
  if (!hits.length) return undefined;
  if (hits.length === 1) {
    const [e] = hits;
    return { status: "resolved", ref: refOf(e), workspace: e.workspace, id: e.id, via };
  }
  return { status: "ambiguous", via, choices: [...hits].sort(byRef).map(refOf) };
}

export function resolveAppName(input: string, scope: AppNameScope): AppNameResolution {
  const name = input.trim();
  const notFound = (message: string): AppNameResolution => ({ status: "not_found", message });
  if (!name) return notFound("no App name given");

  const inWorkspace = (ws: string) => scope.entries.filter((e) => same(e.workspace, ws));
  const qualified = (ref: string, via: AppNameVia) => {
    const i = ref.indexOf(":");
    return answer(bestMatches(inWorkspace(ref.slice(0, i)), ref.slice(i + 1).trim()), via);
  };

  if (name.includes(":")) {
    return (
      qualified(name, "qualified") ??
      notFound(
        `no visible App answers '${name}' — a qualified name is never replaced by another App`,
      )
    );
  }

  const local = answer(bestMatches(inWorkspace(scope.workspace), name), "local");
  if (local) return local;

  // a declared link is a decision: when its target is not visible the answer
  // is a gap, never a different App that happens to share the name
  for (const names of [(l: AppNameLink) => [l.name], (l: AppNameLink) => l.aliases ?? []]) {
    const targets = new Map<string, string>();
    for (const l of scope.links) {
      if (names(l).some((n) => same(n, name)) && !targets.has(fold(l.target)))
        targets.set(fold(l.target), l.target);
    }
    if (!targets.size) continue;
    const found = [...targets.values()].flatMap((t) => {
      const i = t.indexOf(":");
      return inWorkspace(t.slice(0, i)).filter((e) => same(e.id, t.slice(i + 1)));
    });
    return (
      answer(found, "link") ??
      notFound(`link '${name}' names '${[...targets.values()].join("', '")}', which is not visible`)
    );
  }

  const elsewhere = scope.entries.filter(
    (e) => !same(e.workspace, scope.workspace) && bestMatches([e], name).length > 0,
  );
  const owners = new Set(elsewhere.map((e) => fold(e.workspace)));
  const global = answer(owners.size > 1 ? elsewhere : bestMatches(elsewhere, name), "global");
  return global ?? notFound(`no visible App answers '${name}'`);
}
