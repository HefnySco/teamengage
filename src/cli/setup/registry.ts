/**
 * src/cli/setup/registry.ts — the client registry for `te setup` (TE-0735).
 *
 * One entry per row of the CLIENT_SUPPORT matrix: the record itself, the
 * documented detection markers (commands, config locations, extension
 * dirs — never a scan of private project contents), the aliases the CLI
 * accepts, and later the real adapter (the per-client tasks attach it).
 * Detection in detect.ts works from `probes` alone, so an entry answers
 * "is it here and what would setup touch" before its adapter exists.
 *
 * Two kinds of markers are kept apart:
 *   role "client" — proves the client itself (its command, its config,
 *     its extension dir)
 *   role "host"   — for extension clients only: proves the editor the
 *     extension lives in (the `code` command, VS Code's own dirs)
 * A marker can also be `sharedWith` another product (the Antigravity CLI
 * shares ~/.gemini/config with the IDE; Devin Desktop shares
 * ~/.config/devin with the Devin CLI) — shared hits alone never prove an
 * install, and hits across more than one `install` group mean the markers
 * could be two installs.
 */

import { antigravityAdapter } from "./clients/antigravity.js";
import { claudeCodeAdapter } from "./clients/claude-code.js";
import { codexAdapter } from "./clients/codex.js";
import { cursorAdapter } from "./clients/cursor.js";
import { devinAdapter } from "./clients/devin.js";
import { geminiCliAdapter } from "./clients/gemini-cli.js";
import { opencodeAdapter } from "./clients/opencode.js";
import { vscodeCopilotAdapter } from "./clients/vscode-copilot.js";
import { windsurfAdapter } from "./clients/windsurf.js";
import {
  CLIENT_SUPPORT,
  type ClientAdapter,
  type ClientId,
  type ClientRecord,
  type ClientScope,
} from "./types.js";

/** who a marker proves — the client itself, or the editor an extension client lives in */
export type MarkerRole = "client" | "host";

/** a shell command that signals an install when found on PATH */
export interface CommandProbe {
  name: string;
  role: MarkerRole;
  /** shown in the preview, e.g. "VS Code command" */
  label: string;
  /** install-root group — hits across >1 group may mean more than one install */
  install?: string;
  /** another product that uses the same marker — a shared hit never proves this client alone */
  sharedWith?: string;
}

/** a documented file or dir under home (or under the workspace root) — an exact path, never a scan */
export interface PathProbe {
  path: string;
  kind: "config" | "dir";
  role: MarkerRole;
  label: string;
  install?: string;
  sharedWith?: string;
}

/** a per-extension dir listing, e.g. ~/.vscode/extensions — the only dir detection lists */
export interface ExtensionProbe {
  root: string;
  /** extension ids as published, e.g. "github.copilot" — matches "<id>" and "<id>-<version>" */
  prefixes: string[];
  role: MarkerRole;
  label: string;
  install?: string;
  sharedWith?: string;
}

export interface ClientProbes {
  commands: CommandProbe[];
  /** paths under env.home — relative, exact */
  homePaths: PathProbe[];
  /** paths under env.workspaceRoot — relative, exact; project contents are never walked */
  workspacePaths: PathProbe[];
  extensions: ExtensionProbe[];
  /** where a setup for each scope lands — paths relative to home / the workspace root */
  targets: Record<ClientScope, string[]>;
  /** the servers-map pointer when the client departs from the format default (OpenCode: mcp.servers) */
  serversPointer?: string[];
  /** shown when hits span >1 install group */
  ambiguityNote?: string;
  /** shown when every client hit is shared with another product */
  sharedNote?: string;
}

export interface ClientRegistryEntry {
  record: ClientRecord;
  /** accepted names besides the id — case- and separator-insensitive */
  aliases: readonly string[];
  probes: ClientProbes;
  /** a real adapter lands in the per-client tasks; detection works from probes alone */
  adapter?: ClientAdapter;
}

function record(id: ClientId): ClientRecord {
  const found = CLIENT_SUPPORT.find((r) => r.id === id);
  if (!found) throw new Error(`registry: no CLIENT_SUPPORT row for '${id}'`);
  return found;
}

/** the VS Code editor markers every extension client shares */
const VSCODE_HOST_COMMANDS: CommandProbe[] = [
  { name: "code", role: "host", label: "VS Code command" },
];
const VSCODE_HOST_PATHS: PathProbe[] = [
  { path: ".vscode", kind: "dir", role: "host", label: "VS Code data dir" },
  { path: ".config/Code", kind: "dir", role: "host", label: "VS Code config dir" },
];
const VSCODE_EXTENSIONS = ".vscode/extensions";

/**
 * The registry — one entry per known client. `install` groups and
 * `sharedWith` mark the vendors' shared files so detection separates the
 * editor, its agent extension, and a possibly different product using the
 * same paths. `targets` names the paths a setup for each scope touches;
 * an empty list means the client owns that scope's registration.
 */
export const CLIENT_REGISTRY: readonly ClientRegistryEntry[] = [
  {
    record: record("antigravity"),
    aliases: ["antigravity", "agy", "antigravity-ide", "antigravity ide", "google antigravity"],
    probes: {
      commands: [
        { name: "antigravity", role: "client", label: "Antigravity IDE command", install: "ide" },
        {
          name: "agy",
          role: "client",
          label: "Antigravity CLI command",
          install: "cli",
          sharedWith: "the Antigravity CLI",
        },
      ],
      homePaths: [
        {
          path: ".gemini/antigravity-ide",
          kind: "dir",
          role: "client",
          label: "IDE agent data dir",
          install: "ide",
        },
        {
          path: ".config/Antigravity IDE",
          kind: "dir",
          role: "client",
          label: "IDE app data dir",
          install: "ide",
        },
        {
          path: ".config/Antigravity",
          kind: "dir",
          role: "client",
          label: "legacy IDE app data dir (pre-2.0)",
          install: "ide",
        },
        {
          path: ".gemini/antigravity",
          kind: "dir",
          role: "client",
          label: "Antigravity App data dir",
          install: "desktop-app",
          sharedWith: "the Antigravity App",
        },
        {
          path: ".gemini/antigravity-cli",
          kind: "dir",
          role: "client",
          label: "Antigravity CLI data dir",
          install: "cli",
          sharedWith: "the Antigravity CLI",
        },
        {
          path: ".gemini/config/mcp_config.json",
          kind: "config",
          role: "client",
          label: "shared Antigravity/Gemini MCP config",
          install: "cli",
          sharedWith: "the Antigravity CLI and Gemini CLI",
        },
      ],
      workspacePaths: [
        {
          path: ".agents/mcp_config.json",
          kind: "config",
          role: "client",
          label: "workspace MCP config",
        },
        {
          path: ".agents",
          kind: "dir",
          role: "client",
          label: "workspace Antigravity customizations dir",
          sharedWith: "the Antigravity App and CLI",
        },
      ],
      extensions: [],
      targets: {
        user: [".gemini/config/mcp_config.json"],
        workspace: [".agents/mcp_config.json"],
      },
      ambiguityNote:
        "markers under more than one Antigravity root — could be the IDE, the App and the CLI",
      sharedNote:
        "only shared Antigravity CLI / App / Gemini markers found — the IDE install itself is unproven",
    },
    adapter: antigravityAdapter(),
  },
  {
    record: record("vscode-copilot"),
    aliases: [
      "vscode-copilot",
      "vscode",
      "vs-code",
      "vs code",
      "copilot",
      "github-copilot",
      "code",
    ],
    probes: {
      commands: [...VSCODE_HOST_COMMANDS],
      homePaths: [
        {
          path: ".copilot/mcp-config.json",
          kind: "config",
          role: "client",
          label: "Copilot user MCP config",
        },
        ...VSCODE_HOST_PATHS,
      ],
      workspacePaths: [
        { path: ".mcp.json", kind: "config", role: "client", label: "workspace MCP config" },
        {
          path: ".vscode/mcp.json",
          kind: "config",
          role: "client",
          label: "legacy Local-harness MCP config (deprecated)",
        },
      ],
      extensions: [
        {
          root: VSCODE_EXTENSIONS,
          prefixes: ["github.copilot"],
          role: "client",
          label: "GitHub Copilot extension",
        },
      ],
      targets: {
        user: [".copilot/mcp-config.json"],
        workspace: [".mcp.json"],
      },
    },
    // lazy: the adapter reads its entry back through registryEntry — an
    // eager field would run while the adapter module is still initializing
    get adapter() {
      return vscodeCopilotAdapter();
    },
  },
  {
    record: record("claude-code"),
    aliases: ["claude-code", "claude", "claude code", "claudecode"],
    probes: {
      commands: [{ name: "claude", role: "client", label: "Claude Code command" }],
      homePaths: [
        { path: ".claude.json", kind: "config", role: "client", label: "Claude Code user config" },
        { path: ".claude", kind: "dir", role: "client", label: "Claude Code dir" },
      ],
      workspacePaths: [
        { path: ".mcp.json", kind: "config", role: "client", label: "workspace MCP config" },
        { path: ".claude", kind: "dir", role: "client", label: "project Claude dir" },
      ],
      extensions: [],
      targets: {
        user: [".claude.json"],
        workspace: [".mcp.json"],
      },
    },
    // lazy: the adapter reads its entry back through registryEntry — an
    // eager field would run while the adapter module is still initializing
    get adapter() {
      return claudeCodeAdapter();
    },
  },
  {
    record: record("devin"),
    aliases: ["devin", "devin-cli", "devin cli"],
    probes: {
      commands: [{ name: "devin", role: "client", label: "Devin CLI command" }],
      homePaths: [
        {
          path: ".config/devin/mcp_config.json",
          kind: "config",
          role: "client",
          label: "Devin user MCP config",
        },
        { path: ".config/devin", kind: "dir", role: "client", label: "Devin config dir" },
      ],
      workspacePaths: [
        {
          path: ".devin/mcp_config.json",
          kind: "config",
          role: "client",
          label: "workspace MCP config",
        },
        {
          path: ".devin/mcp_config.local.json",
          kind: "config",
          role: "client",
          label: "local workspace MCP config",
        },
        { path: ".devin", kind: "dir", role: "client", label: "project Devin dir" },
      ],
      extensions: [],
      targets: {
        user: [".config/devin/mcp_config.json"],
        workspace: [".devin/mcp_config.json"],
      },
    },
    // lazy: the adapter reads its entry back through registryEntry — an
    // eager field would run while the adapter module is still initializing
    get adapter() {
      return devinAdapter();
    },
  },
  {
    record: record("windsurf"),
    aliases: ["windsurf", "cascade", "devin-desktop", "devin desktop"],
    probes: {
      commands: [
        { name: "windsurf", role: "client", label: "Windsurf command", install: "devin-desktop" },
      ],
      homePaths: [
        {
          path: ".config/devin/mcp_config.json",
          kind: "config",
          role: "client",
          label: "Devin Desktop MCP config",
          install: "devin-desktop",
          sharedWith: "the Devin CLI",
        },
        {
          path: ".codeium/windsurf/mcp_config.json",
          kind: "config",
          role: "client",
          label: "legacy Cascade MCP config",
          install: "legacy-cascade",
        },
        {
          path: ".codeium/windsurf",
          kind: "dir",
          role: "client",
          label: "legacy Cascade dir",
          install: "legacy-cascade",
        },
      ],
      workspacePaths: [
        {
          path: ".devin/mcp_config.json",
          kind: "config",
          role: "client",
          label: "workspace MCP config (Devin Local)",
        },
        { path: ".windsurf", kind: "dir", role: "client", label: "project Windsurf dir" },
      ],
      extensions: [],
      targets: {
        user: [".config/devin/mcp_config.json"],
        workspace: [".devin/mcp_config.json"],
      },
      ambiguityNote:
        "markers under both Devin Desktop and legacy Cascade roots — could be two installs",
      sharedNote:
        "the Devin Desktop config is shared with the Devin CLI — Windsurf itself is unproven",
    },
    // lazy: the adapter reads its entry back through registryEntry — an
    // eager field would run while the adapter module is still initializing
    get adapter() {
      return windsurfAdapter();
    },
  },
  {
    record: record("cursor"),
    aliases: ["cursor", "cursor-editor", "cursor editor"],
    probes: {
      commands: [{ name: "cursor", role: "client", label: "Cursor command" }],
      homePaths: [
        {
          path: ".cursor/mcp.json",
          kind: "config",
          role: "client",
          label: "Cursor user MCP config",
        },
        { path: ".cursor", kind: "dir", role: "client", label: "Cursor dir" },
      ],
      workspacePaths: [
        { path: ".cursor/mcp.json", kind: "config", role: "client", label: "workspace MCP config" },
      ],
      extensions: [],
      targets: {
        user: [".cursor/mcp.json"],
        workspace: [".cursor/mcp.json"],
      },
    },
    // lazy: the adapter reads its entry back through registryEntry — an
    // eager field would run while the adapter module is still initializing
    get adapter() {
      return cursorAdapter();
    },
  },
  {
    record: record("gemini-cli"),
    aliases: ["gemini-cli", "gemini", "gemini cli", "google gemini"],
    probes: {
      commands: [{ name: "gemini", role: "client", label: "Gemini CLI command" }],
      homePaths: [
        // .gemini itself is shared with Antigravity — only settings.json is the CLI's own file
        {
          path: ".gemini/settings.json",
          kind: "config",
          role: "client",
          label: "Gemini CLI settings",
        },
      ],
      workspacePaths: [
        {
          path: ".gemini/settings.json",
          kind: "config",
          role: "client",
          label: "workspace Gemini settings",
        },
      ],
      extensions: [],
      targets: {
        user: [".gemini/settings.json"],
        workspace: [".gemini/settings.json"],
      },
    },
    // lazy: the adapter reads its entry back through registryEntry — an
    // eager field would run while the adapter module is still initializing
    get adapter() {
      return geminiCliAdapter();
    },
  },
  {
    record: record("codex"),
    aliases: ["codex", "openai-codex", "openai codex"],
    probes: {
      commands: [{ name: "codex", role: "client", label: "Codex command" }],
      homePaths: [
        { path: ".codex/config.toml", kind: "config", role: "client", label: "Codex config" },
        { path: ".codex", kind: "dir", role: "client", label: "Codex dir" },
      ],
      workspacePaths: [
        {
          path: ".codex/config.toml",
          kind: "config",
          role: "client",
          label: "workspace Codex config",
        },
      ],
      extensions: [],
      targets: {
        user: [".codex/config.toml"],
        workspace: [".codex/config.toml"],
      },
    },
    // lazy: the adapter reads its entry back through registryEntry — an
    // eager field would run while the adapter module is still initializing
    get adapter() {
      return codexAdapter();
    },
  },
  {
    record: record("opencode"),
    aliases: ["opencode", "open-code", "open code"],
    probes: {
      commands: [{ name: "opencode", role: "client", label: "OpenCode command" }],
      homePaths: [
        {
          path: ".config/opencode/opencode.json",
          kind: "config",
          role: "client",
          label: "OpenCode config",
        },
        {
          path: ".config/opencode/opencode.jsonc",
          kind: "config",
          role: "client",
          label: "OpenCode config",
        },
        { path: ".config/opencode", kind: "dir", role: "client", label: "OpenCode config dir" },
      ],
      workspacePaths: [
        {
          path: "opencode.json",
          kind: "config",
          role: "client",
          label: "workspace OpenCode config",
        },
        {
          path: "opencode.jsonc",
          kind: "config",
          role: "client",
          label: "workspace OpenCode config",
        },
      ],
      extensions: [],
      targets: {
        user: [".config/opencode/opencode.json"],
        workspace: ["opencode.json"],
      },
      // OpenCode 2 nests servers under mcp.servers, not the mcpServers default
      serversPointer: ["mcp", "servers"],
    },
    // lazy: the adapter reads its entry back through registryEntry — an
    // eager field would run while the adapter module is still initializing
    get adapter() {
      return opencodeAdapter();
    },
  },
  {
    record: record("cline"),
    aliases: ["cline", "claude-dev", "claude dev"],
    probes: {
      commands: [...VSCODE_HOST_COMMANDS],
      homePaths: [
        { path: ".cline/data/settings", kind: "dir", role: "client", label: "Cline CLI data dir" },
        {
          path: ".cline/data/settings/cline_mcp_settings.json",
          kind: "config",
          role: "client",
          label: "Cline MCP settings",
        },
        ...VSCODE_HOST_PATHS,
      ],
      workspacePaths: [],
      extensions: [
        {
          root: VSCODE_EXTENSIONS,
          prefixes: ["saoudrizwan.claude-dev"],
          role: "client",
          label: "Cline extension",
        },
      ],
      targets: {
        user: [
          ".config/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
        ],
        workspace: [],
      },
    },
  },
  {
    record: record("roo-code"),
    aliases: ["roo-code", "roo", "roo code", "roocode"],
    probes: {
      commands: [...VSCODE_HOST_COMMANDS],
      homePaths: [...VSCODE_HOST_PATHS],
      workspacePaths: [
        {
          path: ".roo/mcp.json",
          kind: "config",
          role: "client",
          label: "workspace Roo Code MCP config",
        },
        { path: ".roo", kind: "dir", role: "client", label: "project Roo dir" },
      ],
      extensions: [
        {
          root: VSCODE_EXTENSIONS,
          prefixes: ["rooveterinaryinc.roo-cline"],
          role: "client",
          label: "Roo Code extension",
        },
      ],
      targets: {
        user: [
          ".config/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json",
        ],
        workspace: [".roo/mcp.json"],
      },
    },
  },
];

/** lowercases and drops separators — "VS Code", "vs-code" and "vscode" are the same name */
export function normalizeClientName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** every normalized name an entry answers to — its id plus aliases */
function entryNames(entry: ClientRegistryEntry): string[] {
  return [entry.record.id, ...entry.aliases].map(normalizeClientName);
}

export function registryEntry(id: ClientId): ClientRegistryEntry | undefined {
  return CLIENT_REGISTRY.find((e) => e.record.id === id);
}

/**
 * The adapter for one client (TE-0737): an override — a test's mock, or
 * an adapter for a client the registry does not know — wins over the
 * entry's own `adapter` field, which the per-client tasks (TE-0738+)
 * attach.
 */
export function adapterFor(
  client: ClientId,
  entry?: ClientRegistryEntry,
  overrides?: ReadonlyMap<ClientId, ClientAdapter>,
): ClientAdapter | undefined {
  const direct = overrides?.get(client);
  if (direct !== undefined) return direct;
  const wanted = normalizeClientName(client);
  for (const [id, adapter] of overrides ?? new Map<ClientId, ClientAdapter>()) {
    if (id !== client && normalizeClientName(id) === wanted) return adapter;
  }
  return entry?.adapter;
}

/** the outcome of naming a client — never a thrown error */
export type ClientResolution =
  | { kind: "ok"; entry: ClientRegistryEntry }
  | { kind: "ambiguous"; name: string; matches: ClientRegistryEntry[] }
  | { kind: "unknown"; name: string; suggestions: ClientRegistryEntry[] };

/**
 * Resolve a user-typed name to one client. Case and separators are
 * normalized away, so mixed-case names and aliases are accepted. An exact
 * id/alias match wins over a fuzzy one; more than one match is reported
 * as ambiguous with its candidates — the caller asks the user to pick.
 * Resolution never depends on detection, so a client that was not found
 * can still be selected by name.
 */
export function resolveClient(name: string): ClientResolution {
  const q = normalizeClientName(name);
  if (!q) return { kind: "unknown", name, suggestions: [] };

  const exact = new Set<ClientRegistryEntry>();
  for (const entry of CLIENT_REGISTRY) {
    if (entryNames(entry).includes(q)) exact.add(entry);
  }
  if (exact.size === 1) return { kind: "ok", entry: [...exact][0] };
  if (exact.size > 1) return { kind: "ambiguous", name, matches: [...exact] };

  const fuzzy = new Set<ClientRegistryEntry>();
  for (const entry of CLIENT_REGISTRY) {
    if (entryNames(entry).some((n) => n.includes(q) || q.includes(n))) fuzzy.add(entry);
  }
  if (fuzzy.size === 1) return { kind: "ok", entry: [...fuzzy][0] };
  if (fuzzy.size > 1) return { kind: "ambiguous", name, matches: [...fuzzy] };
  return { kind: "unknown", name, suggestions: [] };
}
