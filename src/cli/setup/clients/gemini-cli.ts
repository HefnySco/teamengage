/**
 * src/cli/setup/clients/gemini-cli.ts — the Gemini CLI adapter for
 * `te setup` (TE-0741).
 *
 * Gemini CLI reads its `mcpServers` map from `settings.json`: project
 * `.gemini/settings.json` (the default scope — a project-local
 * connection that travels with the repo) and user
 * `~/.gemini/settings.json`. The file is Gemini CLI's own settings —
 * it can hold theme, model and other keys, so the entry is merged by
 * the shared preserving editor and every other setting survives. The
 * ~/.gemini/ tree is shared with Antigravity products, but they read
 * ~/.gemini/config/mcp_config.json — this adapter writes only
 * settings.json.
 *
 * Gemini CLI discovers Agent Skills at `.gemini/skills/` (workspace)
 * and `~/.gemini/skills/` (user) — checked 2026-12-13,
 * https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md
 * — so the te-* skills link into the matching dir and removal undoes
 * them. Discovery happens at session start: a running `gemini` session
 * sees neither the new server nor the skills until a new session (or
 * `/skills reload` for skills only).
 *
 * The client owns two steps a file edit cannot do: the tool-call
 * confirmations (a new server is untrusted — `trust: true` or
 * `gemini mcp add --trust` is the user's own opt-in, never set by
 * setup) and the new session. `gemini mcp add` stays the documented
 * manual alternative — it writes the same settings.json entry.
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
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "gemini-cli")!;

/** the settings file each scope lands in, relative to its root */
const SETTINGS_FILE = join(".gemini", "settings.json");

/** the skills dir each scope links into, relative to its root */
const SKILLS_DIR = join(".gemini", "skills");

/** the client's own registration route — scope word matches settings.json's project/user naming */
const GEMINI_ADD = (scope: ClientScope) =>
  `gemini mcp add ${SETUP_SERVER_NAME} --scope ${scope === "workspace" ? "project" : "user"} te mcp --profile ${DEFAULT_SETUP_PROFILE}`;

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

/** the reload, trust and manual steps the client owns — the file edit cannot do them */
function userActions(scope: ClientScope, remedy?: string): string[] {
  const actions = [
    `${RECORD.reload} — a running 'gemini' session picks up neither the server nor new skills ('/skills reload' refreshes skills only)`,
    "approve the server's tool calls when asked — a new server is untrusted; 'trust': true or --trust is your own opt-in, setup never sets it",
    `manual route kept: '${GEMINI_ADD(scope)}' writes the same entry`,
  ];
  if (scope === "user") {
    actions.push(
      "the entry lands in ~/.gemini/settings.json under the shared ~/.gemini/ tree — Antigravity reads the same root but a different file; other settings stay",
    );
  }
  if (remedy !== undefined) actions.push(remedy);
  return actions;
}

/**
 * The plan for one scope. Workspace scope writes only project files;
 * user scope writes ~/.gemini/settings.json — reached only through an
 * explicit --scope user, and the plan says other settings in the file
 * survive. `gemini mcp add` stays the manual alternative; the client
 * owns the trust decision.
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
          "run 'te setup --agent gemini-cli' from the workspace root",
          "a workspace setup needs the project root — no workspace folder is selected",
        ),
      ],
      userActions: [],
    };
  }
  const settingsFile = join(root, SETTINGS_FILE);
  const changes: SetupChange[] = [
    configEdit(
      settingsFile,
      defaultServersPointer(formatForFile(settingsFile)),
      `register '${SETUP_SERVER_NAME}' (stdio te mcp) — the merge touches only mcpServers; every other setting survives`,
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

/**
 * The mcp.allowed/mcp.excluded gate: a settings.json `mcp.allowed`
 * list that omits the server blocks it, and `mcp.excluded` naming it
 * drops it — a present entry alone is not a connection. Returns a
 * problem line, or undefined when the gate is open.
 */
function gateProblem(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  let mcp: unknown;
  try {
    mcp = (JSON.parse(readFileSync(file, "utf8")) as { mcp?: unknown }).mcp;
  } catch {
    return undefined; // an unreadable file is the entry check's own finding
  }
  if (typeof mcp !== "object" || mcp === null) return undefined;
  const { allowed, excluded } = mcp as { allowed?: unknown; excluded?: unknown };
  if (Array.isArray(allowed) && !allowed.includes(SETUP_SERVER_NAME)) {
    return `${file}: mcp.allowed does not list '${SETUP_SERVER_NAME}' — the server is configured but blocked; add it to the list or drop the list`;
  }
  if (Array.isArray(excluded) && excluded.includes(SETUP_SERVER_NAME)) {
    return `${file}: mcp.excluded lists '${SETUP_SERVER_NAME}' — remove it or the server never connects`;
  }
  return undefined;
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
 * 'teamengage' entry is present in settings.json, its stored command
 * resolves, and the mcp.allowed/excluded gate is open. Skills and
 * automation are their own facts, never inferred from the file: the
 * links are proven by counting them, and no noninteractive Gemini CLI
 * run is proven.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope; root: string }[] = [
    ...(env.workspaceRoot !== undefined
      ? [
          {
            file: join(env.workspaceRoot, SETTINGS_FILE),
            scope: "workspace" as const,
            root: env.workspaceRoot,
          },
        ]
      : []),
    { file: join(env.home, SETTINGS_FILE), scope: "user" as const, root: env.home },
  ];

  for (const { file, scope, root } of files) {
    const entry = effectiveEntry(file);
    if (entry === undefined) continue;
    const gate = gateProblem(file);
    if (gate !== undefined) {
      return {
        result: "user_action_required",
        note: gate,
        userActions: [
          `fix the mcp.allowed/excluded lists in ${file}, then 'te setup --agent gemini-cli --check'`,
        ],
      };
    }
    const commandLine = [entry.command, ...entry.args].join(" ");
    if (!commandResolves(entry.command, pathDirs)) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry runs '${commandLine}' but the command does not resolve — put 'te' on PATH or fix the entry by hand`,
        userActions: [
          `fix the server command in ${file}, then 'te setup --agent gemini-cli --check'`,
        ],
      };
    }
    const skills = skillsState(root);
    const skillLine =
      skills.total > 0 ? `; skills: ${skills.linked}/${skills.total} linked (${scope})` : "";
    return {
      result: "configured",
      note: `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable${skillLine}; automation: unproven (no tested noninteractive 'gemini -p' run)`,
      userActions: [
        ...userActions(scope),
        "proof inside the client: in a new session ask Gemini to call 'brief' on a known task id — the answer names the task and workspace; 'gemini mcp list' shows the server",
      ],
    };
  }
  return {
    result: "user_action_required",
    note: `no '${SETUP_SERVER_NAME}' entry in ${files.map((f) => f.file).join(" or ")}`,
    userActions: ["te setup --agent gemini-cli --apply"],
  };
}

/**
 * The Gemini CLI adapter — attached to the registry entry in
 * registry.ts. `opts.pathDirs` is a test seam: it controls what "on
 * PATH" means for the `gemini`/`te` lookups, the same way detect's own
 * pathDirs do for client commands.
 */
export function geminiCliAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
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
