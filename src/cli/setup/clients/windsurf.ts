/**
 * src/cli/setup/clients/windsurf.ts — the Windsurf (Devin Desktop)
 * adapter for `te setup` (TE-0740).
 *
 * Windsurf reads the same MCP files as the Devin CLI since the Devin
 * Desktop merge (checked 2026-12-13, docs.devin.ai/windsurf/plugins/
 * cascade/mcp): Devin Local reads `.devin/mcp_config*.json` at the
 * workspace root (the default scope — a project-local connection that
 * travels with the repo) and legacy Cascade reads
 * `~/.config/devin/mcp_config.json` at user level. Releases before the
 * merge kept `~/.codeium/windsurf/mcp_config.json` — detected and named,
 * written only when it is the file the install already carries. Entries
 * are merged by the shared preserving editor — other servers and
 * settings survive. Both files are shared with the Devin CLI: one entry
 * serves every client that reads them, and setup never grants the
 * `.devin/config.local.json` permission scope — that is Devin's own.
 *
 * The plan reuses the existing helpers: the te-* skills link into the
 * scope's skills dirs — `.devin/skills` / `~/.config/devin/skills` for
 * Devin Local and `.windsurf/skills` / `~/.codeium/windsurf/skills` for
 * legacy Cascade — so removal undoes them like any other change.
 *
 * The client owns the steps a file edit cannot do: the refresh button
 * in the Cascade MCP panel (or a new session) and its own registration
 * command — `devin mcp add` (Devin Local) stays the manual alternative.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configEdit, linkTo, manualStep, SETUP_SERVER_NAME } from "../changes.js";
import { repoSkills, repoSkillsDir, skillState } from "../../commands/skills.js";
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
  type SetupChange,
  type SetupEnv,
  type SetupOutcome,
  type SetupPlan,
} from "../types.js";

/** the matrix row — from CLIENT_SUPPORT so module init never touches the registry (import cycle) */
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "windsurf")!;

/** the shared project MCP file (Devin Local) — the local override next to it is read, never written by setup */
const WS_MCP_FILE = join(".devin", "mcp_config.json");
const WS_MCP_LOCAL_FILE = join(".devin", "mcp_config.local.json");

/** the user MCP file — shared with the Devin CLI */
const USER_MCP_FILE = join(".config", "devin", "mcp_config.json");

/** the pre-merge Cascade file — a manual note when it exists; written only as the install's own file */
const LEGACY_MCP_FILE = join(".codeium", "windsurf", "mcp_config.json");

/**
 * The skills dirs each scope links into, relative to its root — Devin
 * Local reads the devin dirs, legacy Cascade the windsurf ones; both
 * get the links so either generation finds them.
 */
const SKILLS_DIRS: Record<ClientScope, string[]> = {
  workspace: [join(".devin", "skills"), join(".windsurf", "skills")],
  user: [join(".config", "devin", "skills"), join(".codeium", "windsurf", "skills")],
};

function scopeRoot(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace" ? env.workspaceRoot : env.home;
}

/** the te-* skill links for a scope — a manual step when the repo's skills/ cannot be resolved */
function skillChanges(root: string, scope: ClientScope): SetupChange[] {
  let skillsDir: string;
  let names: string[];
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return SKILLS_DIRS[scope].map((dir) =>
      manualStep(
        `link the te-* skills into ${join(root, dir)}`,
        "the repo's skills dir could not be resolved — run 'te skills --install --dir <dir>'",
      ),
    );
  }
  return SKILLS_DIRS[scope].flatMap((dir) =>
    names.map((skill) =>
      linkTo(join(root, dir, skill), join(skillsDir, skill), `link the ${skill} skill`),
    ),
  );
}

/** the reload, registration and manual steps the client owns — the file edit cannot do them */
function userActions(scope: ClientScope, remedy?: string): string[] {
  const actions = [
    `${RECORD.reload} — or open a new session; skills are discovered at the same start`,
    "the entry lives in a file shared with the Devin CLI — it serves Devin Local and legacy Cascade alike; '.devin/config.local.json' scope rules stay Devin's own and are not granted here",
    scope === "workspace"
      ? `manual route kept: 'devin mcp add -s project ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}' for Devin Local, or edit the file by hand`
      : `manual route kept: 'devin mcp add -s user ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}' for Devin Local, or edit the file by hand`,
  ];
  if (remedy !== undefined) actions.push(remedy);
  return actions;
}

/**
 * The plan for one scope. Workspace scope writes `.devin/mcp_config.json`
 * and links both skills dirs; user scope writes
 * `~/.config/devin/mcp_config.json` the same way. A legacy
 * `~/.codeium/windsurf/mcp_config.json` gets a manual note — old Cascade
 * releases read it instead of the Devin file.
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
          "run 'te setup --agent windsurf' from the workspace root",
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
      `register '${SETUP_SERVER_NAME}' (stdio te mcp) — shared with the Devin CLI; other servers stay untouched`,
    ),
    ...skillChanges(root, scope),
  ];
  const legacy = join(env.home, LEGACY_MCP_FILE);
  if (scope === "user" && existsSync(legacy)) {
    changes.push(
      manualStep(
        `${legacy} belongs to a pre-merge Cascade install — older releases read it instead of ${file}`,
        "add the same 'teamengage' entry there by hand if the Cascade MCP panel shows no server after refresh",
      ),
    );
  }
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
function dirSkillsState(dir: string): { linked: number; total: number } {
  let names: string[] = [];
  let skillsDir: string | undefined;
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return { linked: 0, total: 0 };
  }
  const linked = names.filter(
    (skill) => skillState(join(dir, skill), join(skillsDir!, skill)) === "linked",
  ).length;
  return { linked, total: names.length };
}

/** the combined "n/m linked" over the scope's two skills dirs */
function skillsState(root: string, scope: ClientScope): string {
  const parts = SKILLS_DIRS[scope]
    .map((dir) => dirSkillsState(join(root, dir)))
    .filter((s) => s.total > 0);
  if (parts.length === 0) return "";
  const linked = parts.reduce((n, s) => n + s.linked, 0);
  const total = parts.reduce((n, s) => n + s.total, 0);
  return `; skills: ${linked}/${total} linked (${scope})`;
}

/**
 * What a check can prove — each scope reported independently: the
 * 'teamengage' entry is present in a documented file (the gitignored
 * local override, the shared project file, the shared user file or the
 * legacy Cascade file) and its stored command resolves, and the skill
 * links are counted over both generations' dirs. Automation is its own
 * fact — no noninteractive Devin Desktop run is proven — never inferred
 * from the file.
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
    { file: join(env.home, LEGACY_MCP_FILE), scope: "user" as const, root: env.home },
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
          `fix the server command in ${file}, then 'te setup --agent windsurf --check'`,
        ],
      };
    }
    return {
      result: "configured",
      note: `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable${skillsState(root, scope)}; automation: unproven (no tested noninteractive Devin Desktop run)`,
      userActions: [
        ...userActions(scope),
        "proof inside the client: ask the agent to call 'brief' on a known task id — the answer names the task and workspace; the Cascade MCP panel shows the connection state",
      ],
    };
  }
  return {
    result: "user_action_required",
    note: `no '${SETUP_SERVER_NAME}' entry in ${files.map((f) => f.file).join(" or ")}`,
    userActions: ["te setup --agent windsurf --apply"],
  };
}

/**
 * The Windsurf adapter — attached to the registry entry in registry.ts.
 * `opts.pathDirs` is a test seam: it controls what "on PATH" means for
 * the `windsurf`/`te` lookups, the same way detect's own pathDirs do
 * for client commands.
 */
export function windsurfAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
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
