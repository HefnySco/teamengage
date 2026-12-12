# VS Code with GitHub Copilot — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today — no automatic setup command is
needed. Checked against
<https://code.visualstudio.com/docs/agents/reference/mcp-configuration> on
2026-12-13.

## The prompt

Paste this into the Copilot chat (agent mode):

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

## Register the MCP server

The Copilot agent host reads a top-level `mcpServers` object from two native
files. Prefer the workspace file — it keeps the connection inside the
project:

| Scope | File |
|---|---|
| This workspace only | `.mcp.json` at the workspace root |
| Every workspace on this host | `~/.copilot/mcp-config.json` (`$COPILOT_HOME/mcp-config.json` when set) |

```json
{
  "mcpServers": {
    "teamengage": {
      "type": "stdio",
      "command": "te",
      "args": ["mcp", "--profile", "coder"]
    }
  }
}
```

Guided path instead of a file edit: in a chat, run **Chat: Open
Customizations** → **MCP Servers** → **Add Server**, give the command `te`
with arguments `mcp --profile coder`, and pick **Global > Copilot Global**
or the workspace-root `.mcp.json` destination (the workspace destination is
offered when the `chat.mcp.workspaceRootConfig.enabled` setting is on; an
existing `.mcp.json` is read either way).

`te mcp --print-config coder` prints the same server entry — add
`"type": "stdio"` for this format. The `coder` profile is the tool set a
working agent needs (brief → log/ask → submit). For a look-only connection
use `"args": ["mcp", "--profile", "core"]` — it adds the `overview`, `query`
and `search` reads and drops `submit`.

If VS Code does not find `te` on its PATH, call the build directly:
`"command": "node"`, `"args": ["<clone>/dist/cli/main.js", "mcp",
"--profile", "coder"]`.

An older install may carry `.vscode/mcp.json` or a profile `mcp.json` with a
top-level `servers` object — the retired editor-managed format (it goes away
in February 2027). An existing file keeps working for now, but put the new
entry in the Copilot files above.

## Restart and trust

Reload the window, or start the server from **MCP Servers** → **Start**. VS
Code asks to trust a server that came from a workspace file — approve it for
the workspace. A server defined in your user configuration runs locally;
on a remote it is not forwarded — see below.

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
- VS Code on a remote host, WSL or a dev container: the agent runs on the
  remote. Install TeamEngage there and put the server in the remote's
  `.mcp.json` or its `~/.copilot/mcp-config.json` — your laptop's user file
  is not forwarded to the remote host. A remote install is not an install on
  your desktop; repeat the steps on each host that needs one.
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
- **Cannot edit the settings:** paste the JSON block into `mcp-config.json`
  or `.mcp.json` yourself. The restart check is the same.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Remove the integration

Delete the `teamengage` entry from `mcp-config.json` / `.mcp.json` (or
**MCP Servers** → **Remove**) and reload the window. For a legacy
`.vscode/mcp.json`, delete the `teamengage` key under `servers`. Other
servers and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
