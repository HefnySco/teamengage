import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocFile } from "../files/markdown.js";
import { ValidationError } from "../model/errors.js";
import { PlaybookStep, type Playbook } from "./playbook.js";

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
  repo?: string;
  run?: string;
  cwd?: string;
  args?: string[];
  aliases?: string[];
  /** set when the file does not parse — the App resolves nothing */
  error?: string;
}

/** Load every `<root>/apps/*.app.md`. A missing dir means no Apps. */
export function loadApps(root: string): LoadedApp[] {
  const dir = join(root, "apps");
  if (!existsSync(dir)) return [];
  const out: LoadedApp[] = [];
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith(".app.md"))
    .sort()) {
    const rel = `apps/${name}`;
    const id = name.slice(0, -".app.md".length);
    try {
      const meta = parseDocFile(readFileSync(join(dir, name), "utf8"), rel).meta;
      out.push({
        file: rel,
        id: typeof meta.id === "string" && meta.id ? meta.id : id,
        title: meta.title as string | undefined,
        kind: meta.kind as string | undefined,
        repo: meta.repo as string | undefined,
        run: meta.run as string | undefined,
        cwd: meta.cwd as string | undefined,
        args: Array.isArray(meta.args)
          ? meta.args.filter((a): a is string => typeof a === "string")
          : undefined,
        aliases: Array.isArray(meta.aliases)
          ? meta.aliases.filter((a): a is string => typeof a === "string")
          : undefined,
      });
    } catch (e) {
      out.push({ file: rel, id, error: (e as Error).message.split("\n")[0] });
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

/**
 * The step list a hooked playbook runs: every `prebuild` hook becomes a
 * cmd step before the playbook's own steps, every `postbuild` hook one
 * after, each in its listed order. The App's `run` + `args` form the
 * step's `run`, its `cwd` the step's `cwd` — the spec is copied into
 * the job record at start (the pin), so a later App edit does not
 * change the running job. Returns undefined when the playbook names no
 * hooks. A hook to an App with no `run` refuses the job start, naming
 * the App.
 */
export function hookSteps(root: string, playbook: Playbook): PlaybookStep[] | undefined {
  if (!playbook.hooks.length) return undefined;
  const apps = loadApps(root);
  const used = new Set(playbook.steps.map((s) => s.id));
  const expand = (hook: { to: string; phase: "prebuild" | "postbuild" }): PlaybookStep => {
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
  const pre = playbook.hooks.filter((h) => h.phase === "prebuild").map(expand);
  const post = playbook.hooks.filter((h) => h.phase === "postbuild").map(expand);
  return [...pre, ...playbook.steps, ...post];
}
