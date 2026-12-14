# AGENTS.md — installing and deploying TeamEngage

Use the setup steps only when the human asks for an installation or update.
Show the commands first. Ask before you change a project, agent settings
or permissions. Stop and report a failed check. Do not start paid agents,
enable dispatch or push to a remote as part of setup.

Two things to keep straight the whole time:

| | What | Where | Git |
|---|---|---|---|
| **the tool** | this repository (code) | e.g. `~/teamengage` | `github.com/HefnySco/teamengage` (public) |
| **the plans** | the task folder TeamEngage tracks | e.g. `~/drone_engage/Tasks` | **the human's own private repo** |

Plan data never goes into the tool repository (`.teamengage/` is gitignored
here on purpose). The plans are shared between machines **through their own
git repo** — that is the only sync channel.

---

## Solo fast path (one machine — start here unless told otherwise)

Most humans start with one machine. Don't ask about git remotes, machine
names or sync — none of that is needed until a second machine joins (then
follow the full steps from §0; nothing here has to be redone).

First ask:

1. **Task folder path** (default: `./Tasks` in the current project).
   Resolve the absolute path before you change directories.
2. **Which agents** they use here (Claude Code, Devin/Windsurf, others).

Check the prerequisites first. If the clone already exists, inspect its
version instead of a second clone.

```bash
node --version                                            # v22+ or stop
npm --version
git --version
git clone https://github.com/HefnySco/teamengage.git ~/teamengage
cd ~/teamengage && npm run deploy                         # deps + build + `te` on PATH
te --version
```

**Check:** `te --version` prints a version. See §2 if `npm link` fails.
For a trial only, run `te demo tasks` or `te demo pmo`. Open the printed
link and stop here. Do not connect the real project or start dispatch.

For a new project, replace the example path, workspace name and prefix.
Use an unused name and prefix. If the plans came from another machine,
use §4b instead. For multiple project folders, see §4a before import.
Explain that initialization creates local state and can update
`.gitattributes` in the parent Git repository.

```bash
task_folder="$HOME/code/Tasks"
workspace=myproject
te init --overlay --root "$task_folder" --name "$workspace" --prefix TK
```

**Check the approval mode before work starts.** A new project uses
`autonomy: solo`. Explain automatic acceptance (§7a). If the human wants
to decide every acceptance, have them select `strict` in the workspace
configuration. Preserve existing policies.

If the folder is empty, do not run import and do not approve an item.
Create a starter task first. Use a [sample task](docs/TASK-FORMAT.md).
For example, create `TASK-001-introduce-the-project.md`. Ask for one
paragraph that names the project, the first result and the test. Show the
text before you write the file. Continue with import after the file exists.

```bash
te import "$task_folder" --ws "$workspace"
```

**Check:** show the preview, including skipped files and ambiguities.
Resolve questions first. Apply only after explicit approval:

```bash
te import "$task_folder" --ws "$workspace" --apply
te validate --ws "$workspace"
te ui
```

**Check:** confirm the intended workspace and imported tasks on the board.
Keep the board link private. Follow §6 for the selected agents and their
permissions. Finish with a dry run, not a live agent run.

`te setup --agent <name>` connects each selected client in one step — it
also installs graphify (the code-graph tool te uses for impact hints) for
clients that have a graphify platform, unless `--no-graphify` is passed.
See §6.

---

## 0. Ask the human first (full setup / second machine)

Get these answers before running anything (don't guess):

1. **Task folder path** on this machine (e.g. `~/drone_engage/Tasks`).
2. **Is it already tracked by TeamEngage?** — on another machine, i.e. does
   the task folder's git repo already contain `.teamengage/workspace.yaml`?
   - **yes** → this is a *second machine*: you'll clone/pull and register.
   - **no** → this is the *first machine*: you'll create the workspace and
     the shared git repo.
3. **Git remote for the task folder** (e.g. `git@github.com:<owner>/<repo>.git`,
   private). If none exists yet and this is the first machine, ask the human
   to create an **empty private repository** and give you its SSH URL.
4. **A name for this machine** (e.g. `desktop`, `laptop`) — must differ from
   every other machine using the same plans.
5. Which **agents** will use it here: Claude Code, Devin/Windsurf, others.

## 1. Prerequisites

```bash
node --version        # must be v22 or newer
git --version
```

**Check:** Node ≥ 22 and git present. If Node is older, stop and tell the human.

Linux only — file watching needs enough inotify instances (IDEs use many):

```bash
cat /proc/sys/fs/inotify/max_user_instances     # 128 is too low with several IDEs open
```

If it is ≤ 256, tell the human to run (needs sudo — don't run it yourself):

```bash
echo 'fs.inotify.max_user_instances=1024' | sudo tee /etc/sysctl.d/60-inotify.conf && sudo sysctl --system
```

## 2. Install the tool

```bash
git clone https://github.com/HefnySco/teamengage.git ~/teamengage
cd ~/teamengage
npm ci
npm run build
npm link            # puts `te`, `teamengage`, `teamengaged` on PATH
```

If `npm link` fails on permissions, don't use sudo; use the full path instead
everywhere below:

```bash
te() { node ~/teamengage/dist/cli/main.js "$@"; }
```

**Check:** `te --version` prints a version.

## 3. Name this machine

```bash
mkdir -p ~/.teamengage
echo "name: <machine-name>" > ~/.teamengage/machine.yaml
```

**Check:** `cat ~/.teamengage/machine.yaml` shows the name from step 0.
Claims, events and History lines carry this name — it is how the human sees
which machine an agent worked on.

## 4. Connect the task folder

### 4a. First machine — create the workspace and the shared repo

The task folder must be a git repository with a private remote, so other
machines can share it:

```bash
cd <task-folder>
git rev-parse --show-toplevel 2>/dev/null || git init -b main
git remote -v        # no remote? → add the private repo the human created:
git remote add origin <private-ssh-url>
```

Then create the workspace **in overlay mode** (the task files stay where they
are; TeamEngage adds `.teamengage/` with its tracking state):

```bash
te init --overlay --root <task-folder> --name <workspace-name> --prefix <XX>
```

Open `<task-folder>/.teamengage/workspace.yaml` and add one project per
sub-folder that holds tasks (each gets an ID prefix), e.g.:

```yaml
projects:
  global:          { prefix: GL }
  mission_planner: { prefix: MP }
  webclient:       { prefix: WC }
ignore: [AGENTS.md, CLAUDE.md]
```

Import the existing task files, one project at a time — **dry run first**,
show the human the summary, then apply:

```bash
te import <task-folder>/global --project global            # dry run: what would be created
te import <task-folder>/global --project global --apply
```

This adds one `te: <ID>` line at the top of each task file — expected.

Have the human inspect the changes, commit the intended files and push
the task folder to its private remote. Do not push on their behalf.

```bash
cd <task-folder>
git status --short
```

### 4b. Second machine — clone and register

```bash
git clone <private-ssh-url> <task-folder-parent>     # or `git pull` if already cloned
grep '^name:' <task-folder>/.teamengage/workspace.yaml   # the workspace's name
te init --overlay --root <task-folder> --name <that-name>   # keeps workspace.yaml, registers it here
```

Do **not** run `te import` here — the items already exist in `.teamengage/`.

**Check (both cases):**

```bash
cat ~/.teamengage/workspaces.yaml      # lists the workspace with root = <task-folder>
te validate --ws <workspace-name>     # inspect the full report and exit status
```

## 5. Start the daemon

One daemon per machine, on `127.0.0.1:4747` (loopback only). Any `te`
command that needs it starts it in the background automatically (that's why
`te import` worked) — before installing the service below, stop that one:

```bash
[ -f ~/.teamengage/daemon.json ] && kill "$(node -e 'console.log(require(process.env.HOME+"/.teamengage/daemon.json").pid)')" 2>/dev/null; sleep 1
```

```bash
te daemon            # foreground — fine for a first test, Ctrl+C to stop
```

To keep it running, install a user service (Linux):

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/teamengaged.service <<EOF
[Unit]
Description=TeamEngage daemon
[Service]
ExecStart=$(command -v node) $HOME/teamengage/dist/daemon/main.js
Restart=on-failure
[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now teamengaged
```

**Check:**

```bash
curl -s http://127.0.0.1:4747/agent | head -3      # the agent protocol text
te status                                          # inbox counts for the human
te ui                                              # prints (and opens) the web UI URL
```

The web UI link contains a login token that changes on every daemon restart;
`te ui` always prints a fresh one.

## 6. Tell the agents how to work

Use [MCP or local HTTP](docs/AGENTS-SETUP.md) as the project requires.
The default MCP profile lacks `submit`. `te mcp --print-config coder`
prints a sample configuration. `te mcp` alone starts the server.

For Google Antigravity IDE and VS Code with Copilot, the per-editor guides
[docs/integrations/antigravity.md](docs/integrations/antigravity.md) and
[docs/integrations/vscode-copilot.md](docs/integrations/vscode-copilot.md)
carry a copyable first prompt and the current manual MCP steps — use the one
that matches the editor's host.

In the **task folder**, not the tool checkout, preview the protocol:

```bash
te agents-md
```

1. Inspect `AGENTS.md` and `CLAUDE.md` if present. Show the proposed changes.
2. After approval, insert the exact output once in `AGENTS.md`. Mark its
   boundaries with `<!-- TeamEngage begin -->` and `<!-- TeamEngage end -->`.
   On a later install, update only this block. If an older unmarked protocol
   exists, identify its boundaries first. Do not append a second copy.
3. For Claude Code, add `@AGENTS.md` to `CLAUDE.md` only if absent.
   Preserve all other imports, local rules and comments in both files.
4. Ask the human to include the instruction files in the workspace `ignore`
   list. Preserve other entries. Check `te agents-md --check --ws <workspace-name>`.
   Report stale global rules separately. Never overwrite a mixed instruction
   file to clear a warning.

### Skills (recommended)

Skills ship in `skills/`, same `SKILL.md` format for Claude Code and Devin:

| Skill | Use |
|---|---|
| `te-work` | implement / continue / pick up a task (hello → claim → log/ask → submit) |
| `te-review` | peer-review another session's submission (verdict / bounce) |
| `te-plan` | break a goal into tasks with one `propose` call |
| `te-tag` | tag untagged tasks with domains (plan → human's OK → apply) |
| `te-analysis` | read-only analysis of the task bank (stale drafts, blockers, order) |
| `te-ops` | run an ops playbook as an agent (start → `te ops exec` → evidence → stop at gates) |
| `te-as-human` | act as the human on a named scope — approve / answer / accept / reject to drive a task or a plan tree to done |
| `te-prune` | write done-item harvest answers and digests for `te prune --run` |

```bash
te skills --install      # links skills/te-* into every detected agent skills dir
                         # (~/.claude, ~/.config/devin, ~/.codeium/windsurf);
                         # a real dir there is moved aside to <name>.te-bak-<date>
te skills --check        # reports drift — a copied or stale skill dir
```

**Link, never copy.** A copied `SKILL.md` goes stale the day the repo moves
on and silently teaches agents an outdated protocol — that is how a reviewer
recorded `issues` where `ok` + `needs_human` was the documented verdict.
`te skills --check` catches it; `--install` fixes it without deleting
anything.

### graphify code graphs (recommended)

`te setup --agent <name>` also installs
[graphify](https://github.com/Graphify-Labs/graphify) — the code-graph tool
te uses for impact hints and code maps — when it is not on PATH already:
`uv tool install graphifyy` (or `pipx install graphifyy`; never sudo or a
system pip), then `graphify install --platform <p>` for the client.
Workspace scope adds `--project`. `--no-graphify` skips the whole step,
`--check` reports the version and skill state on its own line, and
`--uninstall` never runs `graphify uninstall` — that command removes
every platform at once, so the human runs it by hand. graphify stays
optional: with no `graphify` binary or no `graphify-out/graph.json`, te
behaves exactly as before.

### The team: `te run` (recommended)

Ask which agent CLI should **code**. The human can review the result or
select a **reviewer** with a different model. Verify that each selected CLI
is available. Merge only the selected roles into the `run:` block in
`~/.teamengage/machine.yaml`. The other settings below are examples:

```yaml
run:
  coder: devin -p --model swe-2-high --permission-mode accept-edits --
  reviewer: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits --allowedTools Bash Read Edit Write Glob Grep
  advisor: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits   # te advise --run writes the daily advice
  pruner: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits    # te prune --run writes done-item digests
  exclude_domains: [android]    # domains this machine never runs — a permanent admission gate
  nice: 10                      # CPU priority for agent processes — 0 = normal priority
```

`nice` is optional (default 10): every agent process `te run` and the
daemon dispatcher start runs under `nice -n <value>`, so builds and test
suites yield CPU to the daemon and the desktop. Set `nice: 0` to start
agents at normal priority; on a platform with no `nice` the agents start
as before and one note is logged.

`exclude_domains` is optional: an item tagged with a listed domain is
refused by admission on this machine, whatever the dispatch filter says —
use it for work this host cannot do (no Android SDK, no GPU). Absent or
empty means no gate.

`advisor` is optional too: `te advise --run` starts it once over the inbox
and `te advise` prints the advice it wrote — one recommendation per item
that waits for the human. It advises only; accept and approve stay yours.
Its model must differ from the model that submitted an item, the same rule
the reviewer follows.

`pruner` is optional too: `te prune --run --older 14d` starts it once over
the selected done items. It answers each item's lesson harvest and writes
its digest; the command then archives raw parts only for items that have a
digest. Its model must differ from the model that submitted an item.

**Check:** when a real draft exists, ask the human to approve it. Substitute
its ID and the workspace name in `te run --ws myproject --filter TK-0012 --dry-run`.
Confirm the workspace, coder and review route (`manual` when no reviewer is
configured). Read each reported setup gap before you continue: a missing
executable, missing skill links, a reviewer model conflict or missing Devin
write scope. If no task appears, follow the printed next step. Check the
status, dependencies and filter when the workspace already has tasks. The dry
run does not start a daemon. Without one, it reads the stored files directly.
It does not check sync freshness, and it does not prove the agent can sign in
or run tests. Leave the live run to the human. See
[team/README.md](team/README.md).

### Claude Code guard (recommended)

Enforces the rules even when an agent ignores the instructions (no hand
edits to `.teamengage/`, no changing `te:` lines, no moving files into
`done/`, no `git push` from the task folder):

```bash
te hooks --install          # merges into ~/.claude/settings.json, keeps other settings
```

Takes effect in new Claude Code sessions. `te hooks --uninstall` removes it.

### Dispatch: the daemon runs the team (optional)

`te run` works from a terminal. **Dispatch** runs the same loop inside the
daemon, so agents keep working with no terminal open. It is off by default.
Ask the human before turning it on, because it starts agent processes.

```bash
te dispatch status                      # on/off, live limit, filter, pause
te dispatch on                          # start the launcher
te dispatch pause [--kill] [reason]     # stop new picks; --kill also stops running agents
te dispatch block <ID> [reason]         # keep one item away from agents
te dispatch unblock <ID>
te dispatch reset <ID>                  # clear an item's failure and retry memory
te discover                             # re-attach agents still running after a daemon restart
```

- The live limit is `max_issues`. A selector filter narrows what is picked
  (`plan:TE-0212`, for example).
- `exclude_domains` under `run:` in `~/.teamengage/machine.yaml` is a
  permanent gate: an item tagged with a listed domain is never admitted on
  this machine, whatever the filter says.
- An item is refused after two failed runs, while it is blocked, or when no
  reviewer model differs from the coder's. The reason shows on its card.
- Dispatch state survives a daemon restart. Run `te discover` after one to
  re-attach agents that are still running.
- A claim with no live holder is released after `auto_release_after`
  (default 2 h; `0` turns this off).
- The web UI team page (`/ui#/team`) shows the floor plan: developers,
  dispatch desk, reviewers, and the human's desk.

### Devin / Windsurf

Add a short section to the global rules (`~/.codeium/windsurf/memories/global_rules.md`)
telling Devin that tasks in `<task-folder>` are tracked by TeamEngage, to read
`<task-folder>/AGENTS.md` first, and to use the skills above — `te agents-md
--global` prints the three-line pointer to paste; never copy the protocol
text itself into a global file (`te agents-md --check` finds stale copies).
Show the human the text before saving it.

Devin agents also need write scope to the repos and the shell commands a
coder runs. A `devin -p` session spawned in the task folder may write only
inside it; a claim that hands it a checkout from `repos:` or a git resource
is outside that scope, every write is refused, and its scope request is
rejected unanswered (print mode cannot prompt). The same goes for shell
commands — npm, npx, node, te, git (one `Exec(git <sub>)` rule per
subcommand — a bare `Exec(git)` would let `git -C … push` slip past the
`git push` deny, so git global flags are refused and the agent cds into
the repo instead) and curl to the daemon die on a refused tool call.
Grant the scope once — it computes `Write(...)` rules for every
repo the workspace can hand out, `Exec(...)` allow rules for the shell
commands, and `Exec(...)` deny rules for git push, sudo and rm -rf (a deny
always wins), then merges them into `<task-folder>/.devin/config.local.json`
(project-local, kept out of git):

```bash
te devin-scope --install      # writes <task-folder>/.devin/config.local.json
te devin-scope --check        # after repos:/resources: change — reports drift
```

**Check:** use the selected agent interface to read a known task brief.
Confirm the workspace and task ID. Do not claim a task as a setup test.
Do not copy session tokens into chat or evidence.

## 7. Daily sync between machines (tell the human)

One command carries the plans **and the code**:

```bash
te sync            # arriving at a machine, or any time: pull + push everything
te sync --leave    # before leaving a machine: hand its tasks over, then sync
```

- **Plans:** the task folder's repo is pulled (fast-forward, local edits
  stashed around it), committed and pushed.
- **Code:** for every git resource and every repo in `repos:`, the
  checked-out/base branch and every open task's `te/<ID>-*` branch is
  pulled and pushed through its upstream remote. Finished task branches
  that are already merged are deleted on the remote.
- **`--leave`** first releases this machine's in-progress tasks. Their
  worktrees are committed as WIP and their branches kept, so on the other
  machine the next claim resumes from the same commits. Tasks that are
  waiting or in review keep their claim; only their work is committed.
- Fast-forward only. A branch changed on both machines, or a checkout with
  uncommitted changes in the way, is reported. It is never merged or
  overwritten. Exit code 1 means something needs a look.
- In overlay mode code repos are usually not resources. List them in
  `.teamengage/workspace.yaml`, e.g. `repos: ["../*"]` (every repo next to
  the task folder) or `repos: [../de_mavlink, ../webclient]`.
- **Private vs public remotes:** set `sync_remotes: [origin_local, origin]`
  to make `te sync` use only those remotes, in that order. A repo with none
  of them is skipped, so a public `upstream` is never pushed. Without it,
  each branch's upstream remote is used.
- A repo whose submodule points at a commit no remote has is not pushed
  (the other machine couldn't fetch it). Push the submodule first.
- `te sync --dry-run` fetches and reports what it would do, changing nothing.
- **`sync: auto`** in `workspace.yaml`: the daemon pulls the plans repo before
  each claim, propose or ops lock, and pushes it after each change. Use it on
  a second machine so plan changes arrive without a manual sync. Code is still
  synced only by `te sync`.
- The web UI's **Sync → sync now** runs the same thing. Agents never sync or
  push; only the human does.
- **Superglobal workspace** (one per machine set, `te init --superglobal`):
  `te sync` pulls and pushes its plans repo too — it holds the shared
  `machines/` records every project workspace merges against. After the
  per-project copies exist, run `te superglobal import` once: it is a dry
  run by default, prints the fields where the copies disagree, and with
  `--apply` (or `--choose <id>.<field>=<workspace>` for each conflict)
  writes one base `machines/<id>.machine.md` per machine into the
  superglobal workspace and rewrites each project's copy as an overlay
  (apps, folders, databases, deploy edges, project rules). It refuses
  while any involved plans repo has uncommitted changes, validates the
  merged result, and commits each repo — it never pushes.

## 7a. Solo autonomy (optional)

New projects from `te init` use `autonomy: solo`. After an `ok` review,
the daemon can accept work after `auto_accept_after` (30 min by default),
unless an acceptance rule holds it back. Demos use `strict`. Check the
actual policy for an existing workspace. One machine does not require solo
autonomy. Keep `strict` when the human wants to decide every acceptance.

## Parity gate (kernel changes)

Every change to the TeamEngage kernel must keep one gate green:
`npm run parity` runs typecheck, lint, the unit tests, the
characterization tests, the build and the e2e harness, in that order,
and prints a PASS/FAIL line for each part. A task that changes the
kernel — `src/core`, `src/daemon`, `src/mcp`, `src/agent` — must show a
green `npm run parity` in its evidence before it goes to review — this
is the rule that no feature gets lost.
`scripts/pre-push` runs the same gate as a git pre-push hook; install
it once per clone with
`cp scripts/pre-push "$(git rev-parse --git-path hooks)/pre-push"`.

Other tasks use the fast gate `npm run parity:fast`: typecheck, lint
and the unit tests related to the changed files (vitest `--changed`
against the merge base; the full unit suite runs when no base is
found or no related test files exist, and a run that executed zero
test files fails). No build, no characterization, no e2e — it is the
default check for a normal task. A nightly full `npm run parity` keeps the
whole gate honest: the human adds it once as a schedule node —

```bash
te schedule new nightly-parity.yaml    # template: te schedule --help shape
```

with `cadence: 24h` and a template item whose check runs
`npm run parity`. The daemon spawns one run per cadence; nothing in
`.teamengage/` is edited by hand.

## Updating the tool later

```bash
cd ~/teamengage && git pull && npm ci && npm run build
systemctl --user restart teamengaged      # or stop/start `te daemon`
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| web UI shows `{"error":"unauthorized"}` | the daemon restarted; open a fresh link from `te ui` |
| `EMFILE: too many open files, watch` | inotify limit — see step 1 |
| `te: command not found` | `npm link` didn't run or isn't on PATH — use `node ~/teamengage/dist/cli/main.js` |
| `no plans repo with workspace.yaml under …` | wrong `--root`, or the task folder wasn't pulled yet |
| an agent says `plans behind upstream` | `git pull` in the task folder, then `hello` again |
| a task file isn't shown / "untracked task file" in the inbox | it has no `te:` line — `te import <file> --project <p> --apply`, or add it to `ignore:` |
| `systemctl --user restart teamengaged` shows SUCCESS but an old build keeps serving the board | a daemon that is not the service (e.g. from a worktree) holds the port — the service now stops it on start; when the unit still fails, the journal names the holder pid and exe to kill by hand |

## Never

- put plan data (`.teamengage/`, task files) into the tool repository;
- push the task folder or any other repository on the human's behalf;
- run `te import` again on a machine whose plans came from git;
- edit files under `.teamengage/` by hand — use `te` / the web UI / the agent API;
- run commands with `sudo` — hand those to the human.

More: `docs/DESIGN.md` (concepts), `docs/AGENTS-SETUP.md` (agent protocol
details), `docs/TASK-FORMAT.md` (task file format).
