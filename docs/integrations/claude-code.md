# Claude Code — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today — no automatic setup command is
needed. Checked against <https://code.claude.com/docs/en/mcp> on
2026-12-13.

## The prompt

Paste this into a Claude Code session:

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

After the install step of the prompt, one command connects this client.
Run it inside the project folder (the workspace root):

```bash
te setup --agent claude-code            # preview — writes nothing
te setup --agent claude-code --apply    # asks, then merges the entry, links the skills, merges the guard hooks
te setup --agent claude-code --check    # what is configured vs. what is proven inside the client
te setup --agent claude-code --uninstall
```

The default scope is the workspace: the entry lands in `.mcp.json`, the
`te-*` skills link into `.claude/skills/`, and the guard hooks merge into
`.claude/settings.local.json` — all project-local; the settings file is the
gitignored personal one, so team settings are not rewritten. Add
`--scope user` only when you want every project on this host connected: the
entry then lands in `~/.claude.json`, the skills link into
`~/.claude/skills/`, and the hooks merge into `~/.claude/settings.json` —
the same file `te hooks --install` writes when run without `--settings`.

The written entry is `"command": "te", "args": ["mcp", "--profile",
"coder"]` — the `coder` profile. Check the preview line `server: stdio
"te mcp --profile coder"` and the scope line before you confirm. For a
look-only profile, edit the entry afterwards or use `claude mcp add` with
the profile you want.

The hook merge runs the standalone `te hooks --install --settings <file>`
through the resolved server command — the guard stays compatible with
`te hooks` run by hand, and it is installed for Claude Code only. No other
client's setup emits it. The hooks deny hand edits to `.teamengage/`,
changes to `te:` lines, moves into `done/` and `git push` from the task
folder; `TE_GUARD=off` disables them for one session.

## Register the MCP server (manual route)

The manual route stays — use it when `te setup` cannot run, or when the
client must approve its own change. Claude Code reads two files. Prefer
the workspace file — it keeps the connection inside the project:

| Scope | File |
|---|---|
| This workspace only | `<workspace-root>/.mcp.json` |
| Every project on this host | `~/.claude.json` |

The client's own registration command writes the same entry:

```bash
claude mcp add --scope project teamengage -- te mcp --profile coder
claude mcp add --scope user teamengage -- te mcp --profile coder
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

If the client does not find `te` on its PATH, call the build directly:

```json
{
    "command": "node",
    "args": ["<clone>/dist/cli/main.js", "mcp", "--profile", "coder"]
}
```

## Restart and check

Activation needs a fresh session: start a new Claude Code session, or run
`/mcp` and reconnect the server — a session that is already open does not
pick up the new entry.

`te setup --agent claude-code --check` reports three things separately:
the config entry and a resolvable server command (the server is
*runnable*), the `te-*` skill links and the guard-hook merge as their own
claims, and proof *inside* the client — which stays manual. A written file
is never claimed as a working connection.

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

Every command runs on the machine where the agent runs — the same host that
must run `te` and the daemon.

- A local project: your desktop. `te` and the daemon live there.
- Claude Code over SSH or inside a devcontainer: the agent runs on the
  remote host or inside the container. Install TeamEngage and write
  `.mcp.json` there — the file on your laptop does not reach it. Repeat the
  steps on each host that needs one.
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
- **Cannot edit the settings:** add the JSON block to `.mcp.json` or
  `~/.claude.json` yourself. The restart check is the same.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Skills and automation

These are reported separately from the MCP connection — each is its own
claim:

- **Skills.** `te setup --apply` links the repo's `te-*` skills into
  `.claude/skills/` (workspace) or `~/.claude/skills/` (user) — the
  documented Claude Code skill locations, the same dirs `te skills
  --install` manages. The links appear in the preview before anything is
  written, and `--check` counts them.
- **Guard hooks.** The merge into `settings.local.json` /
  `settings.json` is Claude Code's own protection — it denies the
  protocol violations a mistaken agent could make, even when the agent
  ignores the instructions. `--check` reads the settings file itself and
  reports `merged` or `not installed`.
- **Automation.** Setup installs no automation. `te run`, dispatch and
  `claude -p` noninteractive runs (reviewer / advisor / pruner) stay in
  `~/.teamengage/machine.yaml` for the human to configure.

## Remove the integration

`te setup --agent claude-code --uninstall` removes the `teamengage`
entry and the `te-*` skill links in the selected scope — and only what
setup installed. The hook merge was a command setup ran, not a file it
wrote: removal names it as a manual step — undo it with `te hooks
--uninstall --settings <file>` on the same settings file. By hand: delete
the `teamengage` entry from `.mcp.json` or `~/.claude.json`, or run
`claude mcp remove teamengage`, and start a new session. Other servers
and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
