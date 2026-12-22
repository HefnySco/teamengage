<p align="center"><img src="web/logo.svg" alt="TeamEngage" width="360" /></p>

# TeamEngage

**A storyboard for one developer and their AI team.**

You plan the story; your AI agents — Claude Code, Devin, Gemini, Cursor,
on one machine or several — pick up the scenes, work them, and hand them back
for your review. TeamEngage is the board in between: everyone sees the same
plan, nobody takes the same task twice, nothing is "done" until you say so.

```
 you: plan · approve · answer · accept          agents: next → claim → log / ask → submit
            ╲                                                 ╱
             ╲──────────▶  TeamEngage board  ◀───────────────╱
                draft → ready → in progress → in review → done
```

Under the board is a general **human-in-the-loop decision engine**: an
agent proposes, a second model reviews, you (or a mandate you signed)
decide, and every step is kept as an audit trail and turned into lessons.
Code work is the first domain. Other domains plug in as **packs** — the
repo ships packs for tasks, company strategy, a programme office (PMO) and
a personal "what to do now" Focus tool.

<p align="center"><img src="docs/screenshots/team.png" alt="The ops floor — coders at their desks, the dispatch desk with its capacity ring, and the reviewers" /></p>
<p align="center"><i>The ops floor: developers on the left, dispatch's capacity ring in the middle, reviewers on the right — every live agent as a hologram, with its task cards, an elapsed timer and a live log tail.</i></p>

| Board — every task, by status | Plans — epics & megaplans, progress % | Graph — dependencies as a diagram |
|---|---|---|
| ![Board view](docs/screenshots/board.png) | ![Plans view](docs/screenshots/plans.png) | ![Graph view](docs/screenshots/graph.png) |
| ![Inbox view](docs/screenshots/inbox.png) | ![Metrics view](docs/screenshots/metrics.png) | ![Sync view](docs/screenshots/sync.png) |
| *Inbox — questions, reviews, accepts waiting on you* | *Metrics — scorecard per agent, tier and model* | *Sync — plans & code between machines* |

### Your day with it

```bash
te approve TK-12 TK-13      # (or on the board) these tasks may be worked
te run --dry-run            # check the setup and name the first task — nothing starts
te run                      # your coder agent implements, your reviewer checks;
                            # stops with "needs you: TK-13 asks …, TK-12 review ok"
te answer TK-13 "use port 5760"
te run                      # picks TK-13 up where it stopped
te accept TK-12             # merges its branch locally (never pushes)

te sync --leave             # leaving work: hand tasks over, push plans + code
te sync                     # at home: pull it all, then te run carries on
```

The dry run is a local readiness check. It names the workspace, the first
runnable item, the coder and review route, the working directory, the log
directory and any target locks. It reports an invalid workspace root, a
missing coder, an executable outside `PATH`, missing skill links, a reviewer
model conflict and missing Devin write scope. An empty workspace receives a
starter-task path instead of an approval command for an item that does not
exist. It starts no agent, spends no model credit and changes no
configuration. It uses a running daemon when one answers, but never starts
the daemon for the check. It does not fetch or check sync state. It does not
prove that the agent can sign in or run tests.
See [team/README.md](team/README.md#check-the-first-task-before-you-spend-a-model-call).

`te wait --notify` blocks until something needs you, so you can leave
`te run --watch` running and get pinged.

### Dispatch and the team page

`te run` runs in your terminal. **Dispatch** runs the same loop inside the
daemon, so agents keep working when no terminal is open. It is off until
you turn it on:

```bash
te dispatch on|off|status                  # start or stop the daemon's launcher
te dispatch pause [--kill] [reason]        # stop new picks; --kill also stops running agents
te dispatch push <ID>                      # queue one item past the filter, one-shot
te dispatch block <ID> [reason]            # keep one item away from agents
te dispatch stop <ID> [--release]          # stop one running agent, keep the rest
te dispatch unblock|unpush|reset <ID>
te dispatch report                         # what each agent does now, and why dispatch is idle
te discover                                # re-attach agents still running after a daemon restart
```

Dispatch honours a live limit (`max_issues`) and a selector filter
(`--filter`, for example `plan:TE-0212`). It refuses a pick when the item
has already failed twice, is blocked, or has no reviewer that differs from
the coder — and the team page shows the refusal reason on each card.
`run.coder` accepts one command or an ordered list of entries with a command
and an optional tier. `te run` and dispatch put the lowest sufficient tier
first, keep same-tier entries in file order, and use a backup only when the
default command fails. A weaker coder never starts a higher-tier task as a
backup. `run.reviewer` accepts one command or an ordered list. The first
entry is the default. Later entries are backups. `te run` and dispatch use
the first reviewer the model rules permit for each item. A failed coder or
reviewer command does not take its whole role down while a backup is still
up. Dispatch state (on/off, limit, filter, pause, failures) survives daemon
restarts. A claim with no live holder is released automatically after
`auto_release_after` (default 2 h; `0` turns this off). Agents start at a
lower CPU priority (`run.nice`, default 10), so builds do not slow the
desktop.

The web UI's **team** page (`/ui#/team`) shows the same state as a floor
plan: developers at their desks, the dispatch desk with its capacity ring,
the reviewers, and your own desk, where you answer questions and accept
work inline. Each running agent's card shows an elapsed timer and a live
tail of its run log; the log dialog also carries the holder chat, so you
can message the agent and read its ack in place. Planner and ops sessions
wear their own colours. A seat stays on the floor only while its agent is
there, or when the agent
left work behind (a held claim, a failed run). The page updates live over
one shared event stream per browser.

On your desk:

- **recommend** — on a question card, the advisor (`run.advisor`) reads
  the question and suggests an answer with its reason. Nothing is sent
  until you press OK (or edit the text first).
- **act as me** — hand your seat to an agent inside limits you set: a
  **mandate**. See below.

### Mandates: let an agent sit in your seat

A mandate (`M-NNNN`) turns a plain request — *"finish the Focus plan;
answer the coders and approve the follow-ups"* — into hard limits:

| Field | Meaning |
|---|---|
| request | your goal in plain words; the steward reads it to decide |
| scope | which items — the same selector as the dispatch filter (`plan:TE-0626`, `TE-0630 TE-0631`, `#web`) |
| powers | what it may do: `approve`, `answer`, `accept`, `reject`, `hold`, `block`, `unblock`. `drop`, `delete`, `rollback` and `push` are never grantable |
| escalate | powers that still come back to you (`all` sends every decision to you) |
| budget | `max_runs`, `max_hours`, `max_cost` — the mandate ends itself when one runs out |
| stop | `no_progress`: hold an item that comes back this many times |

Nothing happens until you confirm it. While it is active, dispatch wakes a
**steward** (`run.steward` in `machine.yaml`) at each decision point in the
scope — a question, a review verdict, a draft to approve, a blocked or
stuck item. The steward makes one decision and exits. The kernel checks
every decision against the mandate and refuses the rest with a reason; a
steward whose model matches the item's coder or reviewer may only advise.
Each action is logged "under M-NNNN". Start one from the team page or with
`te mandate propose|confirm|pause|end`.

### Why it helps

- **Agents get fed, you get asked.** `te run` starts the agent CLIs you
  configured on each ready task, sends every submission to a reviewer model,
  and sends `issues` back for a fix. It only stops for you: questions,
  accepts, new plans.
- **Watch them work.** The ops floor shows every live session at a desk —
  coder, reviewer, planner — with its task cards, an elapsed timer and a
  live log tail.
- **Your task files stay yours.** It tracks an existing folder of Markdown
  task specs in place (one `te:` line per file).
- **No two agents on the same work.** An agent *claims* a task before it
  touches code. Claims lock the task's target paths and show up on every
  machine.
- **Nothing is done until you say so.** Agents *ask* instead of guessing and
  *submit* with evidence; you accept or reject.
- **Two machines, one workbench.** `te sync` carries the plans *and* the
  code (accepted merges, open task branches) between home and work, using
  your own git remotes. It only fast-forwards and never merges behind your
  back. With `sync:auto`, the daemon also pushes plan commits as they happen.
- **Solo mode.** With `autonomy: solo`, an `ok` review is accepted
  automatically after `auto_accept_after` (30 min by default), unless an
  accept rule holds it back. Strict mode keeps every accept with you.
- **Playbooks for ops work.** `te ops` runs named playbooks with gates. An
  agent runs the steps and records evidence, and stops at each gate for you.
- **Team memory and rules.** Lessons, preferences and rules are records
  you approve. Each agent gets the ones that match its task at claim time,
  on every machine (`te memory`). A rule can carry a check that enforces it.
- **Daily advice.** `te advise --run` starts an advisor model over your
  inbox; it recommends accept, approve, drop or an answer for each waiting
  item. You decide — one click per row on the advice page.
- **Time-driven work.** `te delay` holds a task until a time, `te remind`
  pins a reminder in your inbox, `te schedule` spawns a fresh item on a
  cadence (nightly validate, weekly checks).
- **Small context for done work.** `te prune` archives the mechanical
  records of done items after an agent wrote a short digest
  (`run.pruner`); briefs serve the digest, the archive stays readable.
- **Folders and views.** File items, ideas, discussions and plans into
  folder trees (`te folders`); packs declare their own board, tree and list
  views.
- **Apps on machines.** `te apps matrix|diff` compares what is installed
  where — binary hash, version, libraries, config — for ops work.
- **English and Arabic.** Every screen and the demo content switch with the
  E/ع control in the nav bar.
- **Searchable history.** `te search`, `te history`, `te digest` and
  `te metrics` answer what was done, what changed a file, and what got stuck.

### Packs, demos and instances

A **pack** declares a domain on the kernel: its types, statuses, actions,
views, screens and skills. One machine can run several packs; items route
by their ID prefix, and each brief states the pack, the type and the
allowed actions. See [docs/MULTI-PACK.md](docs/MULTI-PACK.md) and
[docs/KERNEL.md](docs/KERNEL.md).

Try a pack in a throwaway workspace with its own daemon and port — your
real workspaces are never touched:

```bash
te demo --list
te demo tasks        # the agent floor: parallel tasks, a question, review and accept
te demo strategy     # a company strategy tree with pillars, KPIs and a human gate
te demo pmo          # a programme office with a live programme
te demo focus        # one person's "what do I do now?" — capture, Now?, focus mode
```

Each demo prints its team-page link. See [demos/README.md](demos/README.md).

A pack can also run as its own **instance**: a separate home, port and
daemon. `te-pmo` ships as one example (`~/.teamengage-pmo`, port 4748) —
`te-pmo ui`, `te-pmo status`, or any `te` command against that instance.

### Quick start

**Let your agent install it.** Paste this into Claude Code, Devin or any
coding agent:

> Install TeamEngage for me on this machine, following the solo fast path in
> https://github.com/HefnySco/teamengage/blob/master/AGENTS.md

In **Google Antigravity** or **VS Code with GitHub Copilot**, use the editor
version of the same prompt — it also registers the local MCP server and ends
in a read-only check:
[docs/integrations/antigravity.md](docs/integrations/antigravity.md) ·
[docs/integrations/vscode-copilot.md](docs/integrations/vscode-copilot.md)

Or by hand:

```bash
git clone https://github.com/HefnySco/teamengage.git ~/teamengage
cd ~/teamengage && npm run deploy                     # deps + build + `te` on PATH

te init --overlay --root ~/code/Tasks --prefix TK --repos '../*'   # track a task folder; sync the repos beside it
te import ~/code/Tasks --apply                        # tag the task files (dry run without --apply)
$EDITOR ~/.teamengage/machine.yaml                    # uncomment run: — coder + reviewer (+ advisor, steward)
te run --dry-run                                      # readiness + first task; nothing starts
te ui                                                 # the board
```

Any `te` command starts the daemon. `npm run autorun` keeps it running
across logins (a systemd user service).

To try the free business example without a TeamEngage account or a model
call, run `te demo strategy` and open the printed local link. It starts a
separate demo workspace for the fictional Fableline Robotics company. Inspect
its pack definition in [demos/strategy/packs/strategy/pack.yaml](demos/strategy/packs/strategy/pack.yaml).
TeamEngage is free for personal and commercial use under the
[MIT license](LICENSE). Optional agent CLIs can send work to their model
providers, and those providers can charge their own fees.

### Versioned archive check

The source checkout remains the contributor install. CI also builds the npm
archive and installs it in an empty directory with an isolated home on
`ubuntu-latest` with Node.js 22. Run the same local smoke test with:

```bash
npm ci
npm run build
npm run package:smoke
```

The smoke output records the package version, archive name, SHA-256 checksum,
exact install command it used, exact removal command and tested platform. The
checksum belongs in that output because adding it to this README would change
the next archive. For version 3.7.6 the install and removal commands have this
shape:

```bash
mkdir -p /tmp/teamengage-install /tmp/teamengage-home
npm install --prefix /tmp/teamengage-install --ignore-scripts --prefer-offline --no-audit --no-fund --no-save ./teamengage-3.7.6.tgz
HOME=/tmp/teamengage-home TEAMENGAGE_HOME=/tmp/teamengage-home /tmp/teamengage-install/node_modules/.bin/te --version
rm -rf /tmp/teamengage-install /tmp/teamengage-home
```

The smoke test does not publish the archive and does not change user settings.
Its demos, daemon homes and workspaces stay inside the isolated temporary
home. The npm cache stays outside that home so the smoke reuses the packages
that `npm ci` already verified; `--prefer-offline` prefers those cached
packages. Set `TEAMENGAGE_SMOKE_NPM_CACHE` to use another npm cache.

**Second machine:** make the task folder a git repo with a private remote
and push it. On the other machine, clone it and the code repos, run
`te init --overlay --root <same folder>`, then `te sync`. See
[team/README.md](team/README.md) for the agents.

**Setting it up on a machine, or asking an agent to?** Follow
[AGENTS.md](AGENTS.md) — step-by-step install, first/second machine, daemon
service, agent rules, skills, troubleshooting. Written for AI agents, readable
by humans.

More: [wiki/ARCHITECTURE.md](wiki/ARCHITECTURE.md) (how it works) ·
[docs/DESIGN.md](docs/DESIGN.md) (concepts and state machine) ·
[docs/KERNEL.md](docs/KERNEL.md) (the kernel and packs) ·
[docs/AGENTS-SETUP.md](docs/AGENTS-SETUP.md) (agent protocol) ·
[docs/TASK-FORMAT.md](docs/TASK-FORMAT.md) (task file format) ·
[docs/OPS.md](docs/OPS.md) (ops playbooks) ·
[docs/FEATURES.md](docs/FEATURES.md) (feature inventory) ·
[docs/README.md](docs/README.md) (every doc).

## Requirements

- Node.js >= 22
- git; rsync + ssh only for ssh/folder resources

## Develop

```sh
npm ci          # install
npm run build   # compile TypeScript to dist/ and bundle the web UI
npm test        # vitest
npm run lint    # eslint
npm run dev     # tsc --watch
npm run parity  # the gate every kernel change keeps green:
                # typecheck, lint, unit, characterization, build, e2e
```

`cp scripts/pre-push "$(git rev-parse --git-path hooks)/pre-push"` runs the
parity gate before each push.

## Layout

```
src/core        pure model: schema, parser, addressing, index, state machine,
                claims, validation, packs, mandates, dispatch selector,
                memory and rules, ops, clock, metrics
src/daemon      single-writer daemon: store, watcher, HTTP server, sessions,
                human API, SSE
src/daemon/dispatch  the daemon's agent launcher: admission, caps, steward runs,
                persisted state
src/daemon/sync te sync: plans repo + code repos between machines, claim reconciliation
src/packs       built-in packs (teamengage tasks, ops, apps, brainstorm)
src/mcp         MCP Streamable HTTP server, agent tools, human-seat tools, stdio shim
src/agent       plain-HTTP agent API (/agent/*) over the same tool handlers
src/cli         `te` and `te-pmo` commands
src/resources   git / ssh / folder / url resource drivers
src/import      importer for existing Markdown task folders
web/            human web UI, served by the daemon (board, plans, team floor,
                inbox, advice, metrics, pack screens on a shared screen kit)
skills/         agent skills: te-work, te-review, te-plan, te-tag, te-analysis,
                te-discuss, te-ops, te-advise, te-prune, te-as-human
demos/          demo workspaces: tasks, strategy, pmo, focus (te demo <name>)
team/           te run setup: coder, reviewer, advisor, steward agent CLIs
docs/           design, kernel, protocol, task format, ops
wiki/           how it works — processes, data flow, source map
```

Task files in overlay workspaces follow `docs/TASK-FORMAT.md` (`te template`).

## License

MIT — free to use, modify and redistribute, including commercially; just keep
the copyright notice. See [LICENSE](LICENSE).
