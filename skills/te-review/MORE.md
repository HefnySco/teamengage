# te-review — MORE: the rare paths, on demand

The main path is in SKILL.md. Open this file when you hit one of these:
a long-form report, missing test evidence, a check you cannot run here,
a light-tier limit, taking over a fix, a colliding commit on the branch.

## The `report` field — the decision layout

`note` and `report` are accepted for one release — they render inside
the findings list; put fix detail in `findings` instead. If you still
give a `report`, use this layout in STE, number the items across
sections, and leave out a section that has no items (never leave out
`Verdict` or `Bottom line`):

```text
Verdict: OK — but the human must decide.

What the reviewer checked:
1. Acceptance 1: the removed code is really gone. The search finds no V1 names in `src`.
2. Acceptance 2: the new path handles an empty list. A test asserts it.
3. The tests and the build passed in the build stage. The reviewer did not run them again.

What the reviewer could not check:
4. One acceptance item stays open, because <why>. <What this means>.

Small notes:
5. <A point that needs no action now.>

Bottom line: <one or two sentences: what the human must decide>.
```

Say what each item means for the decision. Say clearly when you trust
the submitter's report and did not run a check yourself. Open with a
sentence or two on what you actually did and the outcome, then numbered
findings — each one or two sentences saying what it *means*, not only
what it *is*. A file:line or commit sha only where it pins a finding
down. Never a compressed log dump or field names as shorthand.

## Test evidence — read, do not run

For an item with `## Checks`, the submit gate already refused anything
without a passing result at HEAD — trust it. For an item with no
`## Checks`, read `## Evidence`: it must cite a test run or a manual
check at a named commit. Do not run the tests to fill the gap. Two
cases, and both go to the human — never `issues`, because the fix loop
cannot add evidence or hardware:

- **No evidence, but a test is available or needed** (a test exists for
  this code, or an acceptance item asks for one). First check whether
  the target is reachable (for example `ping -c1 rpi5.local`). If it is
  reachable, or the test runs locally, the holder skipped it. Record
  `ok` with `needs_human: true`, the summary "The task needs a test, but
  Evidence shows no test run.", and `ask_human` options
  `["accept", "create follow-up task", "send back"]`.
- **A test exists, but no machine here can run it** (Pi hardware, a
  camera, SITL, a second host — and the target is not reachable). This
  is a flag, not a pass. Record `ok` with `needs_human: true`, start the
  summary with "Not verified on hardware:", put the exact manual check
  in `unverifiable: …` (for example `unverifiable: acceptance 3, run
  tracker_rss.sh on rpi5.local — host offline`), and give `ask_human`
  options `["accept", "run it on the Pi first", "send back"]`.

`needs_human` is never auto-accepted, so the human always decides and
can always accept.

**Risk exception (deep reviewers only).** On a `tier: heavy` item, or a
diff in a risky area (auth, flight control, mission upload, data
migration), a deep reviewer may run **one targeted** check when the diff
gives a concrete reason to doubt a requirement — `te verify <id> --ws <workspace>` or one
test. Never the full suite. Say in `note` what you ran and why.

## Re-reviewing and ai_review

An item already showing `ai_review:` in its brief was reviewed once —
your verdict would replace the marker, so only re-review if you actually
re-check everything. Don't stack opinions.

## Light-tier reviewers (Haiku-class)

You check the logic against the acceptance criteria. Don't approve what
you can't judge: when the change touches concurrency, security/auth,
data formats or migrations, or the item is `tier: heavy`, record
`review issues` with `"note":"needs a standard-tier review: <why>"`
instead of `ok` — a stronger reviewer picks it up. (A light `ok` on a
heavy task is never auto-accepted.)

## Taking over the fix

Record the `issues` verdict, then `claim` the item. An `in_review` item
with an `issues` verdict can be claimed by any session on the claim's
machine — the claim and its worktree move to you, so you continue on the
same branch and `submit` again. Cross-machine takeover is refused —
record `issues` there; the claim stays for the holder's own machine.
Taking over fixes the submission within its approved scope — the task's
Touches and acceptance don't change. Anything wider → `propose` a
dependent task. A bug you find in review gets its own task with
`found_by` = this task (reference only), not `depends_on`.

## Colliding commits on a shared branch

When the branch or worktree holds commits that belong to another task
(a wrong merge, a shared checkout, a claim that resumed on top of the
wrong base), never remove them with `git reset --hard`,
`git reset HEAD^`, or by rewriting the branch — the other task loses its
work and its Evidence commits go missing. Report it in `note` / an
issues finding naming the commits. The safe fixes, when you take over
the fix yourself: `git revert <sha>` to undo a foreign commit while
keeping history, `git cherry-pick` of the task's own commits onto a
fresh branch from the base, or `git restore --source=<sha> -- <path>` to
put single files back. History repair is the human's call — name the
commits and let them decide.

## Code map (graphify)

When a target repo has `graphify-out/graph.json`, `graphify affected`
on the changed symbols finds callers outside Touches; `callers`,
`tests`, `importers`, `outline` give file:line facts. Never
`save-result` or `reflect` — te lessons are the only lessons record.

## Folders

A folder (`f-…` id) is a filing label the human arranges — it carries
no meaning for the work.

- Never infer scope, priority or state from a folder name or its path —
  and never treat a filing choice as evidence for or against the work.
- Refer to a folder by its id, never by its path — a rename or move
  keeps the id and changes the path.
- `query` and `search` take `folder=<id>` (`sub=true` for the subtree),
  `set=<set>` and `unfiled` to narrow by filing; `te folders list
  <set>` prints the ids.
- Make or move folders (`mkdir`, `rename`, `mv`, `rm` — or `te folders
  …`) only when the human asks.

## Session details

Name the session `<you>-review` — the human sees who reviewed. A session
with no model falls back to its agent name for the same-model refusal.
`plans behind … — STOP` in the hello/start output → ask the human to
pull the Tasks repo; a 409 → someone else is doing it. Started by
`te run`? `H="X-TE-Session: $TE_SESSION"`, the item is `$TE_ITEM` —
send only `{"item":"$TE_ITEM"}` to `start`.
