/**
 * src/cli/setup/clients/opencode.ts — the OpenCode adapter for
 * `te setup` (TE-0742).
 *
 * OpenCode 2 stores MCP servers as `mcp.servers.<name>` objects in
 * `opencode.json` / `opencode.jsonc`: the project file at the
 * workspace root (the default scope) and the global
 * `~/.config/opencode/opencode.json`. A local server's entry is
 * `{ "type": "local", "command": [<exe>, ...args] }` — not the
 * portable `{command, args}` shape the shared editors write — so this
 * adapter prefers the client's own registration command,
 * `opencode mcp add <name> [--global] -- <command>`, which writes the
 * correct entry itself (checked 2026-12-13,
 * https://opencode.ai/docs/mcp-servers). When `opencode` is not on
 * PATH the plan falls back to a manual step carrying the paste-ready
 * block — never a generic JSON object pasted into the wrong shape.
 *
 * OpenCode discovers skills at `.opencode/skills/` (project) and
 * `~/.config/opencode/skills` (global), with `.agents/skills` and
 * `.claude/skills` as compatibility sources (checked 2026-12-13,
 * https://opencode.ai/docs/skills). The te-* skills link into the
 * client's own dirs so removal undoes them like any other change.
 *
 * The client owns the steps a command cannot do: removal (there is
 * no `opencode mcp remove` — the entry is deleted from the config by
 * hand) and the session start where servers connect. `/mcps` and
 * `opencode mcp list` show the connection state.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { linkTo, manualStep, runCommand, SETUP_SERVER_NAME } from "../changes.js";
import { repoSkills, repoSkillsDir, skillState } from "../../commands/skills.js";
import { detectClient } from "../detect.js";
import { editorForFormat, formatForFile } from "../formats/index.js";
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
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "opencode")!;

/** the servers-map pointer — OpenCode 2 nests under mcp.servers; v1 put names directly under mcp */
const SERVERS_POINTER = ["mcp", "servers"];
const LEGACY_POINTER = ["mcp"];

/** the config names a scope root can hold — .jsonc listed first (the comment-tolerant variant) */
const CONFIG_NAMES = ["opencode.jsonc", "opencode.json"];

/** the global config dir under home */
const USER_DIR = join(".config", "opencode");

/** the skills dir each scope links into, relative to its root — the client's own dirs */
const SKILLS_DIR: Record<ClientScope, string> = {
  workspace: join(".opencode", "skills"),
  user: join(".config", "opencode", "skills"),
};

function scopeRoot(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace" ? env.workspaceRoot : env.home;
}

/** the config files a scope's registration can sit in, absolute paths */
function configFiles(root: string, scope: ClientScope): string[] {
  const base = scope === "workspace" ? root : join(root, USER_DIR);
  return CONFIG_NAMES.map((name) => join(base, name));
}

/** shell-quote one token so the add command survives the system shell */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The native registration command. `opencode mcp add` writes the
 * server into the project config of the directory it runs in, so a
 * workspace registration cds to the root first; --global names the
 * user config instead.
 */
function addCommand(
  opencode: string,
  server: ServerSpec,
  scope: ClientScope,
  root: string,
): string {
  const spec =
    server.transport === "stdio" ? [server.command, ...(server.args ?? [])] : [server.url];
  const flags = scope === "user" ? " --global" : "";
  const add = `${shq(opencode)} mcp add ${SETUP_SERVER_NAME}${flags} -- ${spec.map(shq).join(" ")}`;
  return scope === "workspace" ? `cd ${shq(root)} && ${add}` : add;
}

/** the paste-ready mcp.servers entry in OpenCode's own shape */
function manualBlock(server: ServerSpec): string {
  const command =
    server.transport === "stdio" ? [server.command, ...(server.args ?? [])] : [server.url];
  const entry =
    server.transport === "stdio" ? { type: "local", command } : { type: "remote", url: server.url };
  return JSON.stringify({ mcp: { servers: { [SETUP_SERVER_NAME]: entry } } }, null, 2);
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

/** the reload, removal and manual steps the client owns — the command cannot do them */
function userActions(scope: ClientScope, remedy?: string): string[] {
  const actions = [
    "start a new session or open the project — servers connect at start; '/mcps' or 'opencode mcp list' shows the connection state",
    "under the default Code Mode the server's tools run through tools.teamengage.* — set 'codemode': false on the entry for direct tool calls",
    scope === "workspace"
      ? `manual route kept: add the mcp.servers entry to opencode.json(c) at the project root by hand — 'opencode mcp add' is the client's own writer`
      : `manual route kept: 'opencode mcp add ${SETUP_SERVER_NAME} --global -- te mcp --profile ${DEFAULT_SETUP_PROFILE}', or the mcp.servers entry in ~/.config/opencode/opencode.json(c) by hand`,
    "removal is the client's own step — there is no 'opencode mcp remove'; delete the 'teamengage' entry under mcp.servers in the config file",
  ];
  if (remedy !== undefined) actions.push(remedy);
  return actions;
}

/**
 * The plan for one scope. The native `opencode mcp add` is preferred
 * where the client is installed — it writes the correct
 * {type:"local", command:[…]} shape into mcp.servers itself. Without
 * `opencode` on PATH the plan is a manual step carrying the
 * paste-ready block — never a generic mcpServers object. Removal is
 * always a named manual step because the client owns it.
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
          "run 'te setup --agent opencode' from the workspace root",
          "a workspace setup needs the project root — no workspace folder is selected",
        ),
      ],
      userActions: [],
    };
  }
  const opencode = commandOnPath("opencode", pathDirs);
  const changes: SetupChange[] = [];
  if (opencode !== undefined) {
    changes.push(
      runCommand(
        addCommand(opencode, server.spec, scope, root),
        `register '${SETUP_SERVER_NAME}' through the client's own 'opencode mcp add' — it writes the mcp.servers entry in its own shape`,
      ),
    );
  } else {
    changes.push(
      manualStep(
        `add this entry under mcp.servers in ${configFiles(root, scope)[0]}:\n${manualBlock(server.spec)}`,
        "'opencode' is not on PATH — paste the entry by hand, or install OpenCode and let 'opencode mcp add' write it",
      ),
    );
  }
  changes.push(
    ...skillChanges(root, scope),
    manualStep(
      `to undo the registration delete the '${SETUP_SERVER_NAME}' entry under mcp.servers in the ${scope} opencode.json(c)`,
      "there is no 'opencode mcp remove' — the entry is removed by editing the file",
    ),
  );
  return {
    client: RECORD.id,
    scope,
    server: server.spec,
    changes,
    userActions: userActions(scope, server.remedy),
  };
}

interface StoredEntry {
  /** set when what is stored needs a user action — the reason to report */
  problem?: string;
  /** the entry's effective command line tokens — for a remote entry, the url alone */
  command: string[];
  /** `disabled: true` keeps the entry but stops the connection */
  disabled: boolean;
  /** a local stdio entry — a remote entry's url is not a command to resolve */
  local: boolean;
}

/**
 * The stored 'teamengage' entry in one file — OpenCode's own shape,
 * the generic shape and the v1 layout are all read so each gets its
 * honest report instead of a silent pass or miss.
 */
function storedEntry(file: string): StoredEntry | undefined {
  const editor = editorForFormat(formatForFile(file));
  if (editor === undefined || !existsSync(file)) return undefined;
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let read;
  try {
    read = editor.readEntry(text, SERVERS_POINTER, SETUP_SERVER_NAME);
  } catch {
    return undefined;
  }
  if (!read.ok) {
    return { command: [], disabled: false, local: true, problem: `${file}: ${read.reason}` };
  }
  if (!read.found) {
    // v1 put the server name directly under mcp — flag it so the entry is not silently missed
    let legacy;
    try {
      legacy = editor.readEntry(text, LEGACY_POINTER, SETUP_SERVER_NAME);
    } catch {
      legacy = { ok: false, found: false };
    }
    if (legacy.ok === true && legacy.found === true) {
      return {
        command: [],
        disabled: false,
        local: true,
        problem: `${file}: a v1-layout '${SETUP_SERVER_NAME}' entry sits directly under 'mcp' — OpenCode 2 reads 'mcp.servers'; move the entry under it`,
      };
    }
    return undefined;
  }
  const value = read.value as {
    type?: unknown;
    command?: unknown;
    args?: unknown;
    url?: unknown;
    disabled?: unknown;
  };
  const entry: StoredEntry = {
    command: Array.isArray(value.command)
      ? value.command.map(String)
      : typeof value.command === "string"
        ? [value.command, ...(Array.isArray(value.args) ? value.args.map(String) : [])]
        : [],
    disabled: value.disabled === true,
    local: value.type !== "remote",
  };
  if (typeof value.command === "string" || Array.isArray(value.args)) {
    entry.problem = `${file}: the '${SETUP_SERVER_NAME}' entry uses the generic {command,args} shape — OpenCode 2 wants {"type":"local","command":[…]}; fix it by hand or run 'opencode mcp add'`;
  } else if (value.type !== "local" && value.type !== "remote") {
    entry.problem = `${file}: the '${SETUP_SERVER_NAME}' entry has no 'type' — OpenCode 2 needs "type": "local" and 'command' as an array; fix it by hand or run 'opencode mcp add'`;
  } else if (value.type === "remote") {
    if (typeof value.url === "string") entry.command = [value.url];
    else
      entry.problem = `${file}: the '${SETUP_SERVER_NAME}' remote entry has no 'url' — fix it by hand`;
  } else if (entry.command.length === 0) {
    entry.problem = `${file}: the '${SETUP_SERVER_NAME}' entry has no usable 'command' — fix it by hand`;
  }
  return entry;
}

/** whether the stored executable resolves — a PATH name or an existing absolute path */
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
 * 'teamengage' entry is present under mcp.servers in a documented
 * config, it is not disabled, its shape is OpenCode's own and its
 * stored command resolves. Skills and automation are their own facts,
 * never inferred from the file: the links are proven by counting
 * them, and no noninteractive 'opencode run' is proven.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope; root: string }[] = [];
  if (env.workspaceRoot !== undefined) {
    for (const file of configFiles(env.workspaceRoot, "workspace")) {
      files.push({ file, scope: "workspace", root: env.workspaceRoot });
    }
  }
  for (const file of configFiles(env.home, "user")) {
    files.push({ file, scope: "user", root: env.home });
  }

  for (const { file, scope, root } of files) {
    const entry = storedEntry(file);
    if (entry === undefined) continue;
    if (entry.problem !== undefined) {
      return {
        result: "user_action_required",
        note: entry.problem,
        userActions: [
          `fix the '${SETUP_SERVER_NAME}' entry in ${file}, then 'te setup --agent opencode --check'`,
        ],
      };
    }
    if (entry.disabled) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry has "disabled": true — the server is configured but not connected`,
        userActions: [
          `drop the 'disabled' flag in ${file}, then 'te setup --agent opencode --check'`,
        ],
      };
    }
    if (entry.command.length === 0) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry has no usable 'command' — fix it by hand`,
        userActions: [
          `fix the server command in ${file}, then 'te setup --agent opencode --check'`,
        ],
      };
    }
    const commandLine = entry.command.join(" ");
    if (entry.local && !commandResolves(entry.command[0], pathDirs)) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry runs '${commandLine}' but the command does not resolve — put 'te' on PATH or fix the entry by hand`,
        userActions: [
          `fix the server command in ${file}, then 'te setup --agent opencode --check'`,
        ],
      };
    }
    const skills = skillsState(root, scope);
    const skillLine =
      skills.total > 0 ? `; skills: ${skills.linked}/${skills.total} linked (${scope})` : "";
    return {
      result: "configured",
      note: `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable${skillLine}; automation: unproven (no tested noninteractive 'opencode run')`,
      userActions: [
        ...userActions(scope),
        "proof inside the client: ask OpenCode to call 'brief' on a known task id — the answer names the task and workspace; 'opencode mcp list' shows the connection state",
      ],
    };
  }
  return {
    result: "user_action_required",
    note: `no '${SETUP_SERVER_NAME}' entry in ${files.map((f) => f.file).join(" or ")}`,
    userActions: ["te setup --agent opencode --apply"],
  };
}

/**
 * The OpenCode adapter — attached to the registry entry in
 * registry.ts. `opts.pathDirs` is a test seam: it controls what "on
 * PATH" means for the `opencode`/`te` lookups, the same way detect's
 * own pathDirs do for client commands.
 */
export function opencodeAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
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
