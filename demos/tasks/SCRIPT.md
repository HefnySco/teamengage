# Tasks demo script

This script shows three light coding tasks. Three coder agents work at the same time. One agent asks the human one question. A different model reviews each submission. The human accepts the finished work.

## Prepare the machine

1. Open `demos/tasks/machine.example.yaml`.
2. Check these settings:
   - `run.coder`: `devin -p --model swe-2-flash-medium --permission-mode accept-edits --`
   - `run.reviewer`: `claude -p "$TE_PROMPT" --model haiku --permission-mode acceptEdits --allowedTools Bash Read Edit Write Glob Grep`
   - `run.concurrency`: `3`
   - `run.fix_rounds`: `1`
3. Keep the coder model and the reviewer model different.
4. Do not merge this file into `~/.teamengage/machine.yaml`. `te demo` copies it into the isolated demo instance.
5. Run `node --test` in `demos/tasks/repo`.
6. Expect four passing tests.

Say: "The seed project is small and green. The demo has its own machine settings, its own daemon, and a fast coder with a different fast reviewer."

## Present the demo

### 1. Start the demo workspace

Do:

```bash
te demo tasks
```

If the demo already exists, do:

```bash
te demo tasks --reset
```

Expect the terminal to print:

- `demo 'tasks' ready`
- `workspace 'demo_tasks' registered in the demo instance — 3 items`
- a demo-home path
- a `demo shell` export line
- a team-page link on the demo instance

Copy the printed `demo shell` export line. Run it in the terminal that you use for `te` commands in this demo.

Say: "TeamEngage copied a complete tiny workspace. The workspace has a seed repo and three ready tasks. It runs in a separate demo daemon, so the real workspaces stay untouched."

Expected team page view: none yet. Open the link in the next step.

### 2. Open the team page

Do: open the printed team-page link in the browser. If another workspace opens, select `demo_tasks` in the workspace menu.

Expected team page view:

- the developers room has no live coder seat
- the reviewers room has no live reviewer seat
- the dispatch front desk is off
- the front-desk queue is empty
- your desk says all clear

Say: "The three tasks are ready. No agent has started yet. The human gates are still on."

### 3. Start three agents

Do:

```bash
te dispatch on --max 3 --ws demo_tasks
```

Run this command in the terminal that has the printed `demo shell` export. Without that export, `te` would talk to the real daemon. The short form `te dispatch on --max 3` also works because the demo instance has only this workspace.

Expected terminal view: dispatch is on with a maximum of three issues.

Expected team page view:

- the dispatch front desk turns on
- the front-desk queue first shows TD-0001, TD-0002 and TD-0003
- up to three coder holograms appear in the developers room
- the TD cards move from the front-desk queue to coder desks
- your desk stays clear at first

Say: "Now the daemon starts the coders. The tasks touch different files, so the overlap guard lets all three run together."

### 4. Wait for the planned question

Do: watch the floor. Do not answer yet.

Expected team page view:

- TD-0003 moves to your desk as a question
- the question text is "Round displayed conversion results to 2 or to 3 decimals?"
- TD-0001 and TD-0002 stay with their coders, or move towards review
- your desk shows one question

Say: "This question is part of the demo. The agent stopped because the task told it to ask before editing."

### 5. Answer the question on your desk

Do:

1. Select the lightning button on the TD-0003 question card.
2. Select `3 decimals` or `2 decimals`.
3. Select answer.
4. Confirm the answer.

Expected team page view:

- the TD-0003 question leaves your desk
- TD-0003 returns to a coder desk
- your desk question count returns to zero

Say: "The answer goes back to the same claim. The coder continues with the chosen precision."

### 6. Watch the reviews

Do: watch the developers room, the reviewers room and your desk.

Expected team page view:

- finished coder seats clear their task cards
- reviewer holograms appear in the reviewers room
- TD cards move through review
- accept cards collect on your desk
- the AI review line shows the reviewer verdict on each accept card

Say: "The reviewer is a different model. It checks the evidence before the human accepts the work."

### 7. Accept the three items

Do for each accept card:

1. Select the lightning button.
2. Read the AI review line.
3. Select accept.
4. Confirm the accept.

Expected team page view after each accept:

- the accept card leaves your desk
- the item becomes done
- the number of accept cards on your desk decreases by one

Expected team page view after all three accepts:

- TD-0001, TD-0002 and TD-0003 are done
- your desk says all clear
- no coder seat holds a TD card
- no reviewer seat holds a TD card

Say: "The human made the final decision. The demo used strict mode, so every accept stayed with the human."

### 8. Stop dispatch

Do:

```bash
te dispatch off --ws demo_tasks
```

Run this command in the terminal that has the printed `demo shell` export. The short form `te dispatch off` also works because the demo instance has only this workspace.

Expected team page view:

- the dispatch front desk turns off
- no new agent starts
- your desk stays clear

Say: "The demo is complete. Dispatch is off, so no more agents start."

### 9. Reset for the next run

Do:

```bash
te demo tasks --reset
```

Expected terminal view: the demo is ready again with three items.

Expected team page view after the reset and the demo-instance restart:

- the dispatch front desk is off
- the front-desk queue shows TD-0001, TD-0002 and TD-0003 again
- your desk says all clear

Say: "The reset recreates only the throwaway demo workspace and restarts only the demo instance. The tool installation, the real daemon, and the real workspaces stay unchanged."
