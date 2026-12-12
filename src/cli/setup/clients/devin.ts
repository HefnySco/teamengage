/**
 * src/cli/setup/clients/devin.ts — the Devin CLI adapter for
 * `te setup` (TE-0740).
 *
 * Devin registers stdio servers under a top-level `mcpServers` map in
 * three files (≥ v3000.3, the Local 3.6 release): the project
 * `.devin/mcp_config.json` (workspace scope, the default — shared with
 * the team through version control), the project `.devin/
 * mcp_config.local.json` (personal, gitignored) and the user file
 * `$XDG_CONFIG_HOME/devin/mcp_config.json` (default
 * `~/.config/devin/mcp_config.json`). The preserving JSON editor merges
 * the 'teamengage' entry, so other servers survive.
 *
 * What this adapter adds over the generic path — the pieces that make
 * Devin a first-class TeamEngage client, each reused from its
 * standalone command:
 *   - the te-* skills link into the documented skills dirs
 *     (project .devin/skills, user ~/.config/devin/skills), so removal
 *     undoes them like any other change;
 *   - the Devin write scope installs through `te devin-scope --install
 *     --ws <name>` — Write() grants for the dirs a claim can hand out,
 *     Exec() allows for the coder's commands, denies for git push /
 *     sudo / rm -rf, merged into the workspace's .devin/
 *     config.local.json. The scope is Devin's own: this adapter grants
 *     it for Devin only, and only for the registered workspace the
 *     setup runs in — an unregistered folder gets a manual step.
 *   - verify() reports the MCP entry, the skill links and the scope
 *     file as separate claims — a file on disk means the server is
 *     runnable; proof inside the client stays the manual 'brief' call.
 *
 * The client keeps its own reload step (a new session picks up the
 * config) and its own registration command ('devin mcp add …') as the
 * documented manual alternative — setup never runs it.
 */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { configEdit, linkTo, manualStep, runCommand, SETUP_SERVER_NAME } from "../changes.js";
import { repoSkills, repoSkillsDir, skillState } from "../../commands/skills.js";
import { expandTilde, loadRegistry } from "../../../core/config/config.js";
import { detectClient } from "../detect.js";
import { defaultServersPointer, editorForFormat, formatForFile } from "../formats/index.js";
import { commandOnPath, DEFAULT_SETUP_PROFILE, genericServer } from "../generic.js";
import { registryEntry } from "../registry.js";
import {
  CLIENT_SUPPORT,
  type ClientAdapter,
  type ClientDetection,
  type ClientRecord,
  type ClientScope,
  type ServerSpec,
  type SetupChange,
  type SetupEnv,
  type SetupOutcome,
  type SetupPlan,
} from "../types.js";

/** the matrix row — from CLIENT_SUPPORT so module init never touches the registry (import cycle) */
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "devin")!;

/** the workspace config file — the user file is XDG-aware, see devinHome() */
const WS_MCP_FILE = join(".devin", "mcp_config.json");

/** the skills dir each scope links into — user scope under devinHome() */
const SKILLS_DIR: Record<ClientScope, string> = {
  workspace: join(".devin", "skills"),
  user: join("skills"),
};

/** the write-scope file te devin-scope manages — machine-local, kept out of git */
const SCOPE_FILE = join(".devin", "config.local.json");

/** the Devin config dir — $XDG_CONFIG_HOME/devin wins over ~/.config/devin when set */
function devinHome(env: SetupEnv): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return xdg !== undefined && xdg !== ""
    ? join(xdg, "devin")
    : join(env.home, ".config", "devin");
}

/** the file a scope registers into — undefined when no workspace root */
function targetFile(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace"
    ? env.workspaceRoot !== undefined
      ? join(env.workspaceRoot, WS_MCP_FILE)
      : undefined
    : join(devinHome(env), "mcp_config.json");
}

/** the skills dir a scope links into */
function skillsDir(env: SetupEnv, scope: ClientScope): string | undefined {
  const root = scope === "workspace" ? env.workspaceRoot : devinHome(env);
  return root === undefined ? undefined : join(root, SKILLS_DIR[scope]);
}

/** the client's own registration command, per scope — the documented manual route */
function devinAdd(scope: ClientScope): string {
  const s = scope === "workspace" ? "project" : "user";
  return `devin mcp add -s ${s} ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}`;
}

/** quote a shell word only when it needs it — command changes run under `shell: true` */
const shq = (s: string) => (/[^\w\-./:=]/.test(s) ? JSON.stringify(s) : s);

/**
 * A standalone `te` subcommand on the resolved server command — `te …`
 * when te resolves, `node <repo>/dist/cli/main.js …` on the fallback
 * path. The entry and the helper steps share the resolved command, so
 * a server the client can run can also install the scope.
 */
function toolCommand(spec: ServerSpec, args: string[]): string {
  if (spec.transport !== "stdio") return "";
  const argv = spec.args ?? [];
  const cut = argv.indexOf("mcp");
  const prefix = cut === -1 ? argv : argv.slice(0, cut);
  return [spec.command, ...prefix, ...args].map(shq).join(" ");
}

/**
 * The registry name of the workspace the setup runs in — `te
 * devin-scope --ws` names the registry key, not the workspace.yaml
 * name. undefined when the folder is not registered on this machine.
 */
function workspaceName(env: SetupEnv): string | undefined {
  if (env.workspaceRoot === undefined) return undefined;
  const root = resolve(env.workspaceRoot);
  for (const [name, entry] of Object.entries(loadRegistry(env.home).workspaces)) {
    if (resolve(expandTilde(entry.root, env.home)) === root) return name;
  }
  return undefined;
}

/**
 * The Devin write scope for the current workspace — a `command` change
 * running the standalone `te devin-scope --install --ws <name>` when
 * the folder is a registered workspace, a manual step otherwise. The
 * scope is granted for Devin only: no other client's adapter emits it.
 */
function scopeChange(env: SetupEnv, spec: ServerSpec): SetupChange {
  const name = workspaceName(env);
  if (name === undefined) {
    return manualStep(
      `grant Devin write scope — run 'te devin-scope --install --ws <workspace>' from the task folder`,
      env.workspaceRoot === undefined
        ? "the Devin write scope lives in the workspace's .devin/config.local.json — no workspace folder is selected"
        : "this folder is not a registered TeamEngage workspace — run 'te init' first, then 'te devin-scope --install'",
    );
  }
  return runCommand(
    toolCommand(spec, ["devin-scope", "--install", "--ws", name]),
    `grant Devin sessions Write()/Exec() scope for workspace '${name}' (${SCOPE_FILE})`,
  );
}

/** the te-* skill links for a scope — a manual step when the repo's skills/ cannot be resolved */
function skillChanges(dir: string): SetupChange[] {
  let skillsDir: string;
  let names: string[];
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return [
      manualStep(
        `link the te-* skills into ${dir}`,
        "the repo's skills dir could not be resolved — run 'te skills --install --dir <dir>'",
      ),
    ];
  }
  return names.map((skill) =>
    linkTo(join(dir, skill), join(skillsDir, skill), `link the ${skill} skill`),
  );
}

/**
 * The registry probes plus the effective user file when
 * $XDG_CONFIG_HOME redirects it — a hit is reported so detection
 * matches what setup writes.
 */
function detect(env: SetupEnv, pathDirs?: string[]): ClientDetection {
  const entry = registryEntry(RECORD.id);
  const detection =
    entry === undefined
      ? { client: RECORD.id, host: "absent" as const, hits: [] }
      : detectClient(env, entry, pathDirs !== undefined ? { pathDirs } : undefined);
  const effective = join(devinHome(env), "mcp_config.json");
  const probed = join(env.home, ".config", "devin", "mcp_config.json");
  if (effective !== probed && lstatSync(effective, { throwIfNoEntry: false }) !== undefined) {
    detection.hits.push({
      kind: "config",
      where: effective,
      detail: "Devin user MCP config ($XDG_CONFIG_HOME)",
    });
    if (detection.host === "absent") detection.host = "partial";
  }
  return detection;
}

/**
 * The plan for one scope. The project `.devin/mcp_config.json` is the
 * default — a project-local connection that travels with the repo. The
 * write scope is a workspace concern and joins the plan whenever a
 * workspace root is selected. The client's own 'devin mcp add' stays
 * the manual alternative; a new session is the user's reload step.
 */
function plan(env: SetupEnv, scope: ClientScope, pathDirs?: string[]): SetupPlan {
  const server = genericServer(env, DEFAULT_SETUP_PROFILE, pathDirs);
  const file = targetFile(env, scope);
  if (file === undefined) {
    return {
      client: RECORD.id,
      scope,
      server: server.spec,
      changes: [
        manualStep(
          "run 'te setup --agent devin' from the workspace root",
          "a workspace setup needs the project root — no workspace folder is selected",
        ),
      ],
      userActions: [],
    };
  }
  const dir = skillsDir(env, scope);
  const changes: SetupChange[] = [
    configEdit(
      file,
      defaultServersPointer(formatForFile(file)),
      `register '${SETUP_SERVER_NAME}' (stdio te mcp)`,
    ),
    ...(dir !== undefined ? skillChanges(dir) : []),
  ];
  if (env.workspaceRoot !== undefined) changes.push(scopeChange(env, server.spec));
  const userActions = [
    RECORD.reload,
    `the entry pins '--profile ${DEFAULT_SETUP_PROFILE}' — for another agent profile edit the entry or run 'devin mcp add' with it`,
    `alternative: use the client's own '${devinAdd(scope)}' instead of the file edit`,
  ];
  if (scope === "workspace") {
    userActions.push(
      "the entry lands in .devin/mcp_config.json — committed and shared with the team; for a personal, gitignored entry use .devin/mcp_config.local.json instead",
    );
  }
  if (server.remedy !== undefined) userActions.push(server.remedy);
  return { client: RECORD.id, scope, server: server.spec, changes, userActions };
}

/** the stored 'teamengage' entry's effective command line, from the file itself */
function effectiveEntry(file: string): { command: string; args: string[] } | undefined {
  const editor = editorForFormat(formatForFile(file));
  if (editor === undefined || !existsSync(file)) return undefined;
  let read;
  try {
    read = editor.readEntry(
      readFileSync(file, "utf8"),
      defaultServersPointer(formatForFile(file)),
      SETUP_SERVER_NAME,
    );
  } catch {
    return undefined;
  }
  if (!read.ok || !read.found) return undefined;
  const value = read.value as { command?: unknown; args?: unknown };
  if (typeof value.command !== "string") return undefined;
  const args = Array.isArray(value.args) ? value.args.map(String) : [];
  return { command: value.command, args };
}

/** whether the stored command resolves — a PATH name or an existing absolute path */
function commandResolves(command: string, pathDirs?: string[]): boolean {
  if (command.includes("/")) return existsSync(command);
  return commandOnPath(command, pathDirs) !== undefined;
}

/** how many repo skills are linked under one skills dir — "n/m linked" */
function skillsState(dir: string): { linked: number; total: number } {
  let names: string[] = [];
  let skillsDirResolved: string | undefined;
  try {
    skillsDirResolved = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDirResolved);
  } catch {
    return { linked: 0, total: 0 };
  }
  const linked = names.filter(
    (skill) => skillState(join(dir, skill), join(skillsDirResolved!, skill)) === "linked",
  ).length;
  return { linked, total: names.length };
}

/** the write-scope file's managed rules — any Write(/Exec( entry counts as installed */
function scopeInstalled(file: string): boolean {
  try {
    const cfg = JSON.parse(readFileSync(file, "utf8")) as {
      permissions?: { allow?: unknown[] };
    };
    return (cfg.permissions?.allow ?? []).some(
      (r) => typeof r === "string" && /^(Write|Exec)\(/.test(r),
    );
  } catch {
    return false;
  }
}

/**
 * The honest check: the 'teamengage' entry is present in a documented
 * file and its stored command resolves — the server is runnable once a
 * new session starts. Skill links and the write-scope file are
 * reported as their own claims; what happens inside the client is
 * never inferred — a new session and a manual 'brief' call stay the
 * user's proof.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope }[] = [
    ...(env.workspaceRoot !== undefined
      ? [{ file: join(env.workspaceRoot, WS_MCP_FILE), scope: "workspace" as const }]
      : []),
    { file: join(devinHome(env), "mcp_config.json"), scope: "user" as const },
  ];

  for (const { file, scope } of files) {
    const entry = effectiveEntry(file);
    if (entry === undefined) continue;
    const commandLine = [entry.command, ...entry.args].join(" ");
    if (!commandResolves(entry.command, pathDirs)) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry runs '${commandLine}' but the command does not resolve — put 'te' on PATH or fix the entry by hand`,
        userActions: [`fix the server command in ${file}, then 'te setup --agent devin --check'`],
      };
    }
    const dir = skillsDir(env, scope);
    const skills = dir !== undefined ? skillsState(dir) : { linked: 0, total: 0 };
    const scopeFile =
      env.workspaceRoot !== undefined ? join(env.workspaceRoot, SCOPE_FILE) : undefined;
    const scoped = scopeFile !== undefined && scopeInstalled(scopeFile);
    return {
      result: "configured",
      note:
        `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable once a new session starts` +
        `; skills: ${skills.linked}/${skills.total} linked${dir !== undefined ? ` in ${dir}` : ""}` +
        `; write scope: ${scoped ? `installed in ${scopeFile}` : "not installed"}` +
        `; automation: not installed by setup`,
      userActions: [
        RECORD.reload,
        scoped
          ? "the scope takes effect in new Devin sessions — a running session keeps its old scope"
          : `grant the write scope: 'te devin-scope --install --ws <workspace>' from the task folder`,
        `proof inside the client: ask it to call 'brief' on a known task id — the answer names the task and workspace`,
        `automation: te run and dispatch stay in ~/.teamengage/machine.yaml for the human`,
      ],
    };
  }
  return {
    result: "user_action_required",
    note: `no '${SETUP_SERVER_NAME}' entry in ${files.map((f) => f.file).join(" or ")}`,
    userActions: ["te setup --agent devin --apply"],
  };
}

/**
 * The Devin adapter — attached to the registry entry in registry.ts.
 * `opts.pathDirs` is a test seam: it controls what "on PATH" means for
 * the `devin`/`te` lookups, the same way detect's own pathDirs do for
 * client commands.
 */
export function devinAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
  return {
    record: RECORD,
    detect: (env: SetupEnv) => detect(env, opts?.pathDirs),
    plan: (env: SetupEnv, scope: ClientScope) => plan(env, scope, opts?.pathDirs),
    verify: (env: SetupEnv) => verify(env, opts?.pathDirs),
  };
}
