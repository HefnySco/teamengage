/**
 * src/cli/setup/clients/codex.ts — the OpenAI Codex adapter for
 * `te setup` (TE-0742).
 *
 * Codex stores MCP servers as `[mcp_servers.<name>]` tables in
 * `config.toml`: the user file `~/.codex/config.toml` (the default
 * scope) and the project `.codex/config.toml` — the project file
 * applies to trusted projects only, and Codex asks to trust a
 * directory the first time it runs there. The table shape is
 * `command` / `args` / `env` — exactly what the shared preserving
 * TOML editor writes, so the entry merges and every other table and
 * setting survives. The file is shared by the Codex CLI, the IDE
 * extension and the ChatGPT desktop app — one entry serves all
 * three (checked 2026-12-13, https://developers.openai.com/codex/mcp).
 *
 * Codex discovers Agent Skills under `.agents/skills/` — every
 * directory from the working directory up to the repository root,
 * and `~/.agents/skills` for the user scope (checked 2026-12-13,
 * https://developers.openai.com/codex/skills). The te-* skills link
 * into the matching dir and removal undoes them; Codex follows
 * symlinked skill folders. `.agents/skills` is the shared
 * agent-skills convention — other clients read the same dir.
 *
 * The client owns the steps a file edit cannot do: the project trust
 * prompt, the per-tool approval mode (`default_tools_approval_mode`
 * on the entry is the user's own setting — setup never sets it) and
 * the new session. `codex mcp add` stays the documented manual
 * alternative — it writes the same user-scope table.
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
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "codex")!;

/** the config file each scope lands in, relative to its root */
const CONFIG_FILE = join(".codex", "config.toml");

/** the skills dir each scope links into, relative to its root — the shared agent-skills convention */
const SKILLS_DIR = join(".agents", "skills");

/** the client's own registration route — writes the same [mcp_servers.<name>] table, user scope */
const CODEX_ADD = `codex mcp add ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}`;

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

/** the trust, approval and manual steps the client owns — the file edit cannot do them */
function userActions(scope: ClientScope, remedy?: string): string[] {
  const actions = [
    `${RECORD.reload} — a running 'codex' session picks up neither the server nor new skills (skill changes are detected automatically; restart if they do not appear)`,
    "approve the server's tool calls when asked — 'default_tools_approval_mode' on the entry is your own setting; setup never sets it",
    "the entry lands in config.toml — shared by the Codex CLI, the IDE extension and the ChatGPT desktop app; one setup serves all three",
    `.agents/skills is the shared agent-skills dir — other clients read the same links`,
  ];
  if (scope === "workspace") {
    actions.push(
      "the project must be trusted — .codex/config.toml applies to trusted projects only; Codex asks to trust a directory the first time it runs there",
    );
  } else {
    actions.push(`manual route kept: '${CODEX_ADD}' writes the same user-scope entry`);
  }
  if (remedy !== undefined) actions.push(remedy);
  return actions;
}

/**
 * The plan for one scope. The user scope is the default (the record's
 * first scope) — the project file applies to trusted projects only.
 * The entry is `command` / `args` — the exact shape Codex reads —
 * merged by the preserving TOML editor, so other servers and settings
 * survive. `codex mcp add` stays the manual alternative; the client
 * owns the trust and approval steps.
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
          "run 'te setup --agent codex' from the workspace root",
          "a workspace setup needs the project root — no workspace folder is selected",
        ),
      ],
      userActions: [],
    };
  }
  const configFile = join(root, CONFIG_FILE);
  const changes: SetupChange[] = [
    configEdit(
      configFile,
      defaultServersPointer(formatForFile(configFile)),
      `register '${SETUP_SERVER_NAME}' (stdio te mcp) — the merge touches only [mcp_servers.${SETUP_SERVER_NAME}]; every other table survives`,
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

/** a `key = value` line inside the stored [mcp_servers.teamengage] block */
function blockValue(block: string, key: string): string | undefined {
  const line = block
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith(`${key} =`) || l.startsWith(`${key}=`));
  return line?.slice(line.indexOf("=") + 1).trim();
}

/** a TOML basic string — the editor writes JSON-compatible quoting */
function parseTomlString(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    const v: unknown = JSON.parse(raw);
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** a TOML string array — same JSON-compatible quoting */
function parseTomlArray(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

interface StoredEntry {
  /** set when the entry cannot be read safely — the reason to report */
  problem?: string;
  command?: string;
  args: string[];
  /** `enabled = false` keeps the entry but stops the server */
  enabled: boolean;
}

/** the stored 'teamengage' table, read back from the TOML block the file holds */
function storedEntry(file: string): StoredEntry | undefined {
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
  if (!read.ok) return { args: [], enabled: true, problem: `${file}: ${read.reason}` };
  if (!read.found || typeof read.value !== "string") return undefined;
  const block = read.value;
  const rawCommand = blockValue(block, "command");
  const command = parseTomlString(rawCommand);
  const entry: StoredEntry = {
    command,
    args: parseTomlArray(blockValue(block, "args")),
    enabled: blockValue(block, "enabled") !== "false",
  };
  if (rawCommand !== undefined && command === undefined) {
    entry.problem = `${file}: the '${SETUP_SERVER_NAME}' entry's command line cannot be parsed — check it by hand`;
  } else if (rawCommand === undefined && blockValue(block, "url") !== undefined) {
    entry.problem = `${file}: the '${SETUP_SERVER_NAME}' entry is a streamable-HTTP entry — this setup manages the stdio entry`;
  }
  return entry;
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
 * [mcp_servers.teamengage] table is present, it is enabled and its
 * stored command resolves. Skills and automation are their own facts,
 * never inferred from the file: the links are proven by counting them,
 * and no noninteractive 'codex exec' run is proven.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope; root: string }[] = [
    ...(env.workspaceRoot !== undefined
      ? [
          {
            file: join(env.workspaceRoot, CONFIG_FILE),
            scope: "workspace" as const,
            root: env.workspaceRoot,
          },
        ]
      : []),
    { file: join(env.home, CONFIG_FILE), scope: "user" as const, root: env.home },
  ];

  for (const { file, scope, root } of files) {
    const entry = storedEntry(file);
    if (entry === undefined) continue;
    if (entry.problem !== undefined) {
      return {
        result: "user_action_required",
        note: entry.problem,
        userActions: [`fix the '${SETUP_SERVER_NAME}' entry in ${file} by hand`],
      };
    }
    if (!entry.enabled) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry has 'enabled = false' — the server is configured but stopped`,
        userActions: [
          `set 'enabled = true' or remove the flag in ${file}, then 'te setup --agent codex --check'`,
        ],
      };
    }
    if (entry.command === undefined) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry has no 'command' line — fix it by hand`,
        userActions: [`fix the server command in ${file}, then 'te setup --agent codex --check'`],
      };
    }
    const commandLine = [entry.command, ...entry.args].join(" ");
    if (!commandResolves(entry.command, pathDirs)) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry runs '${commandLine}' but the command does not resolve — put 'te' on PATH or fix the entry by hand`,
        userActions: [`fix the server command in ${file}, then 'te setup --agent codex --check'`],
      };
    }
    const skills = skillsState(root);
    const skillLine =
      skills.total > 0 ? `; skills: ${skills.linked}/${skills.total} linked (${scope})` : "";
    return {
      result: "configured",
      note: `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable${skillLine}; automation: unproven (no tested noninteractive 'codex exec' run)`,
      userActions: [
        ...userActions(scope),
        "proof inside the client: in a new session ask Codex to call 'brief' on a known task id — the answer names the task and workspace; 'codex mcp list' or '/mcp' shows the server",
      ],
    };
  }
  return {
    result: "user_action_required",
    note: `no '${SETUP_SERVER_NAME}' entry in ${files.map((f) => f.file).join(" or ")}`,
    userActions: ["te setup --agent codex --apply"],
  };
}

/**
 * The Codex adapter — attached to the registry entry in registry.ts.
 * `opts.pathDirs` is a test seam: it controls what "on PATH" means for
 * the `codex`/`te` lookups, the same way detect's own pathDirs do for
 * client commands.
 */
export function codexAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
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
