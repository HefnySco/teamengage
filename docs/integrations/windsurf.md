# Windsurf — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today — no automatic setup command is
needed. Checked against <https://docs.devin.ai/windsurf/plugins/cascade/mcp>
on 2026-12-13.

Since the Devin Desktop merge, Windsurf's default agent (Devin Local,
formerly Cascade) reads the Devin config family. The legacy editor
discovery file `~/.codeium/windsurf/mcp_config.json` still feeds the
`chat.mcp.discovery.enabled` 'windsurf' source on older builds — setup
detects and names it but never writes it; current releases manage servers
in the Cortex-managed files below.

## The prompt

Paste this into the Windsurf agent:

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

After the install step of the prompt, one command connects this editor.
Run it inside the project folder (the workspace root):

```bash
te setup --agent windsurf            # preview — writes nothing
te setup --agent windsurf --apply    # asks, then merges the entry and links the skills
te setup --agent windsurf --check    # what is configured vs. what is proven inside the editor
te setup --agent windsurf --uninstall
```

The default scope is the workspace: the entry lands in
`.devin/mcp_config.json` — the file Devin Local reads — and the `te-*`
skills link into `.windsurf/skills/`. Add `--scope user` only when you want
every project on this host connected: the entry then lands in
`$XDG_CONFIG_HOME/devin/mcp_config.json` (default
`~/.config/devin/mcp_config.json`) — **the same file the Devin CLI reads** —
and the skills link into `~/.codeium/windsurf/skills/`. Setup names that
sharing in the preview and never touches the global file on its own.

The written entry is `"command": "te", "args": ["mcp", "--profile",
"coder"]` — the `coder` profile. Check the preview line `server: stdio
"te mcp --profile coder"` and the scope line before you confirm. For a
look-only profile, edit the entry afterwards or use `devin mcp add` with
the profile you want.

Windsurf keeps its own approval step — the refresh button in the Cascade
MCP panel — so the plan runs no command on your behalf. No Claude hook and
no Devin write scope is installed here: an agent that also drives `devin -p`
in the workspace gets its scope from `te devin-scope --install` under the
Devin setup.

## Register the MCP server (manual route)

The manual route stays — use it when `te setup` cannot run, or when the
client must approve its own change. Prefer the project file — it keeps the
connection inside the project:

| Scope | File |
|---|---|
| This workspace only | `<workspace-root>/.devin/mcp_config.json` |
| Every project on this host (shared with the Devin CLI) | `$XDG_CONFIG_HOME/devin/mcp_config.json` (default `~/.config/devin/mcp_config.json`) |
| Older builds, discovery only | `~/.codeium/windsurf/mcp_config.json` |

On a host with the Devin CLI, its own registration command writes the same
entry for Devin Local:

```bash
devin mcp add -s project teamengage -- te mcp --profile coder
devin mcp add -s user teamengage -- te mcp --profile coder
```

Or add one entry to the file by hand:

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

`te mcp --print-config coder` prints the same block. The `coder` profile is
the tool set a working agent needs (brief → log/ask → submit). For a
look-only connection use `"args": ["mcp", "--profile", "core"]` — it adds the
`overview`, `query` and `search` reads and drops `submit`.

If the editor does not find `te` on its PATH (a GUI app can miss a
login-shell PATH), call the build directly:

```json
{
    "command": "node",
    "args": ["<clone>/dist/cli/main.js", "mcp", "--profile", "coder"]
}
```

## Restart and check

Activation needs a refresh: click the refresh button in the **Cascade MCP
panel** — or restart the editor. A panel that is already open does not pick
up the new server until it refreshes.

`te setup --agent windsurf --check` reports three things separately: the
config entry and a resolvable server command (the server is *runnable*),
the `te-*` skill links, and proof *inside* the editor — which stays manual.
A written file is never claimed as a working connection.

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
- Windsurf over SSH to a remote workspace, or a project inside a container:
  the agent runs on the remote host or inside the container. Install
  TeamEngage and write `.devin/mcp_config.json` there — the file on your
  laptop does not reach it. Repeat the steps on each host that needs one.
- The daemon listens on `127.0.0.1` of its own host only — a remote setup
  needs no port forward and no remote URL.

## When the agent cannot do a step

- **Cannot open a URL:** save `AGENTS.md` yourself —
  `curl -LO https://github.com/HefnySco/teamengage/raw/master/AGENTS.md` or a
  browser download — into the project folder and tell the agent to read the
  local file. A clone you make yourself works the same way.
- **Cannot run a command:** run the command it prints in your own terminal
  on the same host and paste the output back. The whole install is a few
  shell commands — none of them needs the agent.
- **Cannot edit the settings:** paste the JSON block into
  `.devin/mcp_config.json` yourself. The refresh check is the same.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Skills and automation

These are reported separately from the MCP connection — each is its own
claim:

- **Skills.** `te setup --apply` links the repo's `te-*` skills into
  `.windsurf/skills/` (workspace) or `~/.codeium/windsurf/skills/` (user) —
  the locations `te skills --install` manages. The links appear in the
  preview before anything is written, and `--check` counts them.
- **Automation.** Unproven for this client — no tested noninteractive
  Windsurf run exists. `te run` and dispatch stay in
  `~/.teamengage/machine.yaml` for the human to configure, and a `devin -p`
  coder on the same machine is a Devin setup, not this one.

## Remove the integration

`te setup --agent windsurf --uninstall` removes the `teamengage` entry and
the `te-*` skill links in the selected scope — and only what setup
installed. By hand: delete the `teamengage` entry from the
`.devin/mcp_config*.json` file it landed in — or on the host `devin mcp
remove teamengage` (the Cortex user file too) — and refresh the Cascade MCP
panel. Other servers and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
