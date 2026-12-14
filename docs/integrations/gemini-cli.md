# Gemini CLI — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today. Checked against
<https://google-gemini.github.io/gemini-cli/docs/tools/mcp-server.html> and
<https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/skills.md> on
2026-12-13.

## The prompt

Paste this into a `gemini` session:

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
te setup --agent gemini-cli            # preview — writes nothing
te setup --agent gemini-cli --apply    # asks on a tty; add --yes in a script
te setup --agent gemini-cli --check    # what is proven
te setup --agent gemini-cli --uninstall
```

The default scope is the **workspace**: the `teamengage` entry merges into the
`mcpServers` object in `.gemini/settings.json` at the project root, and the
`te-*` skills link into `.gemini/skills/`. The file is Gemini CLI's own
settings — theme, model and other keys survive; the merge touches only the
`mcpServers.teamengage` entry, and the previous content is kept under
`~/.teamengage/setup-backups`. For every project on this host instead, run
with `--scope user`: the entry lands in `~/.gemini/settings.json` and the
skills in `~/.gemini/skills/`. That file lives under the shared `~/.gemini/`
tree — Antigravity products read the same root but a different file
(`~/.gemini/config/mcp_config.json`) — and other settings in it stay
untouched. Check which scope the preview names before you apply.

The stored entry is `{"command": "te", "args": ["mcp", "--profile",
"coder"]}` — the `coder` profile is the agent tool set (brief → log/ask →
submit). For a look-only connection, edit `args` to `["mcp", "--profile",
"core"]` after setup, or use `gemini mcp add` below.

Setup also plans the **graphify** step — the code-graph tool te uses for
impact hints. When `graphify` is not on PATH the apply installs it with
`uv tool install graphifyy` (or `pipx install graphifyy`; never sudo or a
system pip — with neither it prints the command for you and continues),
then runs `graphify install --platform gemini` — workspace scope adds
`--project`. `--no-graphify` skips the step, `--check` reports the
version and skill state on its own line, and `--uninstall` names
`graphify uninstall` as your step instead of running it — the command
removes every platform at once. graphify stays optional.

Steps only you can do, because the client owns them:

1. **New session:** a running `gemini` session picks up neither a new server
   nor new skills — start a new one. (`/skills reload` refreshes skills
   only.)
2. **Trust:** a new server is untrusted — Gemini CLI asks before each of its
   tool calls. `"trust": true` on the entry, or `--trust` on `gemini mcp
add`, skips the prompts — your own opt-in; setup never sets it.

`--check` reports each scope independently: the stored command line and
whether it resolves, the `mcp.allowed` / `mcp.excluded` gate (a settings
`mcp.allowed` list that omits `teamengage` blocks it — a present entry is not
a connection), and how many skills are linked. Proof _inside_ the client
stays the manual read-only check below; a file on disk never means a working
connection.

### What `te setup` proves — and what it does not

- **MCP connection:** the entry is present, its command resolves and the
  allowed/excluded gate is open; inside-the-client proof is the `brief` call
  below.
- **Skills:** the `te-*` skills are linked into `.gemini/skills` or
  `~/.gemini/skills` — reported as a count, separately from the connection.
- **Automation:** `gemini -p` can run noninteractively, but no tested
  TeamEngage run proves it — support is unproven. `te run` and dispatch stay
  in `~/.teamengage/machine.yaml`, untouched by setup.

## Register the MCP server by hand (the manual route)

The client's own command writes the same `settings.json` entry:

```bash
gemini mcp add teamengage --scope project te mcp --profile coder   # this project (default)
gemini mcp add teamengage --scope user    te mcp --profile coder   # every project on this host
gemini mcp list                                                      # shows it with a connection state
gemini mcp remove teamengage                                         # takes it back out
```

Or edit `settings.json` directly — a top-level `mcpServers` object in
`.gemini/settings.json` (project) or `~/.gemini/settings.json` (user):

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

`te mcp --print-config coder` prints the same server entry. The `coder`
profile is the tool set a working agent needs (brief → log/ask → submit). For
a look-only connection use `"args": ["mcp", "--profile", "core"]` — it drops
`submit`.

If the client does not find `te` on its PATH, call the build directly:
`"command": "node"`, `"args": ["<clone>/dist/cli/main.js", "mcp",
"--profile", "coder"]`.

## Activation and reload

Start a new `gemini` session. MCP servers connect at session start; workspace
skills under `.gemini/skills/` and user skills under `~/.gemini/skills/` are
discovered at the same start (`/skills list` shows them, `/skills reload`
refreshes them without a restart). Skill activation asks for your consent in
the UI — that prompt is the client's own step.

## The read-only check

In a new session, ask:

> Call the teamengage `brief` tool on task `<ID>` of my workspace.

`brief` is a read. Its first lines name the task, its status and its source
file, for example `TK-0001 ready "<title>"`, `pack:`, `source:`. Only
`start` (or `claim`) claims a task — nothing here does. `gemini mcp list`
shows the server's connection state on the same host. Check on the machine:
`te status` shows the workspace with no in-progress item, and `te ui` opens
the board. You can stop here — the workspace and the task are identified and
no agent run has started.

## Where the commands run

Every command runs on the machine where the CLI runs — the same host that
must run `te` and the daemon.

- A local project: your desktop. `te` and the daemon live there.
- `gemini` on a remote host over SSH: the client runs on the remote. Install
  TeamEngage there and put the server in the remote's `.gemini/settings.json`
  — your laptop's files are not forwarded. A remote install is not an install
  on your desktop; repeat `te setup` on each host that needs one.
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
  `.gemini/settings.json` yourself, or run the `gemini mcp add` line above.
  The new-session check is the same.
- **A setup went wrong:** every apply keeps the previous content under
  `~/.teamengage/setup-backups` — restore the file from there, or run
  `te setup --agent gemini-cli --uninstall` and start again.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Remove the integration

Run `te setup --agent gemini-cli --uninstall`, or `gemini mcp remove
teamengage`, or delete the `teamengage` entry from `.gemini/settings.json` /
`~/.gemini/settings.json` and the `te-*` links from `.gemini/skills/` /
`~/.gemini/skills/` by hand, then start a new session. Other servers and
settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
