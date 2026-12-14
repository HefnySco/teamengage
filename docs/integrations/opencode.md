# OpenCode — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today. Checked against
<https://opencode.ai/docs/mcp-servers> and
<https://opencode.ai/docs/skills> on 2026-12-13. The steps below are for
OpenCode 2 — v1 put server names directly under `mcp`, so check your
version first.

## The prompt

Paste this into an `opencode` session:

> Install TeamEngage for me on this machine, following the solo fast path in
> https://github.com/HefnySco/teamengage/blob/master/AGENTS.md. Then connect
> this client to the local TeamEngage MCP server and check the connection
> read-only — do not claim a task, approve anything, or start a live agent
> run. Show me each settings change before you make it, and tell me which
> steps only I can do.

The agent installs the tool (clone + `npm run deploy`), creates or joins the
workspace for your task folder, registers the MCP server below, and runs
the read-only check. It needs no TeamEngage skill and no existing MCP
connection to start — the install guide it fetches is the only input.

## Automatic setup — `te setup`

Once the tool is installed, the adapter registers the server for you:

```bash
te setup --agent opencode            # preview — writes nothing
te setup --agent opencode --apply    # asks on a tty; add --yes in a script
te setup --agent opencode --check    # what is proven
te setup --agent opencode --uninstall
```

The default scope is the **workspace**: setup runs the client's own
`opencode mcp add teamengage -- te mcp --profile coder`, which writes a
`{ "type": "local", "command": ["te", "mcp", "--profile", "coder"] }`
object under `mcp.servers` in the project `opencode.json` — OpenCode's own
entry shape, written by its own command, so other servers and settings
survive. For every project on this host instead, run with `--scope user`:
the same command gets `--global` and writes `~/.config/opencode/
opencode.json`. The `te-*` skills link into `.opencode/skills` (project)
or `~/.config/opencode/skills` (global). Check which scope the preview
names before you apply.

If `opencode` is not on PATH, the preview shows the paste-ready entry to
add by hand instead — setup never pastes the generic `mcpServers` shape
into a file that wants `mcp.servers`.

Setup also plans the **graphify** step — the code-graph tool te uses for
impact hints. When `graphify` is not on PATH the apply installs it with
`uv tool install graphifyy` (or `pipx install graphifyy`; never sudo or a
system pip — with neither it prints the command for you and continues),
then runs `graphify install --platform opencode` — workspace scope adds
`--project`. `--no-graphify` skips the step, `--check` reports the
version and skill state on its own line, and `--uninstall` names
`graphify uninstall` as your step instead of running it — the command
removes every platform at once. graphify stays optional.

Steps only you can do, because the client owns them:

1. **New session or project open:** servers connect when a session
   starts — `/mcps` or `opencode mcp list` shows the connection state.
2. **Removal:** there is no `opencode mcp remove` — deleting the
   `teamengage` entry under `mcp.servers` in the config file is the
   documented removal.
3. **Code Mode (optional):** by default the server's tools are grouped
   under `tools.teamengage.*` — set `"codemode": false` on the entry to
   expose `brief`, `log` and the rest as direct tool calls.

`--check` reports each scope independently: the stored `command` array and
whether its executable resolves, a `disabled` flag (a disabled entry is
configured but not connected), a v1-layout entry left directly under
`mcp`, and how many skills are linked. Proof _inside_ the client stays the
manual read-only check below; a file on disk never means a working
connection.

### What `te setup` proves — and what it does not

- **MCP connection:** the `mcp.servers.teamengage` entry is present, in
  OpenCode's own shape, not disabled and its command resolves;
  inside-the-client proof is the `brief` call below.
- **Skills:** the `te-*` skills are linked into `.opencode/skills` or
  `~/.config/opencode/skills` — reported as a count, separately from the
  connection.
- **Automation:** `opencode run` can run noninteractively, but no tested
  TeamEngage run proves it — support is unproven. `te run` and dispatch
  stay in `~/.teamengage/machine.yaml`, untouched by setup.

## Register the MCP server by hand (the manual route)

The client's own command writes the same entry:

```bash
opencode mcp add teamengage -- te mcp --profile coder           # this project (default)
opencode mcp add teamengage --global -- te mcp --profile coder  # every project on this host
opencode mcp list                                              # shows the connection state
```

Or edit the config directly — `opencode.json` or `opencode.jsonc` at the
project root, or `~/.config/opencode/opencode.json` for every project:

```jsonc
{
  "mcp": {
    "servers": {
      "teamengage": {
        "type": "local",
        "command": ["te", "mcp", "--profile", "coder"],
      },
    },
  },
}
```

`te mcp --print-config coder` prints the same server entry in JSON. The
`coder` profile is the tool set a working agent needs (brief → log/ask →
submit). For a look-only connection use `"core"` — it drops `submit`.

If the client does not find `te` on its PATH, call the build directly:
`"command": ["node", "<clone>/dist/cli/main.js", "mcp", "--profile",
"coder"]`.

## Activation and reload

Open the project in a new session — servers connect at start. `/mcps` in
the TUI views, connects, disconnects or authenticates servers;
`opencode mcp list` does the same from a terminal. Skills under
`.opencode/skills/` (project) and `~/.config/opencode/skills` (global) are
discovered automatically — `.agents/skills` and `.claude/skills` are read
too, as compatibility sources.

## The read-only check

In a new session, ask:

> Call the teamengage `brief` tool on task `<ID>` of my workspace.

`brief` is a read. Its first lines name the task, its status and its
source file, for example `TK-0001 ready "<title>"`, `pack:`, `source:`.
Only `start` (or `claim`) claims a task — nothing here does.
`opencode mcp list` shows the server's connection state on the same host.
Check on the machine: `te status` shows the workspace with no in-progress
item, and `te ui` opens the board. You can stop here — the workspace and
the task are identified and no agent run has started.

## Where the commands run

Every command runs on the machine where `opencode` runs — the same host
that must run `te` and the daemon.

- A local project: your desktop. `te` and the daemon live there.
- `opencode` on a remote host over SSH: the client runs on the remote.
  Install TeamEngage there and put the server in the remote's config —
  your laptop's files are not forwarded. A remote install is not an
  install on your desktop; repeat `te setup` on each host that needs one.
- The daemon listens on `127.0.0.1` of its own host only — a remote setup
  needs no port forward and no remote URL.

## When the agent cannot do a step (recovery)

- **Cannot open a URL:** save `AGENTS.md` yourself —
  `curl -LO https://github.com/HefnySco/teamengage/raw/master/AGENTS.md`
  or a browser download — into the project folder and tell the agent to
  read the local file. A clone you make yourself works the same way.
- **Cannot run a command:** run the command it prints in your own
  terminal on the same host and paste the output back. The whole install
  is a few shell commands — none of them needs the agent.
- **Cannot edit the config:** paste the JSON block into `opencode.json`
  yourself, or run the `opencode mcp add` line above. The new-session
  check is the same.
- **A setup went wrong:** delete the `teamengage` entry under
  `mcp.servers` and the `te-*` links under `.opencode/skills` —
  `te setup --agent opencode --uninstall` removes the links and names the
  entry for you.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no
  registration — `curl -s http://127.0.0.1:4747/agent` prints the
  protocol. MCP registration is convenience, not a requirement.

## Remove the integration

Run `te setup --agent opencode --uninstall` — it unlinks the `te-*`
skills and names the config entry to delete (OpenCode has no `mcp
remove`). Or delete the `teamengage` object under `mcp.servers` in
`opencode.json` / `~/.config/opencode/opencode.json` and the `te-*` links
from `.opencode/skills` / `~/.config/opencode/skills` by hand, then start
a new session. Other servers and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete
the clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
