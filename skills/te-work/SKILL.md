---
name: te-work
description: Implement, continue or pick up a task from a TeamEngage-tracked task bank (e.g. drone_engage/Tasks) — find it, claim it, do the work, ask when unsure, and submit with evidence, all over plain curl (no MCP). Use when asked to "implement TASK-13", "work on GL-0019", "do the next task", "continue the task", "pick up a task", or when a task file under Tasks/ is the thing to execute. For breaking a goal into new tasks use te-plan instead.
---

# te-work — execute a task through TeamEngage

**Shared rules — kept once in the daemon's topics; read on demand:**
`rules session` (connect, token, resume), `rules writing` (every text the
human reads is ASD-STE100), `rules layers` (short human lines vs deep
agent fields), `rules rules` (claims, scope, reviews, takeovers). The
rare paths — a refused or stale claim, mail, attach, simple, release,
withdraw, lessons, repo_context — live in `MORE.md` beside this file;
open it when you hit one.

Everything is plain HTTP — no MCP needed:

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
```

## 1. Start — one call: session, claim and brief

```bash
R=$(curl -s -X POST $B/start -d '{"agent":"<your-name>","model":"<model-id>","item":"GL-0019"}')
echo "$R"                     # "token <T>", then session, claim paths, the brief
T=$(echo "$R" | sed -n 's/^token //p'); H="X-TE-Session: $T"
```

- A named task → `"item":"<id>"`. "Do the next one" → `"pick":true` and
  no item. A legacy file name → the id is its `te:` line.
- Started by `te run`? You have a session: `H="X-TE-Session:
  $TE_SESSION"`, send only `{"item":"$TE_ITEM"}`.
- `ERROR CLAIM_REFUSED` → the reply still opens with the session line —
  do not work the item. Who may hold it, stale claims, takeovers:
  MORE.md.
- A resume or takeover puts `## Handoff` / `## Review` first — read them
  before anything else; earlier attempts ruled things out there.
- `plans behind … — STOP` → ask the human to pull the plans repo.
- A dependency not `done` blocks — unless it is `in_review`: build on its
  submitted work, read its evidence, say so in `log`. A `draft` or
  `hold` status → not approved for agents; tell the human.
- Long body sections fold in the brief — `brief <id> more=<section>
  page=N` pages one (`more=handoff`, `more=notes`, `more=bugs`, …).

Read the repo's own AGENTS.md for every repo the task touches.

The `pack:` line of the brief states the pack, the type, the status →
phase and the actions this session can call. Do not infer the pack or
the type from a word such as "task" or "project" — send the id and read
the brief. Call only the `actions:` ids — never a status name. Each id
gets its own brief; do not reuse a status or field name from another
item.

## 2. Work — inside `**Touches:**` only

- Commit as the repo's own rules say (naming, build, commit style).
  Before each commit check `git diff --name-only` against Touches — one
  or two files outside it that the commit genuinely needs → declare at
  submit (`extra_touches` + `extra_touches_reason`). More than that →
  `ask`, or propose a dependent task. Never widen the task's own Touches.
- **Never rewrite or drop commits** — no `git reset --hard`, no
  `git reset HEAD^`, no dropping rebase, no `checkout .` that wipes the
  tree. A shared checkout can hold work that is not yours. Committed the
  wrong files → `git revert <sha>` or `git restore --source=HEAD --
  <path>`. History looks wrong → `ask`; never repair it yourself.
- `log` at real milestones — it is the human's record:

  ```bash
  curl -s -X POST $B/log/GL-0019 -H "$H" -d '{"note":"restart detection in; unit test green"}'
  ```

- A finding the task file should keep → `note`; an option you weighed
  and dropped → `think <id> {option, verdict, reason}` (lands in
  `## Thoughts`, brief shows the rejected ones); a mockup → `attach`;
  messages from the human → `mail`/`ack`. All in MORE.md.
- A rule about how the team works → `POST /agent/remember`
  `{text, kind?, domain?, scope?}` — the human approves it; not only the
  agent's local memory.

## 3. Unsure? Ask — don't guess

```bash
curl -s -X POST $B/ask/GL-0019 -H "$H" -d '{"question":"Reset dedup on restart too, or only de_mavlink?","options":["both","de_mavlink only"]}'
```

The item goes to `waiting` — stop working on it and tell the human.
With `"to":"peer"` it stays in_progress and a peer answers first
(MORE.md).

## 4. Prove it, then submit

Go through `## Acceptance` one item at a time and actually run each
check. A `## Checks` section → run `te verify <id>` first; submit is
refused while a check is missing, failed or stale at the repo HEAD —
`unverified_reason` only when a check genuinely cannot run here.

```bash
curl -s -X POST $B/submit/GL-0019 -H "$H" -d '{
  "commits": ["droneengage_mavlink@3f2a1c9"],
  "summary": "the mission counter now survives an autopilot reboot — a restart flag resets the dedup cache",
  "tests": "ctest -R mission_restart: 4/4 passed; SITL rerun.sh fired all 6 events",
  "walkthrough": "the new part is a restart flag the dedup path reads — everything else is plumbing"
}'
```

- `summary` is **required** — one short line for the human: what the
  task does now and how, plain words, no file or function names, no
  commit ids.
- `tests` auto-fills from `te verify` results when left out.
- `walkthrough` — the longer STE explanation (what changed, how it
  works, where to look first); required on heavy-tier items.
- `finding_states` answers every review finding —
  `{"finding":1,"state":"done"|"skipped","reason":"…"}`; an unanswered
  `must` refuses the submit.
- Optional: `provides` (one line each: what this task now offers the
  next agent), `cost`, `extra_touches` (+reason, at most 2 repo:path
  files outside Touches).
- Every cited commit must exist where you claim it is — `git cat-file -e
  <sha>` in each repo. You never push: a reviewer on another machine
  needs a patch path (`git format-patch`/`git bundle`) in `notes`.
- Needed retries (an `issues` verdict or a handoff)? Submit must answer
  the harvest question first: `lesson {"text": "…", "domain": "…"}` —
  what cost you time, or what surprised you. `"none"` is a legal
  answer; a real one waits for the human as a pending lesson (MORE.md).

Then tell the human it is in review. An acceptance item you could not
verify → say so in `notes` (and why); never claim it passed.

## 5. Stuck? Stop and hand off — don't spiral

The same error twice after a "fix", many calls since the last real
progress, a third new approach → STOP and hand the task to a fresh
session:

```bash
curl -s -X POST $B/handoff/GL-0019 -H "$H" -d '{
  "problem":"de_mavlink build fails: undefined ref to MissionState::reset (exact error)",
  "tried":"1) added reset() to header — linker still fails; 2) rebuilt from clean — same",
  "state":"branch te/GL-0019, mission.cpp changed, unit tests 12/14 pass",
  "next":"reset() may be in a source file missing from CMakeLists — check SRCS"}'
```

The claim is released (branch kept) and the item goes back to `ready`;
your note lands in `## Handoff`. After a handoff **end this task** —
don't claim it again in the same session. Can't finish but not stuck →
`release` (MORE.md).

## Never

- mark a task done, approve, or accept — the human does;
- review your own submission — second opinions only;
- `git push`, or move files (into `done/` or anywhere);
- `git reset --hard`, `git reset HEAD^`, or any command that drops or
  rewrites commits — `git revert` / file-level `git restore`, or `ask`;
- edit files under `Tasks/.teamengage/` or a task's `te:` line;
- start without a claim, or keep working after `ask` until it is
  answered;
- create task files by hand — new work found along the way → `propose`
  (te-plan) and mention it in `log`;
- infer scope, priority or state from a folder name — folders are
  labels; cite by id, move or make only when the human asks (MORE.md).

A guard hook may enforce these rules — a refused edit comes back with
the reason; follow it rather than working around it.
