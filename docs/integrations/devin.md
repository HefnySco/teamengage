# Devin CLI — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today — no automatic setup command is
needed. Checked against
<https://docs.devin.ai/cli/extensibility/mcp/configuration> on 2026-12-13
(Devin Local ≥ 3.6, CLI ≥ v3000.3).

## The prompt

Paste this into a Devin session:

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
te setup --agent devin            # preview — writes nothing
te setup --agent devin --apply    # asks, then merges the entry, links the skills, grants the write scope
te setup --agent devin --check    # what is configured vs. what is proven inside the client
te setup --agent devin --uninstall
```

The default scope is the workspace: the entry lands in
`.devin/mcp_config.json` — a file meant for version control, shared with
the team — and the `te-*` skills link into `.devin/skills/`. For a
personal, gitignored entry use `.devin/mcp_config.local.json` by hand
instead. Add `--scope user` only when you want every project on this host
connected: the entry then lands in `$XDG_CONFIG_HOME/devin/mcp_config.json`
(default `~/.config/devin/mcp_config.json`) and the skills link into
`~/.config/devin/skills/` — detection reports the XDG file wherever it
actually resolves.

The written entry is `"command": "te", "args": ["mcp", "--profile",
"coder"]` — the `coder` profile. Check the preview line `server: stdio
"te mcp --profile coder"` and the scope line before you confirm. For a
look-only profile, edit the entry afterwards or use `devin mcp add` with
the profile you want.

When the folder is a registered TeamEngage workspace, apply also runs
`te devin-scope --install --ws <name>` through the resolved server command —
the Devin write scope (`Write()`/`Exec()` allows plus `git push` / `sudo` /
`rm -rf` denies) merges into the workspace's `.devin/config.local.json`, a
machine-local file kept out of git. The scope is Devin's own: no other
client's setup emits it, and the standalone `te devin-scope` command stays
compatible — re-run it after `repos:` or `resources:` change. An
unregistered folder gets the scope as a manual step instead: run `te init`
first, then `te devin-scope --install` from the task folder.

## Register the MCP server (manual route)

The manual route stays — use it when `te setup` cannot run, or when the
client must approve its own change. Devin reads three files. Prefer the
project file — it travels with the repo:

| Scope | File |
|---|---|
| This workspace, shared with the team | `<workspace-root>/.devin/mcp_config.json` |
| This workspace, personal (gitignored) | `<workspace-root>/.devin/mcp_config.local.json` |
| Every project on this host | `$XDG_CONFIG_HOME/devin/mcp_config.json` (default `~/.config/devin/mcp_config.json`) |

The client's own registration command writes the same entry:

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

If the client does not find `te` on its PATH, call the build directly:

```json
{
    "command": "node",
    "args": ["<clone>/dist/cli/main.js", "mcp", "--profile", "coder"]
}
```

## Restart and check

Activation needs a fresh session: a new Devin session picks up the config —
a running session keeps the servers it started with. The write scope works
the same way: `te devin-scope --install` applies to new sessions only.

`te setup --agent devin --check` reports four things separately: the config
entry and a resolvable server command (the server is *runnable*), the `te-*`
skill links, the write-scope file as its own claim, and proof *inside* the
client — which stays manual. A written file is never claimed as a working
connection.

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
- A Devin session on a remote workspace: the agent runs on the remote host.
  Install TeamEngage and write `.devin/mcp_config.json` there — the file on
  your laptop does not reach it. Repeat the steps on each host that needs
  one. The write scope lives in that workspace's `.devin/config.local.json`
  — the workspace must be registered on that host.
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
- **Cannot edit the settings:** add the JSON block to
  `.devin/mcp_config.json` yourself. The restart check is the same.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Skills and automation

These are reported separately from the MCP connection — each is its own
claim:

- **Skills.** `te setup --apply` links the repo's `te-*` skills into
  `.devin/skills/` (workspace) or `~/.config/devin/skills/` (user) — the
  documented Devin skill locations, the same dirs `te skills --install`
  manages. The links appear in the preview before anything is written, and
  `--check` counts them.
- **Write scope.** The `.devin/config.local.json` rules are Devin's own
  permission layer — they grant what a claim can hand out and deny the
  destructive paths, and they apply to new sessions only. `--check` reads
  the file itself and reports `installed` or `not installed`.
- **Automation.** Setup installs no automation. `te run`, dispatch and
  `devin -p` noninteractive runs (the `coder` block) stay in
  `~/.teamengage/machine.yaml` for the human to configure.

## Remove the integration

`te setup --agent devin --uninstall` removes the `teamengage` entry and
the `te-*` skill links in the selected scope — and only what setup
installed. The scope install was a command setup ran, not a file it wrote:
removal names it as a manual step — undo it with `te devin-scope
--uninstall --ws <name>`. By hand: delete the `teamengage` entry from the
`.devin/mcp_config*.json` file it landed in, or run `devin mcp remove
teamengage`, and start a new session. Other servers and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
