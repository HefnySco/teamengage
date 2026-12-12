/**
 * src/cli/setup/generic.ts — the generic path for `te setup` (TE-0737).
 *
 * A client with no adapter is never silent. For a registry client this
 * module plans the generic local-stdio install: the 'teamengage' entry
 * (`te mcp --profile <p>`) merged into the client's documented config
 * files by the preserving editors — no client-specific steps (skills,
 * hooks, trust flows) belong to the per-client adapters. For a name the
 * registry does not know it produces only manual guidance: the command
 * and arguments, the paste-ready mcpServers block (the same format
 * `te mcp --print-config` prints), the HTTP endpoint, how to verify by
 * hand, and an honest `unsupported` status.
 *
 * Two rules the acceptance items pin down:
 *   - the installed profile never grants human powers: only the agent
 *     profiles in SETUP_PROFILES may be written, `coder` by default —
 *     `human` and `full` are refused, not warned about.
 *   - a missing `te` command is not a dead end: the entry falls back to
 *     `node <repo>/dist/cli/main.js mcp …` and the report names the
 *     remedy (put `te` on PATH, or keep the absolute node command).
 */

import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configEdit, manualStep, serverEntryFor, SETUP_SERVER_NAME } from "./changes.js";
import { defaultServersPointer, editorForFormat, formatForFile } from "./formats/index.js";
import type { ClientRegistryEntry } from "./registry.js";
import {
  stdioServerSpec,
  type ClientScope,
  type ServerSpec,
  type SetupChange,
  type SetupEnv,
  type SetupOutcome,
  type SetupPlan,
} from "./types.js";

/**
 * The MCP profiles a setup may install — agent-facing roles only.
 * `human` mints no agent session and `full` grants every lever
 * (dispatch, mandates); neither ever lands through `te setup`.
 */
export const SETUP_PROFILES = ["coder", "reviewer", "planner", "ops", "core"] as const;
export type SetupProfile = (typeof SETUP_PROFILES)[number];
export const DEFAULT_SETUP_PROFILE: SetupProfile = "coder";

export function isSetupProfile(name: string): name is SetupProfile {
  return (SETUP_PROFILES as readonly string[]).includes(name);
}

/** first executable `name` under the path dirs — never runs it */
export function commandOnPath(name: string, pathDirs?: string[]): string | undefined {
  const dirs = pathDirs ?? (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* not there or not executable */
    }
  }
  return undefined;
}

/** the built CLI entry — the absolute node path the fallback entry names */
function repoMainJs(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // src/cli/setup → repo root → dist/cli/main.js (same layout in dist)
  return join(here, "..", "..", "..", "dist", "cli", "main.js");
}

/** the server spec a setup installs, plus the remedy when `te` is not on PATH */
export interface GenericServer {
  spec: ServerSpec;
  /** set when `te` was not found — the actionable path remedy */
  remedy?: string;
}

/**
 * Resolve the stdio server entry. `env.teCommand` wins (the caller
 * already resolved it — a test seam or an absolute path); otherwise
 * `te` must be on PATH. When it is not, the entry falls back to
 * `node <repo>/dist/cli/main.js mcp …` and `remedy` names the fix.
 */
export function genericServer(
  env: SetupEnv,
  profile: SetupProfile,
  pathDirs?: string[],
): GenericServer {
  if (env.teCommand !== undefined) {
    return { spec: stdioServerSpec(env.teCommand, profile) };
  }
  if (commandOnPath("te", pathDirs) !== undefined) {
    return { spec: stdioServerSpec("te", profile) };
  }
  const main = repoMainJs();
  return {
    spec: {
      transport: "stdio",
      command: process.execPath,
      args: [main, "mcp", "--profile", profile],
    },
    remedy: `'te' is not on PATH — the entry uses '${process.execPath} ${main} mcp --profile ${profile}'; put 'te' on PATH (npm link in the repo) or keep the absolute node command`,
  };
}

/**
 * The plan for a registry client with no adapter — a config-edit for
 * each documented target of the scope. A format with no safe editor or
 * a scope the client owns (no file targets) becomes a manual step —
 * never a destructive rewrite. Pure: writes nothing.
 */
export function genericPlan(
  env: SetupEnv,
  entry: ClientRegistryEntry,
  scope: ClientScope,
  profile: SetupProfile,
): SetupPlan {
  const rec = entry.record;
  const { spec } = genericServer(env, profile);
  const base = scope === "workspace" ? env.workspaceRoot : env.home;
  const changes: SetupChange[] = [];
  for (const rel of entry.probes.targets[scope]) {
    const file = base !== undefined ? join(base, rel) : rel;
    if (editorForFormat(formatForFile(file)) === undefined) {
      changes.push(
        manualStep(
          `add the '${SETUP_SERVER_NAME}' server entry to ${file}`,
          "no safe edit method for this format — edit it by hand",
        ),
      );
      continue;
    }
    const pointer = entry.probes.serversPointer ?? defaultServersPointer(formatForFile(file));
    changes.push(configEdit(file, pointer, `register '${SETUP_SERVER_NAME}' (stdio te mcp)`));
  }
  if (changes.length === 0) {
    changes.push(
      manualStep(
        `register the stdio server 'te mcp' with ${rec.display}`,
        rec.configCommand !== undefined
          ? `the client owns this scope's registration — use '${rec.configCommand}'`
          : "the client owns this scope's registration — no file to write",
      ),
    );
  }
  const userActions = [rec.reload];
  if (rec.configCommand !== undefined) {
    userActions.push(
      `alternative: use the client's own '${rec.configCommand}' instead of the file edit`,
    );
  }
  return { client: rec.id, scope, server: spec, changes, userActions };
}

/** the check a client with no adapter can honestly report */
export interface GenericCheck {
  outcome: SetupOutcome;
  /** every report line, in order */
  lines: string[];
  /** how many documented targets carry the entry */
  configured: number;
}

/**
 * What `--check` can prove without an adapter: the 'teamengage' entry
 * is present in a documented target (the server is runnable once the
 * client reloads) and the server command resolves. Proof *inside* the
 * client stays a manual step — a file on disk never claims a working
 * connection.
 */
export function genericCheck(
  env: SetupEnv,
  entry: ClientRegistryEntry,
  scope: ClientScope,
  pathDirs?: string[],
): GenericCheck {
  const rec = entry.record;
  const base = scope === "workspace" ? env.workspaceRoot : env.home;
  const files = entry.probes.targets[scope]
    .map((rel) => (base !== undefined ? join(base, rel) : rel))
    .filter((f) => editorForFormat(formatForFile(f)) !== undefined);

  const lines: string[] = [];
  let configured = 0;
  for (const file of files) {
    const editor = editorForFormat(formatForFile(file))!;
    const pointer = entry.probes.serversPointer ?? defaultServersPointer(formatForFile(file));
    let present = false;
    try {
      present = editor.readEntry(readFileSync(file, "utf8"), pointer, SETUP_SERVER_NAME).found;
    } catch {
      present = false;
    }
    if (present) {
      configured++;
      lines.push(`${file}: the '${SETUP_SERVER_NAME}' entry is present — the server is runnable`);
    } else {
      lines.push(`${file}: no '${SETUP_SERVER_NAME}' entry — run 'te setup --agent ${rec.id} --apply'`);
    }
  }
  if (files.length === 0) {
    lines.push(
      `no file target for the ${scope} scope — the client owns this registration${rec.configCommand !== undefined ? ` (${rec.configCommand})` : ""}`,
    );
  }

  const runnable =
    env.teCommand !== undefined || commandOnPath("te", pathDirs) !== undefined;
  lines.push(
    runnable
      ? "server command: resolves — the entry can run"
      : `server command: ${genericServer(env, DEFAULT_SETUP_PROFILE, pathDirs).remedy}`,
  );
  lines.push(
    `inside the client: unproven — ${rec.reload}, then ask the client to call 'overview' (a file on disk only means the server is runnable)`,
  );

  const outcome: SetupOutcome =
    configured > 0
      ? {
          result: "configured",
          note: `the entry is in place and runnable — proof inside ${rec.display} is still manual`,
          userActions: [rec.reload, "ask the client to call 'overview' — the answer names the workspace"],
        }
      : {
          result: "user_action_required",
          note: `no '${SETUP_SERVER_NAME}' entry found for ${rec.id}`,
          userActions: [`te setup --agent ${rec.id} --apply`],
        };
  return { outcome, lines, configured };
}

/** the honest manual path for a name the registry does not know */
export interface UnknownGuidance {
  name: string;
  server: GenericServer;
  /** the paste-ready mcpServers block — the format `te mcp --print-config` emits */
  configBlock: string;
  /** the streamable-HTTP endpoint for clients that prefer a URL */
  httpUrl: string;
  outcome: SetupOutcome;
  /** every report line, in order */
  lines: string[];
}

/**
 * Guidance for an unknown client: command and arguments, the mcpServers
 * block in the existing profile format, the HTTP fallback and manual
 * verification. Status is `unsupported` — nothing here proves the
 * client picked the server up.
 */
export function unknownClientGuidance(
  env: SetupEnv,
  name: string,
  profile: SetupProfile,
  pathDirs?: string[],
): UnknownGuidance {
  const server = genericServer(env, profile, pathDirs);
  const spec = server.spec;
  const configBlock = JSON.stringify(
    { mcpServers: { [SETUP_SERVER_NAME]: serverEntryFor(spec) } },
    null,
    2,
  );
  const httpUrl = `http://127.0.0.1:4747/mcp?profile=${profile}`;
  const commandLine =
    spec.transport === "stdio"
      ? `${spec.command} ${(spec.args ?? []).join(" ")}`
      : spec.url;
  const lines = [
    `client '${name}': unknown — no adapter and no documented setup`,
    `server (stdio): ${commandLine}`,
    `server (http):  ${httpUrl}`,
    "register where the client keeps its MCP servers:",
    configBlock,
    ...(server.remedy !== undefined ? [server.remedy] : []),
    "verify by hand: ask the client to call 'overview' — the answer names the workspace",
    "without MCP: 'curl http://127.0.0.1:4747/agent' prints the plain-HTTP protocol",
    "status: unsupported — the registration is manual and unverified",
  ];
  return {
    name,
    server,
    configBlock,
    httpUrl,
    outcome: {
      result: "unsupported",
      note: `'${name}' is not a known client — manual registration shown; nothing proves the client picked it up`,
      userActions: [
        `register ${commandLine} in the client's own MCP settings`,
        "ask the client to call 'overview' — the answer names the workspace",
      ],
    },
    lines,
  };
}
