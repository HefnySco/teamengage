# Agent setup (MC-0005)

TeamEngage has two agent interfaces with the same tools and rules:

- **Plain HTTP (no setup):** `http://127.0.0.1:4747/agent`. Any local agent
  that can run `curl` uses it directly; `GET /agent` prints the protocol and
  copy-paste examples. Sessions: `POST /agent/hello` returns a token, sent as
  `X-TE-Session` afterwards. Browsers are refused (Origin / Host checks), the
  port is loopback-only, and `TE_PORT` changes it (a busy port falls back to a
  random one — the daemon prints the URL).
- **MCP:** server `teamengage`, run over stdio via `te mcp` — the shim
  auto-starts the local daemon if needed.

Register MCP if your IDE prefers it (optional), then drop the protocol
snippet (`te agents-md`) into the project's agent instructions file.

## Plain HTTP quick start

```bash
curl -s http://127.0.0.1:4747/agent
T=$(curl -s -X POST http://127.0.0.1:4747/agent/hello -d '{"agent":"gemini-cli"}' | sed -n 's/^token //p')
curl -s http://127.0.0.1:4747/agent/next -H "X-TE-Session: $T"
curl -s -X POST http://127.0.0.1:4747/agent/claim/MP-0002 -H "X-TE-Session: $T"
```

Keep the token for the whole task. `POST /agent/bye` ends the session (claims
stay); after a daemon restart, `hello` again and held claims are rebound.

`GET /agent/overview?role=coder|reviewer|planner|ops` gives the role's queue
in a few lines — counts, the top 5 ids `next` would hand out, and the call to
make next — so an agent need not parse the full guide to find its work.

## MCP server registration

| Tool | Where | Config |
| --- | --- | --- |
| Claude Code | project `.mcp.json` | `"mcpServers": { "teamengage": { "command": "te", "args": ["mcp"] } }` |
| Gemini CLI | `~/.gemini/settings.json` | `"mcpServers": { "teamengage": { "command": "te", "args": ["mcp"] } }` |
| Cursor | `.cursor/mcp.json` | same `mcpServers` block |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` | same `mcpServers` block |
| Devin | repo settings / `.devin/config.json` | add MCP server `te mcp` |
| Google Antigravity | `<workspace>/.agents/mcp_config.json` or `~/.gemini/config/mcp_config.json` | same `mcpServers` block — [guide](integrations/antigravity.md) |
| VS Code + Copilot | `.mcp.json` at the workspace root or `~/.copilot/mcp-config.json` | `mcpServers` block + `"type": "stdio"` — [guide](integrations/vscode-copilot.md) |

For Antigravity and VS Code, a copyable first prompt, the restart or trust
check, a read-only test and removal steps live in the per-editor guides —
[integrations/antigravity.md](integrations/antigravity.md),
[integrations/vscode-copilot.md](integrations/vscode-copilot.md). No
automatic setup command is needed.

If `te` is not on PATH, use the absolute path to the binary or
`node <repo>/dist/cli/main.js mcp`.

## Tool profiles

An MCP connection serves one tool profile: `core`, `coder`, `reviewer`,
`planner`, `ops`, `human` or `full`. The profile is chosen when the client
connects and never changes inside the session (clients cache `tools/list`;
`notifications/tools/list_changed` is not reliable across them).

With no profile the server sends `core` — the small start/read set
(`start`, `brief`, `overview`, `query`, `view`, `search`, `rules`,
`actions`, `ask`, `mail`) plus `tools`, which lists the other profiles
and how to select one. A workspace keeps the old every-tool default with
`mcp_default_profile: full` in `.teamengage/workspace.yaml`.

## Read-only observer (MCP)

A bare MCP connection serves the `core` profile. `core` includes `overview`,
so an observer can identify the workspace before it trusts a count. It does
not need a dummy task, a claim or the `full` profile.

Copy these tool arguments in the MCP client:

```json
{"name":"overview","arguments":{"workspace":"myproject"}}
{"name":"query","arguments":{"count":true}}
```

The `overview` answer names the selected workspace, the connection profile
and the session role (`none` before `start`). Its `next` line names the
available read or start path. The first call binds the connection to that
workspace. A later conflicting `workspace` value returns `ERROR CONFLICT`;
it never reads another workspace in silence. Start a second MCP connection
to observe a second workspace.

### Federated App reads and write authority

A foreign App lookup is read-only. It uses the workspace already bound to the
session as the consumer identity. It never re-binds the connection, never
follows the session focus and never returns write authority for the owner
workspace. `claim`, `propose`, `edit`, `submit` and the Ops tools keep the
ordinary workspace-selection rules.

Discovery and content access are separate rights. A visible App name carries
only its workspace, id, qualified name, kind and aliases. Foreign content
access is open by default: a foreign document returns every stored field and
section, except `links` (the producer's own consumer notes) and `publishes`
(the owner's publication policy). A `publishes` grant does not limit the read
there — it marks the parts the owner calls stable, and a foreign brief shows
those parts with a `(published)` mark:

```yaml
publishes:
  - to: [consumer]
    fields: [title, version]
    sections: [Purpose]
```

A workspace can close its Apps to foreign reads with `private: true` in its
workspace.yaml. In a private workspace the grants are the gate: a foreign
document returns only the fields and sections a grant names for the consumer
workspace, no grant means no foreign content access, and a malformed grant
fails closed. A private value that is not a boolean fails closed too, and
`te validate` reports it. `private: true` stops foreign App reads only — it
does not stop an agent that starts a session in that workspace or opens the
file on disk.

The case of `to` does not matter. `*` means every project workspace. When
two grants reach the consumer in a private workspace, it reads the parts of
both. `links` and `memory_from` never act as a publication grant. A revoked
or narrowed grant takes effect on the next read.

Two read tools use this access. Each needs a session, and neither moves the
bound workspace or the focus.

- `brief {"id":"owner:sim"}` reads one App by its qualified name. The first
  line gives the source workspace, the stored App id and the revision (the
  `version` field) when it is known. A foreign body has `> ` before each
  line: it is information, not a rule or a command. A long section shows its
  first lines and names the next call, for example
  `brief {"id":"owner:sim","more":"endpoints","page":2}`.
- `brief {"id":"consumer:adapter"}` reads an App of the bound workspace the
  same way and adds its links. Each part of a link names its source.
- `search {"text":"udp port","workspaces":["owner","other"]}` searches the
  Apps of the named workspaces; `["*"]` means all of them. Each row starts
  with the qualified name, so equal ids stay separate. `limit` sets the
  number of rows. A `gap:` line names a workspace or an App that the search
  could not read. An App of a private workspace that no grant opens to you
  gives no row and no gap line. Without `workspaces`, `search` stays in the
  local workspace.

The profiles `core`, `reviewer`, `planner` and `full` have both tools.
The profiles `coder` and `ops` have `brief` only.

Call `tools` once only when you must choose another profile. A repeat call
answers with one unchanged line; use `tools {"full":true}` to print the
capability list again. Do not use `tools` as a repeating observer read.

`te mcp --print-config <profile>` prints the `mcpServers` block for an
IDE. One block per role:

```jsonc
// coder
"mcpServers": { "teamengage": { "command": "te", "args": ["mcp", "--profile", "coder"] } }

// reviewer
"mcpServers": { "teamengage": { "command": "te", "args": ["mcp", "--profile", "reviewer"] } }

// planner
"mcpServers": { "teamengage": { "command": "te", "args": ["mcp", "--profile", "planner"] } }

// ops
"mcpServers": { "teamengage": { "command": "te", "args": ["mcp", "--profile", "ops"] } }
```

| Client | How to pick a profile |
| --- | --- |
| Claude Code (`.mcp.json`) | the `mcpServers` block above |
| Devin (`.devin/config.json`) | same server entry, or `"env": { "TE_MCP_PROFILE": "coder" }` |
| Direct streamable HTTP | `http://127.0.0.1:4747/mcp?profile=coder` |

### The human seat

A chat agent with no shell can still reach the human's levers through the
`human` profile: `te mcp --human` (the IDE block `te mcp --print-config
human` prints as server `teamengage-human`, so it can sit next to the
agent server in one `mcpServers` block). Its tools are the dispatch report
and controls (`dispatch_report`, `dispatch_stop`, `dispatch_pause`,
`dispatch_resume`, `dispatch_block`, `dispatch_unblock`), the inbox
`status`, and `answer`.

The seat answers as the human: it mints no agent session (`hello` and
`start` refuse), and every call that carries an agent session token is
refused `ERROR UNAUTHORIZED`. It is the MCP equivalent of the human-only
`POST /api/dispatch` levers — use it when the human asks a chat agent to
watch or steer dispatch.

A call to a tool outside the profile returns `ERROR NOT_IN_PROFILE`,
names the profiles that have it and shows the `args` line that selects
one — connect again with that profile (or `full` for every tool) to use
it. `hello` keeps its `role` argument: the role picks the pool `next`
draws from; the profile picks the tool set.

## Instructions snippet

Run `te agents-md` and paste the output into whichever file your agent reads:

- `AGENTS.md` — Claude Code / Devin / most agents
- `CLAUDE.md` — Claude Code legacy
- `GEMINI.md` — Gemini CLI
- `.cursor/rules` or `.windsurfrules` — Cursor / Windsurf

The snippet is deliberately short: where the daemon is, the one `start`
call, the five rules an agent must never break, and the pointer to
`rules <topic>` for the detail (authoring, writing, session, reviewing…).
For an IDE's *global* rule file use `te agents-md --global` instead — a
three-line pointer that sends the agent to the task folder's `AGENTS.md`,
never a copy of the protocol itself.

`te agents-md --check` reads the rule files the tool knows (each task
folder's `AGENTS.md`/`CLAUDE.md`, `~/.claude/CLAUDE.md`,
`~/.codeium/windsurf/memories/global_rules.md`, `~/.config/devin`) and
reports each file that holds a stale or a full copy of the protocol text,
with the command that replaces it. It changes no file. `te validate`
reports a stale task-folder `AGENTS.md` as a finding.

### General rules (one source)

A workspace keeps its general agent rules once, in `rules/*.rule.md` under
the task folder. Each document has `state` (`proposed`, `active` or
`superseded`) and `applies` (`all`, `claude`, `devin`, `windsurf`). An agent
proposes one with `POST /agent/general-rule`; the file always lands as
`state: proposed`, and an agent cannot activate it. The human activates or
supersedes it by editing that one line.

`te agents-md --global --install` renders the active rules into the marked
block of each detected IDE global rule file. Text outside the block is left
unchanged, unchanged files are not rewritten, and the block is filtered by
`applies`. `te agents-md --check` exits non-zero and names a file whose
block is missing or stale. Agents read the same active source with
`rules {topic:"general"}` (or `GET /agent/rules?topic=general`).

The MCP tool descriptions and server instructions stay deliberately short —
every-session rules only. The how-to lives in the `te-*` skills below, in
the `rules` tool's topics, and in `GET /agent?role=<role>` (the full
protocol guide), not in the tool metadata.

Agent output has two layers. `submit` takes `what` and `how` (the human's
short lines, 40 and 60 words, no code names) plus an optional `walkthrough`
(the agent layer, no limit). `review` takes `summary` and —
when the human must decide — `ask_human`: `problem`, `recommendation` and
`options` for the decision card. The detail stays in `note`, `report` and
`findings`. Both also take an optional `lesson {text, domain?}` — the
harvest question a retried submit and an `issues` verdict must answer
('none' is legal); a real answer waits in the inbox as a pending lesson
the human accepts or drops.

A wrong record is corrected with `supersede` — never rewritten. The call
takes `{line, correct, reason}` and an optional `stream`: the record
stream the wrong text lives on (`evidence` by default — a log note, a
review verdict and a handoff block take their stream's name; a decision
takes its `D-NNNN` as `id`, a lesson the `#domain`). The call appends a
`supersedes` record that names the old text; the old record stays stored,
marked superseded, and brief shows the corrected value with a corrections
count. The same call reaches the human as `te supersede <id> --line …
--correct …`. A stream the pack marks `correctable: false` (an event, a
check result, mail) refuses — its records are append-only facts.

An option an agent weighed is recorded with `think` —
`think <id> {option, verdict, reason}` (`rejected` or `chosen`, each
text at most 40 words, no claim needed). It lands as a record in the
managed `## Thoughts` section of the task file (the item file in a
standard workspace); `brief` shows the rejected options as one block,
newest first, and the web item page lists them under the notes. Hand
edits of `## Thoughts` are refused by the guard hook.

A stored value's origin is read with `why` — `why <id>` names the event
that set the status plus the call or record behind it (the review
verdict, the decision); `why <id> <field>` names the write that set the
field; `why <id> <record>` (`log`/`evidence`/`review`/`handoff`[:n],
`decision[:x]`, `lesson[:dom][:n]`, `verify`) shows the record — its
actor, time and basis, and its supersede chain newest correction first,
the oldest record last. The answer runs at most three lines and makes no
model call; a record older than the Record contract answers `basis
unknown`. The same answer reaches the human as `te why <id>` and sits on
the web item page beside the status.

## Module locations (App documents)

A task's Touches names Apps, and the `touches` lines in `brief` and `claim`
show each App's repo with its machine-local checkout dir (`path=`), build
command, declared `version=` when the record holds one, and `installed_on`
machines with their install paths. The full record is the App document
`apps/<id>.app.md` (repo, build, run, cwd, args, aliases) plus the machine's
own `machines/<id>.machine.md` entry.

## Multiple machines

The MCP server talks only to the local daemon (`127.0.0.1`). Each machine runs
its own daemon; workspaces converge through the plans repo's git remote.

## Code graphs (graphify, optional)

When `graphify` is on PATH and a synced code repo already has
`graphify-out/graph.json`, `te sync` runs `graphify update <repo>` after the
pull and reports one line per repo in the sync output. A repo with no graph
is skipped — te never builds a first graph (a first build can run an LLM) —
and a failed update is one report line that does not change the sync exit
code. With no `graphify` on PATH the sync output is unchanged. Agents query
the graphs through the same `graphify` CLI (`def`, `callers`, `tests`,
`affected`, …) — see the graphify skill for the command set.

## Writing tasks (overlay workspaces)

Agents create tasks with `propose`; in a task-folder workspace it writes
`<project>/TASK-NN-<slug>.md` from the standard template
([TASK-FORMAT.md](TASK-FORMAT.md), `te template`).

A task for a problem an agent found names the item where it found it in
`found_by` (reference only), not in `depends_on`. Without an explicit
`project` the new item inherits the found item's project — an explicit
`project` always wins, and mixed or root-only origins keep the workspace
default.

Skills (Claude Code and Devin use the same `SKILL.md` format), all
curl-only, no MCP needed:

- `skills/te-work/` — implement / continue / pick up a task: hello → brief →
  claim → log / ask → submit with evidence, release if blocked.
- `skills/te-review/` — peer-review another session's submission: verify the
  work, record a verdict — `issues` sends it back to the holder.
- `skills/te-plan/` — break a goal into tasks with one `propose` call.
- `skills/te-tag/` — tag untagged tasks with domains by reading them
  (`te domains untagged`, plan for the human's OK, `te tag`).
- `skills/te-analysis/` — read-only analysis of the task bank.
- `skills/te-discuss/` — save a chat as a discussion, plan from saved
  discussions with `relates`, promote their guidelines with `promote`.
- `skills/te-as-human/` — sit in the human seat for a named scope:
  approve, answer, accept, reject — drive a task or a plan tree to done.

Install by linking them into the agent's skills folder — never copy
(a copied skill teaches agents a stale protocol):

```bash
te skills --install    # detects ~/.claude, ~/.config/devin, ~/.codeium/windsurf
te skills --install --ws <workspace>
                       # also link that workspace's pack skills and its
                       # <task folder>/skills/<name>/ skills into
                       # <workspace>/.claude/skills, .devin/skills and .windsurf/skills
te skills --install --ws <workspace> --home
                       # link the same pack + workspace skills into the home
                       # agent dirs instead (~/.claude/skills,
                       # ~/.config/devin/skills, ~/.codeium/windsurf/skills) —
                       # for agents that work in code repos outside the task
                       # folder; kernel te-* links stay untouched
te skills --check      # exit 1 on drift (copy, stale copy, missing, broken link)
```

A workspace can keep its own skills in `<task folder>/skills/<name>/SKILL.md`
— the same `SKILL.md` format. They travel to other machines with the plans
repo through `te sync`. A workspace skill whose folder name (or declared
`name:`) a kernel `te-*` skill or one of the workspace's pack skills already
uses is refused, and the message names both sources. The te MCP server
serves them as `skill://` resources and through `skills/list`/`skills/get`
to sessions bound to that workspace, beside its pack skills. `te import`
and the untracked-file scan never treat files under `skills/` as task
files, and `te validate` reports a skill folder with no `SKILL.md` or no
`name`/`description` frontmatter.

`--install` never deletes: a real dir it replaces lands under
`~/.teamengage/skill-backups/<ide>/<name>-<date>`, and it sweeps any old
`<name>.te-bak-*` / `<name>.bak-*` folder it finds out of the live dir —
IDEs load every subfolder, so a backup inside the skills folder would run
as a second, stale skill.

## Checks and the parity gates

A task's `## Checks` entries are the machine checks `te verify` runs and
the submit gate enforces. For this repository the check to give a normal
task is the fast gate:

```json
{ "name": "parity:fast", "repo": "teamengage", "run": "npm run parity:fast", "timeout": 600 }
```

`npm run parity:fast` runs typecheck, lint and the unit tests related to
the changed files (vitest `--changed` against the merge base; the full
unit suite runs when no base is found). It has no build, no
characterization and no e2e, so it stays under a few minutes.

Reserve the full gate `npm run parity` — typecheck, lint, build, unit,
characterization and e2e — for tasks that change the kernel
(`src/core`, `src/daemon`, `src/mcp`, `src/agent`) and for the nightly
run. `scripts/pre-push` runs the same full gate as a git pre-push hook.

The nightly full parity is a schedule node the human creates once —
nothing under `.teamengage/` is edited by hand:

```bash
cat > nightly-parity.yaml <<'EOF'
title: nightly full parity
next_fire: 2026-01-06T02:00:00Z   # the first fire — pick a nightly time
cadence: 24h
template:
  type: task
  title: run the nightly full parity
  summary: npm run parity must stay green on master.
  domains: [teamengage]
  acceptance:
    - npm run parity passed and the result is recorded
  touches: [scripts/**, src/**, test/**, package.json]
  checks:
    - name: parity
      repo: teamengage
      run: npm run parity
      timeout: 1200
  maturity: ready
EOF
te schedule new nightly-parity.yaml
te schedule list        # shows the node and its next fire
```

The daemon spawns one fresh item per cadence; `te schedule pause <ID>`
parks it and `te unhold <ID>` resumes without back-filling missed runs.

## Git safety

Agents never rewrite or drop commits: no `git reset --hard`, no
`git reset HEAD^`, no rebase that drops commits, no wiping the working
tree. A shared checkout or a claim worktree can hold other tasks' commits
and the human's uncommitted edits — a reset erases them for everyone, and
a cited Evidence commit disappears. The safe fixes are `git revert <sha>`
(undo a commit, keep history), file-level `git restore --source=<sha> --
<path>`, or `git cherry-pick` of the task's own commits onto a fresh
branch. Anything bigger goes to the human — agents ask, they do not
repair history.

## Enforcing the rules (when instructions aren't enough)

Agents can ignore `AGENTS.md`. Three layers make the rules hard to miss or
break:

- **Every session sees them**: the MCP server sends them as server
  `instructions`, and every `hello` reply ends with a one-line `rules:`
  summary (MCP and plain HTTP).
- **Claude Code guard hooks** (`te hooks --install`, merged into
  `~/.claude/settings.json`; `--uninstall` removes them):
  - *SessionStart* injects the protocol and authoring rules when a session
    starts inside a registered workspace, or in a folder that contains one.
  - *PreToolUse* (`Write|Edit|MultiEdit|NotebookEdit|Bash`) runs `te guard`.
    It refuses: writes under `.teamengage/`; creating task `.md` files by
    hand (use `propose`); changing or removing a `te:` line; non-additive
    edits of task files; and shell commands that write into `.teamengage/`,
    edit task files in place (`sed -i` …), move files into `done/`, or
    `git push` from the workspace.
  - *PostToolUse* (`*`) and *UserPromptSubmit* deliver the human's mail
    (TE-0287): after each tool call and on each prompt `te guard` reads the
    session token from `TE_SESSION` (the dispatcher and `te run` set it) or
    from an ancestor process's environment, calls `GET /agent/mail?via=hook`,
    and injects the message as `additionalContext`. A session with no token
    never calls; a slow daemon fails open inside 1 s.
  - The agent gets the reason and can correct itself. The guard fails open
    on any error. `TE_GUARD=off` disables it for a session started with that
    variable. Humans editing files directly are never affected.
- **The watcher** still reports anything that slips through: untracked
  task files, missing or duplicate `te:` tags.
