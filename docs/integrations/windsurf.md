# Windsurf — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today. Checked against
<https://docs.devin.ai/windsurf/plugins/cascade/mcp> on 2026-12-13. Windsurf
shares Devin's config since the Devin Desktop merge — the same files serve
both clients, and a dated task read through Windsurf itself is still
unproven (the matrix says so).

## The prompt

Paste this into a Cascade conversation:

> Install TeamEngage for me on this machine, following the solo fast path in
> https://github.com/HefnySco/teamengage/blob/master/AGENTS.md. Then connect
> this editor to the local TeamEngage MCP server and check the connection
> read-only — do not claim a task, approve anything, or start a live agent
> run. Show me each settings change before you make it, and tell me which
> steps only I can do.

The agent installs the tool (clone + `npm run deploy`), creates or joins the
workspace for your task folder, registers the MCP server below, and runs the
read-only check. It needs no TeamEngage skill and no existing MCP connection
to start — the install guide it fetches is the only input.

## Automatic setup — `te setup`

Once the tool is installed, the adapter registers the server for you:

```bash
te setup --agent windsurf            # preview — writes nothing
te setup --agent windsurf --apply    # asks on a tty; add --yes in a script
te setup --agent windsurf --check    # what is proven
te setup --agent windsurf --uninstall
```

The default scope is the **workspace**: the `teamengage` entry merges into
the `mcpServers` object in `.devin/mcp_config.json` at the project root —
the file Devin Local (the default agent since the merge) reads — and the
`te-*` skills link into both `.devin/skills/` and `.windsurf/skills/`, so
either generation of the editor finds them. For every project on this host
instead, run with `--scope user`: the entry lands in
`~/.config/devin/mcp_config.json` — the file legacy Cascade reads — and the
skills in `~/.config/devin/skills/` and `~/.codeium/windsurf/skills/`. The
merge is surgical — comments and other servers survive, and the previous
content is kept under `~/.teamengage/setup-backups`. Check which scope the
preview names before you apply.

Both config files are **shared with the Devin CLI** — one `teamengage`
entry serves every client that reads them. Setup never grants the
`.devin/config.local.json` permission scope for Windsurf: that file is
Devin's own approval layer for spawned agents. A pre-merge install that
still carries `~/.codeium/windsurf/mcp_config.json` gets a named manual
note instead of a second write — old Cascade releases read it instead of
the Devin file.

The stored entry is `{"command": "te", "args": ["mcp", "--profile",
"coder"]}` — the `coder` profile is the agent tool set (brief → log/ask →
submit). For a look-only connection, edit `args` to `["mcp", "--profile",
"core"]` after setup, or use the manual route below.

Setup also plans the **graphify** step — the code-graph tool te uses for
impact hints — but graphify has no windsurf platform, so the step reports
`unsupported` and writes nothing for it. `--no-graphify` silences the
line; `--check` reports the same unsupported state on its own line.

Steps only you can do, because the client owns them:

1. **Reload:** press the refresh button in the Cascade MCP panel — or open
   a new session. Skills are discovered at the same start.
2. **Tool approval:** MCP tool prompts are the client's own approval step.
   Setup never answers them for you.

`--check` reports each scope independently: the stored command line and
whether it resolves, plus how many skills are linked across both
generations' dirs — the server is runnable once the client reloads. Proof
_inside_ the client stays the manual read-only check below; a file on disk
never means a working connection.

### What `te setup` proves — and what it does not

- **MCP connection:** the entry is present and its stored command resolves;
  inside-the-client proof is the `brief` call below (the Cascade MCP panel
  shows the connection state).
- **Skills:** the `te-*` skills are linked into `.devin/skills` +
  `.windsurf/skills` (workspace) or `~/.config/devin/skills` +
  `~/.codeium/windsurf/skills` (user) — reported as a combined count.
- **Automation:** unproven — no tested noninteractive Devin Desktop run.
  `te run` and dispatch stay in `~/.teamengage/machine.yaml`, untouched by
  setup.

## Register the MCP server by hand (the manual route)

Windsurf reads a `mcpServers` map from the Devin config files. Prefer the
project file — it keeps the connection inside the project:

| Scope                                  | File                                          |
| -------------------------------------- | --------------------------------------------- |
| This workspace only (Devin Local)      | `.devin/mcp_config.json`                      |
| Every project on this host (Cascade)   | `~/.config/devin/mcp_config.json`             |
| Pre-merge Cascade installs             | `~/.codeium/windsurf/mcp_config.json`         |

```json
{
  "mcpServers": {
    "teamengage": {
      "command": "te",
      "args": ["mcp", "--profile", "coder"]
    }
  }
}
```

The guided alternative — and the client-owned step — is the Devin
registration command for Devin Local:

```bash
devin mcp add -s project teamengage -- te mcp --profile coder
devin mcp add -s user    teamengage -- te mcp --profile coder
```

`te mcp --print-config coder` prints the same server entry. The `coder`
profile is the tool set a working agent needs (brief → log/ask → submit).
For a look-only connection use `"args": ["mcp", "--profile", "core"]` — it
drops `submit`.

If Windsurf does not find `te` on its PATH, call the build directly:
`"command": "node"`, `"args": ["<clone>/dist/cli/main.js", "mcp",
"--profile", "coder"]`.

## Activation and reload

Press the refresh button in the Cascade MCP panel, or open a new session. A
new project-scope entry applies per project; the user file applies to every
project you open. Skills are discovered at the same start.

## The read-only check

Ask the agent:

> Call the teamengage `brief` tool on task `<ID>` of my workspace.

`brief` is a read. Its first lines name the task, its status and its source
file, for example `TK-0001 ready "<title>"`, `pack:`, `source:`. Only
`start` (or `claim`) claims a task — nothing here does. Check on the
machine: `te status` shows the workspace with no in-progress item, and
`te ui` opens the board. You can stop here — the workspace and the task are
identified and no agent run has started.

## Where the commands run

Every command runs on the machine where the editor's agent runs — the same
host that must run `te` and the daemon.

- A local project: your desktop. `te` and the daemon live there.
- The agent on a remote host (SSH, containers): the agent runs on the
  remote. Install TeamEngage there and put the server in the remote's
  `.devin/mcp_config.json` — your laptop's files are not forwarded. A remote
  install is not an install on your desktop; repeat `te setup` on each host
  that needs one.
- The daemon listens on `127.0.0.1` of its own host only — a remote setup
  needs no port forward and no remote URL.

## When the agent cannot do a step (recovery)

- **Cannot open a URL:** save `AGENTS.md` yourself —
  `curl -LO https://github.com/HefnySco/teamengage/raw/master/AGENTS.md` or a
  browser download — into the project folder and tell the agent to read the
  local file. A clone you make yourself works the same way.
- **Cannot run a command:** run the command it prints in your own terminal
  on the same host and paste the output back. The whole install is a few
  shell commands — none of them needs the agent.
- **Cannot edit the settings:** paste the JSON block into
  `.devin/mcp_config.json` or `~/.config/devin/mcp_config.json` yourself.
  The refresh check is the same.
- **A setup went wrong:** every apply keeps the previous content under
  `~/.teamengage/setup-backups` — restore the file from there, or run
  `te setup --agent windsurf --uninstall` and start again.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Remove the integration

Run `te setup --agent windsurf --uninstall`, or delete the `teamengage`
entry from `.devin/mcp_config.json` / `~/.config/devin/mcp_config.json` and
the `te-*` links from `.devin/skills/`, `.windsurf/skills/`,
`~/.config/devin/skills/` and `~/.codeium/windsurf/skills/` by hand, then
refresh the Cascade MCP panel. Other servers and settings stay — and the
same entry may also serve the Devin CLI, so only remove it when no client
uses it.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
