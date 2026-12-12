/**
 * src/cli/setup/types.ts — the `te setup` client contract (TE-0733).
 *
 * One vocabulary for every agent client `te setup` can touch: what the
 * client is (editor, extension or CLI), how it is configured (scope,
 * transport, file format, reload or trust step) and how much of the
 * support claim is actually proven. `CLIENT_SUPPORT` below is the machine
 * copy of the support matrix; docs/integrations/README.md renders the
 * same rows for humans — keep the two in sync.
 *
 * Host installation is tracked separately from the support levels: an
 * installed client still starts at "unknown" until evidence proves each
 * level, and "unknown" is reported honestly — it is not a pass. The
 * levels are cumulative and each names what its evidence must show:
 *
 *   connected  — a known task was read through the real client
 *   integrated — verified instructions or skills exist for the client
 *   automated  — a separate tested noninteractive run plus review and resume
 *
 * Every adapter must pass the one reproducible test in
 * ISOLATED_SETUP_TEST_STEPS — against a fixture home in types.test.ts
 * here, and against real clients in the TE-0743 run. Fixtures never carry
 * user data: homes are fresh tmp dirs and every marker is synthetic.
 */

/** the clients the phase names — the generic path serves any other id */
export const KNOWN_CLIENT_IDS = [
  "antigravity",
  "vscode-copilot",
  "claude-code",
  "devin",
  "windsurf",
  "cursor",
  "gemini-cli",
  "codex",
  "opencode",
  "cline",
  "roo-code",
] as const;
export type KnownClientId = (typeof KNOWN_CLIENT_IDS)[number];
/** a known id or the generic path's free-form name */
export type ClientId = KnownClientId | (string & {});

/** the form the client takes — an editor install, an in-editor extension, or a terminal CLI */
export type ClientKind = "editor" | "extension" | "cli";

/** where a client can be configured — user-global, or one workspace */
export type ClientScope = "user" | "workspace";

/**
 * How the client talks to the server. "http" is the streamable-HTTP MCP
 * transport; "sse" is the legacy transport some clients still fall back
 * to — adapters record it but never configure it.
 */
export type Transport = "stdio" | "http" | "sse";

/**
 * The format of the file the registration lands in. "none" means the
 * client owns a non-file registration (a UI store or a managed service)
 * — never paste a generic JSON object at it.
 */
export type ConfigFormat = "json" | "jsonc" | "toml" | "yaml" | "none";

/** the proven levels in claim order — connected < integrated < automated */
export const PROVEN_LEVELS = ["connected", "integrated", "automated"] as const;
export type ProvenLevel = (typeof PROVEN_LEVELS)[number];
export const SUPPORT_LEVELS = ["unknown", ...PROVEN_LEVELS] as const;
export type SupportLevel = (typeof SUPPORT_LEVELS)[number];

/** rank for comparisons — unknown < connected < integrated < automated */
export function levelRank(level: SupportLevel): number {
  return SUPPORT_LEVELS.indexOf(level);
}

export function levelAtLeast(have: SupportLevel, need: SupportLevel): boolean {
  return levelRank(have) >= levelRank(need);
}

/** one dated, sourced proof — a vendor doc URL, a repo doc plus command, or a verified run */
export interface Evidence {
  /** ISO date the evidence was captured (YYYY-MM-DD) */
  date: string;
  /** the client version it applies to, when the source pins one */
  version?: string;
  /** where it comes from — an official URL, a repo doc, a test run */
  source: string;
  /** one line: what the source proves */
  note: string;
}

/**
 * One row of the support matrix — the vendor facts and the proven
 * TeamEngage level for a client. Every field is recorded; a client with
 * no proven level stays "unknown" and the matrix says so.
 */
export interface ClientRecord {
  readonly id: ClientId;
  /** display name, e.g. "VS Code + Copilot" */
  readonly display: string;
  /** editor | extension | cli */
  readonly kind: ClientKind;
  /** for extensions: the editor they run in (e.g. "vscode") */
  readonly host?: string;
  /** the scopes the client can be configured at, preferred first */
  readonly scopes: readonly ClientScope[];
  /** the transports the client supports, preferred first */
  readonly transports: readonly Transport[];
  /** the format of the file the registration lands in */
  readonly configFormat: ConfigFormat;
  /** the client's own registration command, when it has one — prefer it over editing the file */
  readonly configCommand?: string;
  /** the reload or trust step before a new server applies; "none" when the client picks it up live */
  readonly reload: string;
  /** the vendor's own MCP support claim — dated official source; the precondition, not a TeamEngage level */
  readonly vendorSupport: Evidence;
  /** the highest TeamEngage level proven — "unknown" when nothing holds */
  readonly level: SupportLevel;
  /** one entry per claimed level, keyed by level */
  readonly evidence: Partial<Record<ProvenLevel, Evidence>>;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function checkEvidence(label: string, e: Evidence | undefined): string[] {
  if (e === undefined) return [`${label}: missing`];
  const out: string[] = [];
  if (!ISO_DATE.test(e.date)) out.push(`${label}: date '${e.date}' is not YYYY-MM-DD`);
  if (!e.source) out.push(`${label}: source missing`);
  if (!e.note) out.push(`${label}: note missing`);
  return out;
}

/**
 * What a matrix row must hold — every field recorded, and one dated
 * evidence entry for each proven level at or below the claim. Returns
 * the list of problems; an empty list means the row is complete.
 */
export function checkClientRecord(record: ClientRecord): string[] {
  const problems: string[] = [];
  if (!record.id) problems.push("id missing");
  if (!record.display) problems.push("display missing");
  if (record.kind === "extension" && !record.host) problems.push("extension without a host editor");
  if (!record.scopes.length) problems.push("no scopes");
  if (!record.transports.length) problems.push("no transports");
  if (!record.reload) problems.push("reload/trust step missing");
  problems.push(...checkEvidence("vendorSupport", record.vendorSupport));
  for (const level of PROVEN_LEVELS) {
    if (!levelAtLeast(record.level, level)) break;
    problems.push(...checkEvidence(level, record.evidence[level]));
  }
  return problems;
}

/**
 * The support matrix — one row per named client, current vendor sources
 * with capture date (2026-12-13). A vendor's MCP support is the
 * precondition only; the `level` column claims nothing until TeamEngage
 * evidence exists. Candidates (cline, roo-code) appear only because the
 * vendor documents MCP support today.
 */
export const CLIENT_SUPPORT: readonly ClientRecord[] = [
  {
    id: "antigravity",
    display: "Antigravity IDE",
    kind: "editor",
    scopes: ["workspace", "user"],
    transports: ["stdio", "http"],
    configFormat: "json",
    configCommand: "agy mcp add",
    reload: "MCP Store refresh, or a new agent session",
    vendorSupport: {
      date: "2026-12-13",
      version: "IDE ≥ 2.6.0",
      source: "https://antigravity.google/docs/mcp/",
      note: "mcp_config.json: workspace <root>/.agents/ + global ~/.gemini/config/; stdio command or serverUrl",
    },
    level: "unknown",
    evidence: {},
  },
  {
    id: "vscode-copilot",
    display: "VS Code + Copilot",
    kind: "extension",
    host: "vscode",
    scopes: ["workspace", "user"],
    transports: ["stdio", "http"],
    configFormat: "json",
    configCommand: "code --add-mcp",
    reload: "server trust prompt; workspace trust gates project .mcp.json",
    vendorSupport: {
      date: "2026-12-13",
      source: "https://code.visualstudio.com/docs/agents/reference/mcp-configuration",
      note: "native: ~/.copilot/mcp-config.json + workspace .mcp.json; legacy .vscode/mcp.json deprecated (Local harness)",
    },
    level: "unknown",
    evidence: {},
  },
  {
    id: "claude-code",
    display: "Claude Code",
    kind: "cli",
    scopes: ["workspace", "user"],
    transports: ["stdio", "http"],
    configFormat: "json",
    configCommand: "claude mcp add",
    reload: "new session, or /mcp reconnect",
    vendorSupport: {
      date: "2026-12-13",
      source: "https://code.claude.com/docs/en/mcp",
      note: "project .mcp.json, user ~/.claude.json; skills ~/.claude/skills + .claude/skills; hooks settings.json",
    },
    level: "automated",
    evidence: {
      connected: {
        date: "2026-12-13",
        source: "teamengage_os workspace sessions",
        note: "claude sessions claim, read and submit tasks over /agent and MCP daily",
      },
      integrated: {
        date: "2026-12-13",
        source: "AGENTS.md §6 + te skills --check / te hooks --install",
        note: "te-* skills linked (never copied) and guard hooks merged into ~/.claude/settings.json",
      },
      automated: {
        date: "2026-12-13",
        source: "team/README.md + machine.yaml run: block",
        note: "claude -p reviewer/advisor/pruner run noninteractively under te run and dispatch",
      },
    },
  },
  {
    id: "devin",
    display: "Devin",
    kind: "cli",
    scopes: ["workspace", "user"],
    transports: ["stdio", "http", "sse"],
    configFormat: "json",
    configCommand: "devin mcp add",
    reload: "new session",
    vendorSupport: {
      date: "2026-12-13",
      version: "≥ v3000.3 (Local 3.6)",
      source: "https://docs.devin.ai/cli/extensibility/mcp/configuration",
      note: "mcpServers in ~/.config/devin/mcp_config.json, .devin/mcp_config.json, .devin/mcp_config.local.json",
    },
    level: "automated",
    evidence: {
      connected: {
        date: "2026-12-13",
        source: "teamengage_os workspace sessions",
        note: "devin sessions claim, read and submit tasks over /agent daily",
      },
      integrated: {
        date: "2026-12-13",
        source: "te skills --install + te devin-scope --install",
        note: "te-* skills linked into ~/.config/devin/skills; .devin/config.local.json scope rules",
      },
      automated: {
        date: "2026-12-13",
        source: "machine.yaml run: coder block",
        note: "devin -p coders run noninteractively under te run and dispatch",
      },
    },
  },
  {
    id: "windsurf",
    display: "Windsurf",
    kind: "editor",
    scopes: ["workspace", "user"],
    transports: ["stdio", "http", "sse"],
    configFormat: "json",
    configCommand: "devin mcp add",
    reload: "the refresh button in the Cascade MCP panel",
    vendorSupport: {
      date: "2026-12-13",
      source: "https://docs.devin.ai/windsurf/plugins/cascade/mcp",
      note: "Devin Desktop: Devin Local reads .devin/mcp_config*.json; legacy Cascade reads ~/.config/devin/mcp_config.json (older: ~/.codeium/windsurf/)",
    },
    level: "unknown",
    evidence: {},
  },
  {
    id: "cursor",
    display: "Cursor",
    kind: "editor",
    scopes: ["workspace", "user"],
    transports: ["stdio", "http", "sse"],
    configFormat: "json",
    reload: "restart Cursor, or let it reload the file",
    vendorSupport: {
      date: "2026-12-13",
      source: "https://cursor.com/docs/mcp",
      note: "mcpServers in .cursor/mcp.json (project) + ~/.cursor/mcp.json (global); one-click installs from Customize",
    },
    level: "unknown",
    evidence: {},
  },
  {
    id: "gemini-cli",
    display: "Gemini CLI",
    kind: "cli",
    scopes: ["workspace", "user"],
    transports: ["stdio", "http", "sse"],
    configFormat: "json",
    configCommand: "gemini mcp add",
    reload: "new session",
    vendorSupport: {
      date: "2026-12-13",
      source: "https://google-gemini.github.io/gemini-cli/docs/tools/mcp-server.html",
      note: "mcpServers in ~/.gemini/settings.json + project .gemini/settings.json; --scope user|project",
    },
    level: "unknown",
    evidence: {},
  },
  {
    id: "codex",
    display: "Codex",
    kind: "cli",
    scopes: ["user", "workspace"],
    transports: ["stdio", "http"],
    configFormat: "toml",
    configCommand: "codex mcp add",
    reload: "new session",
    vendorSupport: {
      date: "2026-12-13",
      source: "https://developers.openai.com/codex/mcp",
      note: "[mcp_servers.<name>] in ~/.codex/config.toml; project .codex/config.toml for trusted projects only",
    },
    level: "unknown",
    evidence: {},
  },
  {
    id: "opencode",
    display: "OpenCode",
    kind: "cli",
    scopes: ["workspace", "user"],
    transports: ["stdio", "http"],
    configFormat: "jsonc",
    configCommand: "opencode mcp add",
    reload: "connects on start; /mcps for OAuth sign-in",
    vendorSupport: {
      date: "2026-12-13",
      version: "OpenCode 2",
      source: "https://opencode.ai/docs/mcp-servers",
      note: "mcp.servers in opencode.json(c); v1 put servers directly under mcp — check the version first",
    },
    level: "unknown",
    evidence: {},
  },
  {
    id: "cline",
    display: "Cline",
    kind: "extension",
    host: "vscode",
    scopes: ["user", "workspace"],
    transports: ["stdio", "http"],
    configFormat: "json",
    configCommand: "cline mcp",
    reload: "toggle in the MCP Servers panel",
    vendorSupport: {
      date: "2026-12-13",
      source: "https://docs.cline.bot/mcp/mcp-overview",
      note: "mcpServers + autoApprove in cline_mcp_settings.json (extension globalStorage; CLI: ~/.cline/data/settings/)",
    },
    level: "unknown",
    evidence: {},
  },
  {
    id: "roo-code",
    display: "Roo Code",
    kind: "extension",
    host: "vscode",
    scopes: ["user", "workspace"],
    transports: ["stdio", "http"],
    configFormat: "json",
    reload: "reload the window",
    vendorSupport: {
      date: "2026-12-13",
      source: "https://roocodeinc.github.io/Roo-Code/features/mcp/using-mcp-in-roo/",
      note: "mcpServers + alwaysAllow in mcp_settings.json (extension globalStorage) + project .roo/mcp.json",
    },
    level: "unknown",
    evidence: {},
  },
];

/** host install state — reported apart from the support level */
export type HostInstall = "installed" | "partial" | "absent";

/** one place a client was found on the host */
export interface ProbeHit {
  kind: "command" | "config" | "dir" | "extension";
  /** the command name or the path that matched */
  where: string;
  /** extra detail — a version, an extension id */
  detail?: string;
}

/** what detection found for one client */
export interface ClientDetection {
  client: ClientId;
  host: HostInstall;
  hits: ProbeHit[];
  /** set when the markers could be more than one install — the preview names it */
  ambiguous?: string;
}

/**
 * The world an adapter sees. Every path it resolves is under these
 * roots — never the process's real HOME, so fixtures and real runs share
 * one code path.
 */
export interface SetupEnv {
  /** the home dir detection and planning run under (a tmp dir in tests) */
  home: string;
  /** the workspace root, when a project-scope setup runs */
  workspaceRoot?: string;
  /** the `te` command the registration names ("te" on PATH, or an absolute path) */
  teCommand?: string;
}

/** the effective server entry a client is given */
export type ServerSpec =
  | { transport: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { transport: "http"; url: string };

/** the stdio entry every client can take — `te mcp` with an optional profile */
export function stdioServerSpec(teCommand = "te", profile?: string): ServerSpec {
  return {
    transport: "stdio",
    command: teCommand,
    args: profile === undefined ? ["mcp"] : ["mcp", "--profile", profile],
  };
}

/** the streamable-HTTP endpoint — for clients that prefer a URL */
export function httpServerSpec(port = 4747, profile?: string): ServerSpec {
  const query = profile === undefined ? "" : `?profile=${profile}`;
  return { transport: "http", url: `http://127.0.0.1:${port}/mcp${query}` };
}

/** one planned change — preview and apply share the list */
export interface SetupChange {
  kind: "config-edit" | "file-write" | "symlink" | "command" | "manual";
  /** the file, directory or command line the change applies to */
  target: string;
  /** one line for the preview */
  note: string;
}

/** what setup would do — pure data; planning writes nothing */
export interface SetupPlan {
  client: ClientId;
  scope: ClientScope;
  /** the effective server entry the client is given */
  server: ServerSpec;
  changes: SetupChange[];
  /** steps only the user can do — a trust prompt, a restart, an approval */
  userActions: string[];
}

/** the typed result of detection, setup or check — never a thrown error */
export const SETUP_RESULTS = [
  "detected",
  "configured",
  "user_action_required",
  "verified",
  "unsupported",
] as const;
export type SetupResult = (typeof SETUP_RESULTS)[number];

/** a result plus its human-readable line */
export interface SetupOutcome {
  result: SetupResult;
  /** one line for the report — what was done, or what blocks */
  note: string;
  /** pending user steps when the client owns one */
  userActions?: string[];
}

/**
 * The client adapter contract. Adapters are pure over SetupEnv: detect
 * and plan write nothing, and the shared machinery in setup/changes.ts
 * owns preview, consent, backup, apply and removal over the returned
 * plan. `verify` is the post-setup probe — file presence at minimum,
 * never inferred proof.
 */
export interface ClientAdapter {
  /** the matrix row this adapter claims */
  readonly record: ClientRecord;
  /** probe the env for this client — pure; writes nothing */
  detect(env: SetupEnv): ClientDetection;
  /** the change set setup would apply for a scope — pure preview */
  plan(env: SetupEnv, scope: ClientScope): SetupPlan;
  /** post-setup probe — what still blocks, or proof of the connection */
  verify?(env: SetupEnv): SetupOutcome;
}

/**
 * The one reproducible test every adapter passes — the same steps in
 * types.test.ts against a fixture home and in TE-0743 against real
 * clients. Every step lands on a typed SetupResult; no user data enters
 * the fixtures.
 */
export const ISOLATED_SETUP_TEST_STEPS = [
  "detect in an empty home → host 'absent', no hits",
  "seed the client's own markers → detect 'installed' with only its hits",
  "plan for the seeded home → changes and user actions listed, nothing written",
  "apply the plan → 'configured', or 'user_action_required' with the pending steps",
  "repeat setup → an identical plan and the same result",
  "an unknown client → 'unsupported' with a manual path",
] as const;
