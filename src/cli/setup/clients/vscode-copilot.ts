/**
 * src/cli/setup/clients/vscode-copilot.ts — the VS Code + GitHub Copilot
 * adapter for `te setup` (TE-0739).
 *
 * The current supported registration route is the portable `mcpServers`
 * map — workspace-root `.mcp.json` (project-local, the default) or the
 * Copilot user file `$COPILOT_HOME/mcp-config.json` (default
 * `~/.copilot/mcp-config.json`). The legacy `.vscode/mcp.json`
 * editor-managed `servers` file is detected and named but never written
 * — the Local harness that reads it is deprecated (removed February
 * 2027) and the Copilot harness does not read it back.
 *
 * Entries are merged by the shared preserving editor, so JSONC comments
 * and other servers survive. The stored entry is `{command, args}` —
 * `type` is optional in the portable format: the Copilot parser infers
 * stdio from `command` (mcpCopilotConfiguration.ts, checked 2026-12-13).
 *
 * The client owns two steps a file edit cannot do: the server trust
 * prompt (workspace trust gates a project `.mcp.json`) and the window
 * reload / server start. Both stay explicit user actions, and the
 * client's own guided route (Chat: Open Customizations → MCP Servers →
 * Add Server) is kept as the manual path. Remote hosts are named
 * outright: a user-scope file is not forwarded — SSH, WSL and dev
 * containers need `te setup` on the remote.
 */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configEdit, manualStep, SETUP_SERVER_NAME } from "../changes.js";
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
const RECORD: ClientRecord = CLIENT_SUPPORT.find((r) => r.id === "vscode-copilot")!;

/** the deprecated editor-managed file — detected and named, never written */
const LEGACY_WORKSPACE_FILE = join(".vscode", "mcp.json");

/** the Copilot user config — $COPILOT_HOME wins over ~/.copilot when set */
function userConfigFile(env: SetupEnv): string {
  const copilotHome = process.env.COPILOT_HOME;
  return copilotHome !== undefined && copilotHome !== ""
    ? join(copilotHome, "mcp-config.json")
    : join(env.home, ".copilot", "mcp-config.json");
}

/** the portable file a scope registers into — undefined when no workspace root */
function targetFile(env: SetupEnv, scope: ClientScope): string | undefined {
  return scope === "workspace"
    ? env.workspaceRoot !== undefined
      ? join(env.workspaceRoot, ".mcp.json")
      : undefined
    : userConfigFile(env);
}

/**
 * The registry probes plus the effective user file when $COPILOT_HOME
 * redirects it — a hit is reported so detection matches what setup writes.
 */
function detect(env: SetupEnv, pathDirs?: string[]): ClientDetection {
  const entry = registryEntry(RECORD.id);
  const detection =
    entry === undefined
      ? { client: RECORD.id, host: "absent" as const, hits: [] }
      : detectClient(env, entry, pathDirs !== undefined ? { pathDirs } : undefined);
  const effective = userConfigFile(env);
  const probed = join(env.home, ".copilot", "mcp-config.json");
  if (effective !== probed && lstatSync(effective, { throwIfNoEntry: false }) !== undefined) {
    detection.hits.push({
      kind: "config",
      where: effective,
      detail: "Copilot user MCP config ($COPILOT_HOME)",
    });
    if (detection.host === "absent") detection.host = "partial";
  }
  return detection;
}

/** the trust, reload and remote steps the client owns — the file edit cannot do them */
function userActions(scope: ClientScope, remedy?: string): string[] {
  const actions = [
    "reload the window, or start the server from MCP Servers → Start",
    scope === "workspace"
      ? "approve the server trust prompt — workspace .mcp.json servers are gated by workspace trust"
      : "a user-scope server runs locally — on a remote host it is not forwarded; run 'te setup' on the remote (SSH, WSL, dev container)",
    "manual route kept: Chat: Open Customizations → MCP Servers → Add Server — the client owns its own approval step",
  ];
  if (remedy !== undefined) actions.push(remedy);
  return actions;
}

/**
 * The plan for one scope. The workspace `.mcp.json` is the default — a
 * project-local connection that travels with the repo. A legacy
 * `.vscode/mcp.json` gets a manual note, not an entry: editor-managed
 * `servers` and portable `mcpServers` are different registries. The
 * client's guided 'MCP: Add Server' flow stays the manual alternative —
 * it owns the destination picker and the approval step.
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
          "run 'te setup --agent vscode-copilot' from the workspace root",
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
      `register '${SETUP_SERVER_NAME}' (stdio te mcp) in the portable mcpServers map`,
    ),
  ];
  const legacy =
    scope === "workspace" && env.workspaceRoot !== undefined
      ? join(env.workspaceRoot, LEGACY_WORKSPACE_FILE)
      : undefined;
  if (legacy !== undefined && existsSync(legacy)) {
    changes.push(
      manualStep(
        `${legacy} uses the editor-managed 'servers' format — the deprecated Local harness reads it; do not add '${SETUP_SERVER_NAME}' there`,
        "the Copilot harness reads the portable mcpServers file instead — remove the legacy file when the Local harness is gone (it is removed February 2027)",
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

/**
 * What a check can prove: the 'teamengage' entry is present in a
 * portable file and its stored command resolves — the server is
 * runnable once the client reloads. Skills and automation are reported
 * as their own facts, never inferred from the file: Copilot reads
 * AGENTS.md directly but no te-* skill installs into it, and no
 * noninteractive Copilot run is proven.
 */
function verify(env: SetupEnv, pathDirs?: string[]): SetupOutcome {
  const files: { file: string; scope: ClientScope }[] = [
    ...(env.workspaceRoot !== undefined
      ? [{ file: join(env.workspaceRoot, ".mcp.json"), scope: "workspace" as const }]
      : []),
    { file: userConfigFile(env), scope: "user" as const },
  ];

  for (const { file, scope } of files) {
    const entry = effectiveEntry(file);
    if (entry === undefined) continue;
    const commandLine = [entry.command, ...entry.args].join(" ");
    if (!commandResolves(entry.command, pathDirs)) {
      return {
        result: "user_action_required",
        note: `${file}: the '${SETUP_SERVER_NAME}' entry runs '${commandLine}' but the command does not resolve — put 'te' on PATH or fix the entry by hand`,
        userActions: [
          `fix the server command in ${file}, then 'te setup --agent vscode-copilot --check'`,
        ],
      };
    }
    return {
      result: "configured",
      note: `${file}: '${SETUP_SERVER_NAME}' runs '${commandLine}' — the server is runnable; skills: unproven (Copilot reads AGENTS.md, no te-* skill installs into it); automation: unproven (no noninteractive Copilot run)`,
      userActions: [
        ...userActions(scope),
        "proof inside the client: ask Copilot to call 'brief' on a known task id — the answer names the task and workspace",
      ],
    };
  }
  return {
    result: "user_action_required",
    note: `no '${SETUP_SERVER_NAME}' entry in ${files.map((f) => f.file).join(" or ")}`,
    userActions: ["te setup --agent vscode-copilot --apply"],
  };
}

/**
 * The VS Code + Copilot adapter — attached to the registry entry in
 * registry.ts. `opts.pathDirs` is a test seam: it controls what "on
 * PATH" means for the `code`/`te` lookups, the same way detect's own
 * pathDirs do for client commands.
 */
export function vscodeCopilotAdapter(opts?: { pathDirs?: string[] }): ClientAdapter {
  return {
    record: RECORD,
    detect: (env: SetupEnv) => detect(env, opts?.pathDirs),
    plan: (env: SetupEnv, scope: ClientScope) => plan(env, scope, opts?.pathDirs),
    verify: (env: SetupEnv) => verify(env, opts?.pathDirs),
  };
}
