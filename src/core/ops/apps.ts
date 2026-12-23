import { scanDocumentFiles } from "../files/documents.js";
import { ValidationError } from "../model/errors.js";
import type { Pack } from "../pack/index.js";
import { appLinksOf, type AppLink } from "../address/app-ref.js";
import { cachedDocuments, documentTreeSignature } from "./doccache.js";
import { workspacePack } from "./machine.js";
import { PlaybookStep, type Playbook } from "./playbook.js";
import { sameWorkspaceName } from "../config/config.js";

/**
 * Apps (TE-0332): a tool or script App document (`apps/<id>.app.md`)
 * holds how to run it — `run`, `cwd`, `args`. A playbook names Apps in
 * its `hooks:` list; the job expands each hook to an ordinary cmd step
 * at start — prebuild before, postbuild after the playbook's own steps —
 * and pins the App's run spec in the job record, so a later App edit
 * does not change a running job. An App is never a second playbook: it
 * has no steps, gates or rollback.
 */

/** One `apps/*.app.md` — the run spec a playbook hook expands. */
export interface LoadedApp {
  /** workspace-relative path, e.g. apps/lint-rules.app.md */
  file: string;
  /** frontmatter id, else the basename minus `.app.md` */
  id: string;
  title?: string;
  kind?: string;
  /** owning workspace name (TE-0888); absent means the reading workspace owns the App */
  owner?: string;
  repo?: string;
  run?: string;
  cwd?: string;
  args?: string[];
  aliases?: string[];
  /** persona skill the App names (TE-0785) */
  skill?: string;
  /** declared App links (TE-0860) — local name → qualified `ws:app` target; a reference only, never a hook or path grant */
  links?: AppLink[];
  /** set when the file does not parse — the App resolves nothing */
  error?: string;
}

const appDocumentType = (pack: ReturnType<typeof workspacePack>) => {
  const type = pack.types.find((t) => t.files?.endsWith(".app.md"));
  if (!type) throw new Error("apps pack declares no app document type");
  return type;
};

/**
 * TE-0859: every type id whose declared files are App documents — the
 * `*.app.md` glob marks them, so callers match index nodes by this set
 * instead of naming the pack's type literal.
 */
export function appDocumentTypeIds(pack: Pack): ReadonlySet<string> {
  const out = new Set<string>();
  for (const t of pack.types) {
    if (t.files?.endsWith(".app.md")) out.add(t.id);
  }
  return out;
}

/** The owner string an App node declares; absent/null means no owner declaration. */
export function appOwnerOf(meta: unknown): string | undefined {
  const value = (meta as Record<string, unknown> | undefined)?.owner;
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" ? value.trim() : String(value);
}

export interface AppOwnershipSplit {
  /** ids of Apps the workspace owns */
  own: string[];
  /** ids plus owner workspace of foreign Apps */
  foreign: { id: string; owner: string }[];
  /** at least one foreign App and no own App */
  foreignOnly: boolean;
}

/**
 * TE-0888: the one own/foreign decision every Touches gate shares. No
 * owner, or an owner equal to the workspace in any letter case, is own;
 * every other value is foreign. `workspace` may carry the registry key
 * beside the workspace.yaml name where the two differ.
 */
export function splitAppOwnership(
  nodes: { id: string; meta: unknown }[],
  workspace: string | string[],
): AppOwnershipSplit {
  const names = Array.isArray(workspace) ? workspace : [workspace];
  const own: string[] = [];
  const foreign: { id: string; owner: string }[] = [];
  for (const node of nodes) {
    const owner = appOwnerOf(node.meta);
    if (owner === undefined || names.some((name) => sameWorkspaceName(owner, name))) {
      if (!own.includes(node.id)) own.push(node.id);
    } else if (!foreign.some((f) => f.id === node.id && f.owner === owner)) {
      foreign.push({ id: node.id, owner });
    }
  }
  return { own, foreign, foreignOnly: foreign.length > 0 && own.length === 0 };
}

/** The refusal text the write-time and approval gates share. */
export function foreignOnlyTouchesText(foreign: { id: string; owner: string }[]): string {
  const named = foreign
    .map((f) => `App '${f.id}' is owned by workspace '${f.owner}'`)
    .join("; ");
  return (
    `Touches resolve only to foreign Apps — ${named}. ` +
    `Create the task in the owner workspace, or add the own App that the integration changes`
  );
}

/**
 * TE-0888: the own/foreign split of a resolveFieldKeys answer — only an
 * exactly-resolved entry counts; unknown and ambiguous prefixes keep
 * their own refusal, so they never reach the ownership decision. The
 * write-time gate, the approval gate and validation all read the
 * resolution through this one helper.
 */
export function ownershipOfResolution(
  res: {
    nodes: { meta: { id: string } }[];
    results: { matches: { id: string }[] }[];
  },
  workspace: string | string[],
): AppOwnershipSplit {
  const nodesById = new Map(res.nodes.map((n) => [n.meta.id, n]));
  const matched = new Map<string, { id: string; meta: unknown }>();
  for (const r of res.results) {
    if (r.matches.length !== 1) continue;
    const node = nodesById.get(r.matches[0].id);
    if (node) matched.set(node.meta.id, { id: node.meta.id, meta: node.meta });
  }
  return splitAppOwnership([...matched.values()], workspace);
}

/** Load every `<root>/apps/*.app.md` through the kernel document seam. A missing dir means no Apps. */
export function loadApps(root: string): LoadedApp[] {
  const pack = workspacePack(root, "apps");
  const type = appDocumentType(pack);
  const sig = documentTreeSignature(root, type.files ?? "");
  return cachedDocuments(`apps:${root}`, pack, sig, () => scanApps(root, pack, type));
}

function scanApps(
  root: string,
  pack: ReturnType<typeof workspacePack>,
  type: ReturnType<typeof appDocumentType>,
): LoadedApp[] {
  const out: LoadedApp[] = [];
  for (const scanned of scanDocumentFiles(root, pack, type)) {
    const rel = scanned.file;
    try {
      if (!scanned.node) throw new Error(scanned.error ?? "document does not parse");
      const meta = scanned.node.source;
      const links = appLinksOf(scanned.node.meta);
      out.push({
        file: rel,
        id:
          typeof scanned.node.meta.id === "string" && scanned.node.meta.id
            ? scanned.node.meta.id
            : scanned.fileId,
        title: meta.title as string | undefined,
        kind: meta.kind as string | undefined,
        owner: meta.owner as string | undefined,
        repo: meta.repo as string | undefined,
        run: meta.run as string | undefined,
        cwd: meta.cwd as string | undefined,
        args: Array.isArray(meta.args)
          ? meta.args.filter((a): a is string => typeof a === "string")
          : undefined,
        aliases: Array.isArray(meta.aliases)
          ? meta.aliases.filter((a): a is string => typeof a === "string")
          : undefined,
        skill: meta.skill as string | undefined,
        links: links.length ? links : undefined,
      });
    } catch (e) {
      out.push({ file: rel, id: scanned.fileId, error: (e as Error).message.split("\n")[0] });
    }
  }
  return out;
}

/** The App a hook's `to` names — its node id (frontmatter `id`, else the file basename). */
function resolveApp(apps: LoadedApp[], playbook: Playbook, to: string): LoadedApp {
  const app = apps.find((a) => a.id === to);
  if (!app) {
    throw new ValidationError(
      `playbook ${playbook.name}: hook names unknown app '${to}' — no apps/${to}.app.md`,
    );
  }
  return app;
}

/** The before/after phase values the ops pack declares on the hook relations, in declared order. */
function hookPhases(root: string): { before: string; after: string } {
  const pack = workspacePack(root, "ops");
  const relation = (pack.relations ?? []).find(
    (r) => r.field === "hooks" && r.instance_fields?.phase?.values?.length,
  );
  const values = relation?.instance_fields?.phase?.values ?? [];
  if (values.length < 2) throw new Error("ops pack declares fewer than two hook phases");
  return { before: values[0], after: values[values.length - 1] };
}

/**
 * The step list a hooked playbook runs: every hook in the pack's first
 * phase becomes a cmd step before the playbook's own steps, every hook in
 * the last phase one after, each in its listed order. The App's `run` +
 * `args` form the step's `run`, its `cwd` the step's `cwd` — the spec is
 * copied into the job record at start (the pin), so a later App edit does
 * not change the running job. Returns undefined when the playbook names no
 * hooks. A hook to an App with no `run` refuses the job start, naming the
 * App.
 */
export function hookSteps(root: string, playbook: Playbook): PlaybookStep[] | undefined {
  if (!playbook.hooks.length) return undefined;
  const apps = loadApps(root);
  const phases = hookPhases(root);
  const used = new Set(playbook.steps.map((s) => s.id));
  const expand = (hook: { to: string; phase: string }): PlaybookStep => {
    const app = resolveApp(apps, playbook, hook.to);
    if (!app.run?.trim()) {
      throw new ValidationError(
        `playbook ${playbook.name}: ${hook.phase} app '${app.id}' has no run`,
      );
    }
    let id = `${hook.phase}-${app.id}`;
    for (let n = 2; used.has(id); n++) id = `${hook.phase}-${app.id}-${n}`;
    used.add(id);
    return PlaybookStep.parse({
      id,
      title: `${hook.phase} ${app.id}`,
      kind: "cmd",
      run: [app.run.trim(), ...(app.args ?? [])].join(" "),
      cwd: app.cwd,
    });
  };
  const pre = playbook.hooks.filter((h) => h.phase === phases.before).map(expand);
  const post = playbook.hooks.filter((h) => h.phase === phases.after).map(expand);
  return [...pre, ...playbook.steps, ...post];
}

/**
 * TE-0612 / RL6: the names a scope selector's `apps` axis may use — an
 * App's node id and each alias its document declares, keyed by the
 * lowercased id. Workspaces with no apps folder (or an unreadable apps
 * pack) answer an empty map — matching behaves as before.
 */
export function appNameIndex(root: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let apps: LoadedApp[];
  try {
    apps = loadApps(root);
  } catch {
    return out;
  }
  for (const app of apps) {
    if (app.error !== undefined) continue;
    out.set(app.id.toLowerCase(), [app.id, ...(app.aliases ?? [])]);
  }
  return out;
}

/**
 * The `apps` axis names an item's resolved Touches answer to (RL6):
 * each app node id plus the aliases its document declares — a selector
 * entry written as an alias matches the same App as the id. A node id
 * no App document claims keeps its own id.
 */
export function scopeAppNames(root: string, nodeIds: string[]): string[] {
  if (!nodeIds.length) return [];
  const index = appNameIndex(root);
  return nodeIds.flatMap((id) => index.get(id.toLowerCase()) ?? [id]);
}

/** Every name an App answers to — ids and aliases — for the validate apps check (RL6). */
export function knownAppNames(root: string): string[] {
  return [...appNameIndex(root).values()].flat();
}
