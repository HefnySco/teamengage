# VS Code with GitHub Copilot — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today. Checked against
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

## Automatic setup — `te setup`

Once the tool is installed, the adapter registers the server for you:

```bash
te setup --agent vscode-copilot            # preview — writes nothing
te setup --agent vscode-copilot --apply    # asks on a tty; add --yes in a script
te setup --agent vscode-copilot --check    # what is proven
te setup --agent vscode-copilot --uninstall
```

The default scope is the **workspace**: the `teamengage` entry merges into a
top-level `mcpServers` object in `.mcp.json` at the workspace root. The merge
is surgical — comments and other servers in the file survive, and the
previous content is kept under `~/.teamengage/setup-backups`. For every
workspace on this host instead, run with `--scope user`: the entry lands in
`$COPILOT_HOME/mcp-config.json` (default `~/.copilot/mcp-config.json`).

The stored entry is `{"command": "te", "args": ["mcp", "--profile",
"coder"]}` — `type` is optional in the portable format (the Copilot parser
infers stdio from `command`). The adapter always registers the `coder`
profile — the agent tool set (brief → log/ask → submit). For a look-only
connection, edit `args` to `["mcp", "--profile", "core"]` after setup, or use
the manual route below. Check the file the plan names: `.mcp.json` means the
workspace, `mcp-config.json` means the user profile.

Setup also plans the **graphify** step — the code-graph tool te uses for
impact hints. When `graphify` is not on PATH the apply installs it with
`uv tool install graphifyy` (or `pipx install graphifyy`; never sudo or a
system pip — with neither it prints the command for you and continues),
then runs `graphify install --platform copilot` — workspace scope adds
`--project`. `--no-graphify` skips the step, `--check` reports the
version and skill state on its own line, and `--uninstall` names
`graphify uninstall` as your step instead of running it — the command
removes every platform at once. graphify stays optional.

Two steps only you can do, because the client owns them:

1. **Trust:** a server that came from a workspace file asks for approval
   under workspace trust — approve it for the workspace.
2. **Reload:** reload the window, or start the server from **MCP Servers** →
   **Start**. An agent session that is already open does not see a new
   server — the first use needs a fresh session.

`--check` reports the stored command line and whether it resolves — the
server is runnable once the client reloads. Proof *inside* the client stays
the manual read-only check below; a file on disk never means a working
connection.

A legacy `.vscode/mcp.json` or a profile `mcp.json` with a top-level
`servers` object is the editor-managed format of the deprecated Local
harness (removed February 2027). The adapter detects the file and names it
but never writes to it — new entries go to the portable files above.
`code --add-mcp` lands in the same editor-managed user profile — prefer the
guided route or the portable files.

### What `te setup` proves — and what it does not

- **MCP connection:** the entry is present and its command resolves;
  inside-the-client proof is the `brief` call below.
- **Skills:** Copilot reads `AGENTS.md` in the workspace directly. No
  `te-*` skill installs into Copilot — support is unproven.
- **Automation:** no tested noninteractive Copilot run — support is
  unproven. `te run` and dispatch stay in `~/.teamengage/machine.yaml`,
  untouched by setup.

## Register the MCP server by hand (the manual route)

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
existing `.mcp.json` is read either way). The client owns this approval
step — keep it manual when you want to choose the destination yourself.

`te mcp --print-config coder` prints the same server entry — add
`"type": "stdio"` for this format. The `coder` profile is the tool set a
working agent needs (brief → log/ask → submit). For a look-only connection
use `"args": ["mcp", "--profile", "core"]` — it adds the `overview`, `query`
and `search` reads and drops `submit`.

If VS Code does not find `te` on its PATH, call the build directly:
`"command": "node"`, `"args": ["<clone>/dist/cli/main.js", "mcp",
"--profile", "coder"]`.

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
  your desktop; repeat `te setup` on each host that needs one.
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
- **Cannot edit the settings:** paste the JSON block into `mcp-config.json`
  or `.mcp.json` yourself. The restart check is the same.
- **A setup went wrong:** every apply keeps the previous content under
  `~/.teamengage/setup-backups` — restore the file from there, or run
  `te setup --agent vscode-copilot --uninstall` and start again.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Verification status

- **Automated (2026-12-13):** [test/agent-setup.test.ts](../../test/agent-setup.test.ts)
  covers the entry merge, a repeat setup, removal, the stdio handshake
  and a sample brief — green.
- **Real client:** unverified — no dated task read inside the editor
  exists yet. The record and the human-test steps are in
  [verification.md](verification.md).

## Remove the integration

Run `te setup --agent vscode-copilot --uninstall`, or delete the
`teamengage` entry from `mcp-config.json` / `.mcp.json` by hand (or **MCP
Servers** → **Remove**) and reload the window. For a legacy
`.vscode/mcp.json`, delete the `teamengage` key under `servers`. Other
servers and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
