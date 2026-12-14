# Cursor — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today. Checked against
<https://cursor.com/docs/context/mcp> and <https://cursor.com/docs/skills> on
2026-12-13.

## The prompt

Paste this into the Cursor agent chat:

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
te setup --agent cursor            # preview — writes nothing
te setup --agent cursor --apply    # asks on a tty; add --yes in a script
te setup --agent cursor --check    # what is proven
te setup --agent cursor --uninstall
```

The default scope is the **workspace**: the `teamengage` entry merges into the
`mcpServers` object in `.cursor/mcp.json` at the project root, and the `te-*`
skills link into `.cursor/skills/`. The merge is surgical — comments and other
servers in the file survive, and the previous content is kept under
`~/.teamengage/setup-backups`. Project rules under `.cursor/rules/` are never
touched. For every project on this host instead, run with `--scope user`: the
entry lands in `~/.cursor/mcp.json` and the skills in `~/.cursor/skills/`.
Check which scope the preview names before you apply.

The stored entry is `{"command": "te", "args": ["mcp", "--profile",
"coder"]}` — the `coder` profile is the agent tool set (brief → log/ask →
submit). For a look-only connection, edit `args` to `["mcp", "--profile",
"core"]` after setup, or use the manual route below. If a Cursor build asks
for an explicit type, add `"type": "stdio"` to the entry — the docs' field
table lists it as required while the same page's examples omit it.

Setup also plans the **graphify** step — the code-graph tool te uses for
impact hints. graphify's cursor install is project-scoped only: it writes
`.cursor/rules/graphify.mdc` inside the project it runs in. When
`graphify` is not on PATH the apply installs it with `uv tool install
graphifyy` (or `pipx install graphifyy`; never sudo or a system pip — with
neither it prints the command for you and continues), then runs
`graphify install --platform cursor` inside the workspace — a user-scope
setup reports the project-only note instead. `--no-graphify` skips the
step, `--check` reports the version and skill state on its own line, and
`--uninstall` names `graphify uninstall --project` as your step instead
of running it — the command removes every platform at once. graphify
stays optional.

Steps only you can do, because the client owns them:

1. **Reload:** restart Cursor, or let it reload the file. Skills and servers
   are discovered when Cursor starts — a session that is already open sees
   neither until a fresh session.
2. **Tool approval:** Cursor asks for approval before each MCP tool call —
   press **Run tool** (or pick an allowlist). Setup never answers it for you.

`--check` reports each scope independently: the stored command line and
whether it resolves, plus how many skills are linked — the server is runnable
once the client reloads. Proof _inside_ the client stays the manual read-only
check below; a file on disk never means a working connection.

### What `te setup` proves — and what it does not

- **MCP connection:** the entry is present and its command resolves;
  inside-the-client proof is the `brief` call below.
- **Skills:** the `te-*` skills are linked into `.cursor/skills` or
  `~/.cursor/skills` — reported as a count, separately from the connection.
- **Automation:** no tested noninteractive Cursor run — support is unproven.
  `te run` and dispatch stay in `~/.teamengage/machine.yaml`, untouched by
  setup. Hosted Cloud Agents do not read `~/.cursor/mcp.json` — a cloud agent
  needs a Team server, not a file setup.

## Register the MCP server by hand (the manual route)

Cursor reads a top-level `mcpServers` object from two files. Prefer the
project file — it keeps the connection inside the project:

| Scope                      | File                                   |
| -------------------------- | -------------------------------------- |
| This workspace only        | `.cursor/mcp.json` at the project root |
| Every project on this host | `~/.cursor/mcp.json`                   |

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

The guided alternative: the **Customize** page lists MCP servers and plugins
with a one-click install, and a hand edit of `mcp.json` works the same. The
client owns this approval step — keep it manual when you want to choose the
destination yourself.

`te mcp --print-config coder` prints the same server entry. The `coder`
profile is the tool set a working agent needs (brief → log/ask → submit). For
a look-only connection use `"args": ["mcp", "--profile", "core"]` — it drops
`submit`.

If Cursor does not find `te` on its PATH, call the build directly:
`"command": "node"`, `"args": ["<clone>/dist/cli/main.js", "mcp",
"--profile", "coder"]`.

## Activation and reload

Restart Cursor, or let it pick up the changed file. A new project-scope entry
applies per project; the global file applies to every project you open.
Skills under `.cursor/skills/` or `~/.cursor/skills/` are discovered at the
same start — a running session needs a fresh one to see both.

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
- Cursor's agent on a remote host (SSH, containers): the agent runs on the
  remote. Install TeamEngage there and put the server in the remote's
  `.cursor/mcp.json` — your laptop's files are not forwarded. A remote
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
- **Cannot edit the settings:** paste the JSON block into `.cursor/mcp.json`
  or `~/.cursor/mcp.json` yourself. The restart check is the same.
- **A setup went wrong:** every apply keeps the previous content under
  `~/.teamengage/setup-backups` — restore the file from there, or run
  `te setup --agent cursor --uninstall` and start again.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Remove the integration

Run `te setup --agent cursor --uninstall`, or delete the `teamengage` entry
from `.cursor/mcp.json` / `~/.cursor/mcp.json` and the `te-*` links from
`.cursor/skills/` / `~/.cursor/skills/` by hand, then restart Cursor. Other
servers, project rules and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
