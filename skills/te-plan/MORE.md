# te-plan — MORE: sources, vetting, rescope

The main path is in SKILL.md. Open this file for: planning from ideas or
discussions, vetting a light-authored draft, rewriting a draft
(rescope/edit), and the proposed-file example.

## Planning from source documents

Ideas (`IDEA-*.md`) and discussions (`DISC-*.md`) are **source
documents** — never claimed or executed. A discussion is a saved chat:
distilled sections plus the raw `DISC-*.transcript.md`. Find them with
`query?type=discussion`, or `search` (add `in=transcript` for the raw
text). See the te-discuss skill for capture and promote.

When the human points you at one or more ("plan from GL-0044 and
GL-0047"):

1. `brief <id>` each — the idea's whole file, or the discussion's
   distilled sections, is the spec. Page the transcript only when the
   distilled layer is not enough
   (`curl -s "$B/brief/<id>?more=transcript&page=2" -H "$H"`).
2. Propose the plan as usual (epic + tasks).
3. Set `"relates": ["GL-0044", "DISC-0007"]` on every item it grows
   from — the epic at minimum. Reference only: no ordering, no gate.
   The source's page then lists the plan under "referenced by" /
   "related items"; naming only the epic is enough — the source's
   progress counts the epic's leaf tasks.

An agent may also capture a brainstorm for later:
`propose { "type": "idea", "title": "…", "summary": "…" }`.

## Proposed file — what the human sees

`global/TASK-14-clear-latched-events-when-a-mission-restarts.md`:

```markdown
---
te: GL-0025
---
# TASK-14 — Clear latched events when a mission restarts

**Depends on:** GL-0019
**Parent:** GL-0024
**Touches:** droneengage_mavlink: src/mission/**

## Summary
When restart is detected (GL-0019), clear latched module events so the second run fires them again.

## Acceptance
- [ ] a second AUTO run of the same mission fires every module event again (SITL: tests/rerun.sh)
- [ ] ctest -R mission_restart passes
```

plus a `## Simple` section with the STE line. Attach mockups to the new
draft (no claim needed): put the file in the task folder, then
`POST $B/attach/<id> -d '{"path":"mockups/home.png","caption":"home tab"}'`.
For an existing task, the plain-English version is
`POST $B/simple/<id> -d '{"text":"…"}'`.

## Vetting a light-authored draft

Drafts proposed by a `light`-tier session (hello lists them `to vet`)
wait for a stronger session — even under `autonomy: solo`. Read each
one; fix what is wrong by proposing a corrected task or adding to its
`## Acceptance` (additive), then:

```bash
curl -s -X POST $B/vet/GL-0031 -H "$H" -d '{"verdict":"ok","note":"acceptance checkable, tier standard right"}'
# or {"verdict":"issues","note":"acceptance 2 can't be tested — needs a concrete check"}
```

Under `solo` an `ok` approves it (→ ready); otherwise it marks it vetted
for the human.

## Widening a draft's scope (rescope / edit)

Scope is the human's — but when the human moves a task **back to
draft**, that is the go-ahead to change it (planner tiers only):

```bash
curl -s -X POST $B/rescope/GL-0061 -H "$H" -d '{
  "touches":["engine: checks.py","de_comm: src/sv_core.cpp"],
  "add_acceptance":["test_sv_core passes"],
  "reason":"the fix needs the core filter, not only the engine check"}'
```

`touches` **replaces** the whole line — list the old paths too.
`add_acceptance` only appends. The task stays a draft; tell the human to
approve it again.

For bigger rewrites — title, summary, a re-cut acceptance, new
`depends_on`/`parent`, tier, domains, extra sections — use `edit`
(same gates, `reason` required):

```bash
curl -s -X POST $B/edit/GL-0061 -H "$H" -d '{
  "reason":"human asked to split storage work out",
  "summary":"Rerun only the module-event latch, not storage rotation.",
  "acceptance":["second AUTO run re-fires module events","ctest -R mission_restart passes"],
  "depends_on":["GL-0019"], "parent":"GL-0024", "tier":"standard",
  "sections":{"Approach":"Reuse the restart flag path from TASK-13."}}'
```

Fields left out are unchanged; `acceptance` replaces the checklist;
`"parent":""` / `"tier":"any"` clear; `depends_on: []` clears. Managed
sections (## Notes/Review/Evidence/Handoff/Log/History) are refused.

A stale, duplicated or superseded task is not yours to delete —
`POST $B/flag_drop/GL-0061 -d '{"reason":"superseded by GL-0070"}'`.
The human drops or keeps it.

## Team rules

A rule about how the team works → `POST /agent/remember`
`{text, kind: "rule", domain?, scope?}` — the human approves it. Never
write rule text or rule names into a task; the brief's rules: block
comes from approved records, not task files.

## Code map (graphify)

When a repo a task will touch has `graphify-out/graph.json`, the
graphify lookups — `affected`, `callers`, `tests`, `importers`,
`outline` — name the files a change really reaches, so `touches`
stays narrow and real. Never `save-result` or `reflect` — te lessons
are the only lessons record.
