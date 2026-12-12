/**
 * src/cli/setup/clients/claude-code.ts — the Claude Code adapter for
 * `te setup` (TE-0740).
 *
 * Claude Code registers stdio servers under a top-level `mcpServers`
 * map in two files: the project `.mcp.json` (workspace scope, the
 * default — a project-local connection that travels with the repo) and
 * the user `~/.claude.json` (every project on the host). The preserving
 * JSON editor merges the 'teamengage' entry, so other servers and
 * project settings survive.
 *
 * What this adapter adds over the generic path — the three pieces that
 * make Claude Code a first-class TeamEngage client, each reused from
 * its standalone command so `te hooks`, `te skills` and the guard keep
 * working on their own:
 *   - the te-* skills link into the documented skills dirs
 *     (project .claude/skills, user ~/.claude/skills), so removal
 *     undoes them like any other change;
 *   - the guard hooks merge through `te hooks --install --settings
 *     <file>` — the project-local .claude/settings.local.json for a
 *     workspace setup, ~/.claude/settings.json for a user setup. The
 *     hooks are Claude Code's own: this adapter installs them for
 *     Claude Code only, never for another client.
 *   - verify() reports the MCP entry, the skill links and the hook
 *     merge as separate claims — a file on disk means the server is
 *     runnable; proof inside the client stays the manual 'brief' call.
 *
 * The client keeps its own reload step (a new session, or /mcp
 * reconnect) and its own registration command ('claude mcp add …') as
 * the documented manual alternative — setup never runs it.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configEdit, linkTo, manualStep, runCommand, SETUP_SERVER_NAME } from "../changes.js";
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
  type ServerSpec,
  type SetupChange,
  type SetupEnv,
  type SetupOutcome,
  type SetupPlan,
} from "../types.js";

/** the matrix row — from CLIENT_SUPPORT so module init never touches the registry (import cycle) */
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "claude-code")!;

/** the config file each scope lands in, relative to its root */
const MCP_FILE: Record<ClientScope, string> = {
  workspace: ".mcp.json",
  user: ".claude.json",
};

/** the skills dir each scope links into, relative to its root */
const SKILLS_DIR: Record<ClientScope, string> = {
  workspace: join(".claude", "skills"),
  user: join(".claude", "skills"),
};

/**
 * The settings file the guard hooks merge into. A workspace setup uses
 * the gitignored project file `.claude/settings.local.json`; a user
 * setup uses `~/.claude/settings.json` — the same file `te hooks
 * --install` writes when run without --settings.
 */
const SETTINGS_FILE: Record<ClientScope, string> = {
  workspace: join(".claude", "settings.local.json"),
  user: join(".claude", "settings.json"),
};

/** the client's own registration command, per scope — the documented manual route */
function claudeAdd(scope: ClientScope): string {
  const s = scope === "workspace" ? "project" : "user";
  return `claude mcp add --scope ${s} ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}`;
}

function scopeRoot(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace" ? env.workspaceRoot : env.home;
}

/** quote a shell word only when it needs it — command changes run under `shell: true` */
const shq = (s: string) => (/[^\w\-./:=]/.test(s) ? JSON.stringify(s) : s);

/**
 * A standalone `te` subcommand on the resolved server command — `te …`
 * when te resolves, `node <repo>/dist/cli/main.js …` on the fallback
 * path. The entry and the helper steps share the resolved command, so
 * a server the client can run can also install the guards.
 */
function toolCommand(spec: ServerSpec, args: string[]): string {
  if (spec.transport !== "stdio") return "";
  const argv = spec.args ?? [];
  const cut = argv.indexOf("mcp");
  const prefix = cut === -1 ? argv : argv.slice(0, cut);
  return [spec.command, ...prefix, ...args].map(shq).join(" ");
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
    linkTo(join(root, SKILLS_DIR[scope], skill), join(skillsDir, skill), `link the ${skill} skill`),
  );
}

/**
 * The plan for one scope. The workspace `.mcp.json` is the default — a
 * project-local connection plus project-local skills and guard hooks
 * (.claude/settings.local.json, kept out of git). The client's own
 * 'claude mcp add' stays the manual alternative; the reload is the
 * user's step.
 */
function plan(env: SetupEnv, scope: ClientScope, pathDirs?: string[]): SetupPlan {
  const server = genericServer(env, DEFAULT_SETUP_PROFILE, pathDirs);
  const root = scopeRoot(env, scope);
  if (scope === "workspace" && root === undefined) {
    return {
      client: RECORD.id,
      scope,
      server: server.spec,
      changes: [
        manualStep(
          "run 'te setup --agent claude-code' from the workspace root",
          "a workspace setup needs the project root — no workspace folder is selected",
        ),
      ],
      userActions: [],
    };
  }
  const mcpFile = join(root!, MCP_FILE[scope]);
  const settingsFile = join(root!, SETTINGS_FILE[scope]);
  const changes: SetupChange[] = [
    configEdit(
      mcpFile,
      defaultServersPointer(formatForFile(mcpFile)),
      `register '${SETUP_SERVER_NAME}' (stdio te mcp)`,
    ),
    ...skillChanges(root!, scope),
    runCommand(
      toolCommand(server.spec, ["hooks", "--install", "--settings", settingsFile]),
      `merge the TeamEngage guard hooks into ${settingsFile} (PreToolUse, SessionStart, mail)`,
    ),
  ];
  const userActions = [
    RECORD.reload,
    `the entry pins '--profile ${DEFAULT_SETUP_PROFILE}' — for another agent profile edit the entry or run 'claude mcp add' with it`,
    `alternative: use the client's own '${claudeAdd(scope)}' instead of the file edit`,
  ];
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

/** the guard hook entries `te hooks --install` merges — a `… guard` command under hooks.* */
function hooksInstalled(file: string): boolean {
  try {
    const settings = JSON.parse(readFileSync(file, "utf8")) as {
      hooks?: Record<string, { hooks?: { command?: string }[] }[]>;
    };
    for (const entries of Object.values(settings.hooks ?? {})) {
      for (const entry of entries) {
        for (const h of entry.hooks ?? []) {
          if (/(^te|main\.js"?)\s+guard$/.test((h.command ?? "").trim())) return true;
        }
      }
    }
  } catch {
    /* absent or unreadable — not installed */
  }
  return false;
}

/**
 * The honest check: the 'teamengage' entry is present in a documented
 * file and its stored command resolves — the server is runnable once
 * the client reloads. Skill links and the guard-hook merge are counted
 * and named as their own claims; what happens inside the client is
 * never inferred — a new session and a manual 'brief' call stay the
 * user's proof.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope }[] = [
    ...(env.workspaceRoot !== undefined
      ? [{ file: join(env.workspaceRoot, MCP_FILE.workspace), scope: "workspace" as const }]
      : []),
    { file: join(env.home, MCP_FILE.user), scope: "user" as const },
  ];

  for (const { file, scope } of files) {
    const entry = effectiveEntry(file);
    if (entry === undefined) continue;
    const commandLine = [entry.command, ...entry.args].join(" ");
    if (!commandResolves(entry.command, pathDirs)) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry runs '${commandLine}' but the command does not resolve — put 'te' on PATH or fix the entry by hand`,
        userActions: [`fix the server command in ${file}, then 'te setup --agent claude-code --check'`],
      };
    }
    const root = scope === "workspace" ? env.workspaceRoot! : env.home;
    const skills = skillsState(root, scope);
    const settingsFile = join(root, SETTINGS_FILE[scope]);
    const hooks = hooksInstalled(settingsFile);
    return {
      result: "configured",
      note:
        `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable once the client reloads` +
        `; skills: ${skills.linked}/${skills.total} linked in ${join(root, SKILLS_DIR[scope])}` +
        `; guard hooks: ${hooks ? `merged in ${settingsFile}` : "not installed"}` +
        `; automation: not installed by setup`,
      userActions: [
        RECORD.reload,
        hooks
          ? "the guard hooks deny hand edits to .teamengage/ and git push — TE_GUARD=off disables them for one session"
          : `merge the guard hooks: 'te hooks --install --settings ${settingsFile}'`,
        `proof inside the client: ask it to call 'brief' on a known task id — the answer names the task and workspace`,
        `automation: te run and dispatch stay in ~/.teamengage/machine.yaml for the human`,
      ],
    };
  }
  return {
    result: "user_action_required",
    note: `no '${SETUP_SERVER_NAME}' entry in ${files.map((f) => f.file).join(" or ")}`,
    userActions: ["te setup --agent claude-code --apply"],
  };
}

/**
 * The Claude Code adapter — attached to the registry entry in
 * registry.ts. `opts.pathDirs` is a test seam: it controls what "on
 * PATH" means for the `claude`/`te` lookups, the same way detect's own
 * pathDirs do for client commands.
 */
export function claudeCodeAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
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
