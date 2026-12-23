# te-work — MORE: the rare paths, on demand

The main path is in SKILL.md. Open this file when you hit one of these:
a refused or stale claim, session details, folded briefs, notes, the
plain-English version, attachments, mail, peer questions, reviewing
another's submission, lessons, repo context, giving a task back.

## Connecting by hand (when `start` is not enough)

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
T=$(curl -s -X POST $B/hello -d '{"agent":"<your-name>","model":"<model-id>","label":"<task-id>"}' | tee /dev/stderr | sed -n 's/^token //p')
H="X-TE-Session: $T"
```

Keep `agent` your **stable name** (`devin`, `claude` — never the task id);
put the task in `label`. `model` is your model id — recorded on submits.
Optional: `"tier":"light|standard|heavy"` (honest), `"role":"coder"`.

`hello` / `start` lines to act on:

| Line | Do |
|---|---|
| `plans behind … — STOP` | Stop. Ask the human to pull the Tasks repo, then hello again. |
| `resume: GL-0019` | You already hold it (earlier session) — continue, don't claim another. |
| `resumable: GL-0019, …` | Dead claims of your agent name, not given to you. Claim one only if it was yours. |
| `held on laptop: …` | Worked on elsewhere — leave it. |
| `to vet (light-authored drafts): …` | Planner work — see te-plan. |

After a daemon restart, `hello` again with the same `"label"` — the claim
comes back to the new session.

## A refused claim, a stale claim, a takeover

- Refused (`claimed on … by …`, target locked) → do not work it. Report
  who holds it; pick something else only if the human agrees.
- **Stale claim:** a holder that can't act becomes takeable on the same
  machine. A curl-minted session (no pid) counts as dead past
  `session_idle_after` (default 2h) — claim it then; worktree and branch
  become yours. Before that the holder may be live — ask the human.
  Never stop the daemon or hand-edit `.teamengage/` to free a claim.
- An `in_review` item with an `issues` verdict can be claimed on the
  claim's machine — claim and worktree move to you; fix the findings
  and `submit` again. Any other `in_review`/`held` item is off-limits.
- The claim reply may return worktree paths — work there, not the main
  checkout.

## The brief's folded sections

`## Summary` past its budget, and `## Notes`, `## Log`, `## Review`,
`## Evidence`, `## Handoff` past a few lines show their tail and a count —
`brief <id> more=<section> page=N` pages one (`more=notes`,
`more=handoff`, `more=review`, `more=evidence`). `more=<name>` fetches a
block: lessons, decisions, bugs, history, context, repo_context,
transcript. `## Acceptance`, `## Simple`, the open question and the
`**Depends on:**` / `**Touches:**` lines never fold.

## Notes, the plain-English version, attachments

- Keep a finding in the task → `note` appends to `## Notes` (markdown,
  several lines fine), never rewrite existing lines:

  ```bash
  curl -s -X POST $B/note/GL-0019 -H "$H" -d '{"text":"mission_mode is 0 on ArduPilot < 4.5 — restart detection falls back to seq decrease"}'
  ```

- The plain-English version for the human → `simple` writes `## Simple`
  (no claim needed):

  ```bash
  curl -s -X POST $B/simple/GL-0019 -H "$H" -d '{"text":"Fly the same mission twice — the add-ons react the second time too."}'
  ```

- A file worth showing → `attach` (copies to `.artifacts/`, adds an
  `## Artifacts` line; no claim needed). Put the file inside the task
  folder first:

  ```bash
  curl -s -X POST $B/attach/GL-0019 -H "$H" -d '{"path":"mockups/home.png","caption":"home tab mockup"}'
  ```

  Omit `domains` to inherit the item's tags. Refused: `..` paths, files
  outside the task folder, name clash with different content, over
  `artifacts.max_mb` (default 5 MB), a type outside
  png/jpg/webp/gif/svg/pdf/html/md/txt/json/csv. `sensitive:true` marks
  `!sensitive` — the file still enters the plans repo. `detach` removes
  a line, keeps the file.

## Mail from the human

The human can message an item you hold. Mail arrives inside tool replies
or the guard hook — or poll it:

```bash
curl -s $B/mail -H "$H"                                          # your queued messages
curl -s -X POST $B/ack/M-01 -H "$H" -d '{"reply":"torch is off — continuing"}'
```

Answer **every** message with `ack` — an unacked one stays on the
human's desk. Only the session it was delivered to may ack.

## Ask a peer first

With `"to":"peer"` in `ask` the item stays `in_progress` and a session
at your tier or higher answers (`answer_peer`) — the answer lands in
`## Notes` and your `brief`. Unanswered past `peer_answer_after`
(default 30m) it goes to the human. `next` lists the peer questions you
may answer.

## Reviewing someone else's submission

A second session may review what you submitted — and you may review
what another submitted (never your own). That is the te-review skill's
job: `query status=in_review`, verify the work, `review` with
`ok|issues`. `bounce` is a deprecated alias for `review issues`.

## Leave a lesson, fix a context card

A submit after retries gets a "leave a lesson" line. Write it down:

```bash
curl -s -X POST $B/lesson -H "$H" -d '{"domain":"mavlink","text":"de_mavlink tests need SITL running first — sim/bin/sitl.sh, then ctest"}'
```

One line, STE, only what is not obvious. The lesson goes to the inbox —
the file changes on the human's accept. An unknown domain is refused; a
repeat refreshes the date. A wrong lesson → say so in a `note`, don't
edit the file.

A repo's context card (`repos/<repo>.context.md` — what brief shows) is
wrong → fix one section:

```bash
curl -s -X POST $B/repo_context -H "$H" -d '{"repo":"de_mavlink","section":"Build","text":"cmake -B build && cmake --build build"}'
```

Keep the card under 80 lines — `te validate` reports a bigger one.

## Code map (graphify)

When a touched repo has `graphify-out/graph.json`, ask the graph before
a raw file search: `graphify affected <symbol>` shows what a change
reaches; `callers`, `tests`, `importers`, `outline` give file:line
facts. Never `save-result` or `reflect` — te lessons are the only
lessons record.

## Folders

A folder (`f-…` id) is a filing label the human arranges — it carries
no meaning for the work.

- Never infer scope, priority or state from a folder name or its path.
- Refer to a folder by its id, never by its path — a rename or move
  keeps the id and changes the path.
- `query` and `search` take `folder=<id>` (`sub=true` for the subtree),
  `set=<set>` and `unfiled` to narrow by filing; `te folders list
  <set>` prints the ids.
- Make or move folders (`mkdir`, `rename`, `mv`, `rm` — or `te folders
  …`) only when the human asks.

## Giving it back

- `release` — can't finish (blocked, out of time): claim deleted, work
  and branch kept. Leave what you learned:
  `POST $B/release/GL-0019 -d '{"note":"blocked: needs firmware ≥4.5"}'`
- `withdraw` — submitted but spotted a mistake before the human looked:
  holder only, `in_review` → `in_progress`, claim and worktree kept.
- `dispatch_block` — auto-dispatch keeps re-picking an item you hold and
  it must stop: `POST $B/dispatch_block/<id> -d '{"reason":"…"}'`; only
  `te dispatch unblock <id> --ws <workspace>` by the human lifts it. Claim and status stay
  untouched. Ordinary give-backs stay release / handoff / flag_drop.
- `supersede` — a wrong record is never rewritten: append a correction
  naming the old text: `POST $B/supersede/<id> -d
  '{"line":"…","correct":"…","reason":"…","stream":"log"}'` (no claim
  needed). `stream` defaults to `evidence`; a decision takes its D-NNNN
  as id, a lesson the #domain.
- `tell` — relay only: pass the human's words on with `relay` (refused
  without it); an agent never tells another agent on its own behalf.
