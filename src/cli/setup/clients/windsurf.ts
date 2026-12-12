/**
 * src/cli/setup/clients/windsurf.ts — the Windsurf adapter for
 * `te setup` (TE-0740).
 *
 * Since the Devin Desktop merge, Windsurf's default agent (Devin Local,
 * formerly Cascade) reads the Devin config family: the project
 * `.devin/mcp_config.json` (workspace scope, the default) and the
 * Cortex-managed user file `$XDG_CONFIG_HOME/devin/mcp_config.json`
 * (default `~/.config/devin/mcp_config.json`) — the same file the Devin
 * CLI reads, and the plan says so. The legacy editor discovery file
 * `~/.codeium/windsurf/mcp_config.json` is detected and named but never
 * written — it only feeds the `chat.mcp.discovery.enabled` 'windsurf'
 * source; current releases manage servers in the Cortex file.
 *
 * What this adapter adds over the generic path:
 *   - the te-* skills link into the documented skills dirs
 *     (project .windsurf/skills, user ~/.codeium/windsurf/skills — the
 *     locations `te skills --install` manages), so removal undoes them
 *     like any other change;
 *   - verify() reports the MCP entry and the skill links as separate
 *     claims — a file on disk means the server is runnable; proof
 *     inside the editor stays the manual 'brief' call.
 *
 * Windsurf keeps its own approval step — the refresh button in the
 * Cascade MCP panel — and the Devin CLI's 'devin mcp add' stays the
 * documented manual alternative. No Claude hook or Devin write scope
 * is installed for this client; an agent that also drives `devin -p`
 * in the workspace gets its scope from 'te devin-scope --install'
 * under the Devin setup, not here.
 */

import { existsSync, lstatSync, readFileSync } from "node:fs";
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

/** the workspace config file — Devin Local reads .devin/mcp_config*.json */
const WS_MCP_FILE = join(".devin", "mcp_config.json");

/** the skills dir each scope links into — the locations `te skills` manages */
const SKILLS_DIR: Record<ClientScope, string> = {
  workspace: join(".windsurf", "skills"),
  user: join(".codeium", "windsurf", "skills"),
};

/** the legacy editor discovery file — detected and named, never written */
const LEGACY_FILE = join(".codeium", "windsurf", "mcp_config.json");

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
  const root = scope === "workspace" ? env.workspaceRoot : env.home;
  return root === undefined ? undefined : join(root, SKILLS_DIR[scope]);
}

/** the client's own registration command, per scope — the documented manual route */
function devinAdd(scope: ClientScope): string {
  const s = scope === "workspace" ? "project" : "user";
  return `devin mcp add -s ${s} ${SETUP_SERVER_NAME} -- te mcp --profile ${DEFAULT_SETUP_PROFILE}`;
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
      detail: "Devin Desktop MCP config ($XDG_CONFIG_HOME)",
    });
    if (detection.host === "absent") detection.host = "partial";
  }
  return detection;
}

/**
 * The plan for one scope. The project `.devin/mcp_config.json` is the
 * default — a project-local connection Devin Local picks up. The user
 * file is shared with the Devin CLI and the plan names that. The
 * editor's refresh step and 'devin mcp add' stay manual — the client
 * owns its approval step.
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
          "run 'te setup --agent windsurf' from the workspace root",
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
      scope === "user"
        ? `register '${SETUP_SERVER_NAME}' — a shared file: the Devin CLI reads it too`
        : `register '${SETUP_SERVER_NAME}' (stdio te mcp)`,
    ),
    ...(dir !== undefined ? skillChanges(dir) : []),
  ];
  const legacy = join(env.home, LEGACY_FILE);
  if (existsSync(legacy)) {
    changes.push(
      manualStep(
        `${legacy} feeds only the editor's MCP discovery (chat.mcp.discovery 'windsurf' source) — do not add '${SETUP_SERVER_NAME}' there`,
        "current Windsurf reads the Cortex-managed file above — keep the discovery file for older builds only",
      ),
    );
  }
  const userActions = [
    RECORD.reload,
    `the entry pins '--profile ${DEFAULT_SETUP_PROFILE}' — for another agent profile edit the entry or run 'devin mcp add' with it`,
    `alternative: use the client's own '${devinAdd(scope)}' instead of the file edit`,
  ];
  if (scope === "user") {
    userActions.push(
      `the entry lands in ${file} — shared with the Devin CLI; other servers stay`,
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

/**
 * The honest check: the 'teamengage' entry is present in a documented
 * file and its stored command resolves — the server is runnable once
 * the editor refreshes. Skill links are counted as their own claim;
 * what happens inside the editor is never inferred — the Cascade MCP
 * refresh and a manual 'brief' call stay the user's proof.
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
        userActions: [`fix the server command in ${file}, then 'te setup --agent windsurf --check'`],
      };
    }
    const dir = skillsDir(env, scope);
    const skills = dir !== undefined ? skillsState(dir) : { linked: 0, total: 0 };
    return {
      result: "configured",
      note:
        `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable once the client refreshes` +
        `; skills: ${skills.linked}/${skills.total} linked${dir !== undefined ? ` in ${dir}` : ""}` +
        `; automation: unproven`,
      userActions: [
        RECORD.reload,
        `proof inside the client: ask it to call 'brief' on a known task id — the answer names the task and workspace`,
        "automation: no tested noninteractive Windsurf run — te run and dispatch stay in ~/.teamengage/machine.yaml for the human",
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
 * The Windsurf adapter — attached to the registry entry in
 * registry.ts. `opts.pathDirs` is a test seam: it controls what "on
 * PATH" means for the `windsurf`/`te` lookups, the same way detect's
 * own pathDirs do for client commands.
 */
export function windsurfAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
  return {
    record: RECORD,
    detect: (env: SetupEnv) => detect(env, opts?.pathDirs),
    plan: (env: SetupEnv, scope: ClientScope) => plan(env, scope, opts?.pathDirs),
    verify: (env: SetupEnv) => verify(env, opts?.pathDirs),
  };
}
