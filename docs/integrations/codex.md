# Codex — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today. Checked against
<https://developers.openai.com/codex/mcp> and
<https://developers.openai.com/codex/skills> on 2026-12-13.

## The prompt

Paste this into a `codex` session:

> Install TeamEngage for me on this machine, following the solo fast path in
> https://github.com/HefnySco/teamengage/blob/master/AGENTS.md. Then connect
> this client to the local TeamEngage MCP server and check the connection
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
te setup --agent codex            # preview — writes nothing
te setup --agent codex --apply    # asks on a tty; add --yes in a script
te setup --agent codex --check    # what is proven
te setup --agent codex --uninstall
```

The default scope is the **user**: a `[mcp_servers.teamengage]` table merges
into `~/.codex/config.toml`, and the `te-*` skills link into
`~/.agents/skills`. The file is Codex's own configuration — model, approval
and other keys survive; the merge touches only the `teamengage` table, and
the previous content is kept under `~/.teamengage/setup-backups`. For one
project instead, run with `--scope workspace`: the entry lands in
`.codex/config.toml` at the project root and the skills in
`.agents/skills`. Check which scope the preview names before you apply.

The stored entry is `command = "te"`, `args = ["mcp", "--profile", "coder"]`
— the `coder` profile is the agent tool set (brief → log/ask → submit). For
a look-only connection, edit `args` to `["mcp", "--profile", "core"]` after
setup, or use `codex mcp add` below.

Setup also plans the **graphify** step — the code-graph tool te uses for
impact hints. When `graphify` is not on PATH the apply installs it with
`uv tool install graphifyy` (or `pipx install graphifyy`; never sudo or a
system pip — with neither it prints the command for you and continues),
then runs `graphify install --platform codex` — workspace scope adds
`--project`. `--no-graphify` skips the step, `--check` reports the
version and skill state on its own line, and `--uninstall` names
`graphify uninstall` as your step instead of running it — the command
removes every platform at once. graphify stays optional.

Steps only you can do, because the client owns them:

1. **New session:** a running `codex` session picks up neither a new server
   nor new skills — start a new one. (Skill changes are detected
   automatically; restart if they do not appear.)
2. **Project trust:** a project `.codex/config.toml` applies to trusted
   projects only — Codex asks to trust a directory the first time it runs
   there.
3. **Tool approval:** the approval mode is your own setting —
   `default_tools_approval_mode` on the entry is never set by setup, and
   `enabled = false` keeps the entry but stops the server.

One `config.toml` is shared by the Codex CLI, the IDE extension and the
ChatGPT desktop app — the single entry serves all three.

`--check` reports each scope independently: the stored `command` line and
whether it resolves, the `enabled` flag (a disabled entry is configured but
not connected), and how many skills are linked. Proof _inside_ the client
stays the manual read-only check below; a file on disk never means a
working connection.

### What `te setup` proves — and what it does not

- **MCP connection:** the `[mcp_servers.teamengage]` table is present,
  enabled and its command resolves; inside-the-client proof is the `brief`
  call below.
- **Skills:** the `te-*` skills are linked into `.agents/skills` —
  reported as a count, separately from the connection. `.agents/skills` is
  the shared agent-skills dir — other clients read the same links.
- **Automation:** `codex exec` can run noninteractively, but no tested
  TeamEngage run proves it — support is unproven. `te run` and dispatch
  stay in `~/.teamengage/machine.yaml`, untouched by setup.

## Register the MCP server by hand (the manual route)

The client's own command writes the same `config.toml` entry (user scope):

```bash
codex mcp add teamengage -- te mcp --profile coder
codex mcp list                                  # shows configured servers
codex mcp get teamengage --json                 # the raw entry
codex mcp remove teamengage                     # takes it back out
```

Or edit `config.toml` directly — a `[mcp_servers.teamengage]` table in
`~/.codex/config.toml` (user) or `.codex/config.toml` (project, trusted
projects only):

```toml
[mcp_servers.teamengage]
command = "te"
args = ["mcp", "--profile", "coder"]
```

`te mcp --print-config coder` prints the same server entry in JSON. The
`coder` profile is the tool set a working agent needs (brief → log/ask →
submit). For a look-only connection use `"core"` — it drops `submit`.

If the client does not find `te` on its PATH, call the build directly:
`command = "node"`, `args = ["<clone>/dist/cli/main.js", "mcp",
"--profile", "coder"]`.

## Activation and reload

Start a new `codex` session. MCP servers connect when the session starts —
`/mcp` in the TUI shows the active servers. Workspace skills under
`.agents/skills/` and user skills under `~/.agents/skills/` are scanned
from the working directory up to the repository root; Codex detects skill
changes automatically and follows symlinked skill folders. A project config
applies only after you trust the directory.

## The read-only check

In a new session, ask:

> Call the teamengage `brief` tool on task `<ID>` of my workspace.

`brief` is a read. Its first lines name the task, its status and its source
file, for example `TK-0001 ready "<title>"`, `pack:`, `source:`. Only
`start` (or `claim`) claims a task — nothing here does. `codex mcp list`
shows the server's entry on the same host. Check on the machine:
`te status` shows the workspace with no in-progress item, and `te ui` opens
the board. You can stop here — the workspace and the task are identified
and no agent run has started.

## Where the commands run

Every command runs on the machine where `codex` runs — the same host that
must run `te` and the daemon.

- A local project: your desktop. `te` and the daemon live there.
- `codex` on a remote host over SSH: the client runs on the remote.
  Install TeamEngage there and put the server in the remote's
  `config.toml` — your laptop's files are not forwarded. A remote install
  is not an install on your desktop; repeat `te setup` on each host that
  needs one.
- The daemon listens on `127.0.0.1` of its own host only — a remote setup
  needs no port forward and no remote URL.

## When the agent cannot do a step (recovery)

- **Cannot open a URL:** save `AGENTS.md` yourself —
  `curl -LO https://github.com/HefnySco/teamengage/raw/master/AGENTS.md` or
  a browser download — into the project folder and tell the agent to read
  the local file. A clone you make yourself works the same way.
- **Cannot run a command:** run the command it prints in your own terminal
  on the same host and paste the output back. The whole install is a few
  shell commands — none of them needs the agent.
- **Cannot edit the config:** paste the TOML table into `config.toml`
  yourself, or run the `codex mcp add` line above. The new-session check is
  the same.
- **A setup went wrong:** every apply keeps the previous content under
  `~/.teamengage/setup-backups` — restore the file from there, or run
  `te setup --agent codex --uninstall` and start again.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no
  registration — `curl -s http://127.0.0.1:4747/agent` prints the
  protocol. MCP registration is convenience, not a requirement.

## Remove the integration

Run `te setup --agent codex --uninstall`, or `codex mcp remove teamengage`,
or delete the `[mcp_servers.teamengage]` table from `config.toml` and the
`te-*` links from `.agents/skills` / `~/.agents/skills` by hand, then start
a new session. Other servers and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete
the clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
