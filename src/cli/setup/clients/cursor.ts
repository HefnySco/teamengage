/**
 * src/cli/setup/clients/cursor.ts — the Cursor adapter for `te setup`
 * (TE-0741).
 *
 * Cursor reads a portable `mcpServers` map from two files: the project
 * `.cursor/mcp.json` (the default scope — a project-local connection
 * that travels with the repo) and the global `~/.cursor/mcp.json`.
 * Entries are merged by the shared preserving editor, so other servers
 * survive. Setup never touches `.cursor/rules` — project rules are the
 * user's own and stay intact.
 *
 * Cursor also discovers Agent Skills: project `.cursor/skills/` and
 * user `~/.cursor/skills/` (checked 2026-12-13,
 * https://cursor.com/docs/skills). The te-* skills link into the
 * matching dir so removal undoes them like any other change. Skills
 * are discovered when Cursor starts — a session that is already open
 * needs a restart to see them, same as the MCP entry's own reload.
 *
 * The client owns the steps a file edit cannot do: the per-tool
 * approval prompts (Cursor asks before each MCP tool call) and the
 * reload. The Customize page's one-click install and a hand edit of
 * mcp.json stay the manual alternatives — the client owns the approval
 * step. Hosted Cloud Agents do not read `~/.cursor/mcp.json` — a cloud
 * agent needs a Team server, not a file setup.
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
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "cursor")!;

/** the config file each scope lands in, relative to its root */
const MCP_FILE = join(".cursor", "mcp.json");

/** the skills dir each scope links into, relative to its root */
const SKILLS_DIR = join(".cursor", "skills");

function scopeRoot(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace" ? env.workspaceRoot : env.home;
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

/** the reload, approval and manual steps the client owns — the file edit cannot do them */
function userActions(scope: ClientScope, remedy?: string): string[] {
  const actions = [
    RECORD.reload,
    "approve the tool prompts — Cursor asks before each MCP tool call (the client owns the approval step)",
    "skills are discovered when Cursor starts — a session that is already open sees neither the server nor the skills; start a new one",
    "manual route kept: Customize → Add to Cursor one-click install, or edit mcp.json by hand",
  ];
  if (scope === "user") {
    actions.push(
      "hosted Cloud Agents do not read ~/.cursor/mcp.json — a cloud agent needs a Team server, not this file",
    );
  }
  if (remedy !== undefined) actions.push(remedy);
  return actions;
}

/**
 * The plan for one scope. Workspace scope writes only project files;
 * user scope writes the global ~/.cursor/mcp.json — reached only
 * through an explicit --scope user. The entry is `{command, args}`:
 * the docs' own mcp.json examples omit `type` (checked 2026-12-13).
 * `.cursor/rules` is never part of the plan — project rules stay
 * intact.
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
          "run 'te setup --agent cursor' from the workspace root",
          "a workspace setup needs the project root — no workspace folder is selected",
        ),
      ],
      userActions: [],
    };
  }
  const mcpFile = join(root, MCP_FILE);
  const changes: SetupChange[] = [
    configEdit(
      mcpFile,
      defaultServersPointer(formatForFile(mcpFile)),
      `register '${SETUP_SERVER_NAME}' (stdio te mcp) — other servers and .cursor/rules stay untouched`,
    ),
    ...skillChanges(root),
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

/**
 * What a check can prove — each scope reported independently: the
 * 'teamengage' entry is present and its stored command resolves, and
 * the skill links are counted. Skills and automation are their own
 * facts, never inferred from the file: the links are proven by
 * counting them, and no noninteractive Cursor run is proven.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope; root: string }[] = [
    ...(env.workspaceRoot !== undefined
      ? [
          {
            file: join(env.workspaceRoot, MCP_FILE),
            scope: "workspace" as const,
            root: env.workspaceRoot,
          },
        ]
      : []),
    { file: join(env.home, MCP_FILE), scope: "user" as const, root: env.home },
  ];

  for (const { file, scope, root } of files) {
    const entry = effectiveEntry(file);
    if (entry === undefined) continue;
    const commandLine = [entry.command, ...entry.args].join(" ");
    if (!commandResolves(entry.command, pathDirs)) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry runs '${commandLine}' but the command does not resolve — put 'te' on PATH or fix the entry by hand`,
        userActions: [`fix the server command in ${file}, then 'te setup --agent cursor --check'`],
      };
    }
    const skills = skillsState(root);
    const skillLine =
      skills.total > 0 ? `; skills: ${skills.linked}/${skills.total} linked (${scope})` : "";
    return {
      result: "configured",
      note: `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable${skillLine}; automation: unproven (no noninteractive Cursor run)`,
      userActions: [
        ...userActions(scope),
        "proof inside the client: ask Cursor to call 'brief' on a known task id — the answer names the task and workspace",
      ],
    };
  }
  return {
    result: "user_action_required",
    note: `no '${SETUP_SERVER_NAME}' entry in ${files.map((f) => f.file).join(" or ")}`,
    userActions: ["te setup --agent cursor --apply"],
  };
}

/**
 * The Cursor adapter — attached to the registry entry in registry.ts.
 * `opts.pathDirs` is a test seam: it controls what "on PATH" means for
 * the `cursor`/`te` lookups, the same way detect's own pathDirs do for
 * client commands.
 */
export function cursorAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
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
