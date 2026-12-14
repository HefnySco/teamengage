# Google Antigravity IDE — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today — no automatic setup command is
needed. Checked against <https://antigravity.google/docs/mcp/> on
2026-12-13.

## The prompt

Paste this into the Antigravity agent:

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
te setup --agent antigravity            # preview — writes nothing
te setup --agent antigravity --apply    # asks, then merges the entry and links the skills
te setup --agent antigravity --check    # what is configured vs. what is proven inside the editor
te setup --agent antigravity --uninstall
```

The default scope is the workspace: the entry lands in
`.agents/mcp_config.json` and the `te-*` skills link into
`.agents/skills/` — both stay inside the project. Add `--scope user`
only when you want every project on this host connected: the entry then
lands in `~/.gemini/config/mcp_config.json`, a file the Antigravity App,
the Antigravity CLI (`agy`) and Gemini CLI all read, and the skills link
into `~/.gemini/config/skills/`. Setup names that sharing in the preview
and never touches the global file on its own.

The written entry is `"command": "te", "args": ["mcp", "--profile",
"coder"]` — the `coder` profile. Check the preview line `server: stdio
"te mcp --profile coder"` and the scope line before you confirm. For a
look-only profile, edit the entry afterwards or use `agy mcp add` with
the profile you want.

The IDE is not the CLI: `antigravity` is the editor command, `agy` is
the Antigravity CLI, and `~/.gemini/` is shared with the App and Gemini
CLI. `te setup --detect --agent antigravity` reports each marker
separately and says when an install is unproven.

Setup also plans the **graphify** step — the code-graph tool te uses for
impact hints. When `graphify` is not on PATH the apply installs it with
`uv tool install graphifyy` (or `pipx install graphifyy`; never sudo or a
system pip — with neither it prints the command for you and continues),
then runs `graphify install --platform antigravity` — workspace scope
adds `--project`. `--no-graphify` skips the step, `--check` reports the
version and skill state on its own line, and `--uninstall` names
`graphify uninstall` as your step instead of running it — the command
removes every platform at once. graphify stays optional.

## Register the MCP server (manual route)

The manual route stays — use it when `te setup` cannot run, or when the
client must approve its own change. Antigravity reads two
`mcp_config.json` files. Prefer the workspace file — it keeps the
connection inside the project:

| Scope | File |
|---|---|
| This workspace only | `<workspace-root>/.agents/mcp_config.json` |
| Every project on this host | `~/.gemini/config/mcp_config.json` |

Edit the file from the editor: in the agent side panel, `…` →
**MCP Servers** → **Manage MCP Servers** → **View raw config**. Add one
entry:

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

On a host with the Antigravity CLI, `agy mcp add teamengage -- te mcp
--profile coder` writes the same entry into the global file.

## Restart and check

Activation needs a fresh look at the config: save the file (or let
`te setup --apply` write it), then refresh the **MCP Servers** list in
the **Customizations** page — or start a new agent session. A session
that is already open does not pick up the new server; enable the entry
there if the editor asks. On the same host `agy mcp list` lists the
server with its status.

`te setup --agent antigravity --check` reports three things separately:
the config entry and a resolvable server command (the server is
*runnable*), the `te-*` skill links, and proof *inside* the client —
which stays manual. A written file is never claimed as a working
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

Every command runs on the machine where the editor's agent runs — the same
host that must run `te` and the daemon.

- A local project: your desktop. `te` and the daemon live there.
- Antigravity connected over SSH to a remote workspace, or a project inside
  a container: the agent runs on the remote host or inside the container.
  Install TeamEngage and write `.agents/mcp_config.json` there — the file on
  your laptop does not reach it. A remote install is not an install on your
  desktop; repeat the steps on each host that needs one.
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
- **Cannot edit the settings:** paste the JSON block into `mcp_config.json`
  yourself — **Manage MCP Servers** → **View raw config**. The restart check
  is the same.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Skills and automation

These are reported separately from the MCP connection — each is its own
claim:

- **Skills.** `te setup --apply` links the repo's `te-*` skills into
  `.agents/skills/` (workspace) or `~/.gemini/config/skills/` (user) —
  both documented Antigravity skill locations. The links appear in the
  preview before anything is written, and `--check` counts them.
- **Automation.** Setup installs no automation. `te run`, dispatch and
  unattended work stay in `~/.teamengage/machine.yaml` for the human to
  configure. Antigravity's own headless/remote runs are not covered —
  nothing here proves them.

## Verification status

- **Automated (2026-12-13):** [test/agent-setup.test.ts](../../test/agent-setup.test.ts)
  covers the entry merge, the skill links, a repeat setup, removal, the
  stdio handshake and a sample brief — green.
- **Real client:** unverified — no dated task read inside the editor
  exists yet. The record and the human-test steps are in
  [verification.md](verification.md).

## Remove the integration

`te setup --agent antigravity --uninstall` removes the `teamengage`
entry and the `te-*` skill links in the selected scope — and only what
setup installed. By hand: delete the `teamengage` entry from
`mcp_config.json` — **Manage MCP Servers** → remove, or on the host
`agy mcp remove teamengage` (the global file only) — and restart the
editor. Other servers and settings stay.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
