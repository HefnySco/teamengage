# Devin — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today. Checked against
<https://docs.devin.ai/cli/extensibility/mcp> on 2026-12-13 (the dedicated
`mcp_config` files since v3000.3 / Local 3.6). Devin is one of the two
clients with a proven TeamEngage level — sessions claim, read and submit
tasks on the production workspaces daily.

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

Once the tool is installed, the adapter registers the server for you:

```bash
te setup --agent devin            # preview — writes nothing
te setup --agent devin --apply    # asks on a tty; add --yes in a script
te setup --agent devin --check    # what is proven
te setup --agent devin --uninstall
```

The default scope is the **workspace**: the `teamengage` entry merges into
the `mcpServers` object in `.devin/mcp_config.json` at the project root —
the shared project file that travels with the repo — and the `te-*` skills
link into `.devin/skills/`. Devin also reads a gitignored sibling,
`.devin/mcp_config.local.json` (the personal override `devin mcp add`
writes by default): setup never writes it, but `--check` honors an entry
there first. For every project on this host instead, run with
`--scope user`: the entry lands in `~/.config/devin/mcp_config.json` and the
skills in `~/.config/devin/skills/`. The merge is surgical — comments and
other servers survive, and the previous content is kept under
`~/.teamengage/setup-backups`. Check which scope the preview names before
you apply.

At workspace scope, setup also grants the **write/exec scope** a working
claim needs: it runs `te devin-scope --install --ws <workspace>`, which
merges the `Write()`/`Exec()` allow rules (and the git-push, sudo and rm-rf
denies) into `.devin/config.local.json` — the gitignored, machine-local
permissions file. The grant runs only when the workspace root is a
registered TeamEngage workspace on this host; anything else keeps it a
named manual step. It is Devin's own approval layer — setup never grants
it for another client, and uninstall names `te devin-scope --uninstall
--ws <workspace>` as your step instead of dropping permissions silently.

The stored entry is `{"command": "te", "args": ["mcp", "--profile",
"coder"]}` — the `coder` profile is the agent tool set (brief → log/ask →
submit). For a look-only connection, edit `args` to `["mcp", "--profile",
"core"]` after setup, or use the manual route below.

Setup also plans the **graphify** step — the code-graph tool te uses for
impact hints. When `graphify` is not on PATH the apply installs it with
`uv tool install graphifyy` (or `pipx install graphifyy`; never sudo or a
system pip — with neither it prints the command for you and continues),
then runs `graphify install --platform devin` — workspace scope adds
`--project`. `--no-graphify` skips the step, `--check` reports the
version and skill state on its own line, and `--uninstall` names
`graphify uninstall` as your step instead of running it — the command
removes every platform at once. graphify stays optional.

Steps only you can do, because the client owns them:

1. **Reload:** start a new session — servers, skills and the scope grant
   all take effect in a fresh session; a running session keeps its old
   scope.
2. **Tool approval:** MCP tool prompts are Devin's own approval step.
   `permissions` rules such as `mcp__teamengage__*` pre-approve them —
   setup grants none.

`--check` reports each scope independently: the stored command line and
whether it resolves, how many skills are linked, and whether
`.devin/config.local.json` is present — the server is runnable once the
client reloads. Proof _inside_ the client stays the manual read-only check
below; a file on disk never means a working connection.

### What `te setup` proves — and what it does not

- **MCP connection:** the entry is present and its stored command resolves;
  inside-the-client proof is the `brief` call below (`devin mcp list`
  shows the connection state).
- **Skills:** the `te-*` skills are linked into `.devin/skills` or
  `~/.config/devin/skills` — reported as a count, separately from the
  connection.
- **Scope grant:** the presence of `.devin/config.local.json` is named;
  `te devin-scope --check` audits the actual rules.
- **Automation:** proven — `devin -p` coders run noninteractively under
  `te run` and dispatch on the production workspaces. `te run` and
  dispatch stay in `~/.teamengage/machine.yaml`, untouched by setup.

## Register the MCP server by hand (the manual route)

Devin reads a `mcpServers` map from a layered set of files. Prefer the
shared project file — it keeps the connection inside the project:

| Scope                             | File                                   |
| --------------------------------- | -------------------------------------- |
| This workspace only               | `.devin/mcp_config.json`               |
| This workspace, only for you      | `.devin/mcp_config.local.json` (gitignored) |
| Every project on this host        | `~/.config/devin/mcp_config.json`      |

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

The guided alternative — and the client-owned step — is its own command:

```bash
devin mcp add -s project teamengage -- te mcp --profile coder   # writes the .local override by default
devin mcp add -s user    teamengage -- te mcp --profile coder   # user file
```

`te mcp --print-config coder` prints the same server entry. The `coder`
profile is the tool set a working agent needs (brief → log/ask → submit).
For a look-only connection use `"args": ["mcp", "--profile", "core"]` — it
drops `submit`.

If Devin does not find `te` on its PATH, call the build directly:
`"command": "node"`, `"args": ["<clone>/dist/cli/main.js", "mcp",
"--profile", "coder"]`.

## Activation and reload

Start a new session. A new project-scope entry applies per project; the
user file applies to every project you open. Skills under `.devin/skills/`
or `~/.config/devin/skills/` and the `.devin/config.local.json` scope rules
take effect at the same start.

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

Every command runs on the machine where the Devin session runs — the same
host that must run `te` and the daemon.

- A local project: your desktop. `te` and the daemon live there.
- Devin on a remote host (SSH, containers): the session runs on the remote.
  Install TeamEngage there and put the server in the remote's
  `.devin/mcp_config.json` — your laptop's files are not forwarded. A remote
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
- **Cannot edit the settings:** paste the JSON block into
  `.devin/mcp_config.json` or `~/.config/devin/mcp_config.json` yourself.
  The reload check is the same.
- **A setup went wrong:** every apply keeps the previous content under
  `~/.teamengage/setup-backups` — restore the file from there, or run
  `te setup --agent devin --uninstall` and start again.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Remove the integration

Run `te setup --agent devin --uninstall`, or delete the `teamengage` entry
from `.devin/mcp_config.json` / `~/.config/devin/mcp_config.json` and the
`te-*` links from `.devin/skills/` / `~/.config/devin/skills/` by hand, then
start a new session. Other servers and settings stay. The scope grant is a
permissions file — drop it with `te devin-scope --uninstall --ws
<workspace>` only when no Devin agent works that workspace.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
