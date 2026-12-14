# Agent client support matrix

Which agent clients can reach a TeamEngage daemon, how each one is
configured, and how much of that claim is actually proven. The machine
copy of this matrix is `CLIENT_SUPPORT` in
[src/cli/setup/types.ts](../../src/cli/setup/types.ts) — keep the two in
sync. Evidence dates are capture dates; vendor URLs are the official
sources at capture time.

## Vocabulary

An **editor** installs on the host (Antigravity, VS Code, Cursor,
Windsurf). An **extension** lives inside an editor (Copilot in VS Code,
Cline, Roo Code). A **CLI** runs in a terminal (Claude Code, Devin,
Gemini CLI, Codex, OpenCode). Host installation is tracked separately
from support: an installed client still starts at **unknown** until
evidence proves each level. Unknown is reported honestly — it is not a
pass.

The support levels are cumulative, and each names what its evidence
must show:

| Level        | Requires                                                     |
| ------------ | ------------------------------------------------------------ |
| `connected`  | a known task was read through the real client                |
| `integrated` | verified instructions or skills exist for the client         |
| `automated`  | a separate tested noninteractive run, plus review and resume |

Per client the matrix records: **kind**, **scopes** (user / workspace),
**transports** (stdio / http / sse — sse is legacy, never configured),
**config format** (the file the registration lands in, or `none` when
the client owns a non-file registration), **config command** (the
client's own registration command, preferred over editing the file),
**reload/trust** (what the client needs before a new server applies),
**vendor support** (dated official source — the precondition, not a
TeamEngage level), and **evidence** per claimed level.

## The matrix

| Client                 | Kind               | Scopes                                                                                    | Transports       | Config                                 | Reload / trust                                         | Level         | Evidence                                                    |
| ---------------------- | ------------------ | ----------------------------------------------------------------------------------------- | ---------------- | -------------------------------------- | ------------------------------------------------------ | ------------- | ----------------------------------------------------------- |
| Antigravity IDE        | editor             | workspace `.agents/mcp_config.json`, user `~/.gemini/config/mcp_config.json`              | stdio, http      | json (`agy mcp add`, MCP Store)        | MCP Store refresh or a new agent session               | unknown       | vendor docs 2026-12-13, IDE ≥ 2.6.0                         |
| VS Code + Copilot      | extension (vscode) | workspace `.mcp.json`, user `~/.copilot/mcp-config.json`                                  | stdio, http      | json (`code --add-mcp`)                | server trust prompt; workspace trust gates `.mcp.json` | unknown       | vendor docs 2026-12-13                                      |
| Claude Code            | cli                | workspace `.mcp.json`, user `~/.claude.json`                                              | stdio, http      | json (`claude mcp add`)                | new session or `/mcp` reconnect                        | **automated** | connected + integrated + automated, 2026-12-13              |
| Devin                  | cli                | workspace `.devin/mcp_config*.json`, user `~/.config/devin/mcp_config.json`               | stdio, http, sse | json (`devin mcp add`)                 | new session                                            | **automated** | connected + integrated + automated, 2026-12-13, Local ≥ 3.6 |
| Windsurf               | editor             | workspace `.devin/mcp_config*.json` (Devin Local), user `~/.config/devin/mcp_config.json` | stdio, http, sse | json (`devin mcp add` for Devin Local) | the refresh button in the Cascade MCP panel            | unknown       | vendor docs 2026-12-13                                      |
| Cursor                 | editor             | workspace `.cursor/mcp.json`, user `~/.cursor/mcp.json`                                   | stdio, http, sse | json                                   | restart Cursor, or let it reload                       | unknown       | vendor docs 2026-12-13                                      |
| Gemini CLI             | cli                | workspace `.gemini/settings.json`, user `~/.gemini/settings.json`                         | stdio, http, sse | json (`gemini mcp add`)                | new session                                            | unknown       | vendor docs 2026-12-13                                      |
| Codex                  | cli                | user `~/.codex/config.toml`, workspace `.codex/config.toml` (trusted projects)            | stdio, http      | toml (`codex mcp add` preferred)       | new session                                            | unknown       | vendor docs 2026-12-13                                      |
| OpenCode               | cli                | workspace `opencode.json(c)`, user config                                                 | stdio, http      | jsonc (`opencode mcp add`)             | connects on start; `/mcps` for OAuth                   | unknown       | vendor docs 2026-12-13, OpenCode 2                          |
| Cline _(candidate)_    | extension (vscode) | user `cline_mcp_settings.json` in extension storage                                       | stdio, http      | json (`cline mcp` wizard)              | toggle in the MCP Servers panel                        | unknown       | vendor docs 2026-12-13                                      |
| Roo Code _(candidate)_ | extension (vscode) | user `mcp_settings.json`, workspace `.roo/mcp.json`                                       | stdio, http      | json                                   | reload the window                                      | unknown       | vendor docs 2026-12-13                                      |

Candidates appear only while the vendor documents MCP support — both do
today. They graduate to named clients when an adapter lands.

### Notes per client

- **Antigravity IDE** is distinct from the Antigravity CLI (`agy`) and
  Gemini CLI — all three read files under `~/.gemini/`, so detection
  must not confuse them. The IDE manages servers through the built-in
  MCP Store (`…` → MCP Servers → Manage → View raw config); the CLI
  shares `~/.gemini/config/mcp_config.json` and workspace
  `.agents/mcp_config.json`.
- **VS Code + Copilot**: the Copilot harness reads
  `~/.copilot/mcp-config.json` and workspace-root `.mcp.json`. The older
  `.vscode/mcp.json` belongs to the deprecated Local harness (removal
  announced for February 2027) — new integrations use the native
  destinations.
- **Claude Code** and **Devin** are the only clients with proven
  TeamEngage levels today: sessions claim, read and submit tasks on the
  production workspaces; `te skills --install` links the `te-*` skills
  and `te hooks`/`te devin-scope` install the guards; `te run` and
  dispatch drive `claude -p` / `devin -p` noninteractively.
- **Windsurf** shares Devin's config since the Devin Desktop merge:
  Devin Local (the default agent) reads `.devin/mcp_config*.json`;
  legacy Cascade reads `~/.config/devin/mcp_config.json` (older
  releases: `~/.codeium/windsurf/mcp_config.json`). The TeamEngage
  plumbing (skills, global rules) exists; a dated task read through the
  client is still unproven.
- **Codex** config is TOML — never paste a `mcpServers` JSON block into
  `config.toml`; use `codex mcp add` or a `[mcp_servers.<name>]` table.
- **OpenCode** v2 puts servers under `mcp.servers` in `opencode.json(c)`;
  v1 put them directly under `mcp` — check the version before writing.
- **Cline** and **Roo Code** both use a `mcpServers` map, but the file
  locations and approval fields differ (`autoApprove` vs `alwaysAllow`)
  and are not interchangeable.

## The isolated setup test

Every client adapter passes the same reproducible test — in
`types.test.ts` against a fixture home, and in
[test/agent-setup.test.ts](../../test/agent-setup.test.ts) end to end:
the real adapters' apply/repeat/remove over seeded configs, plus the
stdio handshake and a sample `brief` read over the same
`te mcp --profile coder` entry a client launches. The steps
(`ISOLATED_SETUP_TEST_STEPS`):

1. Detect in an empty home → host `absent`, no hits.
2. Seed the client's own markers → detect `installed` with only its
   hits.
3. Plan for the seeded home → changes and user actions listed; nothing
   is written.
4. Apply the plan → `configured`, or `user_action_required` with the
   pending steps.
5. Repeat setup → an identical plan and the same result.
6. An unknown client → `unsupported` with a manual path.

Every step lands on a typed result: `detected`, `configured`,
`user_action_required`, `verified` or `unsupported`. No user data enters
the fixtures — homes are fresh tmp dirs and every marker is synthetic.

The dated real-client runs — and the per-client reads that stay
unverified — are recorded in [verification.md](verification.md). A green
isolated test never counts as a client result.

## `te setup` — the common flow

One command connects a client. Preview first; a preview never writes.
An apply writes only after a tty `y` or an explicit `--yes` — a
noninteractive run without `--yes` is refused and writes nothing.

```bash
te setup [--detect]            # who is here — installed, partial, absent
te setup --agent <name>        # preview one client — writes nothing
te setup --agent <name> --apply --yes     # merge the 'teamengage' entry
te setup --agent <name> --check           # runnable server vs proof inside the client
te setup --agent <name> --uninstall --yes # undo only what setup installed
```

- `--scope user|workspace` picks the registration scope (default: the
  client's preferred scope). `--profile <p>` picks the MCP profile the
  entry gets — `coder` by default; `human` and `full` are refused
  because setup never installs human powers, dispatch levers or model
  calls.
- Clients with an adapter (the per-client tasks) go through their own
  plan — skills, hooks and trust steps included. Clients without one
  take the generic path below.
- `--check` keeps two claims apart: the config entry plus a resolvable
  server command means *runnable*; only the client's own `verify()` (or
  a manual `overview` call) proves the connection *inside* the client.
- A `--check` or apply that leaves steps for you reports
  `user_action_required` with each pending step named.
- Every setup also plans the **graphify** step: the code-graph tool te
  uses for impact hints. When `graphify` is not on PATH the apply runs
  `uv tool install graphifyy` (or `pipx install graphifyy`; never sudo
  or a system pip — with neither it prints the command for you and
  continues), then `graphify install --platform <p>` for the client —
  workspace scope adds `--project`. `--no-graphify` skips the step,
  `--check` reports the version and skill state on its own line, and
  `--uninstall` names `graphify uninstall` as your step instead of
  running it (it removes every platform at once). Clients with no
  graphify platform report `unsupported`; graphify itself stays optional.

## The generic path

A client in the matrix with no adapter yet still gets a working setup:
the 'teamengage' stdio entry (`te mcp --profile coder`) merged into its
documented config file by the preserving editors — comments, other
servers and user instructions survive, and the client's own
registration command is shown as the alternative where one exists.

A client with no adapter and no registry entry is never silent: `te
setup --agent <name>` prints the command and arguments, the paste-ready
`mcpServers` block (the same format `te mcp --print-config` emits), the
streamable-HTTP endpoint `http://127.0.0.1:4747/mcp?profile=coder`,
manual verification instructions, and an honest `unsupported` status.
When `te` is not on PATH the entry falls back to `node
<repo>/dist/cli/main.js mcp …` and the report names the remedy.

Any client that can run `curl` can also skip MCP entirely and talk to
`http://127.0.0.1:4747/agent` directly — see
[AGENTS-SETUP.md](../AGENTS-SETUP.md).
