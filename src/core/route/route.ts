import { existsSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import {
  expandTilde,
  loadMachineConfig,
  resolveRepoDirs,
  type LoadedWorkspace,
} from "../config/config.js";
import { idPrefix } from "../address/refs.js";
import { loadApps, type LoadedApp } from "../ops/apps.js";
import { loadMachines } from "../ops/machine.js";

/**
 * TE-0791: route a chat to its workspace and Apps. The function only
 * reads — it scans every registered workspace and scores four signals,
 * strongest first: the cwd (an App's repo or machine path, or the task
 * folder), an item id in the text (the TE-0517 prefix rule), an App
 * id/repo/alias in the text, and workspace.yaml domain keywords.
 */

export interface RouteWorkspace {
  /** registry name — the value `workspace` answers with */
  name: string;
  ws: LoadedWorkspace;
}

export interface RouteAppHit {
  id: string;
  why: string;
  score: number;
}

export interface RouteAlternative {
  workspace: string;
  score: number;
  apps: RouteAppHit[];
}

export interface RouteResult {
  /** the chosen workspace — null when nothing matched or the top two tie */
  workspace: string | null;
  /** ranked Apps of the chosen workspace (empty on a workspace tie) */
  apps: RouteAppHit[];
  /** the other scored workspaces — on a workspace tie, every candidate */
  alternatives: RouteAlternative[];
  confident: boolean;
}

export interface RouteInput {
  text?: string;
  cwd?: string;
}

export interface RouteOptions {
  home?: string;
}

/* signal weights — the summary's order: folder > item id > app > domain */
const FOLDER_APP = 100;
const FOLDER_WS = 100;
const FOLDER_REPO = 60;
const ITEM_ID = 50;
const APP_NAME = 30;
const DOMAIN = 10;
const DEFAULT_MARGIN = 0.2;

const within = (p: string, dir: string) => p === dir || p.startsWith(dir + sep);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whole-word, case-insensitive phrase match. The boundary class keeps
 * `-` and `_` inside a word — `te` never matches inside `TE-0760`, and
 * `de_mavlink` never matches inside `de_mavlink_sim`.
 */
function phraseRe(term: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(term)}(?![A-Za-z0-9_-])`, "i");
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : undefined;
};

/** workspace.yaml domain terms — each domain name plus its keywords, lowercased */
function domainTerms(ws: LoadedWorkspace): RegExp[] {
  const terms = new Set<string>();
  for (const [name, def] of Object.entries(ws.config.domains ?? {})) {
    if (name) terms.add(name.toLowerCase());
    const kws = (def as { keywords?: unknown } | null)?.keywords;
    if (Array.isArray(kws)) {
      for (const k of kws) if (typeof k === "string" && k.trim()) terms.add(k.trim().toLowerCase());
    }
  }
  return [...terms].map(phraseRe);
}

/** the matchable names of one App — aliases first, then id, then repo */
function appNameMatchers(app: LoadedApp): { name: string; kind: string; re: RegExp }[] {
  const out: { name: string; kind: string; re: RegExp }[] = [];
  for (const a of app.aliases ?? []) {
    if (a.trim()) out.push({ name: a.trim(), kind: "alias", re: phraseRe(a.trim()) });
  }
  if (app.id.trim()) out.push({ name: app.id.trim(), kind: "id", re: phraseRe(app.id.trim()) });
  if (app.repo?.trim()) out.push({ name: app.repo.trim(), kind: "repo", re: phraseRe(app.repo.trim()) });
  return out;
}

/**
 * The local paths one App answers to for the folder signal: the dir its
 * `repo` names in the workspace repos globs, its `cwd`, and every path a
 * machine record gives an entry named like the App (id, repo or alias).
 */
function appPaths(
  ws: LoadedWorkspace,
  app: LoadedApp,
  repoDirs: Map<string, string>,
  machines: ReturnType<typeof loadMachines>,
  home?: string,
): { path: string; via: string }[] {
  const names = new Set(
    [app.id, app.repo, ...(app.aliases ?? [])]
      .filter((n): n is string => typeof n === "string" && n.length > 0)
      .map((n) => n.toLowerCase()),
  );
  const out: { path: string; via: string }[] = [];
  const push = (path: string | undefined, via: string) => {
    if (!path) return;
    const abs = resolve(path);
    // a machine path that does not exist here cannot hold the cwd
    if (via === "machine path" && !existsSync(abs)) return;
    if (!out.some((p) => p.path === abs)) out.push({ path: abs, via });
  };
  if (app.repo) push(repoDirs.get(app.repo), `repo ${app.repo}`);
  if (app.cwd) push(resolve(ws.root, expandTilde(app.cwd, home)), "declared cwd");
  for (const l of machines) {
    if (!l.machine) continue;
    for (const m of l.machine.apps) {
      if (!names.has(m.name.toLowerCase())) continue;
      push(m.path, "machine path");
      for (const p of Object.values(m.paths ?? {})) push(p, "machine path");
    }
  }
  return out;
}

interface WorkspaceSignals {
  target: RouteWorkspace;
  score: number;
  apps: Map<string, RouteAppHit>;
}

/**
 * Score every registered workspace for `input`. Read-only: the loaders
 * (apps, machines, repo dirs) cache by file signature, so a repeat call
 * is cheap.
 */
export function routeChat(
  workspaces: RouteWorkspace[],
  input: RouteInput,
  opts: RouteOptions = {},
): RouteResult {
  const text = input.text ?? "";
  const home = opts.home ?? process.env.TEAMENGAGE_HOME;
  const cwd = input.cwd ? resolve(expandTilde(input.cwd, home)) : undefined;

  // item ids in the text — TE-0517's prefix rule resolves the owner
  const idPrefixes = new Set<string>();
  if (text) {
    for (const m of text.matchAll(/\b[A-Za-z][A-Za-z0-9]*-\d+\b/g)) {
      const id = m[0].toUpperCase();
      if (/^[A-Z][A-Z0-9]*-\d+$/.test(id)) idPrefixes.add(idPrefix(id));
    }
  }

  const machineMargin = num(loadMachineConfig(home).route_margin);
  const allRoots = workspaces.map((w) => resolve(w.ws.root));
  const scored: WorkspaceSignals[] = [];

  for (const target of workspaces) {
    const sig: WorkspaceSignals = { target, score: 0, apps: new Map() };
    const appHit = (id: string) => {
      let h = sig.apps.get(id);
      if (!h) {
        h = { id, why: "", score: 0 };
        sig.apps.set(id, h);
      }
      return h;
    };
    const bump = (n: number) => {
      sig.score += n;
    };
    const why = (h: RouteAppHit, part: string) => {
      h.why = h.why ? `${h.why}; ${part}` : part;
    };

    let apps: LoadedApp[] = [];
    try {
      apps = loadApps(target.ws.root);
    } catch {
      /* a workspace with no apps pack answers no Apps */
    }
    let machines: ReturnType<typeof loadMachines> = [];
    try {
      machines = loadMachines(target.ws.root);
    } catch {
      /* no machines docs — repo dirs still route */
    }
    const repoDirs = resolveRepoDirs(target.ws, home);
    const repoPaths = [...new Set(repoDirs.values())];

    // signal 1 — the cwd: an App's repo/machine path, a repo dir, the task folder.
    // A cwd inside ANOTHER workspace's root belongs to that workspace — its
    // repos globs can sweep up a sibling task folder (de_tasks' ../* sees
    // Tasks-TeamEngage-OS), so repo and App folder hits pause there.
    if (cwd) {
      const ownRoot = resolve(target.ws.root);
      const inOtherWorkspace = allRoots.some((r) => r !== ownRoot && within(cwd, r));
      if (within(cwd, ownRoot)) bump(FOLDER_WS);
      if (!inOtherWorkspace) {
        if (repoPaths.some((p) => within(cwd, p))) bump(FOLDER_REPO);
        for (const app of apps) {
          if (app.error !== undefined) continue;
          const hit = appPaths(target.ws, app, repoDirs, machines, home).find((p) =>
            within(cwd, p.path),
          );
          if (hit) {
            const h = appHit(app.id);
            h.score += FOLDER_APP;
            why(h, `folder ${basename(hit.path)}`);
            bump(FOLDER_APP);
          }
        }
      }
    }

    // signal 2 — item ids: the workspace that mints the prefix
    for (const prefix of idPrefixes) {
      if (target.ws.prefixToProject.has(prefix)) bump(ITEM_ID);
    }

    // signal 3 — App id, repo or alias as a whole word in the text
    if (text) {
      for (const app of apps) {
        if (app.error !== undefined) continue;
        for (const m of appNameMatchers(app)) {
          if (m.re.test(text)) {
            const h = appHit(app.id);
            h.score += APP_NAME;
            why(h, `${m.kind} ${m.name}`);
            bump(APP_NAME);
            break; // one name match per App is enough
          }
        }
      }
    }

    // signal 4 — workspace.yaml domain keywords (weaker)
    if (text) {
      for (const re of domainTerms(target.ws)) {
        if (re.test(text)) bump(DOMAIN);
      }
    }

    // an App's score counts toward its workspace
    for (const h of sig.apps.values()) sig.score += h.score;

    if (sig.score > 0) scored.push(sig);
  }

  scored.sort((a, b) => b.score - a.score || a.target.name.localeCompare(b.target.name));
  if (!scored.length) {
    return { workspace: null, apps: [], alternatives: [], confident: false };
  }

  const top = scored[0];
  const margin = num(top.target.ws.config.route_margin) ?? machineMargin ?? DEFAULT_MARGIN;
  const withinMargin = (a: number, b: number) => b >= a - margin * a;

  const altOf = (s: WorkspaceSignals): RouteAlternative => ({
    workspace: s.target.name,
    score: s.score,
    apps: [...s.apps.values()]
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)),
  });

  const second = scored[1];
  if (second && withinMargin(top.score, second.score)) {
    // the top two workspaces are too close — every candidate is an alternative
    return {
      workspace: null,
      apps: [],
      alternatives: scored.map(altOf),
      confident: false,
    };
  }

  const apps = altOf(top).apps;
  const confident = apps.length < 2 || !withinMargin(apps[0].score, apps[1].score);
  return {
    workspace: top.target.name,
    apps,
    alternatives: scored.slice(1).map(altOf),
    confident,
  };
}
