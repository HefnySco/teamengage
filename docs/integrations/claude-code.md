# Claude Code — install TeamEngage from one prompt

One prompt takes you from no TeamEngage installation to a local board and a
read-only check. Every step works today. Checked against
<https://code.claude.com/docs/en/mcp> on 2026-12-13. Claude Code is one of
the two clients with a proven TeamEngage level — sessions claim, read and
submit tasks on the production workspaces daily.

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

Once the tool is installed, the adapter registers the server for you:

```bash
te setup --agent claude-code            # preview — writes nothing
te setup --agent claude-code --apply    # asks on a tty; add --yes in a script
te setup --agent claude-code --check    # what is proven
te setup --agent claude-code --uninstall
```

The default scope is the **workspace**: the `teamengage` entry merges into
the `mcpServers` object in `.mcp.json` at the project root — the project
file travels with the repo and can be committed — and the `te-*` skills link
into `.claude/skills/`. For every project on this host instead, run with
`--scope user`: the entry lands in the top-level `mcpServers` key of
`~/.claude.json` (Claude's whole config — every other key survives) and the
skills in `~/.claude/skills/`. The merge is surgical — comments and other
servers survive, and the previous content is kept under
`~/.teamengage/setup-backups`. Check which scope the preview names before
you apply.

Setup also merges the **guard hooks** into `~/.claude/settings.json` by
running `te hooks --install` — the same command the install guide names.
The hooks enforce the workspace rules (no hand edits to `.teamengage/`, no
`te:` line changes, no `git push` from the task folder) and are shared by
every client and workspace on the host. The hooks file is user-level in
both scopes on purpose: the project settings file is committed, where a
machine-local hook command does not belong. Uninstall does not drop them —
it names `te hooks --uninstall` as your step, because other clients may
still rely on the guard.

Setup also installs **graphify** — the code-graph tool te uses for impact
hints and code maps — beside the MCP entry. When `graphify` is not on PATH
the apply runs `uv tool install graphifyy` (or `pipx install graphifyy`;
never sudo or a system pip — with neither it prints the command for you
and continues), then `graphify install --platform claude` — workspace
scope adds `--project`. That command writes the skill into `.claude/
skills/` (or `~/.claude/skills/`) and a short `# graphify` block into
`CLAUDE.md` / `AGENTS.md` — expected, and the preview names the file.
`--no-graphify` skips the step, `--check` reports the version and skill
state on its own line, and `--uninstall` names `graphify uninstall` as
your step instead of running it — the command removes every platform at
once. graphify stays optional: with no binary or no
`graphify-out/graph.json`, te works exactly as before.

The stored entry is `{"command": "te", "args": ["mcp", "--profile",
"coder"]}` — the `coder` profile is the agent tool set (brief → log/ask →
submit). For a look-only connection, edit `args` to `["mcp", "--profile",
"core"]` after setup, or use the manual route below. Claude Code's own docs
also carry a third vendor scope, `local` — a private per-project block
inside `~/.claude.json`; the project file already covers that load-set and
is shared, so setup does not write it.

Steps only you can do, because the client owns them:

1. **Reload:** start a new session, or run `/mcp` and reconnect the server.
   Skills and hooks are picked up at session start too — a session that is
   already open sees none of them.
2. **Tool approval:** Claude Code asks before MCP tool calls on first use.
   Setup never answers it for you.

`--check` reports each scope independently: the stored command line and
whether it resolves, how many skills are linked, whether the guard
hooks are present in `~/.claude/settings.json`, and one graphify line
with the version and skill state — the server is runnable
once the client reloads. Proof _inside_ the client stays the manual
read-only check below; a file on disk never means a working connection.

### What `te setup` proves — and what it does not

- **MCP connection:** the entry is present and its stored command resolves;
  inside-the-client proof is the `brief` call below (`/mcp` shows the
  connection state).
- **Skills:** the `te-*` skills are linked into `.claude/skills` or
  `~/.claude/skills` — reported as a count, separately from the connection.
  A workspace's own `<task folder>/skills/` skills and its pack skills
  install with `te skills --install --ws <workspace>` (project dirs) or
  `--home` (the home dirs, for agents working outside the task folder).
  The board lists each workspace skill as a read-only node on the Skills
  view — `te` never writes a SKILL.md.
- **Guard hooks:** the user settings file is checked for the `te guard`
  hook commands — reported separately.
- **Automation:** proven — `claude -p` coders, reviewers, advisors and
  pruners run noninteractively under `te run` and dispatch on the
  production workspaces. `te run` and dispatch stay in
  `~/.teamengage/machine.yaml`, untouched by setup.

## Register the MCP server by hand (the manual route)

Claude Code reads a `mcpServers` map from two files. Prefer the project
file — it keeps the connection inside the project:

| Scope                      | File                                |
| -------------------------- | ----------------------------------- |
| This workspace only        | `.mcp.json` at the project root     |
| Every project on this host | `~/.claude.json` (`mcpServers` key) |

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
claude mcp add --scope project teamengage -- te mcp --profile coder   # project file
claude mcp add --scope user    teamengage -- te mcp --profile coder   # user file
```

`te mcp --print-config coder` prints the same server entry. The `coder`
profile is the tool set a working agent needs (brief → log/ask → submit).
For a look-only connection use `"args": ["mcp", "--profile", "core"]` — it
drops `submit`.

If Claude Code does not find `te` on its PATH, call the build directly:
`"command": "node"`, `"args": ["<clone>/dist/cli/main.js", "mcp",
"--profile", "coder"]`.

## Activation and reload

Start a new session, or run `/mcp` and reconnect `teamengage`. Skills under
`.claude/skills/` or `~/.claude/skills/` and the guard hooks in
`~/.claude/settings.json` are discovered at the same start — a running
session needs a fresh one to see all three. A workspace's own skills in
`<task folder>/skills/` reach Claude Code the same way: `te skills
--install --ws <workspace>` links them into the project's `.claude/skills/`,
`--home` into `~/.claude/skills/` — links only, never copies — and the te
MCP server also serves them to sessions bound to that workspace.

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

Every command runs on the machine where the Claude Code session runs — the
same host that must run `te` and the daemon.

- A local project: your desktop. `te` and the daemon live there.
- Claude Code on a remote host (SSH, containers): the session runs on the
  remote. Install TeamEngage there and put the server in the remote's
  `.mcp.json` — your laptop's files are not forwarded. A remote install is
  not an install on your desktop; repeat `te setup` on each host that needs
  one.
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
- **Cannot edit the settings:** paste the JSON block into `.mcp.json` or
  `~/.claude.json` yourself. The reload check is the same.
- **A setup went wrong:** every apply keeps the previous content under
  `~/.teamengage/setup-backups` — restore the file from there, or run
  `te setup --agent claude-code --uninstall` and start again.
- **No MCP at all:** the daemon's agent API is plain HTTP on
  `127.0.0.1:4747`. An agent that can run `curl` works with no registration —
  `curl -s http://127.0.0.1:4747/agent` prints the protocol. MCP registration
  is convenience, not a requirement.

## Remove the integration

Run `te setup --agent claude-code --uninstall`, or delete the `teamengage`
entry from `.mcp.json` / `~/.claude.json` and the `te-*` links from
`.claude/skills/` / `~/.claude/skills/` by hand, then start a new session.
Other servers and settings stay. The guard hooks are shared — drop them
with `te hooks --uninstall` only when no client on the host still uses
them.

To remove the tool itself, run `npm unlink` inside the clone and delete the
clone. The task folder and its `.teamengage/` plan data are separate —
delete them only when you also drop the plans.
