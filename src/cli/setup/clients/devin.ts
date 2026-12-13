/**
 * src/cli/setup/clients/devin.ts — the Devin CLI adapter for `te setup`
 * (TE-0740).
 *
 * Devin reads a portable `mcpServers` map from a layered set of files
 * (checked 2026-12-13, docs.devin.ai/cli/extensibility/mcp — the
 * dedicated mcp_config files since v3000.3 / Local 3.6): the project
 * `.devin/mcp_config.json` (the default scope — a project-local
 * connection that travels with the repo), its gitignored sibling
 * `.devin/mcp_config.local.json` (the personal override `devin mcp
 * add` writes by default), and the user `~/.config/devin/mcp_config.json`.
 * Setup writes the shared project file / the user file; check reads the
 * local override first so a hand-added personal entry is honored.
 * Entries are merged by the shared preserving editor — other servers
 * and settings survive.
 *
 * The plan reuses the existing helpers instead of re-doing them: the
 * te-* skills link into the scope's skills dir, and the permission
 * grant lands through `te devin-scope --install --ws <name>` as a
 * command change — the same rules merge the standalone command runs
 * (Write()/Exec() allows, the git-push/sudo/rm-rf denies). The scope
 * file is `.devin/config.local.json`, gitignored and machine-local —
 * Devin's own approval step for spawned agents, never granted for
 * another client. When the workspace is not registered here the grant
 * stays a manual step that names the command.
 *
 * The client owns the reload — a new session picks servers up — and its
 * own registration command `devin mcp add` stays the manual
 * alternative. Removal of the scope grant is a named manual step
 * (`te devin-scope --uninstall --ws <name>`).
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  configEdit,
  linkTo,
  manualStep,
  runCommand,
  SETUP_SERVER_NAME,
} from "../changes.js";
import { repoSkills, repoSkillsDir, skillState } from "../../commands/skills.js";
import {
  expandTilde,
  loadRegistry,
  projectEntries,
  superglobalEntries,
} from "../../../core/config/config.js";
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

/** the shared project MCP file — the local override next to it is read, never written by setup */
const WS_MCP_FILE = join(".devin", "mcp_config.json");
const WS_MCP_LOCAL_FILE = join(".devin", "mcp_config.local.json");

/** the user MCP file */
const USER_MCP_FILE = join(".config", "devin", "mcp_config.json");

/** the skills dir each scope links into, relative to its root */
const SKILLS_DIR: Record<ClientScope, string> = {
  workspace: join(".devin", "skills"),
  user: join(".config", "devin", "skills"),
};

/** the machine-local permission grant — written by 'te devin-scope', never for another client */
const SCOPE_FILE = join(".devin", "config.local.json");

function scopeRoot(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace" ? env.workspaceRoot : env.home;
}

/** shell-quote one token so the command survives the system shell */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** the `te` invocation the resolved server spec implies — [] when the spec is not stdio */
function teArgv(server: ServerSpec): string[] {
  if (server.transport !== "stdio") return [];
  const i = (server.args ?? []).indexOf("mcp");
  return [server.command, ...(server.args ?? []).slice(0, i === -1 ? 0 : i)];
}

/** the registered workspace name for env.workspaceRoot — undefined when this host does not know it */
function workspaceName(env: SetupEnv): string | undefined {
  if (env.workspaceRoot === undefined) return undefined;
  try {
    const root = resolve(env.workspaceRoot);
    const registry = loadRegistry(env.home);
    for (const [name, entry] of [
      ...projectEntries(registry),
      ...superglobalEntries(registry),
    ]) {
      if (resolve(expandTilde(entry.root, env.home)) === root) return name;
    }
  } catch {
    /* no registry or a broken file — the grant stays manual */
  }
  return undefined;
}

/** the te-* skill links for a scope — a manual step when the repo's skills/ cannot be resolved */
function skillChanges(root: string, scope: ClientScope): SetupChange[] {
  let skillsDir: string;
  let names: string[];
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return [
      manualStep(
        `link the te-* skills into ${join(root, SKILLS_DIR[scope])}`,
        "the repo's skills dir could not be resolved — run 'te skills --install --dir <dir>'",
      ),
    ];
  }
  return names.map((skill) =>
    linkTo(
      join(root, SKILLS_DIR[scope], skill),
      join(skillsDir, skill),
      `link the ${skill} skill`,
    ),
  );
}

/**
 * The devin-scope change — `te devin-scope --install --ws <name>`
 * merges the Write()/Exec() rules into the workspace's
 * .devin/config.local.json. Only a registered workspace gets the
 * command; anything else is a manual step that names it, and no other
 * client's workspace is ever granted scope. The undo is named too —
 * the grant is a permissions file, so removal stays explicit.
 */
function scopeChanges(env: SetupEnv, server: ServerSpec): SetupChange[] {
  const name = workspaceName(env);
  const te = teArgv(server);
  if (name === undefined || te.length === 0) {
    return [
      manualStep(
        "run 'te devin-scope --install --ws <workspace>' to grant Devin the write and shell scope the claims need",
        name === undefined
          ? "the workspace root is not a registered TeamEngage workspace on this host — the grant needs its name"
          : "the grant needs the same 'te' command the server entry uses — put 'te' on PATH first",
      ),
    ];
  }
  return [
    runCommand(
      `${te.map(shq).join(" ")} devin-scope --install --ws ${shq(name)}`,
      `merge the Write()/Exec() scope rules into ${join(env.workspaceRoot!, SCOPE_FILE)} — the same as 'te devin-scope --install --ws ${name}'`,
    ),
    manualStep(
      `to drop the scope grant run 'te devin-scope --uninstall --ws ${name}'`,
      "the rules are Devin's own permission layer — remove them only when no Devin agent works this workspace",
    ),
  ];
}

/** the reload, registration and manual steps the client owns — the file edit cannot do them */
function userActions(scope: ClientScope, remedy?: string): string[] {
  const actions = [
    `${RECORD.reload} — servers, skills and the scope grant all take effect in a fresh session; a running session keeps its old scope`,
    scope === "workspace"
      ? `manual route kept: 'devin mcp add -s project ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}' — the client owns its own registration (its default writes the gitignored ${WS_MCP_LOCAL_FILE})`
      : `manual route kept: 'devin mcp add -s user ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}' — the client owns its own registration`,
    "MCP tool prompts are Devin's own approval step — 'permissions' rules such as mcp__teamengage__* pre-approve them; setup grants none",
  ];
  if (remedy !== undefined) actions.push(remedy);
  return actions;
}

/**
 * The plan for one scope. Workspace scope writes the project
 * `.devin/mcp_config.json` and links `.devin/skills/`; user scope
 * writes `~/.config/devin/mcp_config.json` and links
 * `~/.config/devin/skills/`. The devin-scope grant runs only for a
 * registered workspace — never for another client.
 */
function plan(env: SetupEnv, scope: ClientScope, pathDirs?: string[]): SetupPlan {
  const server = genericServer(env, DEFAULT_SETUP_PROFILE, pathDirs);
  const root = scopeRoot(env, scope);
  if (root === undefined) {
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
  const file =
    scope === "workspace" ? join(root, WS_MCP_FILE) : join(root, USER_MCP_FILE);
  const changes: SetupChange[] = [
    configEdit(
      file,
      defaultServersPointer(formatForFile(file)),
      `register '${SETUP_SERVER_NAME}' (stdio te mcp) — other servers and settings stay untouched`,
    ),
    ...skillChanges(root, scope),
    ...(scope === "workspace" ? scopeChanges(env, server.spec) : []),
  ];
  return {
    client: RECORD.id,
    scope,
    server: server.spec,
    changes,
    userActions: userActions(scope, server.remedy),
  };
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
function skillsState(root: string, scope: ClientScope): { linked: number; total: number } {
  let names: string[] = [];
  let skillsDir: string | undefined;
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return { linked: 0, total: 0 };
  }
  const linked = names.filter(
    (skill) =>
      skillState(join(root, SKILLS_DIR[scope], skill), join(skillsDir!, skill)) === "linked",
  ).length;
  return { linked, total: names.length };
}

/**
 * What a check can prove — each scope reported independently: the
 * 'teamengage' entry is present in a documented file (the gitignored
 * local override first, then the shared project file, then the user
 * file) and its stored command resolves, the skill links are counted,
 * and the scope grant's file presence is named. Automation is the
 * matrix's own fact — 'devin -p' coders run under te run and dispatch —
 * reported separately, never inferred from the file.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope; root: string }[] = [
    ...(env.workspaceRoot !== undefined
      ? [
          {
            file: join(env.workspaceRoot, WS_MCP_LOCAL_FILE),
            scope: "workspace" as const,
            root: env.workspaceRoot,
          },
          {
            file: join(env.workspaceRoot, WS_MCP_FILE),
            scope: "workspace" as const,
            root: env.workspaceRoot,
          },
        ]
      : []),
    { file: join(env.home, USER_MCP_FILE), scope: "user" as const, root: env.home },
  ];

  for (const { file, scope, root } of files) {
    const entry = effectiveEntry(file);
    if (entry === undefined) continue;
    const commandLine = [entry.command, ...entry.args].join(" ");
    if (!commandResolves(entry.command, pathDirs)) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry runs '${commandLine}' but the command does not resolve — put 'te' on PATH or fix the entry by hand`,
        userActions: [
          `fix the server command in ${file}, then 'te setup --agent devin --check'`,
        ],
      };
    }
    const skills = skillsState(root, scope);
    const skillLine =
      skills.total > 0 ? `; skills: ${skills.linked}/${skills.total} linked (${scope})` : "";
    const scopeLine =
      env.workspaceRoot !== undefined
        ? existsSync(join(env.workspaceRoot, SCOPE_FILE))
          ? "; scope: .devin/config.local.json present ('te devin-scope --check' audits the rules)"
          : "; scope: not installed — 'te devin-scope --install --ws <workspace>' grants the write/exec rules"
        : "";
    return {
      result: "configured",
      note: `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable${skillLine}${scopeLine}; automation: proven ('devin -p' coders run under te run and dispatch)`,
      userActions: [
        ...userActions(scope),
        "proof inside the client: ask Devin to call 'brief' on a known task id — the answer names the task and workspace; 'devin mcp list' shows the connection state",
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
export function devinAdapter(opts?: { pathDirs?: string[]}): ClientAdapter {
  return {
    record: RECORD,
    detect(env: SetupEnv): ClientDetection {
      const entry = registryEntry(RECORD.id);
      if (entry === undefined) {
        return { client: RECORD.id, host: "absent", hits: [] };
      }
      return detectClient(env, entry, opts !== undefined ? { pathDirs: opts.pathDirs } : undefined);
    },
    plan: (env: SetupEnv, scope: ClientScope) => plan(env, scope, opts?.pathDirs),
    verify: (env: SetupEnv) => verify(env, opts?.pathDirs),
  };
}
