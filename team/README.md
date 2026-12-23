# team/ — your agent team is two commands

`te run` is the team. It needs two agent CLIs on this machine, set in
`~/.teamengage/machine.yaml`:

- a **coder**, which implements a task and submits it
- a **reviewer** (optional), which checks the submission against the task's
  acceptance before you see it
- an **advisor** (optional), which `te advise --run` starts once over the
  inbox — it reads what waits for you and writes one recommendation per
  item (`te advise` prints them). It never accepts, approves or drops.
- a **pruner** (optional), which `te prune --run` starts over selected done
  items — it answers each item's lesson harvest and writes its digest before
  the fixed pass archives the raw parts.

```yaml
name: work-pc
run:
  coder:      # ordered entries: the first command of a sufficient tier is the default
    - command: claude -p "$TE_PROMPT" --model claude-opus-5-6 --permission-mode acceptEdits
      tier: heavy
    - command: devin -p --model swe-2-1-high --permission-mode accept-edits --
      tier: heavy
    - command: devin -p --model swe-2-flash-medium --permission-mode accept-edits --
      tier: standard
  reviewer:   # ordered: the first command is the default, the rest are backups
    - claude -p "$TE_PROMPT" --model claude-sonnet-5-6 --permission-mode acceptEdits --allowedTools Bash Read Edit Write Glob Grep
    - devin -p --model swe-2-1-high --permission-mode accept-edits --
  advisor: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits
  pruner: claude -p "$TE_PROMPT" --model sonnet --permission-mode acceptEdits
  concurrency: 1   # agents at once
  fix_rounds: 1    # an "issues" review goes back to the coder this many times
```

`coder` accepts one command or an ordered list of entries. Each entry has a
`command` and can have a `tier`. `te run` and dispatch put the lowest
sufficient tier first. Entries of the same tier keep the file order. When one
coder command fails repeatedly, only that command goes down. A backup of the
same sufficient tier can start instead. A weaker coder never starts a
higher-tier task as a backup. The coder role is down only when every entry is
down. Coder entries in `workspace.yaml` under `dispatch.agents` take priority
over this `machine.yaml` list in the daemon dispatcher. They do not apply to
`te run`; `te run` reads the `machine.yaml` list.

`reviewer` accepts one command or an ordered list. `te run` and dispatch use
the first entry that the model-family rule and `review_models` permit for the
item. When one reviewer command fails twice on the same item, dispatch tries
the next permitted entry for that item before it writes the item's
`dispatch_blocked`. This exhaustion is item-local: the command can still
review other items, and only its own repeated failures mark it down. When
every permitted reviewer has exhausted its two item runs, the accumulated
failed runs can block it under the normal item breaker. A down reviewer with
fewer than two failures on the item can still retry there. The item waits for
its recovery or for another unexhausted permitted reviewer. It does not take
the automatic block. A reviewer already exhausted on that item does not start
again while it waits. If an automatic block breaks this rule, a later dispatch
sweep lifts it. A `dispatch_blocked` record set by hand is never lifted
automatically.
When one reviewer command fails repeatedly, only that command goes down. A
permitted backup can start instead. The reviewer role is down only when every
entry is down. The repair sweep reads reviewer failure memory on its own
machine. That memory is not shared. A dispatcher on a second machine can
treat every reviewer as untried and lift a valid automatic block. This is a
known multi-machine limit.
Reviewer entries in
`workspace.yaml` under `dispatch.agents` take priority over this
`machine.yaml` list in the daemon dispatcher and in `te run`. When one or
more reviewer entries are present, both paths use that ordered list. A legacy
`te run` command there is ignored. When no reviewer entry is present, both
paths read this `machine.yaml` list.

Use a different model family for the reviewer than for the coder: the point
is a second opinion. Three models are in play: the **coder** model (the
`coder:` command in `machine.yaml`), and two **reviewer** models named in
`review_models` in the workspace's `workspace.yaml` — `deep` for items at or
above `deep_from_tier` (default heavy), `quick` for lower items. The coder
model family must differ from both reviewer model families — the daemon
refuses a review from the submitter's model family. The two reviewers run as
the `lens-deep` and `lens-quick` agent files (`model:` line in each), or as
two `reviewer` commands routed by item tier — `scout` sends a heavy item to
`lens-deep` and a lighter item to `lens-quick`. With `review_models` unset
only the different-family rule applies and one reviewer is enough. The
advisor keeps the existing different-model rule — it may not advise on an
item its own model submitted. Each command gets its prompt as the last
argument, or wherever you write `"$TE_PROMPT"`. Use `"$TE_PROMPT"` when a flag takes a
list of values, like Claude's `--allowedTools`, or the prompt ends up in
that list. Any CLI that takes a prompt and can run
`curl` and `git` works.

## What `te run` does

```
ready task ─▶ coder (claim → work → submit) ─▶ reviewer ─ ok ─────▶ you accept
                ▲                                  │                (solo: auto after 30m)
                └──── fix (fix_rounds times) ◀── issues
coder asks a question ─▶ you: te answer ─▶ next te run resumes it
```

It stops when only you can move things forward and prints what needs you.
Leave it running with `te run --watch`; in another terminal,
`te wait --notify` pings you when something needs you.

Agents still do every state change themselves over the daemon's HTTP
interface (`curl http://127.0.0.1:4747/agent`), with the same claims, target
locks and evidence as a session you start by hand. `te run` opens each
agent's session and closes it when the process exits. Work sent back with issues
or abandoned goes back to `ready` and doesn't sit on a dead claim.

Agents need the `te-work` and `te-review` skills (`skills/`, linked during
install; see [AGENTS.md](../AGENTS.md)). The advisor needs `te-advise`; the
pruner needs `te-prune`.

## Check the first task before you spend a model call

Run the dry run with an explicit item filter:

```bash
te run --ws myproject --filter TK-0012 --dry-run
```

The check is local and read-only. It starts no agent, spends no model credit
and writes no configuration. It uses a running daemon's live board when one
answers; otherwise it reads the stored files itself and does not start the
daemon. It names the selected workspace, the first runnable item, the item
inputs, the working directory, the log directory and any target locks. It
also separates setup gaps from task-selection gaps:

- the workspace root or configuration is invalid — repair it or run `te validate`;
- no `run.coder` — set it in `~/.teamengage/machine.yaml`;
- the coder or reviewer executable is missing — install it or fix the command;
- no reviewer — the submission waits for your manual review;
- the reviewer model family matches the coder model family — choose a different reviewer model;
- a skill link or Devin write scope is missing — run the install command the
  check names.

An empty workspace names the starter-task path instead:
`<task-folder>/TASK-001-introduce-the-project.md`. Create one small task
file, preview the import, apply it after you check the preview, and approve
the real ID it receives. The dry run still does not prove that the agent can
sign in, write code or run tests. It also does not fetch or check sync state.
Run the live command only after you accept that limit:

```bash
te run --ws myproject --filter TK-0012
```

## `te advise` — the daily advice

`te advise --run` starts `run.advisor` once over the inbox: it reads each
entry, checks it against its evidence, and stores one recommendation per
item. `te advise` prints them — one group for each recommended action
(accept, approve, drop, answer, keep), the items with no advice last. Each
decision stays yours: the advisor recommends, you accept, approve or drop.
The daemon stores the texts; it never calls a model API.

## `te prune --run` — digest old done items, then archive their raw parts

`te prune --run --older 14d` starts `run.pruner` once with the selected done
items. For each item the pruner answers the harvest question first (`none`
is a legal answer; a real answer becomes a pending lesson), writes the
five-field digest, and continues after a failure. The command then runs the
fixed mechanical pass only on items that have a digest, prints before/after
characters, and makes one plans-repo commit. An item whose digest failed
keeps its full record.

## `te dispatch` — the daemon runs the team

`te run` works while your terminal is open. `te dispatch` runs the same
pick–spawn–review loop inside the daemon, so agents keep working with no
terminal open — and applies the same admission gates (`dispatch_blocked`,
`max_attempts`, takeover grace, reviewer model rules) to every pick.

```bash
te dispatch on [--max <n>] [--filter <expr>]   # start dispatching
te dispatch off                              # stop starting new items
te dispatch status                           # live state — issues, filter, runs
```

- `--max <n>` caps the live issues at once — dispatched children plus live
  local `in_progress` claims (`max_issues` in `workspace.yaml`).
- `--filter <expr>` narrows what gets picked (e.g. `"SE-01xx:inreview,
  Plan PL-1032:ready, -SE-0105"`).
- `te dispatch pause [--kill] [reason]` stops new starts — `--kill` also
  stops running children; `te dispatch resume` lifts the pause.
- `te dispatch block <id>` keeps one item away from agents until
  `unblock`; `reset <id>` clears its tried/fix/failure memory;
  `stop <id> [--release]` ends one running child.

Defaults live in `workspace.yaml`:

```yaml
dispatch:
  enabled: false
  max_issues: 2
  filter: "SE-01xx:inreview, Plan PL-1032:ready"
```

The web UI's team page (`/ui#/team`) shows the ops floor — developers, the
dispatch desk, reviewers and your desk — with the same levers per item.
Logs land in `~/.teamengage/runs/<workspace>/dispatch-<item>-<mode>-*.log`.

## Two machines

`te run` works on the machine you run it on. Before you leave:

```bash
te sync --leave
```

Unfinished tasks are released, with their work committed to their branches,
and everything is pushed. On the other machine, `te sync` and then `te run`
carry on from those branches.
