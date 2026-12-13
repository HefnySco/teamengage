/**
 * src/cli/setup/clients/claude-code.ts — the Claude Code adapter for
 * `te setup` (TE-0740).
 *
 * Claude Code reads a portable `mcpServers` map from two files: the
 * project `.mcp.json` at the workspace root (the default scope — a
 * project-local connection that travels with the repo) and the
 * top-level `mcpServers` key of `~/.claude.json` (the user scope).
 * Entries are merged by the shared preserving editor, so other servers
 * and every other key of the user config survive (checked 2026-12-13,
 * https://code.claude.com/docs/en/mcp). A third vendor scope — `local`,
 * a per-project block inside `~/.claude.json` — stays a manual route;
 * the project file covers the same load-set and is shared.
 *
 * The plan reuses the existing helpers instead of re-doing them: the
 * te-* skills link into the scope's `.claude/skills` dir, and the guard
 * hooks land through `te hooks --install` as a command change — never
 * a hand-rolled settings merge. The hooks file is the user-level
 * `~/.claude/settings.json` in both scopes: the guard covers every
 * TeamEngage workspace on the host, and the project settings file is
 * committed, where a machine-local hook command does not belong.
 *
 * The client owns the steps a file edit cannot do: the reload (a new
 * session, or `/mcp` reconnect) and its own registration command —
 * `claude mcp add --scope project|user` stays the manual alternative.
 * Removal of the hooks is a named manual step: they are shared by
 * every client and workspace, so uninstall names `te hooks
 * --uninstall` instead of dropping them silently.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  configEdit,
  linkTo,
  manualStep,
  runCommand,
  SETUP_SERVER_NAME,
} from "../changes.js";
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

/** the skills dir each scope links into, relative to its root */
const SKILLS_DIR = join(".claude", "skills");

/** the hooks file — the user-level settings in both scopes; the guard covers every workspace */
const HOOKS_SETTINGS = join(".claude", "settings.json");

function scopeRoot(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace" ? env.workspaceRoot : env.home;
}

/** the config file each scope lands in — the project .mcp.json, or the user's ~/.claude.json */
function targetFile(env: SetupEnv, scope: ClientScope): string | undefined {
  const root = scopeRoot(env, scope);
  if (root === undefined) return undefined;
  return scope === "workspace" ? join(root, ".mcp.json") : join(root, ".claude.json");
}

/** shell-quote one token so the command survives the system shell */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** the `te` invocation the resolved server spec implies — [] when the spec is not stdio */
function teArgv(server: ServerSpec): string[] {
  if (server.transport !== "stdio") return [];
  const i = (server.args ?? []).indexOf("mcp");
  return [server.command, ...(server.args ?? []).slice(0, i === -1 ? 0 : i)];
}

/** the te-* skill links for a scope — a manual step when the repo's skills/ cannot be resolved */
function skillChanges(root: string): SetupChange[] {
  let skillsDir: string;
  let names: string[];
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return [
      manualStep(
        `link the te-* skills into ${join(root, SKILLS_DIR)}`,
        "the repo's skills dir could not be resolved — run 'te skills --install --dir <dir>'",
      ),
    ];
  }
  return names.map((skill) =>
    linkTo(join(root, SKILLS_DIR, skill), join(skillsDir, skill), `link the ${skill} skill`),
  );
}

/**
 * The guard hooks change — `te hooks --install` merges them into the
 * user-level settings file (the same file the standalone command
 * writes). Only emitted when a `te` invocation resolves; without one
 * the install stays a manual step.
 */
function hooksChanges(env: SetupEnv, server: ServerSpec): SetupChange[] {
  const settings = join(env.home, HOOKS_SETTINGS);
  const te = teArgv(server);
  if (te.length === 0) {
    return [
      manualStep(
        "run 'te hooks --install' to merge the TeamEngage guard hooks into ~/.claude/settings.json",
        "the guard needs the same 'te' command the server entry uses — put 'te' on PATH first",
      ),
    ];
  }
  return [
    runCommand(
      `${te.map(shq).join(" ")} hooks --install --settings ${shq(settings)}`,
      `merge the TeamEngage guard hooks into ${settings} — the same as 'te hooks --install'`,
    ),
    manualStep(
      "to drop the guard hooks run 'te hooks --uninstall'",
      "the hooks are shared by every workspace — remove them only when no client uses them",
    ),
  ];
}

/** the reload, registration and manual steps the client owns — the file edit cannot do them */
function userActions(scope: ClientScope, remedy?: string): string[] {
  const actions = [
    `${RECORD.reload} — skills and hooks are picked up at session start too, so a session that is already open needs a fresh one`,
    scope === "workspace"
      ? `manual route kept: 'claude mcp add --scope project ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}' — the client owns its own registration`
      : `manual route kept: 'claude mcp add --scope user ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}' — the client owns its own registration`,
    "a third vendor scope ('local') keeps the entry private to you in this project inside ~/.claude.json — the project file already covers it",
  ];
  if (remedy !== undefined) actions.push(remedy);
  return actions;
}

/**
 * The plan for one scope. Workspace scope writes only project files
 * (`.mcp.json` + `.claude/skills/`); user scope writes `~/.claude.json`
 * and `~/.claude/skills/`. Both scopes add the guard hooks command —
 * the hooks live in the user-level settings either way. The stored
 * entry is `{command, args}`: `type` is optional for a stdio server
 * (the docs' own .mcp.json examples omit it, checked 2026-12-13).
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
          "run 'te setup --agent claude-code' from the workspace root",
          "a workspace setup needs the project root — no workspace folder is selected",
        ),
      ],
      userActions: [],
    };
  }
  const changes: SetupChange[] = [
    configEdit(
      file,
      defaultServersPointer(formatForFile(file)),
      `register '${SETUP_SERVER_NAME}' (stdio te mcp) — other servers and settings stay untouched`,
    ),
    ...skillChanges(scopeRoot(env, scope)!),
    ...hooksChanges(env, server.spec),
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
function skillsState(root: string): { linked: number; total: number } {
  let names: string[] = [];
  let skillsDir: string | undefined;
  try {
    skillsDir = repoSkillsDir(import.meta.url);
    names = repoSkills(skillsDir);
  } catch {
    return { linked: 0, total: 0 };
  }
  const linked = names.filter(
    (skill) => skillState(join(root, SKILLS_DIR, skill), join(skillsDir!, skill)) === "linked",
  ).length;
  return { linked, total: names.length };
}

/** whether the user settings file carries the TeamEngage guard hooks */
function hooksInstalled(env: SetupEnv): boolean {
  const file = join(env.home, HOOKS_SETTINGS);
  if (!existsSync(file)) return false;
  try {
    const settings = JSON.parse(readFileSync(file, "utf8")) as {
      hooks?: Record<string, { hooks?: { command?: string }[] }[]>;
    };
    return Object.values(settings.hooks ?? {})
      .flat()
      .some((entry) =>
        (entry.hooks ?? []).some((h) => /(^te|main\.js"?)\s+guard$/.test(h.command ?? "")),
      );
  } catch {
    return false;
  }
}

/**
 * What a check can prove — each scope reported independently: the
 * 'teamengage' entry is present in a documented file and its stored
 * command resolves, the skill links are counted, and the guard hooks
 * are checked in the user settings. Automation is the matrix's own
 * fact — 'claude -p' coders run under te run and dispatch — reported
 * separately, never inferred from the file.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope; root: string }[] = [
    ...(env.workspaceRoot !== undefined
      ? [
          {
            file: join(env.workspaceRoot, ".mcp.json"),
            scope: "workspace" as const,
            root: env.workspaceRoot,
          },
        ]
      : []),
    { file: join(env.home, ".claude.json"), scope: "user" as const, root: env.home },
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
          `fix the server command in ${file}, then 'te setup --agent claude-code --check'`,
        ],
      };
    }
    const skills = skillsState(root);
    const skillLine =
      skills.total > 0 ? `; skills: ${skills.linked}/${skills.total} linked (${scope})` : "";
    const hookLine = hooksInstalled(env)
      ? "; guard hooks: installed"
      : "; guard hooks: not installed — 'te hooks --install' adds them";
    return {
      result: "configured",
      note: `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable${skillLine}${hookLine}; automation: proven ('claude -p' coders and reviewers run under te run and dispatch)`,
      userActions: [
        ...userActions(scope),
        "proof inside the client: ask Claude Code to call 'brief' on a known task id — the answer names the task and workspace; '/mcp' shows the connection state",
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
