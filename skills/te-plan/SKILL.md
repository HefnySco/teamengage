---
name: te-plan
description: Break a goal into TeamEngage tasks in a task-folder (overlay) workspace — choose epics, tasks, dependencies and parents, write acceptance criteria an agent can check, and create everything with one propose call. Use when asked to "plan", "break down", "write tasks for", "make a task plan", or to add tasks to the Tasks folder.
---

# te-plan — turn a goal into TeamEngage tasks

**Shared rules — kept once in the daemon's topics; read on demand:**
`rules session` (connect, token), `rules writing` (every task text is
ASD-STE100), `rules layers` (short human lines vs deep agent fields),
`rules authoring` (file format, scope, relates/found_by). Planning from
ideas/discussions, vetting drafts, and rescope/edit live in `MORE.md`
beside this file.

You write tasks that **other agents** will claim and execute, and the
human approves and accepts. A good task can be picked up cold: it says
what to change, where, in what order, and how to prove it is done. The
file format is fixed — `te template`; `propose` renders the files, you
never write them by hand.

## 0. Connect

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
T=$(curl -s -X POST $B/hello -d '{"agent":"<your-name>","tier":"<light|standard|heavy>"}' | sed -n 's/^token //p')
H="X-TE-Session: $T"
```

`plans behind` in the hello output → stop and ask the human to pull.

Read each related item's brief for its `pack:` line — it states the
pack, the type, the status → phase and the actions. Do not infer a pack
or a type from a word such as "task" or "project". Status and field
names differ between packs; do not reuse them across items.

## 1. Understand before you split

- Read what exists: `query?text=<kw>`, `query?project=<p>`, `brief <id>`
  on anything related. Do **not** duplicate an item — depend on it, or
  note the overlap.
- Read the project folder's README / PHASE / MEGAPLAN files. Read the
  code you will point at — acceptance and `touches` must name real
  files, commands, test names.
- Unclear goal or a real design choice → `ask` the human (on a related
  item) or ask in chat **before** proposing. Don't encode a guess.

## 2. Shape the plan

- **Epic or not?** `type:"epic"` when the goal has more than ~5 tasks,
  spans several repos, or has separately-approved phases.
- **Size a task** so one agent finishes it in one sitting: one coherent
  change (usually one repo), independently verifiable, reviewable (split
  a >~500-line diff).
- **Split by deliverable, not by activity.** Tests are part of the
  acceptance of the task that needs them, not their own task. A genuine
  unknown is a `spike` task whose acceptance is a written answer.

## 3. Dependencies and parents

- `depends_on` = **hard ordering only**: B cannot start or cannot pass
  acceptance until A is done. "Related", "same area", "nicer after" are
  not dependencies — use `parent` for grouping, the summary for mention.
- Prefer wide plans — a long chain is a smell. No cycles. Cross-project
  edges are fine — `depends_on` stays inside this workspace, though.
- Work in another workspace needs a mirror the human makes with
  `te mirror` — ask the human for one; never put a `ws:ID` in
  `depends_on` and never guess an id. `relates`/`found_by` may name a
  `ws:ID` (reference only, never ordering).
- `parent` = the epic id. Inside one propose call, earlier items are
  `#0`, `#1`, … (0-based) — prerequisites come first.

## 4. Acceptance criteria an agent can check

Each entry is one observable, binary check — ideally a command with an
expected result. "Works correctly" is weak; "`ctest -R mission_restart`
passes" is strong. Include the regression suites that must stay green,
behaviour that must **not** change, and compat checks for older units.
A command-line check also goes in `checks`: `{name, repo, run,
timeout?, expect_exit?}` — `te verify` runs it and submit is refused
without a passed result at HEAD. In the teamengage repo the default
check is `npm run parity:fast`; keep `npm run parity` only for tasks
that change the kernel (`src/core`, `src/daemon`, `src/mcp`,
`src/agent`).

## 5. Touches and tier

- `touches` lists `repo: path-glob` — as narrow as you can honestly be.
- `tier` = the **least capable model that can do it well**: `light` for
  mechanical one-file work, `standard` for a normal feature or fix (the
  default), `heavy` for cross-cutting design or a task that already
  failed twice. Unset = any model.

## 6. Propose — one call with the whole plan

```bash
curl -s -X POST $B/propose -H "$H" -d '{
  "items": [
    { "type": "epic", "project": "global", "title": "Mission re-run support",
      "summary": "Flying the same mission twice must behave like the first run." },
    { "project": "global", "parent": "#0", "depends_on": ["GL-0019"],
      "title": "TASK-14 — Clear latched events when a mission restarts", "tier": "standard",
      "summary": "When restart is detected (GL-0019), clear latched module events so the second run fires them again.",
      "touches": ["droneengage_mavlink: src/mission/**"],
      "acceptance": [
        "a second AUTO run of the same mission fires every module event again (SITL: tests/rerun.sh)",
        "ctest -R mission_restart passes"
      ],
      "checks": [{ "name": "mission tests", "repo": "droneengage_mavlink", "run": "ctest -R mission_restart", "timeout": 120 }],
      "simple": "If you fly the same mission again, the drone's add-ons react again." }
  ]
}'
```

Fields: `domains` (≥1, or inferred; a fix always gets `#bug`),
`relates`/`found_by` (reference only, never ordering), `project`,
`title` (imperative, keep the project's numbering style), `summary`
(what+why with the facts an agent needs), `simple` (STE plain-English),
`sections`, `folder` — a folder id when the human names one (`te
folders list <set>` prints the ids; `query`/`search` take `folder=`,
`set=` and `unfiled` to narrow by filing; an epic files under
`plan_folders`). Write every field in STE.

`simple` fills the approval card — say what approval buys:

> TASK-14 — draft, waits for your approval
> If you fly the same mission again, the add-ons react again.
> Approve and an agent builds it (mavlink repo). Refuse — nothing
> changes.

A rule about how the team works → `POST /agent/remember`
`{text, kind: "rule", domain?, scope?}` — the human approves it. Never
write rule text or rule names into a task; the brief's rules: block
comes from approved records, not task files.

## 7. After proposing

Everything lands as a **draft** — tell the human the ids and the order
you suggest; they approve, reorder or drop. Under `autonomy: solo` a
task whose `depends_on` names an existing task lands `ready` — say
which. Do not claim your own drafts, edit `te:` lines, or move files;
later edits stay additive (`## Acceptance`, `## Notes`) with `log`, or
rewrite a draft with `edit` (MORE.md). To execute tasks see te-work; to
plan from saved ideas/discussions see MORE.md.
