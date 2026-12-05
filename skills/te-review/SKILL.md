---
name: te-review
description: Peer-review a TeamEngage task another session submitted — list what is waiting (query status=in_review), verify it against the task's acceptance criteria (read the diff, judge the logic), then record a verdict (review ok|issues — issues sends clearly broken work back to its holder), all over plain curl (no MCP). Use when asked to "review GL-0019", "check the review queue", "pre-review", "second opinion before I accept". Never for a task you submitted yourself.
---

# te-review — peer-review another session's submission

**Shared rules — kept once in the daemon's topics; read on demand:**
`rules session` (connect, token), `rules writing` (STE — review text
reads like a chat reply to the human), `rules layers` (short human lines
vs deep agent fields), `rules rules` (takeover, attempts). The rare
paths — the report layout, missing test evidence, unverifiable checks,
light-tier limits, taking over a fix, colliding commits — live in
`MORE.md` beside this file; open it when you hit one.

A second pair of eyes before the human looks. You are the reviewer —
**not** the holder of the claim and **not** the decider. What you
produce is a verdict + summary the human reads; an `issues` verdict's
findings the submitter reads too. Final accept stays with the human.

**Review the request, not the build.** The submit gate already refused
an item whose `## Checks` have no passing `te verify` result. Your job
is the part the submitter cannot grade itself:

- **In scope:** missed requirements, a wrong interpretation of the task,
  wrong logic, scope outside **Touches:**, tests that prove the wrong
  thing.
- **Out of scope:** lint, formatting, style, compile errors, and running
  the test suite again.

Rule of thumb: **if a compiler, a linter or a test run can catch it,
skip it. If only a reader who knows the task can catch it, report it.**

## 1. Start — one call

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
R=$(curl -s -X POST $B/start -d '{"agent":"<you>-review","role":"reviewer","model":"<model-id>","item":"GL-0019"}')
T=$(echo "$R" | sed -n 's/^token //p'); H="X-TE-Session: $T"
```

A reviewer does **not** claim — the reply carries the brief, the
evidence and the latest review. If `te` is not found or the daemon is
not running, tell the user and stop.

- The human usually names the task. "Review what's waiting" →
  `curl -s "$B/query?status=in_review" -H "$H"` and pick one (say which).
- `held:<agent>` is the **submitter**. Your own session → skip it; you
  can never review your own submission (the daemon refuses).
- Always declare `model` — TeamEngage refuses a review from the same
  model that submitted the work.
- The `pack:` line states the pack, the type, the status → phase and
  the actions this session can call. Do not infer the pack or the type
  from a word such as "task" or "project". Call only the `actions:`
  ids — never a status name. Each id gets its own brief; do not reuse a
  status or field name from another item.

## 2. Read the record

The brief carries `evidence:` (commits, tests), `for the human:` (their
summary), `walkthrough:` (their own explanation — a claim, not proof)
and `latest review:`. A folded block pages with `brief <id>
more=<section> page=N` (`more=review`, `more=evidence`). The task file's
`## Log` and earlier `## Review` entries are read-only context.

## 3. Read the actual diff — this is the review

In each target worktree from brief: `git -C <repo> show <sha>` per
Evidence commit, `git log --oneline -8` for context.

**Make the requirement list.** Each `## Acceptance` bullet is one
requirement; also mark the requirements the title and summary *imply*
that no bullet covers.

**Trace each requirement** to the code that makes it true — not the
submitter's note — and to its proof (a test, a `## Checks` result, an
Evidence item). A checked-off item the code does not deliver is the most
valuable finding. Missing code → `must`; missing proof → `should`.
Read tests; do not run them — a test that asserts what the code does
instead of what the task asks is a finding.

**Judge** — interpretation (what the task *meant*; ambiguity is the
human's call → `needs_human`), semantics (inverted conditions,
off-by-one, wrong default, a flag read before it is set, a cache that
never invalidates, wrong units), failure behavior (a silent fallback to
a plausible default is usually worse than a loud error), the whole path
(every caller, bypass routes, half-applied renames, dead code), and
scope (outside Touches is `issues` UNLESS declared — `outside scope:`
lines in `## Evidence` are the submitter's ≤2 declared paths; say ok or
not for each).
- The brief's rules: block is part of the review — check the diff
  against each served rule. A breach is a should finding that names the
  rule id; a rule changed after the claim is a note, not a finding.

What you cannot verify is a finding, not a skip — say so rather than
passing silently (`unverifiable: …`, `needs_human`; MORE.md). A cited
commit that is not in the repo (`git cat-file -e <sha>` fails) is
`issues` naming the machine — not unverifiable. **Never edit the code.**

## 4. Record the verdict

```bash
curl -s -X POST $B/review/GL-0019 -H "$H" \
  -d '{"verdict":"ok","summary":"Restart counting works and survives a restart — every acceptance item has code and a test that proves it."}'
```

- `summary` is **required** — one or two STE sentences for the human, no
  jargon: what you verified and why the verdict follows.
- `findings` — the numbered list the holder answers:
  `{text, where, severity: "must"|"should"}`. `where` pins it down
  (`file:line`, a test name). A `must` blocks the next submit until
  marked done or skipped.
- `ask_human` — required on `issues` and `ok` + `needs_human`. Plain
  words, no code names: `problem` ≤40 words, `recommendation` ≤30,
  `options` 2–3 labels ≤4 words each — the human's decision card.
- `lesson` — required on `issues`: `{"text": "…", "domain": "…"}`
  answers "What cost you time, or what surprised you?" — `"none"` is a
  legal answer; a real one waits for the human as a pending lesson.
- Team-work rule → `POST /agent/remember` `{text, kind?, domain?, scope?}`.
- `ok` — verified, ready for the human. Under `autonomy: solo` an `ok`
  **auto-accepts** after `auto_accept_after` — give it only when you
  traced every acceptance item (and every implied requirement) to code
  and proof; when in doubt, `issues`.
- `ok` + `needs_human: true` — "ok, but your call": a risky area, a step
  you could not fully verify, a judgement the human should make. Never
  auto-accepted.
- `issues` — verified concerns send the work back. Name the acceptance
  item it fails or a concrete break — style, naming or "I'd have done it
  differently" is not an `issues` finding. The item goes to the holder
  as `in_progress` (claim kept); a dead holder's claim goes to `ready`;
  a holder on another machine keeps it — the item stays `in_review`.
  After two `issues` in a row it stays in review for the human. To fix
  it yourself: `issues` verdict, then `claim` on the same machine —
  MORE.md.

## Never

- review **your own** submission — refused anyway; second opinions only;
- accept, reject, or treat your verdict as a status — the human accepts;
- claim the task or touch its worktree just to review — found a bug →
  `review issues`, the holder fixes;
- edit `.teamengage/` files or a task's `te:` line; never `git push`;
- `git reset --hard` / `git reset HEAD^` or dropping commits — revert,
  cherry-pick, or file-level restore; history repair is the human's;
- rubber-stamp — a verdict without verification degrades the marker for
  everyone;
- spend the review on lint, formatting or a full test re-run — the build
  stage owns those; your time goes to the requirement trace;
- infer scope, priority or state from a folder name — folders are
  labels; cite by id, move or make only when the human asks (MORE.md).

Tell the human the outcome: _"GL-0019 reviewed ok"_ or _"GL-0019 sent
back with issues — acceptance 2 unimplemented"_.
