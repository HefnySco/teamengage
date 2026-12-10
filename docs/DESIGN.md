# TeamEngage — Design

> One human, many local LLM agents (Claude Code, Gemini CLI, Cursor, Devin,
> Windsurf, …) on one or more of the human's machines, planning and executing
> together on shared plans — concurrently, without corrupting each other's
> tasks or each other's code.

Status: **v0.4** (2026-10-16)

---

## 1. Problem

Today plans live in folders of Markdown (e.g. `~/de_code/Tasks`, ~450 files).
They are good _content_ but poor _coordination_:

- Status is implied by folder (`done/`, `partially-done/`), dependencies by prose
  (`**Depends on:** TASK-12`), IDs collide across folders.
- Nothing stops two agents from picking the same task, or two agents from
  editing the same repo/files at the same time — on the same machine or on
  two machines (desktop + laptop) that share plans through git.
- The human/agent loop is informal: agents guess instead of asking, claim
  "done" without evidence, and lose context between sessions, IDEs and machines.

Prior art solves pieces: **Backlog.md** (md+frontmatter tracker with MCP),
**Beads** (git-backed agent issue graph), **Task Master** (spec → task tree).
None is built around _multiple heterogeneous agents + one human_ working the
same plan concurrently. That is TeamEngage's reason to exist.

## 2. Principles

1. **Files are the truth.** Plans are Markdown + YAML frontmatter in a git repo.
   Readable and editable without the tool. The tool indexes; it never hides data.
2. **One writer per machine; machines converge through git.** A local daemon
   serializes every write on its machine. Agents never write plan files directly.
3. **Claims before work.** No agent touches an item, or code, without a claim.
4. **The human releases.** Claims don't silently expire; stale ones are flagged
   and the human decides.
5. **Evidence before done.** Agents _submit_; the human _accepts_.
6. **Ask, don't guess.** Ambiguity becomes a recorded question; the agent moves on.
7. **Never push for the human.** TeamEngage commits and merges locally; pushing
   is the human's call. Two exceptions: the human asking for a sync
   (`te sync`, or **sync now** / **Commit & Push** on the Sync page) — it
   fast-forwards and pushes the plans repo, then each code repo's base
   branch and open `te/*` task branches through their upstream remotes,
   refusing anything diverged, and agents can't reach it; and deploy
   commands, which run only from a playbook, by the `te ops` CLI, under
   that playbook's start policy (§14) — never ad hoc by an agent.
8. **Minimal agent output.** Tools return IDs and one-liners; detail on request.
9. **Small schema.** Add fields only when a real workflow needs them.

## 3. Concepts

| Concept                 | Meaning                                                                                                                                                                                                                           |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Workspace**           | A root folder that is one plannable unit. `~/de_code` (many repos, one system) is one workspace; `~/code/foo` (a standalone project) is another. Registered per machine in `~/.teamengage/workspaces.yaml`.                       |
| **Plans repo**          | The git repo holding a workspace's plan files. Can be an existing repo (e.g. `~/de_code/Tasks`). It is what desktop and laptop sync through.                                                                                      |
| **Machine**             | A host running a daemon (`desktop`, `laptop`). Every claim, session and event records its machine.                                                                                                                                |
| **Resource**            | Anything work touches, declared in `workspace.yaml`, **inside or outside** the workspace root: a local git repo, a remote git URL, an SSH folder on another machine (e.g. a Raspberry Pi), a plain local folder, a URL. See §6.3. |
| **Project**             | Optional grouping inside a workspace (`mission_planner`, `andruav`) with its own ID prefix.                                                                                                                                       |
| **Item**                | Unit of plannable work. Types: `epic`, `task`, `bug`, `wish`, `spike`, `review`, `idea`, `discussion`. Lives at workspace level (cross-cutting) or project level (detail).                                                          |
| **Edge**                | `depends_on`, `parent`, `relates`. `blocks` is derived. Edges may cross projects; `depends_on` stays inside one workspace — `ws:ID` is allowed in `relates`, `found_by` and `mirror_of` (§4.1).                                      |
| **Turn**                | Whose move it is on an item: `human` or `agent`. Drives both inboxes.                                                                                                                                                             |
| **Claim**               | A session (agent **or human**) holding an item + its targets. Stored as a file in the plans repo so every machine sees it. No auto-expiry: inactive claims become **stale** and wait for the human.                               |
| **Evidence**            | Commits, test output, logs, snapshot diffs, notes, reported run cost (`cost:` line) attached on submit.                                                                                                                           |
| **Walkthrough**         | The submitter's explanation of the change — in STE (ASD-STE100 Simplified Technical English), required on submit, appended per submission.                                                                                        |
| **Question / Decision** | Agent asks → human answers → answer becomes a decision inherited by dependent items.                                                                                                                                              |
| **Session**             | A registered agent instance: `claude-code@laptop#a1f3`, `gemini-cli@desktop#77b0`.                                                                                                                                                |
| **Event**               | Append-only record of every change (who, where, what, when, why).                                                                                                                                                                 |
| **Playbook**            | A permanent ordered step list for repeatable operations — deploys, syncs. Lives in the plans repo, versioned with it (§14).                                                                                                       |
| **Job**                 | One execution of a playbook against a target: state machine, step results, deployed version (§14).                                                                                                                                |
| **Target**              | A deploy slot declared in `workspace.yaml` — a host, a service, an environment (§14).                                                                                                                                             |

## 4. On-disk layout

```
~/.teamengage/                     # per machine, never synced
  machine.yaml                     # machine name (desktop / laptop)
  workspaces.yaml                  # registry: name → root path
  daemon.json                      # pid, port, token (written by daemon)
  clones/                          # managed clones of remote-git resources
  snapshots/                       # pre-claim snapshots of ssh/folder targets

~/de_code/                         # a workspace root
  .teamengage/  (or plans: ~/de_code/Tasks)   # the plans repo — synced via git
    workspace.yaml                 # name, prefixes, projects, resources, links
    items/
      DE/DE-0003.md                # workspace-level item (cross-cutting epic)
      MP/MP-0042.md                # project-level item
      GL/GL-0013.md
    claims/GL-0013.yaml            # one file per live claim (§6.5)
    decisions/D-0007.md
    events/desktop/2026-10.jsonl   # append-only, one stream per machine
    events/laptop/2026-10.jsonl    #   → never a git merge conflict
    messages/desktop.jsonl         # human→agent mail (§16), one stream per machine
    lessons/simulation.md          # shared lessons per domain (GL-0322)
    .gitignore                     # worktrees/, local state
    worktrees/                     # agent worktrees, machine-local
  droneengage_mavlink/             # repos, untouched by TeamEngage except via worktrees
  droneengage_comm/
```

### workspace.yaml

```yaml
name: droneengage
prefix: DE # workspace-level items: DE-0001…
plans: Tasks # plans repo path (default: .teamengage)
sync: manual # manual | auto  (§6.5)
stale_after: 24h # inactive agent claim → flagged stale
session_idle_after: 2h # session with no pid, silent this long → not live (its claims go dead)
autonomy: strict # strict | solo  (§5 — solo: fewer human gates)
auto_accept_after: 30m # solo: ok peer review → daemon accepts after this
auto_accept_rules: # solo: ordered rules; first match sets the item's delay
  - { tier: light, after: 5m } #   conditions (all must match): tier, project, domains
  - { domains: [meta], after: never } #   never = the accept stays the human's
auto_approve_rules: # ordered rules; a matching draft + low-risk approve advice → daemon approves (§5)
  - { project: webclient, after: 30m } #   same conditions as auto_accept_rules
trust_suggest_after: 10 # followed advice outcomes in a row on one type → inbox suggests the rule (§5)
auto_archive_after: 7d # unset = off: daemon archives items done/dropped longer than this (§5)
auto_release_after: 24h # default 2h; 0 = off: daemon sweeps claims stale longer than this (§5)
dead_session_release_after: 5m # default 5m; 0 = off: a dead dispatch-minted claim releases this early (§5)
dispatch_retry_after: 10m # default 10m: an item freed by the dead-session sweep waits this long for a re-pick (§5)
peer_answer_after: 30m # a peer question unanswered this long becomes the human's (§5)
brief_inherit_lines: 60 # brief: per-block cap on inherited text — parent plan, relates sources (§4)
lessons_max: 25 # cap on the bullet lines in each lessons/<domain>.md — over it the inbox asks which to drop
extra_touches_max: 2 # most files outside Touches a submit may declare — they show as 'outside scope'
message_resume_after: 10m # a normal message undelivered this long on a dispatched item stops and resumes the child (§16)
dispatch: # unset = off: the daemon starts per-item agent runs when matched work exists (§5)
  enabled: false            # the human turns it on: te dispatch on (agents get FORBIDDEN)
  max_issues: 2             # active local issues (dispatches + live local in_progress claims)
  filter: "SE-01xx:inreview, Plan PL-1032:ready" # optional selector; empty matches nothing — dispatch will not turn on without criteria
  agents:                   # optional override; falls back to ~/.teamengage/machine.yaml run:
    - { role: coder, command: "devin -p --model swe-2-high --" }
    - { role: reviewer, tier: standard, command: "claude -p \"$TE_PROMPT\"" }
notify: # unset = off: alert the human on decision events (§5)
  - { on: question, command: "./scripts/ping.sh" } # runs with the event JSON on stdin
  - { on: needs_human, url: "https://example/hook" } # or POSTs the JSON
  # on: question | needs_human | max_attempts | ops_gate | digest
agent_kinds: # scorecard grouping (§8 metrics): kind → globs on the agent
  devin: ["devin*"] # name, lowercase, first match wins; no match → the
  forge: ["forge*", "devin-forge-*"] # name's text before its first - or _
agent_models: # model scorecard fallback (§8 metrics): model → globs on the
  swe-2-high: ["devin*"] # agent name, same rules; used only when the event
  haiku: ["lens-quick*"] # carries no declared model (pre-GL-0360 history)
projects:
  mission_planner: { prefix: MP }
  global: { prefix: GL }
  andruav: { prefix: AN }
resources:
  mavlink: { kind: git, path: droneengage_mavlink, base: master }
  comm: { kind: git, path: droneengage_comm, base: master }
  andruav: { kind: git, path: ~/AndroidStudioProjects/andruav, base: main } # outside root
  sdk: { kind: git, url: git@github.com:HefnySco/de_sdk.git, base: main } # pull-only
  rpi-field: { kind: ssh, host: pi@rpi4.local, path: /home/pi/drone_engage, snapshot: true }
  docs: { kind: folder, path: ~/Documents/de_specs }
  wiki: { kind: url, url: https://wiki.example.com/ }
links: # other workspaces this one may reference
  mcp: ~/code/mcp
memory_from: [mcp] # linked workspaces whose approved memories this one also delivers
```

Paths are per machine: if the laptop keeps a repo elsewhere, `~/.teamengage/workspaces.yaml`
on the laptop may override any resource `path`.

**Team memory across workspaces** — `memory_from:` names entries of `links:`
whose approved preferences and facts join this workspace's `memory:` block,
each line marked `@<link name>` so the source is visible. The read is
read-only: a linked workspace's memory is never written from here, a pending
memory stays invisible until its own human approves it, and a local memory
with the same text wins over the linked one. A `memory_from:` name with no
`links:` path — or a path that does not resolve to a workspace — prints one
warning line at hello and is skipped, never an error.

**Importing agent memory files** — `te memory import <dir>` reads memory
files in the Claude Code format (frontmatter `name`, `description`,
`metadata.type` of user|feedback|project|reference) and plans the team
memory they become: feedback → preference, user/reference/project → fact,
the body the text cut to 300 characters, the source file named, a project
memory carrying a review_by date. Dry run prints the proposals; `--apply`
queues them in the pending queue for the human — nothing goes live
unapproved.

### 4.1 Addressing objects

Every object has a stable address; references are flexible:

| Reference                                 | Resolves to                                                    |
| ----------------------------------------- | -------------------------------------------------------------- |
| `MP-0042`                                 | item in the current workspace (prefix is unique per workspace) |
| `mcp:SL-0007`                             | item in linked workspace `mcp`                                 |
| `@mavlink`                                | resource                                                       |
| `@mavlink:src/mission/**`                 | path(s) inside a resource                                      |
| `@rpi-field:/home/pi/drone_engage/config` | path on the Pi                                                 |
| `D-0007`                                  | decision                                                       |

So a workspace-level epic `DE-0003` ("Protocol v2") can parent
project tasks `GL-0002`, `MP-0110`, `AN-0009` — cross-project edges are
one graph. A `ws:ID` ref is allowed in `relates`, `found_by` and
`mirror_of`, never in `depends_on`: a task waits only for tasks in its
own workspace. Work in another workspace is mirrored instead — the
human runs `te mirror <ws:ID>`, which lands a local draft stand-in that
a `depends_on` may name.

### Item file

```markdown
---
id: GL-0013
type: task
title: Mission re-run resets sequence tracking
status: in_progress # see §5
project: global
targets: ["@mavlink:src/mission/**", "@comm:src/**", "@rpi-field:config/**"]
depends_on: [GL-0012]
parent: DE-0003 # workspace-level epic
priority: 2
version: 7 # bumped by daemon on every write (CAS)
created: 2026-09-20
updated: 2026-10-08
---

## Summary

...technical description for agents...

## Simple

...STE version for the human (replaces *.simple.md)...

## Acceptance

- [ ] second AUTO run fires module commands
- [ ] SITL rerun test passes

## Log

<!-- daemon-appended, newest last -->

- 2026-10-08T09:12Z claude-code@desktop#a1f3 claimed
```

`turn` and `blocked` are derived, not stored. The claim itself lives in
`claims/GL-0013.yaml`, so claiming never edits the item file.

### Discussions (TE-0155)

A **discussion** is a saved chat — a source document like an idea. It is
never claimed and never worked; tasks plan from it through `relates`
(reference only — no ordering, no gate). It has two layers:

- `DISC-NN-<slug>.md` — the **distilled** layer: fixed sections
  (`## Summary`, `## Participants`, `## Context`, `## Key points`,
  `## Decisions reached`, `## Open questions`, `## Guidelines`,
  `## Actions`, `## Artifacts`, `## Notes`). This is what `search` and
  `brief` read.
- `DISC-NN-<slug>.transcript.md` — the **raw** layer: the chat as Markdown
  turns (`## human` / `## assistant` headers), linked under `## Artifacts`
  and committed with the plans repo.
  Tool calls and tool results land as one-line summaries — name, first
  arguments, result size — so megabytes of tool output never reach the
  repo (TE-0181). `keep_raw: true` on capture also writes the untouched
  export gzipped under `~/.teamengage/transcripts/<ws>/` on this machine
  only (outside the plans git repo). Import skips the transcript; the
  default search skips it; `search in=transcript` reads it, and
  `brief <id> more=transcript page=N` pages it ~200 lines at a time.

A discussion's state is **derived**, not stored — the same rule as an
idea: its own `draft`/`dropped`/`done` status wins outright, `done` when
every live referrer (an item that names it in `relates`) is done, `ready`
otherwise. A source document never tracks planning or progress; the
related count covers that signal.

**Capture** (`capture`, `POST /api/discussions`, `te discuss save`) takes
the distilled sections plus the transcript as text or a file; a Claude
Code JSONL export converts to Markdown turns (user / assistant turns in
full, tool calls and results as one-line summaries), and pasted
`**name:**` speaker lines normalize to the same `##` turn headers —
reading a transcript always returns that one format, whatever the file
holds. Before the write the
transcript is **secret-scanned**
(API keys, tokens, passwords, private keys, JWTs): a hit refuses the call
and names the lines, unless `redact: true` masks each with `[REDACTED]` or
`sensitive: true` keeps it and tags the artifact `!sensitive`.
`discussions.transcript_max_mb` (default 20) caps the size, and the reply
always warns that the transcript enters the plans git repo.

**Retrieval:** `query type=discussion` lists them; `search` covers the
distilled sections (add `in:transcript` for the raw layer); `brief <id>`
shows the distilled sections, participants, related items and the
transcript size in under ~120 lines.

**Promote** turns a `## Guidelines` or `## Decisions reached` line into a
project record — with a human gate. `promote {id, section, line, to:
lesson|decision, domain?}` records a pending candidate on the discussion
(the inbox and the web board list it) and links it in `## Actions`. Only
when the human approves does anything land: a lesson line in
`lessons/<domain>.md` that names the discussion, or a `D-NNNN` record
whose `item:` is the discussion. A rejection writes nothing; either way
`## Actions` links the result, so the provenance stays visible.

## 5. State machine

```
draft ──approve_plan──▶ ready ──claim──▶ in_progress ──submit──▶ in_review ──accept──▶ done
  ▲                       ▲                │    │                    │
  │                       │                │    └─ask──▶ waiting ────┘ │
  └──────── reject ───────┼──── release ◀──┘                           │
                          └───────────────── release ◀─────────────────┘
hold     = human only; draft|ready ──hold──▶ hold ──unhold──▶ ready
                       ready|hold|done ──to_draft──▶ draft
review  = agent only, in_review, never the holder, never the submitter's
          model (a session without a declared model falls back to its
          agent name): records a verdict on the submission (ai_review).
          `ok` is advisory — status untouched. `issues` is the one
          send-back path: a holder live on this machine keeps the claim
          and fixes ──▶ in_progress; a dead or outgrown holder's claim
          ──▶ ready, branch kept; a holder on another machine keeps its
          claim and the item stays in_review for it. Capped at 2 issues
          verdicts in a row — then the item stays in review for the human.

workspace.yaml review_models = {deep, quick, deep_from_tier (default
          heavy)}: when set, review also requires the reviewer to
          declare a model, items at or above deep_from_tier need the deep
          model, lower items the quick or deep model; next filters the
          reviewer pool the same way; te validate warns on unset models
          Auto-accept and batch accept also apply the rule: an ok review
          without a compliant reviewer_model never arms the delay — the
          item waits for the human and says so
withdraw = holder only, in_review ──▶ in_progress, claim kept: the
          submitter pulls its submission back to keep working before the
          human looks at it
takeover = claim on in_review carrying an `issues` verdict: any agent
          session on the claim's machine takes claim and worktree over
          ──▶ in_progress (cross-machine refused — worktrees are
          machine-local, §6.3). The same takeover applies to an
          in_progress item whose holder can't act from this daemon (dead
          session): the new session takes claim, worktree and branch over
          and continues where it stopped — a dead holder must not strand
          the work. A live holder's in_progress claim stays untouchable.
reject   = human only: in_review ──▶ in_progress, claim kept — the holder
          fixes and resubmits. `te reject <ID> --release` instead sends it
          ──▶ ready: the claim is released, branches kept (dirty work is
          WIP-committed first), so another agent's claim resumes the same
          work. On ready, reject un-approves ──▶ draft.
release  = in_progress|waiting ──▶ ready as before; on in_review it also
          means "submission back to the pool": claim dropped, branches
          kept. The holder may release its own claim anywhere; an agent
          session may release someone else's in_review claim only on the
          claim's machine and must say why (note required, recorded under
          ## Review). Releasing another machine's claim stays human-only.
blocked  = derived: any depends_on not done (in_review counts as done
           unless workspace.yaml review_unblocks: false)
dropped  = human only; ──undrop──▶ draft (re-approval required)
flag_drop= agent only, any non-terminal status: advisory `drop_request`
          (by / reason / at) — the human's `drop` approves, `unflag_drop`
          keeps it; status and claims are untouched meanwhile
ask to:peer = holder only: the question is recorded on the item but the
          item stays `in_progress` — peers answer first (below). A second
          ask while a question is open is refused.
answer_peer = another session's job: never the asker, and an agent must be
          the asker's tier or higher. The answer lands in ## Notes and in
          `meta.peer_answer` (the holder sees it in brief); the item stays
          `in_progress`. The human may answer a peer question the same way.
peer_timeout= daemon sweep: a peer question unanswered longer than
          `peer_answer_after` becomes a normal human question ──▶ waiting
          (the `notify` kind `question` covers it).
change_answer = human only, any status but done/dropped: revise the item's latest answer
           (same decision id, version +1, old → new in the Log)
done     = terminal, but ──to_draft──▶ draft reopens it (done-by-mistake;
           the item goes through approve → claim again)
```

- `turn`: `draft`, `hold`, `in_review`, `waiting` → **human**; `ready`, `in_progress` → **agent**.
- `review_unblocks` (default `true`): a dependency that is submitted
  (`in_review`) unblocks its dependents, so approved work can go on in
  sequence without waiting for each acceptance. `brief` marks such a
  dependency "not accepted yet"; if it is rejected while a dependent is
  started, the inbox shows a `started_on_open_dep` warning. Set `false` to
  require `done`.
- Per task, `unblocks_on` overrides that for the task's dependents:
  `done` makes it a **key task** (🔑 — dependents wait for its acceptance;
  `te key <ID>`, the toggle on the item page), `review` lets them start at
  review even in a strict workspace; unset follows the workspace.
- `hold` parks an item: it is not a draft (the plan is fine), but not for
  agents yet — `next` skips it and `claim` refuses it. `te hold` / `te unhold`
  / `te draft`, or hold / resume / to draft in the UI. A claimed item must be
  released before it can be held — except `in_review`, where hold parks the
  review and frees the claim (the branches stay, TE-0176).
- `archived` is a **tag, not a status** (`te archive` / `te unarchive`, the
  Archive page in the UI). The item keeps its real status, so dependency
  chains still resolve (an archived `done` dep is still done) and agents see
  it tagged `[archived]` in `brief`. Archived items leave the board, inbox,
  graph, `query` and `next`, and cannot be claimed. Claimed items must be
  released first.
- `star_color` is the human's **bookmark** (`te star <ID>
[yellow|red|green|blue]` / `te unstar`, ★ on board cards and the item
  page — clicking flips none → yellow → red → green → blue → none). A pure
  marker with no workflow effect: it works in any status — even while
  claimed — hides nothing, and never feeds `next` ordering (that stays
  `priority`-driven).
- `ai_review` is the latest **AI peer review** of the current submission —
  written by `review` from an agent session that is _not_ the
  holder (a self-review would only manufacture a trust marker): verdict
  `ok|issues`, reviewer session, date, note. An `ok` is a triage hint for
  the human's review queue (badge on board cards, marker in the inbox,
  banner on the item page); `issues` sends the submission back (§5).
  `accept`/`reject` stay human-only and the turn stays the human's.
  Anything the human must decide on carries
  `ask_human` — the short decision card (GL-0344): `problem` ≤40 words,
  `recommendation` ≤30 words, optional 2–3 `options` of ≤4 words each. A
  `needs_human` review and an `issues` verdict require it. Every verdict
  requires `summary` — what the reviewer verified and why, in STE.
  `ask` takes an optional
  `context` for the detail — the question text stays ≤40 words.
  Word limits are advisory (TE-0177): an over-limit field is accepted and
  the reply carries a `warn:` line with the field, the count and the limit;
  a missing required field still fails.
  `note`, `report` and `ask_human.options` are accepted for one release and
  render inside the findings list (TE-0178); `findings` is the structured
  fix list the holder answers.
  The review card shows `problem` and `recommendation` as text (TE-0176):
  its buttons are fixed actions — **Accept**, **Send back to coder**
  (the `review` issues verdict with the human as actor: a live local
  holder keeps the claim and fixes, a dead or outgrown holder's claim
  goes to `ready` with the branch kept, a holder on another machine is
  untouched, never capped and never `needs_human`), **Create follow-up
  task** (propose with `found_by` set; the form opens with a default
  title naming the item, the item's project and editable domain
  suggestions — the item's own plus text-inferred ones from
  `GET /api/items/:id/followup-hints`; an empty domain list is refused,
  TE-0250) and **Hold**. A propose without `project` inherits the
  `found_by` item's project, so a follow-up stays in the project of the
  work it was found in; an explicit `project` wins, mixed or root-only
  origins keep the workspace default. Picks are no longer
  recorded as D-records — decisions come only from `answer` (an agent
  `ask`) and from promoted decision lines on discussions. Existing
  review-card picks list at `GET /api/decisions/review-card-picks`
  (read-only) and are excluded from `domain_decisions`.
  `submit` clears it (a fresh submission starts
  unreviewed).
- `findings` is the latest review's **structured checklist** (GL-0321):
  `review` may carry `findings: [{text, where?, severity:
  must|should}]`, stored on the item and shown on the item page above the
  folded report. The holder answers on the next `submit` with
  `finding_states: [{finding: <1-based>, state: done|skipped, reason?}]` —
  an unanswered `must` refuses the submit (INVALID_TRANSITION). The states
  write back onto the checklist and into `## Review`; a review without
  findings clears the list (it was already answered). Old reviews with
  only text show as before.
- An **idea** is a **source document**, not work: a thought, brainstorm or
  spec the human (or an agent, via `propose type:"idea"`) captured for
  later planning. `claim` refuses it ("ideas are sources — plan from them")
  and `next` skips it — the same treatment epics get. Its lifecycle is the
  normal one minus execution: `draft` → `ready` is an optional "triaged"
  marker, never a gate — an agent may plan from an idea in any status;
  `complete`/`drop`/`archive` close it out. The link back is `relates`:
  items generated from the idea name it in `relates` (reference only — no
  ordering, no gate), and the idea's page lists its referrers under
  "referenced by". `te relate <ID> [refs|--off]` edits the edge, like `te deps`.
  Ideas live on their own page (`#/ideas`), never in the inbox or on the
  board: each row folds open to the plans and tasks that name it.
  `idea_state` is **derived, never stored**: `dropped` first, then `done`
  — the stored verdict, or every live referrer done (≥1 referrer) — then
  `draft`, otherwise `ready`: done beats draft, so a draft source whose
  tasks all finished shows done. Ideas never track `in_progress`, they
  are sources. A referrer that is an epic counts through its leaf tasks
  — naming the plan in `relates` is enough; a dropped plan's leaves
  count nothing. On its sweep the daemon marks such a source's stored
  status `done` (`source_auto_done`, like `plan_auto_done` for epics —
  §5), so the archive sweep and the UI treat it as finished. `idea_refs`
  holds the referrer ids and `idea_progress` the done/total over live
  referrers (dropped ones do not count); archived referrers count as
  hidden.
- A **plan** is an epic; its parts are the items whose `parent` points at
  it (sub-plans are epics too, so it nests). `plan_state` is **derived,
  never stored** — the children alone decide it: `dropped` when the human
  drops it, `draft` with no children or every child still a draft,
  `in_progress` while any part is in flight (claimed, waiting or in
  review — the plan itself belongs to no machine, its parts may run on
  different ones), `done` when the stored status says so — a hand or
  auto-done verdict — or when every descendant is done/dropped and no
  problem under the plan is still open (a sub-plan marked done counts as
  done for its parent; parent cycles count as not done), `ready`
  otherwise. In-flight parts beat a stored done: a reopened part drags
  the plan back to `in_progress`. Each part's own `draft` status is the
  only gate — approving the epic approves its draft children in the same
  click (one event per child), and a ready part under a draft plan is
  claimable as usual. `plan_progress` is finished/total over
  non-epic descendants; archived parts still count. Epics are plans, not
  work — `next` skips them and `claim` answers "epics are plans — claim
  their tasks". A plan in `done` state whose status is not yet `done` gets
  `plan_auto_done` on the daemon sweep — stored status catches up with the
  derived state and moves forward only, so parts added later show the plan
  `ready` again until the human re-drafts the epic.
- **`derived_status` is the display status** (TE-0656 / D-0044), derived,
  never stored: a type opts in with a `derived_status:` map in pack.yaml
  whose keys are the kernel condition names `empty`/`open`/`moving`/
  `finished` and whose values are the state names the pack shows. The
  kernel picks the algorithm from the type's `source` or `container`
  flag — a source reads its live referrers through the source-state and
  problem-origin edges (`empty` no live referrer → `open` → `finished`
  when every live referrer finished; a stored done verdict wins), a
  container reads its children's own classes recursively (`empty` no
  children → `open` none started → `moving` any part moving or done
  while others open → `finished` all closed; a sub-container counts by
  its own derived status, a child-edge cycle falls back to the stored
  status). A stored `dropped` always wins and stays stored.
  `idea_state`/`plan_state` keep their detail-facet meaning (refs,
  progress, superseded). Item rows, view rows, `te ls` and every status
  filter read `derived_status` where the type declares one;
  `te validate` reports a `status_mismatch` finding when a container's
  stored status sits on a different phase than its derived one.
- **Delete** (`te delete <ID> --yes`, delete in the UI) removes an item from
  TeamEngage, not from disk: the tracking file goes, the event log keeps a
  `delete` record, and in overlay mode the task file stays as plain Markdown
  (its `te:` line removed, its path added to `ignore:`). Deleting the file
  itself is the human's own git operation. Refused while claimed or while
  another item depends on it or names it as parent. Milder options first:
  drop (decided against, still listed) and archive (hidden, restorable).
- `drop_request` is the agent's **delete flag** (`flag_drop` tool, any tier,
  any non-terminal status — claimed or not): advisory only. The item keeps
  its status and claim until the human drops it (the claim is released and
  work cleaned up, as always) or keeps it (`te unflag` / "keep" in the
  inbox, `unflag_drop`). The flag carries the flagger and its reason so the
  human sees who asked and why.
- **A draft is fully editable** — the agent `edit` tool (planner tiers:
  standard/heavy) rewrites any field of a draft: title, summary, acceptance
  (the whole checklist is replaced), touches, depends_on, parent, targets,
  tier, domains and non-managed `##` sections (Notes/Review/Evidence/
  Walkthrough/Handoff/Log/History are refused). The item stays a draft, so the human's
  approve remains the gate — every edit is by definition pre-approval. For
  anything non-draft the human's `to_draft` is the go-ahead to rescope.
- **`depends_on` may change after creation** — `te deps <ID> [refs…]`, the
  pencil next to "waits on" on the item page, or `edit` on a draft. Refs
  are validated (each must exist locally or in a linked workspace, no
  self-dependency, no cycles); in overlay mode the `**Depends on:**` and
  `**Parent:**` lines in the task file are rewritten to stay in sync (the
  item's meta stays the source of truth — a hand-edit of the line alone
  changes nothing).
- Only the human performs `approve_plan`, `accept`, `reject`, `drop`,
  `undrop`, `unflag_drop`, `complete`, `hold`, `unhold`, `to_draft`, `archive`/`unarchive`,
  `star`/`unstar`, and `release` of someone
  else's claim — except an agent may release an `in_review` claim held on
  its own machine (see `release` above).
- `complete` (`te done <ID>`, "mark done" / "already done" in the UI) moves
  any non-done item straight to `done` — for work finished outside
  TeamEngage. No review and no merge: a claim is released, branches are kept.
- `accept` **auto-merges** the item's branches locally (§6.3) — never pushes.
  A merge conflict sends the item back to `in_progress`, turn → agent, with the
  conflict as a log note.
- The human can `claim` too: held by `human`, `next` skips it, targets locked
  against agents until released.
- Agents may _create_ items, but only as `draft` (plans and wishes need a human yes)
  — unless the workspace runs `autonomy: solo`, below.
- `autonomy` (workspace.yaml, default `strict`) sets how many human gates
  there are. `solo` is for one human or a small team:
  - an agent's proposal that `depends_on` an existing, non-dropped item (a
    fix or follow-up of known work) is approved by the daemon and lands
    `ready`; epics and free-standing proposals stay drafts, and so does
    anything the human proposes;
  - a submission whose latest peer review is `ok` is accepted by the daemon
    once the review is older than `auto_accept_after` (default `30m`) — the
    same local merge, never a push. Board cards and the item page show a
    ⏱ countdown; the human stops it with **stop auto-accept** (that
    submission only — `auto_accept_off`, cleared by the next submit), by
    rejecting, or by making it a key task (🔑 — key tasks are never
    auto-accepted); a resubmit or `issues` verdict resets the clock. A
    reviewer's own `needs_human` flag ("ok, but the human should decide")
    exempts the submission the same way — no countdown is armed. Archived items
    and human claims are skipped. `auto_accept_rules` refines the delay per
    item: an ordered list of `{tier?, project?, domains?, after}` — the first
    rule whose conditions all match wins (the item must carry every listed
    domain), `after: never` keeps the accept the human's, and unmatched
    items fall back to `auto_accept_after`. The item page names the rule
    behind its countdown.
    Everything else stays human-only in both modes: pushing, drop/undrop,
    delete, archive, star, hold, change_answer, and releasing
    another machine's claim. `hello` adds an `autonomy: solo` rules line.
- `trust_suggest_after` (workspace.yaml, default 10) turns advice
  follow-ups into rule suggestions — in either autonomy mode. When the
  human has followed the same low-risk accept or approve advice type —
  the (action, item type, tier, project, risk) tuple — that many times
  in a row, the inbox shows a suggestion card with the rule's text.
  **turn on** appends the rule to `auto_accept_rules` or
  `auto_approve_rules` in workspace.yaml — the human's click is the only
  path that writes one, the daemon suggests only. **not now** snoozes
  the card until the run doubles. No suggestion comes for reject, drop
  or answer advice, nor for risk medium or high. When the human later
  overrides an advised item on a ruled type, a second card asks to keep
  the rule or turn it off — off removes it from the yaml and snoozes the
  suggestion the same way. Everything replays from `trust_rule` /
  `trust_snooze` events — nothing is stored, a hand-edited
  workspace.yaml re-derives the state.
- `auto_approve_rules` (workspace.yaml) is the approve side of
  `auto_accept_rules`, again in either mode: a matching draft whose
  current advice is `approve_plan` at risk low is approved by the daemon
  sweep once the advice is older than the rule's `after` (`never` keeps
  the approve the human's; a malformed delay never approves). The Log
  line marks it `auto — auto_approve_rules #N`, like
  an auto-accept's. Key tasks (`unblocks_on: done`), items whose review
  needs the human, and the types that are always human decisions (epic,
  feature, idea, discussion) never match.
- `auto_archive_after` (workspace.yaml, unset = off) removes the routine
  archive clicks: on its sweep the daemon archives any item whose status has
  been `done` or `dropped` for longer than the duration (`finished_at` in the
  item file records when the terminal status was entered). A starred item is
  never archived by rule, and a claimed one is skipped until its claim is
  released. Each archive lands in the event log with actor `daemon`. With the
  key set, a plan the sweep marks done also has its finished parts archived
  in the same step.
- `auto_release_after` (workspace.yaml, default 2h; `0` = off) sweeps a
  claim nobody handles without a click: when a claim is stale longer than
  the duration — dead holder or a live holder that never touches the item —
  the daemon releases the item to `ready`, logs a `claim_swept` event, and
  the worktree and the branch stay for the next claimant. A claim held by a
  running dispatcher child is never swept.
  `in_review` items and claims held on other machines are never released;
  each release lands in the event log and the item log with actor `daemon`.
  Any claim whose holder is provably dead releases earlier, at
  `dead_session_release_after` (default 5m; `0` = off): the pid probe
  fails, or the session ended and its tombstone (or a dispatcher-minted
  session id, which persists in `minted_ids` past a restart) is all that
  is left. The release note and the `claim_swept` event name the cause
  (`pid gone` / `last_seen stale`), and the item's next pick waits
  `dispatch_retry_after` (default 10m) so a spawn→die→release loop cannot
  churn; `te dispatch reset` clears the hold. A claim whose holder the
  daemon never saw — no session, no tombstone, no minted id — keeps
  `auto_release_after` as its only bound.
- `dispatch` (workspace.yaml, unset = off) makes the daemon the foreman:
  while `enabled`, each 10s sweep picks matched items with `pickNext`
  (`review` -> `fix` -> `resume` -> `takeover` -> `work`) and starts one
  agent process per item (`coder` or `reviewer` from `dispatch.agents` or
  `~/.teamengage/machine.yaml` `run:`) while `online_issues < max_issues`.
  `online_issues` counts the union of active dispatched items and live local
  `in_progress` manual claims; idle `hello` sessions do not consume slots.
  An optional case-insensitive `filter` restricts candidates by space- or
  comma-separated clauses. An empty filter matches nothing — `te dispatch
  on` refuses a blank filter (`no_filter` in `status.why_idle`), and
  clearing the filter while `on` stops new picks without touching running
  children. The deliberate match-all selector is `*`; a bare manual
  `te run` keeps its unrestricted pick. Clauses: item ID wildcards (`SE-01xx:inreview`, `SE-01*`,
  where `*` matches any text, `?` one character, and `x` after `-` one digit),
  plan subtrees (`Plan PL-1032:ready`, `plan:PL-1032`, `in:PL-1032`), and
  domains (`#webclient:ready`), with optional `:ready`, `:inreview`, or
  `:inprogress` suffixes. A `-` prefix negates a clause: positive clauses
  still OR together, but an item that hits any `-target` is out — so
  `#webclient -WC-0012` selects the domain minus one task, and `-WC-0012`
  alone matches everything but it. When all matched items finish, dispatch stays `on`
  and watches for new matches. Every pick first passes `admit()` — the item
  must sit below `max_attempts`, carry no `dispatch_blocked` flag, and meet
  its mode's checks (`fix` needs a spare round plus an issues note or
  findings, `resume` a dead claim whose holder session this dispatcher minted,
  `takeover` any other local claim dead longer than `takeover_grace_after`
  regardless of holder name — `hello` skips adoption outside `resume` so the
  child's `claim` takes it over, and live claims are never touched — `review` a
  reviewer command whose declared model satisfies `review_models`, and every
  mode waits out the `dispatch_retry_after` hold the claim sweep sets on an
  item it freed for a dead session). The
  matched preview and `dispatch_start` carry these admission reasons. Two
  failed runs on one item write `dispatch_blocked` with the reason in its
  Log — the human's `unblock` clears it. A `dispatch.agents` entry filtered
  as a legacy `te run` command warns through `dispatch_config` and the
  status `warnings` lines instead of dropping silently. Each start writes
  `dispatch_start`; three consecutive failures for a role switch dispatch
  off (`dispatch_off`).
  `te dispatch on|set|off|status [--max <n>] [--filter <expr>]` controls it;
  changes are human-only. Commands run in the workspace root with `TE_PROMPT`,
  `TE_ITEM`, `TE_MODE`, and `TE_SESSION`, and log to `~/.teamengage/runs/<ws>/`.
  Sessions, HTTP tokens and the children table are in-memory — a daemon
  restart orphans every running agent (and before the pid attach, a quiet
  agent's session was idle-pruned while it worked). `te discover`
  (`POST /api/dispatch/discover`, human-only; the daemon runs the same scan
  at start) reads `/proc` for `TE_ITEM`/`TE_SESSION` markers and reattaches
  each orphan's root process: a session minted with the process pid (the
  pid probe, not `session_idle_after`, governs it), the item's dead claim
  adopted to that session, the recovered token rebound so the next
  `X-TE-Session` call works without a new `hello`, and the pid back in the
  children table so it counts in `online_issues` and its exit is reaped
  (`dispatch_discover`, `dispatch_reaped` events).
  The forced levers are human-only too (`POST /api/dispatch`, the CLI and the
  team page): `te dispatch pause [--kill] [reason]` stops new starts at once
  and names the reason in `status.why_idle` as `paused: <reason>`; `resume`
  or `on` lifts it. `te dispatch block <id> <reason>` sets `dispatch_blocked`
  like the breaker does; `unblock` clears it. `te dispatch push <id>` sets
  `dispatch_push` — the positive mirror: a one-shot queue flag a work pick
  admits past the filter (positive non-match and `-` exclusions both lose)
  while the other admission gates still apply; the flag clears on claim and
  `unpush` lifts it. Pushing an item already in `in_review` works the same
  way, but only while it is unreviewed (no `ai_review`): a one-shot review
  pick spawns instead of a work pick, the usual reviewer-model and
  `dispatch_blocked` gates still apply, and the flag clears when the review
  session spawns — a failed spawn keeps it. `status().pushed` lists the
  pushed-but-unclaimed ids plus pushed items whose only claim is a live
  `in_review` submission.
  `te dispatch reset <id>`
  clears the in-memory tried/fix/failure counters and the dead-session
  retry hold so a repaired item retries clean. The team page puts
  pause/resume beside the toggle and
  block/unblock/reset on matched candidates.
  Each child's agent-CLI conversation id is recorded on the running entry,
  in `te dispatch status` and in its run log — devin ids come from
  `devin list` in the session's directory, everything else from a
  `session_id` line in the child's output (claude `--output-format
  stream-json` prints one). The id feeds the urgent-mail resume path: a
  `coder_resume_command` / `reviewer_resume_command` under `run:` in
  `~/.teamengage/machine.yaml` (e.g. `devin -r {conversation} -p
  --permission-mode dangerous --`) restarts a stopped child inside its own
  conversation so the agent keeps its work (§16).
- `peer_answer_after` (workspace.yaml, default `30m`) is how long a
  `to: "peer"` question waits for a peer before the daemon turns it into a
  normal human question: the item moves to `waiting` and shows in the
  inbox's Questions. While it is open it sits in the inbox's separate
  **Peer questions** list and in eligible agents' `next` output.
- `notify` (workspace.yaml, unset = off) alerts the human on events that
  need a decision — a question asked, a `flag_drop` or `needs_human`
  review, an item held at `max_attempts`, an ops job parked at a gate, or
  the daily digest (posted once per UTC day). Each rule is
  `{on, command | url}`: the daemon runs the command with the event JSON on
  stdin or POSTs the JSON to the url. One alert per event per rule; a
  failed alert is logged and never stops the daemon.

## 6. Concurrency — the core

### 6.1 One daemon per machine, many clients

```
 Claude Code ─┐ (stdio shim)
 Gemini CLI  ─┤ (stdio shim)          ┌───────────────────────────┐
 Cursor      ─┼──── MCP over HTTP ───▶│ teamengaged (1 per machine)│──▶ plans repo ⇄ git ⇄ other machine
 te CLI      ─┤                       │ index · claims · events    │──▶ worktrees, clones, snapshots
 Web UI      ─┘                       └───────────────────────────┘
```

- `teamengaged` listens on `127.0.0.1` with a token from `~/.teamengage/daemon.json`.
- It speaks **MCP Streamable HTTP**. For IDEs that only launch stdio servers,
  `teamengage mcp` is a thin stdio↔HTTP shim that **auto-starts the daemon** if needed.
- All writes go through one in-process queue → no two writers on this machine
  ever touch a file. Each daemon write is also a small git commit in the plans
  repo (`te: GL-0013 claimed by claude-code@desktop`), so history and sync are free.

### 6.2 Plan-level safety (within a machine)

- **Optimistic concurrency:** every mutating call carries the item's `version`;
  a mismatch returns `conflict` with the fresh item. Agents re-read and retry.
- **Atomic writes:** write temp file → fsync → rename.
- **Claims don't expire.** Every call from the holding session updates
  `last_seen` in the claim. After `stale_after` (default 24h, per workspace) with
  no activity the claim is shown as **stale** in the human inbox; it stays held
  until the human releases or reassigns it. Agent notes are kept on release.
- **Human edits:** the daemon watches files. A hand edit in VS Code is accepted
  as a write by `human`, version bumped, re-indexed. Invalid frontmatter is
  reported in the UI, never silently overwritten.

### 6.3 Code-level safety

Plan safety is not enough — two agents in the same checkout corrupt each other.

- Each item declares `targets`: resource + path globs.
- `claim` **refuses** if another claim (agent or human, any machine known after
  the last sync) has an overlapping target, and returns who holds it and where.
  `next` already skips such items. This logical lock works for every resource kind.
- `**Touches:**` paths are softer: two open (`ready`/`in_progress`) leaf items
  that name the same `repo: path` (or a covering glob) get an `overlap`
  warning — a `warn:` line in the claim reply and brief, a chip on the board.
  It never refuses; done and dropped items do not count.
- Isolation and delivery depend on the resource kind:

| Kind                                   | On claim                                                                                           | On accept (auto)                                                                                          |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `git` (local path, in or outside root) | worktree on `te/<ID>-<session>` under `.teamengage/worktrees/`; paths returned to agent            | merge into `base` (`--no-ff`), remove worktree, delete branch; mark **not pushed**                        |
| `git` (remote `url`)                   | managed clone in `~/.teamengage/clones/` (pulled from its source), then worktree as above          | merge in the clone; mark **not pushed**                                                                   |
| `ssh` (e.g. Raspberry Pi)              | snapshot target paths to `~/.teamengage/snapshots/<ID>/<ts>/` + hashes; agent gets `host` + `path` | nothing to merge; evidence = diff vs snapshot + commands/output. `te rollback <ID>` restores the snapshot |
| `folder`                               | snapshot (optional, `snapshot: true`)                                                              | nothing to merge                                                                                          |
| `url`                                  | reference only, never locked                                                                       | —                                                                                                         |

- **Push tracking, not pushing.** After a merge the item shows per-resource
  `not pushed`. The human pushes wherever they want (`git push origin_local`, a
  different remote than the one pulled from, or not at all). The daemon detects
  it by checking `git branch -r --contains <merge>` on fetch and records
  _which remote(s)_ now contain the work.
- `submit` records per-target evidence (branch + commits, snapshot diff, test output).
- Merge conflicts on accept are never auto-resolved: item → `in_progress`,
  agent rebases in its worktree and re-submits.
- Worktrees can be disabled per resource (`worktree: false`); then the logical
  lock is the only protection and the agent works in the main checkout.
- The daemon refuses dirty main checkouts at merge time rather than stashing
  the human's uncommitted work.
- Worktrees, clones and snapshots are machine-local. An item claimed on the
  desktop is worked on the desktop. To move it, run `te sync --leave` there
  (release + push the branch) and `te sync` on the other machine, where the
  next claim resumes the branch.

### 6.4 Agents are local

Agents run on the human's own machines and reach that machine's daemon on
`127.0.0.1` (Claude Code, Gemini CLI, Cursor, Windsurf, Devin desktop, …).
Remote _hosts_ like a Raspberry Pi are **resources** (ssh), not agent hosts.

### 6.5 Multiple machines (desktop + laptop)

Machines share the **plans repo** through git; nothing else is shared.

- **Conflict-free file design.** Claims are one file per item (`claims/<ID>.yaml`),
  events are one stream per machine, and claiming never edits the item file.
  Ordinary syncs therefore merge cleanly.
- **Sync modes** (`sync:` in `workspace.yaml`):
  - `manual` (**default**) — the human pulls/pushes the plans repo as today. The UI
    shows "N local plan commits not pushed / M behind" and claims made since the
    last push are marked _unsynced_ — another machine can't see them yet.
    To narrow the race without changing anything local, `claim` first runs a
    read-only `git fetch` of the plans repo (if it has a remote and is reachable)
    and checks the fetched `claims/` for overlaps; it refuses with "claimed on
    laptop by gemini-cli — pull first" instead of creating a double claim.
    Offline, the claim proceeds and is marked _unsynced_.
  - `auto` — around every mutation that takes shared state, the daemon pulls
    then pushes the plans repo **only** (never code repos): it pulls
    (fast-forward only, task-folder edits stashed around it) before `claim`,
    before `propose`, and before an ops job takes a target lock, and pushes
    after each daemon-made plans commit. This shrinks the race window to
    seconds. Applies only to the plans repo, which is TeamEngage's own data.
    A pull that finds the branch diverged replays the local plan-state
    commits on the remote tip (rebase --autostash — what the human would
    run), with union-merged append-only logs keeping it clean; a rebase
    that hits a real conflict aborts and is reported. Offline, or
    with no remote, the mutation proceeds and is marked _unsynced_.
- **Id allocation is remote-aware.** Next-id for items and `D-` decisions
  counts ids on the fetched upstream too, so a stale local counter never
  hands out an id another machine already pushed — in `auto` (fresh pull)
  and in `manual` (the pre-mutation fetch updates the tracking ref) alike.
  If a propose still loses the race — the remote took the same ids in the
  seconds between pull and push — the colliding items are renumbered to
  fresh ids, references and `te:` lines rewritten, and pushed once more;
  the remote's ids always win. Any unpushed commit that is not the
  daemon's own makes the repair stop and report instead — the daemon
  never rebases a human's work and never merges diverged histories.
- **Code travels too** (`te sync`). A task worked at the office continues
  at home from the same commits. Sync pushes and fast-forwards each git
  resource's base branch (accepted merges) and every `te/<ID>-*` branch of an
  open task, and prunes remote branches of finished tasks once the base
  holds them. Repos that aren't resources (overlay mode: agents work in the
  repos in place) are listed under `repos:` and carry their checked-out
  branch. `te sync --leave` first releases this machine's in-progress
  claims. Release WIP-commits the worktree and keeps the branch, so the next
  claim on the other machine resumes on it. Anything diverged or dirty is
  reported, never merged.
- **Double-claim race.** If both machines claimed the same item (or overlapping
  targets) before syncing, the merge shows two claims. The daemon keeps the
  earlier one, marks the other **conflicted**, tells that agent on its next call
  to stop and release, and puts it in the human inbox. Its worktree is kept so
  no work is lost.
- **Item edit conflicts** (rare, since claims serialize work on an item): a git
  conflict in an item file is surfaced in the inbox for the human to resolve;
  the daemon never rewrites a file containing conflict markers.

## 7. Agent interface (MCP tools)

All responses are compact text; IDs + one-line titles unless detail is asked for.

| Tool                            | Purpose                                                                                                                                                         |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hello(agent, workspace?, tier?, role?, model?)` | Register session; returns session id, machine, workspace summary, any claims this agent should resume. Optional `role` — planner, coder, reviewer, ops — is stored on the session and picked by `next`. Optional `model` — the model id, stored lowercased on the session and copied to `submitted_model` on the item and the submit event, and to `reviewer_model` on `ai_review` — is shown on the team panel and the item page. |
| `next(limit=3)`                 | Ready, unclaimed items whose targets are free, best first. With a session role the pool changes: a reviewer gets `in_review` items it did not submit, a planner gets ready ideas and discussions nothing references yet (a draft source needs the human's approve first) plus light-authored drafts to vet, a coder/ops gets ready items as usual. |
| `brief(id)`                     | Exactly what's needed to work: item, outcomes of its deps, inherited decisions, resolved targets (worktree paths, ssh host/path), the parent plan's full Summary/Architecture + its decisions, each relates source's digest (TE-0179, capped per block at `brief_inherit_lines`), and — on a submitted item — its own Evidence, For the human, Walkthrough and latest Review. |
| `claim(id)`                     | Take an item (+ target locks, worktrees, snapshots). On an `in_review` item with an `issues` verdict this takes the claim over — same machine only.             |
| `release(id, note)`             | Give back an item → `ready` (claim dropped, branches kept). On `in_review` a non-holder session may do it only on the claim's machine and must give the reason. |
| `withdraw(id)`                  | Holder pulls its own submission back: `in_review` → `in_progress`, claim kept.                                                                                  |
| `log(id, note)`                 | Progress note (also updates `last_seen`).                                                                                                                       |
| `ask(id, question, options?)`   | Raise question → item `waiting`, turn → human.                                                                                                                  |
| `submit(id, evidence)`          | Commits + required `summary` — one STE line under `## For the human`; `tests` auto-fills from the stored `te verify` results when omitted; `walkthrough` is required on heavy-tier items, optional otherwise (TE-0178). `what`, `how` and `notes` are accepted for one release and fold into `summary`. Optional `cost` `{model, tokens_in, tokens_out, usd}` → one `cost:` line in Evidence, summed by metrics. Optional `provides[]` → `provides:` lines in Evidence; a dependent's brief lists them under the dep outcome (GL-0325). `finding_states[]` answers the last review's must/should checklist (GL-0321). Optional `extra_touches[]` + `extra_touches_reason` — up to `extra_touches_max` (default 2) `repo: path` files the commit carries outside the task's Touches; each lands as an `outside scope:` Evidence line the reviewer judges, and a path locked by another live claim is refused (TE-0183). |
| `review(id, verdict, note?, …)` | Second session (never the holder) records a verdict — `ok` is advisory; `issues` sends the work back (§5); max 2 issues verdicts in a row, then it stays for the human. |
| `propose(items[])`              | Create `draft` items/edges (a plan for the human to approve).                                                                                                   |
| `edit(id, reason, …)`           | Rewrite a draft — any field incl. depends_on/parent and `##` sections; planner tiers only, the item stays a draft.                                              |
| `flag_drop(id, reason)`         | Ask the human to drop the item — advisory flag for the inbox; any non-terminal status.                                                                          |
| `lesson(domain, text)`          | Offer a lesson for a domain — a candidate that waits in the inbox for the human; a repeat of an existing line just refreshes its date; unknown domains refused (INVALID_TRANSITION). |
| `query(filter)`                 | Search by status/type/state/project/domain/resource/text/claimed/starred; `q` = board search (all words in id/title/file/#domains). Archived items never match. |
| `graph(root?, depth?, filter?)` | Mermaid text of a scoped subgraph.                                                                                                                              |

**Shared lessons** — one markdown list per domain at
`lessons/<domain>.md` in the plans folder. Any session may `lesson`
a line (`domain`, `text`); it lands in the inbox as a pending candidate —
the file changes only when the human accepts, under the candidate's own
session and date. A line whose text repeats an existing one merges into
it and refreshes its date instead of duplicating it. Each file caps at
`lessons_max` lines (default 25); an accept that would cross the cap asks
the human which existing line to drop. An unknown domain is refused so
typos teach nobody. `brief` shows the lessons of the item's domains,
newest first, at most ten. The human deletes single lines on the domains
page — agents cannot (FORBIDDEN).

### Rules — scoped limits delivered at claim

A **rule** is a lesson record of kind `rule`. It is a short limit, not a
procedure: a **skill** is a procedure an agent loads when a task names it,
while a rule is matched by scope and arrives in the brief. A task file
never holds rule text or rule names.

- **Scope selector.** One ` (for …)` selector carries the optional axes
  `repos`, `paths`, `domains`, `apps`, `machines`, `roles`, `models` and
  `kinds`; an empty axis matches anything, and every declared axis must
  match. The item side answers Touches repos and paths, domains, apps and
  machines; the session side answers role, model and agent kind. The same
  `scopeMatches` function serves lessons, memories and rules.
- **Delivery at claim.** The brief selects the live rules whose scope
  matches the item and session and prints a `rules:` block — one
  `<id> v<n> — <text>` line each, narrower scope first, capped at 15 lines
  and 1500 characters. Past the cap, one line names
  `GET /agent/rules?item=<id>`; `GET /agent/rule/<id>` prints the text and
  its `see:` detail file, capped at 120 lines. The claim records the served
  ids and versions. A review brief marks a rule changed since the claim;
  a breach of a served rule is a should finding that names the rule id,
  while a rule changed after the claim is a note, not a finding.
- **Session dedupe.** The daemon keeps the hash of the rule set it last
  printed to each session. A repeat brief with the same set prints
  `rules: unchanged (<hash>)` instead of the lines; any change prints the
  block again.
- **Versions, supersede and retire.** A rule keeps its `#domain:n` id; a
  `supersedes` proposal becomes the next version of that id after the
  human approves it. `te memory retire <id> <reason>` keeps the record with
  a retired mark: it is never delivered, but `GET /agent/rule/<id>` still
  prints it marked retired. `POST /agent/remember` queues every kind of
  record — including `kind:"rule"` — and nothing goes live before the
  human approves it.
- **Rule checks.** A selector `check:<name>` binds the rule to the
  workspace `rule_checks.<name>` entry (`{run, timeout?, changed_only?}`).
  Every matching item gets that check once per repo the scope selects;
  `te verify` and `submit` gate on it like a task-file check. A failed rule
  check prints the rule id and text before the script output.
  `changed_only: true` exports `TE_BASE`, the merge base of the item
  branch. A `quiet:true` rule with a check stays out of the `rules:` block;
  the block counts it on one `N more rules are enforced by checks` line.

Plus a generated instruction snippet (`teamengage agents-md`) to drop into
`AGENTS.md` / `CLAUDE.md` / `GEMINI.md`: "call `hello`, then `next`, always
`claim` before editing code, work only in returned worktrees, `ask` instead of
guessing, `submit` — never mark done, never push. Review only others'
submissions; accept stays with the human."

## 8. Human interface

**Web UI** (served by the daemon):

- **Inbox** — questions to answer, drafts to approve, submissions to review,
  stale/conflicted claims, unresolved plan merge conflicts.
- **Graph** — Mermaid render, status-coloured, filter by project/resource/epic.
- **Board** — columns by status; who holds what claim on which machine, claim age.
  The **Team** page (`#/team`) lists each live session (agent, role, tier, the
  items it holds, time since last seen), the top-down office view, and the
  dispatch bar (`online_issues/max_issues`, on/off button, `max_issues` and
  selector `filter` inputs, clickable active runs, live matched preview, and
  the last 10 dispatch events). Session and dispatch notifications stream over
  SSE, so the panel updates without a reload.
  Under the ops floor the summary panel (TE-0291) opens by default: pipeline
  tiles (ready / in progress / in review / done in the last 7 days — a click
  opens the board filtered to that status), a 'refused' line naming each
  matched item the dispatch admission refuses with its reasons, four health
  tiles from `GET /api/metrics?since=7d` (accept rate, attempts per task,
  review issues rate, median submit-to-accept) each linking to the metrics
  page, one compact row per live session with its mail badge and Tell
  control, and an activity feed of the last 20 events. The legacy sessions /
  dispatch / events text lists stay inside the closed 'raw' fold under it.
- **Item** — Simple/technical tabs, log, evidence, decisions, push state per resource.
- **Metrics** — the `/api/metrics` scorecard as tables (per agent, per tier,
  with token/usd columns once cost is reported) plus plan health per open
  plan: parts done, parts stuck (max_attempts / hold / stale claim), oldest
  draft age, open found problems. A stuck or problems count links to the
  board filtered to those items (`in:<plan>` + `is:stuck` / found-problems
  search).
- **Sync** — plans repo ahead/behind; merged-but-not-pushed work per resource.
- **Activity** — live event stream across all agents and machines.

**Metrics** — derived from the merged event log, never stored: per item the
daemon replays events to get claim→submit and submit→accept times, review
rounds (one per submit), bounces and handoffs. A submit event may carry a
reported run `cost` (`{model, tokens_in, tokens_out, usd}`) in its `data` —
the roll-up sums the token and dollar figures. `GET /api/metrics` rolls the
per-item stats up per agent name, per tier and per domain;
`GET /api/metrics?plan=<ID>` rolls up a plan and its parts.
`GET /api/metrics?since=<iso|duration>` windows every event-derived section
— an ISO timestamp or a duration like `7d`; the answer echoes the resolved
window as `since`. The team page's health tiles read `since=7d`.
`GET /api/metrics/drill?by=<section>&key=<row>&field=<column>` lists the
rows behind one number — every count on the metrics page links to it:
scorecard numbers list items with their worker/model stats, reviewer
numbers list the verdict events (item, verdict, reviewing session, when —
a reviewer count is verdicts, so the drill can't show worker stats). A
`member` narrows an agent kind to one session name. `te metrics`
prints the same scorecards, with token/usd columns once any row reports cost.

**Digest** — `te digest [--since 24h]` prints what happened since the human's
last action (or the `--since` duration): accepted items grouped by plan,
stuck work (holds, max_attempts, stale claims, open questions) and what
waits for the human (flagged/needs_human submissions, drafts). The inbox
shows the same three lists as a panel; `GET /api/digest` derives it from the
event log and the index — nothing is stored.

**CLI** `te`: `te ls`, `te show GL-0013`, `te approve`, `te answer`, `te accept`,
`te claim` / `te release` (human hands-off or freeing a stale claim),
`te deps <ID> [refs…]` (change depends_on), `te unflag <ID>` (dismiss a drop
flag), `te rollback`, `te sync`, `te import <folder>`, `te graph`.

## 9. Import of existing plans

`te import ~/de_code/Tasks --dry-run`:

- folder → status (`done/` → done, `partially-done/` → in_progress, …)
- `Depends on:` / `Order: after` lines → `depends_on` (ambiguous ones flagged)
- `X.simple.md` (or `X-simplified.md`) merged into `X`'s `## Simple` section
- filename prefix → type (`TASK`→task, `PLAN`/`PHASE`/`MEGAPLAN`→epic, `REVIEW`→review)
- output: a diff and a list of items needing a human decision.

### 9.1 Overlay mode (track a task folder in place)

`te init --overlay --root ~/de_code/Tasks` makes the task folder itself the
workspace (`mode: overlay`, `commit: false`). Item files under
`Tasks/.teamengage/items/` hold only tracking state plus `source:` /
`simple_source:` — paths relative to the root, identical on every machine.
Content is never copied: `brief` reads the task file live.

- `te import` tags each task file with one frontmatter line, `te: <ID>`;
  that tag is how an item survives renames and moves (into `done/` …).
- The daemon watches the folder and rescans on any `.md` change or pull:
  moved files update `source` (logged), and the inbox shows untracked task
  files (`te import <file>` adopts one; `ignore:` globs silence the rest),
  vanished sources, one id tagged on two files (a copied task), and tags of
  ids this machine doesn't have (pull first).
- `commit: false`: the daemon writes plan files and the human commits them
  with their own Tasks edits. The daemon never commits task files, but it
  **stages** (`git add`) everything it writes — tracking files, claims,
  events, and the task files `propose` / `simple` / `note` create — so
  nothing it creates is left untracked. The Sync page commits it all
  (**Commit**, or **Commit & Push**).
- `hello` / `te status` report the handoff state after a best-effort fetch:
  plans behind upstream (agents stop and ask the human to pull), uncommitted
  plan files, and items held on other machines, including claims already
  pushed but not yet pulled.

## 10. Technology

- TypeScript, Node ≥ 22, `@modelcontextprotocol/sdk` (consistent with
  `agent_mcp_simple_list` / `agent_mcp_task_orchestrator`).
- `yaml` + small frontmatter parser, `chokidar` (watch), `fastify` (HTTP),
  plain `git` subprocess (commits, worktrees, merges, fetch), `rsync`/`ssh`
  subprocess (snapshots), Mermaid in the browser.
- Layout: `src/core` (model, state machine, index, validation, mermaid),
  `src/daemon`, `src/mcp`, `src/cli`, `web/`.

## 11. Milestones

| #   | Deliverable                                                                                           | Proves                                         |
| --- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| M1  | `core`: schema, parser, addressing, index, state machine, claims model, validate, mermaid; unit tests | model is right                                 |
| M2  | daemon + MCP tools + stdio shim; claim files, CAS, plans-repo commits                                 | two IDEs on one machine can't collide on tasks |
| M3  | `te import` on `~/de_code/Tasks/global`                                                               | real data fits                                 |
| M4  | web UI: inbox, graph, board                                                                           | human loop works                               |
| M5  | target locks + worktrees + local auto-merge + push tracking                                           | agents can't collide on code                   |
| M6  | multi-machine: sync modes, double-claim resolution, per-machine paths                                 | desktop + laptop                               |
| M7  | remote-git clones, ssh resources + snapshots/rollback, cross-workspace links                          | Pi, remote repos, `~/code/*`                   |

## 12. Decisions

| #   | Question                     | Decision                                                                                                                                        |
| --- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Agent hosts                  | Local, on one or more of the human's machines (§6.4, §6.5).                                                                                     |
| 2   | Accept → merge?              | Auto-merge locally; conflicts bounce back to the agent (§5, §6.3).                                                                              |
| 3   | ID scheme                    | Both: workspace prefix for cross-cutting items, project prefixes for detail; cross-workspace refs via `ws:ID` in `relates`/`found_by`/`mirror_of` only — `depends_on` stays local (§4.1). |
| 4   | Resources outside root       | Yes: local paths, git URLs, ssh folders, plain folders, URLs (§4, §6.3).                                                                        |
| 5   | Human claims                 | Yes; human claims lock targets against agents.                                                                                                  |
| 6   | Pushing code                 | Never. Merged work is marked _not pushed_; the human pushes to any remote; the daemon detects and records which remote has it.                  |
| 7   | Claim lifetime               | No auto-expiry. Inactive claims become _stale_ (default 24h) and only the human releases them.                                                  |
| 8   | SSH snapshots                | Yes: snapshot before claim, diff as evidence, `te rollback`.                                                                                    |
| 9   | Plans repo sync              | `manual` by default; daemon only does a read-only `fetch` to detect remote claims before claiming. `auto` stays available per workspace (§6.5). |
| 10  | Existing task folders        | Tracked in place (overlay, §9.1): the folder is the workspace, files keep their content, one `te:` frontmatter line each.                       |
| 11  | Human gates for a solo human | `autonomy: solo` (opt-in): agent follow-ups land ready, `ok`-reviewed submissions auto-accept after a delay; `strict` stays the default (§5).   |
| 12  | Feature model                | `type: feature` item — never claimed, derived status; plans name it with `feature:` (§15, D-0046).                                                                        |
| 13  | CAPABILITIES.md              | Generated export (`te capabilities`) — never hand-edited (§15, D-0046).                                                                                                  |

## 13. Open questions

None currently.

## 14. Ops — playbooks, jobs and targets

Items track one-time work: written once, accepted once. Deploys and
syncs are different — the same ordered steps run many times, and each
run needs a record: which step ran, what it printed, where it stopped.
Ops makes that repeatable. A **playbook** is a permanent step list,
versioned in the plans repo. A **job** is one execution of a playbook
against a target, recorded step by step. A **target** is a deploy slot
— a host, a service, an environment.

Names are fixed: `Playbook`, `Job`, `Target` — `plan` and `run` are
already taken by items and sessions. CLI is `te ops`, UI route is `ops`.

### 14.1 Layout

```
<task-folder>/ops/<name>.playbook.yaml   # playbooks — synced with the plans repo
.teamengage/ops/jobs/<machine>/<job-id>.yaml   # job records, one writer per machine
.teamengage/ops/locks/<target>.yaml      # target locks (one live job per target)
~/.teamengage/ops-logs/<job>/<step>.log  # full step logs — per machine, never synced
```

Job ids are `<machine>-<NNNN>`; each machine writes only its own folder,
so plans-git convergence never conflicts on job records (principle 2).

### 14.2 Playbook schema

`<root>/ops/<name>.playbook.yaml`, parsed with zod:

| Field                  | Meaning                                                               |
| ---------------------- | --------------------------------------------------------------------- |
| `name`                 | playbook id — the file basename                                       |
| `title`, `description` | human text                                                            |
| `target`               | default target id from `workspace.yaml`                               |
| `start`                | `human` (default) or `agent` — who may start a job                    |
| `min_tier`             | least agent tier that may start it (when `start: agent`)              |
| `cwd`                  | step working directory — default the workspace root                   |
| `params`               | `[{name, default, required}]` — substituted into `run`                |
| `secret_env`           | env names whose values are masked in posted output                    |
| `version_from`         | step id — its last non-empty output line becomes the deployed version |
| `steps`                | ordered steps, see below                                              |

Step fields:

| Field         | Meaning                                                                                                                      |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `id`, `title` | step id and human text                                                                                                       |
| `kind`        | `cmd` (run, exit code decides), `check` (run, verifies), `agent` (agent works, writes evidence), `gate` (human-only approve) |
| `run`         | shell — required on `cmd`/`check`, forbidden on `agent`/`gate`                                                               |
| `expect_exit` | expected exit code — default `0`                                                                                             |
| `timeout`     | default `10m`                                                                                                                |
| `on_fail`     | `fail` (default — job fails) or `stop` (job ends `stopped`: checked, nothing to do)                                          |
| `optional`    | may be skipped, with a reason                                                                                                |
| `rollback`    | shell run by `te ops rollback` in reverse order                                                                              |
| `instruction` | markdown for `agent`/`gate` steps                                                                                            |

Example — the cloud auth shadow deploy:

```yaml
# ops/auth-shadow-deploy.playbook.yaml
name: auth-shadow-deploy
title: Deploy the authenticator to the shadow root on vps.example.com
description: Build, rsync to the shadow root, install, restart the shadow service, verify.
target: cloud_auth
start: human
min_tier: standard
params:
  - { name: ref, default: master, required: true }
secret_env: [DE_DEPLOY_KEY]
version_from: version
steps:
  - id: build
    title: Install and build
    kind: cmd
    run: npm ci && npm run build
    timeout: 15m
  - id: sync
    title: rsync dist to the shadow root
    kind: cmd
    run: rsync -az --delete --exclude-from deploy/rsync.exclude dist/ root@vps.example.com:/opt/auth_shadow/
    rollback: ssh root@vps.example.com "rsync -a /opt/auth_backup/dist/ /opt/auth_shadow/dist/"
  - id: restart
    title: Restart the shadow service
    kind: cmd
    run: ssh root@vps.example.com "pm2 restart auth_shadow --update-env"
    rollback: ssh root@vps.example.com "pm2 restart auth_shadow"
  - id: health
    title: Health check
    kind: check
    run: curl -fsS -o /dev/null -w '%{http_code}\n' https://vps.example.com/shadow/health | grep -q '^200$'
    on_fail: fail
  - id: version
    title: Read the deployed version
    kind: check
    run: ssh root@vps.example.com "node -p 'require(\"/opt/auth_shadow/package.json\").version'"
  - id: confirm
    title: Human confirms the shadow works
    kind: gate
    instruction: Open the shadow URL, sign in, check that sessions list.
```

Targets live in `workspace.yaml`:

```yaml
targets:
  cloud_auth:
    title: vps.example.com production
    service: auth_shadow
    env: prod
    probe: ssh root@vps.example.com "node -p 'require(\"/opt/auth_shadow/package.json\").version'"
    ssh_opts: "-o ConnectTimeout=10"
```

`probe` is a read-only shell that prints the deployed version — the only
playbook-adjacent command the daemon itself may run (§14.5).

`te validate` reports: an unknown `target`, duplicate step ids, a `run`
on a `gate`/`agent` step, a `cmd`/`check` step without `run`, an unknown
`version_from`.

### 14.3 Job record

`.teamengage/ops/jobs/<machine>/<job-id>.yaml`:

```yaml
id: laptop-0007
playbook: auth-shadow-deploy
playbook_sha256: "…" # pinned at start — edited playbook mid-job is refused
target: cloud_auth
kind: run # or: rollback (names the source job)
status: running # running | waiting | failed | stopped | succeeded | aborted
params: { ref: master }
started: { ts: "…", by: "laptop / human-or-session" }
cursor: 2 # only the step at the cursor may start or take a result
version: "…" # on success: last non-empty line of the version_from step
steps:
  - id: build
    status: passed # pending | running | passed | failed | skipped
    exit_code: 0
    output_tail: "…" # last 100 lines, secrets masked
    output_sha256: "…"
    evidence: "…" # agent steps write their evidence here
    session: "devin@laptop#a1f3"
    started: "…"
    ended: "…"
```

Every job change also goes to the existing event log, so the UI updates
live over SSE.

### 14.4 Job state machine

```mermaid
stateDiagram-v2
    [*] --> running
    running --> waiting : agent or gate step at the cursor
    waiting --> running : step result / gate approve posted
    running --> failed : a step failed (on_fail: fail)
    running --> stopped : a check failed (on_fail: stop — nothing to do)
    running --> succeeded : last step passed
    failed --> running : resume — same machine only
    failed --> aborted : abort
    stopped --> [*]
    succeeded --> [*]
    aborted --> [*]
```

Rules:

- A cursor points at the current step. Only the step at the cursor may
  start or take a result — a result for any other step is refused with
  `OPS_ORDER`. Steps can't be skipped silently: only an `optional` step,
  and only with a recorded reason.
- The job pins `playbook_sha256` at start. A result arriving while the
  playbook file hashes differently is refused with
  `OPS_PLAYBOOK_CHANGED` — the job and the playbook can't drift apart.
- A job start takes `.teamengage/ops/locks/<target>.yaml`, checked
  against fetched plans like a claim — a lock from another machine
  refuses with `target busy: job <id> on <machine>`; offline the lock
  proceeds, marked unsynced. `succeeded`/`stopped`/`aborted` release it;
  a `failed` job keeps it until resume or abort. **One live job per
  target, across sessions and machines.** Resume is same-machine only.
- `te ops rollback <job>` opens a `kind: rollback` job linked to the
  source: the `rollback` commands of the passed steps, in reverse order;
  steps without `rollback` show as skipped. Same target lock, same start
  policy. The two records name each other.

### 14.5 The trust boundary

**The daemon never executes playbook commands.** It validates, locks,
stores and accepts step results in order — `te ops exec` runs the
commands in `bash` and posts results. The one exception is the
read-only target `probe`, which the human may start from the UI. The
start policy (`start: human|agent` + `min_tier`) decides who may start
each playbook; `gate` steps are human-only. This ordering and these
gates prevent skipped steps and mistakes by an honest agent — they are
not a defence against a hostile local user.

Scheduled probes keep the same boundary (GL-0334): a target may set
`probe_every` in workspace.yaml; `te ops watch` on the runner machine
runs each due probe and posts the result. The daemon stores it stamped
`by: "watch"` with the machine name — it never starts a probe on a
timer itself.

### 14.6 Machines and envs

Machines and envs describe where ops work lands. They are files, not
workflow items: no status, no claim.

- **Machine** — `<task folder>/machines/<id>.machine.md`. YAML
  frontmatter: `id` (lowercase kebab — converted, never refused),
  `title`, `host`, `ip`, `tier` (dev|test|prod), `ssh` (references
  only: `user`, `key` path, `port` — a password or key text is a
  validate finding), `roles`, `apps` (name, port, prod|shadow env,
  path), `folders`, `databases`, `handled_by` (agents, skills),
  `rules` (free text — what is inside and what not to do), and `edges`
  (deploy|sync|shadow_of|talks_to → machine or machine/app). The
  markdown body is free notes. `<id>.machine.local` next to it is
  git-ignored (`*.local`) and overrides paths per runner machine.
- **Env** — `<task folder>/envs/<id>.env.md`. One diagram: `network`
  (wifi names where this topology is expected), `machines` (id, row,
  col), `reach` (from, to, via ssh|https|git). One machine can be in
  many envs — home, work, all — because reach differs per network.

`te validate` reports unknown machine ids (in envs and edges),
duplicate ids, secrets in ssh fields and bad edge/via kinds.

### 14.7 Verify results (GL-0358)

A task can declare machine checks (`## Checks` — name, repo, run,
timeout, expect_exit). `te verify <id>` runs them under `bash` in the
claim worktree of each repo and posts one result per check to
`POST /api/items/:id/verify` (or the `verify_result` agent tool — the
event then carries the agent session). The same trust boundary as ops
applies: **the daemon never runs a check** — it validates the check
name against the item's checks (unknown name → INVALID), trims the
output to its last 50 lines, stores the result in `verify/<ID>.yaml`
in the plans repo, writes a `verified:` line in ## Evidence, and
commits all of it with the event. The item API returns the stored
results; `verify-logs/` under `~/.teamengage` keeps the full output.

On submit the stored results gate the transition (GL-0349): an item
with checks needs a passed result per check at the current HEAD of
its repo — missing, failed or stale (a newer commit) refuses the
submit and the error names the check. `unverified_reason` is the
escape: it lands as an `unverified:` line in ## Evidence, marks the
item, and every review on that submission records needs_human — the
item is never auto-accepted. An item with no checks submits as before.

An item whose checks all have a passed result carries the **verified
badge** (GL-0350) — the board, inbox and item page show it, with the
runner and time of each result. A reviewer can run `te verify` again:
the second result is stored beside the submitter's (results dedupe by
check+actor). `auto_accept_rules` entries take `require_verified:
true` — a matched item without the badge is never auto-accepted,
whatever its review verdict.

## 15. Features (GL-0330)

The work chain today is idea → plan → task → found problem. One more
object closes the loop for the human: a **feature** sits above the
plans and says what the customer gets.

```text
idea ──relates──> feature ──named by──> plan (epic) ──parent──> task
                                                     │
                                                     └──> found problem (found_by)
```

### 15.1 The feature

A feature is an item: `type: feature`, proposed like any other item,
living at `items/<PREFIX>/FE-0007.md` (or the project's prefix). It
carries the customer-facing description, never a work order.

```markdown
---
id: FE-0007
type: feature
title: Mesh failover between comm servers
status: derived # never stored — see below
project: global
relates: [IDEA-0012] # the ideas it came from
---

## Summary

...what the customer gets, technical...

## Simple

...what the customer gets, STE — feeds CAPABILITIES.md...
```

Rules:

- **A feature is never claimed.** `claim` refuses `type: feature` the
  same way it refuses `idea` — there is no turn and no work to hold.
- **No stored status.** The daemon derives it from the task graph
  (TE-0254, §15.4): completion (`unplanned`/`planned`/`incomplete`/
  `complete`), correctness (`clean`/`buggy`) and activity
  (`idle`/`active`/`blocked`). The API's `feature_status` maps that
  roll-up back to `planned`/`in_progress`/`done` (TE-0174). The stored
  `status` field is absent; the index computes it.
- **Progress is derived:** the plans that name it, their parts, and
  done/total per plan — same roll-up the Metrics page already does.
- **Found problems roll up** through the plans: a `found_by` item under
  a plan that names the feature counts as the feature's open problem.
- **A feature may not have a `parent`** — features are a flat delivery
  grouping, not a hierarchy. (If a need for grouping appears later,
  a `feature_group` can come then.)
- **The file is a delivery record, not a work order** — `## Summary` and
  `## Simple` only: no `**Depends on:**`, `**Touches:**`,
  `## Acceptance` or `## Checks`, and `propose` refuses a feature draft
  that carries `depends_on`, `touches`, `acceptance` or `checks` (the
  work-order fields belong to the plans that deliver it). Feature files
  written in the older shape keep loading — the extra sections are inert.
- **Never auto-approved.** Under `autonomy: solo` a feature stays a
  draft until the human approves it — the customer-facing record is the
  human's call.

### 15.2 How a plan names a feature

```yaml
# frontmatter of a plan (epic) item
feature: FE-0007   # optional; one feature per plan
```

A plan names at most one feature; a feature collects many plans. Tasks
never name a feature directly — they reach it through their parent
plan, so the mapping stays single-hop.

### 15.3 CAPABILITIES.md

`te capabilities` regenerates `CAPABILITIES.md` at the workspace root
from features: one section per feature (its `## Simple` text, derived
state), generated — the file is never hand-edited. Features are the
single source of truth; the file is a derived export for customers.

### 15.4 What is stored and what is derived

| Stored                                                        | Derived                                                                                                                                                      |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| feature item (id, title, summary, simple, `relates` to ideas) | feature quality (TE-0254): completion (`unplanned`/`planned`/`incomplete`/`complete`), correctness (`clean`/`buggy`), activity (`idle`/`active`/`blocked`), headline, progress (done/total parts), unfinished parts, open problems |
| `feature:` field on a plan                                    | the feature's plan, part and problem sets (`found_by` under its plans), `CAPABILITIES.md`                                                                     |

### 15.5 Questions — decided (D-0046)

**Q1 — Feature: new item type or new file kind?**

- **A: `type: feature` item** — reuses id, frontmatter, index, graph
  edges, `propose`, the event log and the UI plumbing. "Never claimed"
  is one rule in the claim path (the `idea` precedent already exists).
- **B: `features/<id>.feature.md` file kind** — like machines/envs:
  cleanly expresses "no workflow", but needs a second store the
  feature page must join to the item index for plans/parts/problems,
  and a new `propose` path (GL-0331 requires `propose` to create one).
- **Decided: A.** Everything the feature page shows already
  lives in the item graph; a file kind would duplicate addressing and
  indexing for no gain — the claim refusal is a rule, not a reason to
  leave the item model.

**Q2 — How does a plan name its feature?**

- **A: `feature:` frontmatter field** — a distinct edge meaning
  "delivers". `parent` stays "part of"; an epic keeps its own parent
  (GL-0312 under GL-0307) while also naming a feature.
- **B: reuse `parent`** — zero schema change, but an epic could name
  either a bigger epic or a feature, never both; and `parent` would
  silently mean two things, breaking "parts of a plan" roll-ups.
- **Decided: A.** One field, one meaning; the derived roll-ups
  stay unambiguous.

**Q3 — How does CAPABILITIES.md read the result?**

- **A: generated export** — `te capabilities` rewrites the file from
  features; CI or the human runs it and commits. One source
  of truth; the doc can never disagree with the task bank.
- **B: hand-maintained doc** — features link to CAPABILITIES.md
  sections. Reads naturally but two sources drift; every rename or
  re-scope needs a manual edit.
- **Decided: A.** The feature's `## Simple` field already
  exists for exactly this audience; generation is a read, not a new
  model.

### 15.6 The vision coverage report (TE-0256)

`te vision` prints the feature roll-up as one coverage report — one line
per feature (the §15.4 headline, progress `done/total`, open problem
count, unfinished part count) and then the graph's missing links, one row
per gap:

| Gap kind            | Meaning                                                                 |
| ------------------- | ----------------------------------------------------------------------- |
| `feature_no_plan`   | a feature no plan (epic) names                                           |
| `plan_no_feature`   | an active epic (ready, in_progress, in_review, waiting) with no `feature:` |
| `problem_unlinked`  | an unfinished problem item with neither `parent` nor `found_by`          |
| `work_no_parent`    | an active work item (task, bug, wish, spike, review) with no `parent`    |
| `done_open_deps`    | a done item whose `depends_on` resolves to a not-done, not-dropped dep   |

`te vision --json` writes the same as `{features, gaps}` — feature rows
carry the full `featureQuality` object, gap rows carry `kind`, `id`,
`title`, `status` and an optional `detail` (e.g. the unfinished dep refs).
Archived and dropped items stay hidden like in every other list. The
report is read-only: the index alone answers — nothing is written and no
check, probe or runtime command runs. `GET /api/vision` serves the same
payload to the CLI and the web UI.

## 16. Mail — the human's messages to a running agent (TE-0285)

A **message record** (M-NN) lets the human send words to the session
holding an item and get an answer back. The human writes with `te tell
<ID> <text>` or the item page's Tell box; the agent reads its queue with
`GET /agent/mail` and answers with `POST /agent/ack/<M-NN>`.

The record:

| field            | meaning                                                                 |
| ---------------- | ----------------------------------------------------------------------- |
| `id`             | `M-NN` — allocated across all machines' streams (max+1)                 |
| `item`           | the item the message is about                                            |
| `session`        | the holder session at send time — informational; delivery follows the live claim |
| `text`           | the message                                                              |
| `priority`       | `normal` \| `urgent` — the safety words *stop, pause, halt* make a message urgent by default; an explicit value always wins |
| `from`           | `human`, or `relayed by <session> for the human`                        |
| `sent_at`        | send timestamp                                                           |
| `machine`        | the machine that wrote the record                                        |
| `state`          | `queued` → `delivered` → `acked`                                         |
| `delivered_via`  | `hook` \| `reply` \| `resume` — how the agent got it                    |
| `delivered_at` / `delivered_to` | when and to which session it was handed           |
| `ack_text` / `acked_at`        | the agent's answer and its timestamp              |
| `delivery_problem` / `flagged_at` | why a queued message could not be delivered — 'cannot deliver now — <reason>' and when the flag was written |

Storage mirrors the event log: an append-only per-machine stream
`messages/<machine>.jsonl` under the plans repo. Each line is a full
record; a state change is a new line with the same id — the further
state wins, then the later of that state's own timestamp (a
`delivery_problem` flag stamps `flagged_at` so it beats the send line).
Every machine writes only its own file, so sync merges never
conflict; reads fold every machine's stream together.

Rules:

- `te tell` and the UI Tell box record `from: human` (route
  `POST /api/items/:id/tell`).
- `POST /agent/tell/:id` is a relay channel only: an agent must pass the
  human's request in `relay`; without it the call is FORBIDDEN — an agent
  never tells another agent on its own behalf.
- `GET /agent/mail` returns the calling session's queued messages — every
  queued record whose item the session currently holds — and marks them
  `delivered` with the caller's `via`. Only that session may then ack.
- `POST /agent/ack/:mid {reply}` by the delivered-to session sets
  `acked` with the reply; any other session is FORBIDDEN.
- A message on an item with no holder stays `queued` and goes to the next
  session that claims the item — delivery resolves at read time to the
  current holder.

Path 3 — stop and resume for urgent mail (TE-0289): while a dispatched
child runs, the daemon cannot push words into it and a `via=reply`
delivery waits for the child's next call. So on every dispatch sweep an
**urgent** queued message — or a **normal** one still queued after
`message_resume_after` (workspace.yaml, default `10m`) — to an item with
a running child takes the stop-and-resume path:

- With a `coder_resume_command` / `reviewer_resume_command` (machine.yaml
  `run:`, `{conversation}` replaced by the recorded id) and a known
  conversation id, the dispatcher stops the child's marked process tree —
  claim, session and `TE_SESSION` token are kept and the stop counts no
  attempt — waits for the tree to die (resume CLIs refuse to start while
  the old run holds the session lock, up to 10s), then spawns the resume
  command with the same token and the messages as `TE_PROMPT`. The prompt
  names each `M-NN` and the `ack` curl so the resumed session answers
  first, then continues its work. Each message lands `delivered` with
  `delivered_via: resume` (`dispatch_resume` event).
- The delivery child runs as mode `mail` — a one-shot run, not an
  attempt: its exit never books a failed run on the item (unlike a
  dead-claim `resume` run, whose exit still counts). A resume spawn that
  fails leaves the messages queued. The id reaches /proc rediscovery
  through the child's `TE_MODE`, so an adopted mail orphan reaps the same
  way.
- Without a resume command or a conversation id the child is left alone
  and the message gets `delivery_problem: 'cannot deliver now — <reason>'`
  (`mail_blocked` event); it stays queued — a later reply delivery or a
  fixed config still delivers it, and delivery clears the flag.
- An `urgent` tell on a dispatched item kicks the sweep at once rather
  than waiting for the next tick.

## 17. Prune — digest and cold archive for done items (TE-0433)

A done item must keep its truth, but it must not keep costing agent context.
Prune separates the **live record** from the **cold archive**. The live record
keeps identity, graph edges, acceptance, proof in one line and a short digest.
The archive keeps the long record. Nothing is deleted.

### 17.1 Measurement

Measured on 2026-12-02 on the `de_tasks` workspace with
`scripts/prune-measure.mjs`. The sample is deterministic: done implementation
items (`task`, `bug`, `spike`) are sorted by record size and 30 evenly spaced
items are taken. Record numbers are characters in `.teamengage/items`. The
`verify` column is the separate `.teamengage/verify/<id>.yaml` file. Brief
numbers are characters in the daemon's `brief <id> full:true` reply. `brief
meta` is the header, review card, tier/domain and plan lines. `submission` is
the evidence, for-the-human, walkthrough and latest-review block. `source` is
the rendered overlay task file. `context` is the dependency, reference,
warning, lesson, decision, history and repo-context blocks. The four brief
columns partition the reply exactly.

Corpus: 1781 done implementation items (task, bug, spike).
Sample: 30 items, evenly spaced through the size-sorted corpus.

Verify side files: 151 files, 498,098 chars.
History fallback text: mean 80 chars, median 68, max 276.

Corpus-wide item record totals (chars):

| measure | sum | mean | median | max | share of records |
| --- | ---: | ---: | ---: | ---: | ---: |
| item record | 12,654,213 | 7,105 | 6,408 | 59,845 | 100.0% |
| front-matter | 3,578,803 | 2,009 | 1,850 | 8,589 | 28.3% |
| ai_review inside front-matter | 2,445,778 | 1,373 | 1,338 | 6,767 | 19.3% |
| review findings inside front-matter | 269,767 | 151 | 0 | 5,517 | 2.1% |
| Log | 3,048,959 | 1,712 | 1,299 | 32,472 | 24.1% |
| routine Log lines | 105,757 | 59 | 0 | 30,240 | 0.8% |
| Evidence | 1,496,912 | 840 | 688 | 8,195 | 11.8% |
| For the human | 230,394 | 129 | 0 | 1,287 | 1.8% |
| Walkthrough | 984,317 | 553 | 492 | 4,854 | 7.8% |
| Review | 3,258,947 | 1,830 | 1,373 | 24,186 | 25.8% |

| item | record | front-matter | ai_review | Log | Evidence | For the human | Walkthrough | Review | verify | brief | brief meta | brief source | brief context | brief submission |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| AN-0007 | 467 | 307 | 0 | 160 | 0 | 0 | 0 | 0 | 0 | 3,268 | 38 | 3,230 | 0 | 0 |
| MP-0193 | 703 | 548 | 0 | 155 | 0 | 0 | 0 | 0 | 0 | 3,546 | 129 | 2,518 | 899 | 0 |
| MP-0100 | 752 | 562 | 0 | 190 | 0 | 0 | 0 | 0 | 0 | 4,487 | 187 | 3,700 | 600 | 0 |
| AU-0002 | 821 | 539 | 0 | 282 | 0 | 0 | 0 | 0 | 0 | 5,207 | 125 | 4,305 | 777 | 0 |
| SL-0022 | 1,843 | 508 | 0 | 388 | 947 | 0 | 0 | 0 | 0 | 8,801 | 248 | 2,257 | 6,296 | 0 |
| MP-0226 | 2,434 | 551 | 0 | 988 | 895 | 0 | 0 | 0 | 0 | 7,714 | 280 | 3,568 | 3,866 | 0 |
| DE-0080 | 3,155 | 1,013 | 646 | 673 | 448 | 0 | 454 | 567 | 0 | 4,740 | 747 | 764 | 3,229 | 0 |
| TE-0108 | 3,763 | 1,352 | 947 | 658 | 244 | 0 | 696 | 813 | 0 | 10,360 | 591 | 999 | 7,021 | 1,749 |
| TE-0110 | 4,138 | 1,413 | 1,039 | 621 | 239 | 0 | 962 | 903 | 0 | 9,142 | 581 | 1,238 | 7,323 | 0 |
| TE-0102 | 4,497 | 1,297 | 938 | 566 | 1,031 | 0 | 797 | 806 | 0 | 8,969 | 575 | 994 | 7,400 | 0 |
| TE-0116 | 4,935 | 1,331 | 897 | 522 | 1,285 | 247 | 781 | 769 | 0 | 9,181 | 584 | 1,178 | 7,419 | 0 |
| DE-0179 | 5,205 | 1,929 | 1,495 | 876 | 568 | 187 | 295 | 1,350 | 0 | 9,392 | 820 | 1,047 | 7,525 | 0 |
| MP-0344 | 5,536 | 1,722 | 1,137 | 2,159 | 625 | 0 | 0 | 1,030 | 0 | 9,435 | 1,283 | 1,405 | 5,089 | 1,658 |
| DE-0065 | 5,929 | 1,530 | 1,185 | 1,811 | 552 | 0 | 957 | 1,079 | 0 | 4,076 | 1,251 | 1,493 | 1,332 | 0 |
| MP-0275 | 6,236 | 567 | 0 | 2,358 | 1,828 | 0 | 0 | 1,483 | 0 | 11,821 | 283 | 2,878 | 8,660 | 0 |
| SE-0041 | 6,597 | 2,175 | 1,529 | 1,007 | 420 | 527 | 1,105 | 1,363 | 424 | 9,170 | 1,023 | 2,461 | 5,686 | 0 |
| SE-0071 | 6,880 | 2,728 | 2,122 | 1,071 | 260 | 572 | 602 | 1,647 | 0 | 4,681 | 988 | 2,740 | 953 | 0 |
| GL-0197 | 7,238 | 2,698 | 2,254 | 1,148 | 582 | 549 | 351 | 1,910 | 0 | 6,686 | 1,225 | 1,206 | 4,255 | 0 |
| MP-0356 | 7,518 | 2,271 | 1,855 | 2,125 | 858 | 0 | 568 | 1,696 | 0 | 7,259 | 1,871 | 968 | 4,420 | 0 |
| MP-0313 | 7,832 | 1,825 | 1,281 | 2,420 | 1,728 | 0 | 0 | 1,859 | 0 | 7,742 | 1,388 | 765 | 5,589 | 0 |
| GL-0249 | 8,173 | 3,198 | 2,743 | 1,053 | 192 | 363 | 1,137 | 2,230 | 0 | 12,766 | 1,124 | 1,662 | 9,980 | 0 |
| TE-0355 | 8,707 | 3,317 | 2,353 | 531 | 1,025 | 125 | 938 | 2,771 | 0 | 11,486 | 935 | 3,096 | 7,455 | 0 |
| TE-0085 | 9,201 | 2,170 | 1,721 | 2,045 | 807 | 0 | 698 | 3,481 | 0 | 7,806 | 1,093 | 1,649 | 5,064 | 0 |
| SL-0068 | 9,813 | 3,359 | 2,889 | 3,167 | 613 | 0 | 0 | 2,674 | 0 | 7,506 | 2,896 | 3,188 | 1,422 | 0 |
| AN-0034 | 10,826 | 3,079 | 2,477 | 4,274 | 1,169 | 0 | 0 | 2,304 | 0 | 10,690 | 2,604 | 3,955 | 4,131 | 0 |
| MP-0419 | 11,655 | 4,538 | 4,096 | 2,627 | 156 | 555 | 0 | 3,779 | 0 | 11,788 | 2,556 | 1,582 | 7,650 | 0 |
| TE-0075 | 13,129 | 3,160 | 2,729 | 3,487 | 1,289 | 0 | 1,546 | 3,647 | 0 | 6,837 | 1,525 | 1,588 | 3,724 | 0 |
| MP-0457 | 15,213 | 3,161 | 2,224 | 2,896 | 2,253 | 791 | 1,599 | 4,513 | 0 | 16,732 | 1,540 | 1,579 | 6,931 | 6,682 |
| SE-0008 | 18,973 | 4,791 | 4,126 | 4,937 | 497 | 485 | 935 | 7,328 | 0 | 8,342 | 2,288 | 2,039 | 4,015 | 0 |
| MP-0218 | 59,845 | 7,422 | 5,236 | 20,322 | 4,213 | 343 | 3,359 | 24,186 | 0 | 20,676 | 3,648 | 4,101 | 5,545 | 7,382 |

Aggregate over the sample (chars):

| measure | sum | mean | median | max |
| --- | ---: | ---: | ---: | ---: |
| item record | 252,014 | 8,400 | 6,597 | 59,845 |
| front-matter | 65,061 | 2,169 | 1,929 | 7,422 |
| ai_review inside front-matter | 47,919 | 1,597 | 1,495 | 5,236 |
| Log | 65,517 | 2,184 | 1,071 | 20,322 |
| Evidence | 24,724 | 824 | 613 | 4,213 |
| For the human | 4,744 | 158 | 0 | 791 |
| Walkthrough | 17,780 | 593 | 568 | 3,359 |
| Review | 74,188 | 2,473 | 1,483 | 24,186 |
| verify file | 424 | 14 | 0 | 424 |
| brief | 260,306 | 8,677 | 8,801 | 20,676 |
| brief meta | 34,426 | 1,148 | 1,023 | 3,648 |
| brief source | 64,153 | 2,138 | 1,662 | 4,305 |
| brief context | 144,256 | 4,809 | 5,089 | 9,980 |
| brief submission | 17,471 | 582 | 0 | 7,382 |

Brief context detail over the sample (chars):

| part | sum | mean | max |
| --- | ---: | ---: | ---: |
| decisions | 64,393 | 2,146 | 4,608 |
| deps + refs | 2,516 | 84 | 785 |
| warnings + touches | 44,724 | 1,491 | 6,045 |
| similar + history + open bugs | 21,795 | 727 | 1,409 |
| lessons | 5,072 | 169 | 356 |
| repo context | 5,756 | 192 | 661 |

What the measurement says:

1. **The item record cost is the review memory.** Across the corpus, Review is
   25.8%, Log 24.1%, and front-matter 28.3%. Inside front-matter, `ai_review`
   alone is 19.3% of all record characters. It repeats the review note, report,
   findings and decision card that the Review section also stores.
2. **Routine log noise is not the main problem.** Human-edit, star and archive
   lines are only 0.8% of the corpus. They matter in outliers (30,240 chars in
   TE-0366), but deleting only them cannot prune the corpus. The ordinary
   chronological log itself is the large part.
3. **Evidence is mostly compact, but has outliers.** Its median is 688 chars
   and its maximum is 8,195. Verify output is smaller today (151 files,
   498,098 chars for the measured corpus), yet it is mechanical output and does
   not need a model decision to move.
4. **A done item's current brief is not dominated by its submission text.** In
   the sample, submission blocks are only 17,471 of 260,398 brief chars. The
   source task file is 64,153 chars, brief metadata is 34,426 chars and the
   ranked context blocks are 144,348 chars. Decisions (64,393) and
   overlap/touch lines (44,840) dominate the context. A digest therefore must
   replace the done-item brief shape, not only shrink the item file.
5. **Acceptance is cheap.** In the overlay sources of the sample it averages
   about 409 chars. Keeping acceptance live does not defeat the budget.

### 17.2 The digest record

The digest is a declared section-stream record (`digest`) in `## Digest`,
written through the Record contract. This is not the existing `te digest`
command: that command is a since-last-action summary, while this record is the
item's permanent compressed memory. The stored record is **one physical line**
with the five keys in fixed order:

```markdown
## Digest
- outcome: <what is true now> · decisions: <lasting decisions, or none> · files: <repo and path areas> · traps: <failed approaches and unverified legs, or none> · proof: <commits and checks> <!-- te:rec <at> <session> <machine> item:<ID> -->
```

The one-line shape is deliberate. TE-0388 corrections match text on the
record's first line, so a replacement digest can supersede the complete old
digest: the correction quotes the old canonical line and its corrected value is
the new canonical line. `te why` then shows the chain and both writers, while a
reader of the live value sees only the newest digest. A multi-line YAML-like
layout is easier to read raw, but it cannot replace the whole record through
the existing correction rule; the item page may render the five fields as rows
instead. Digest text contains no embedded newlines. The separator is ` · `;
field text must not contain the literal ` · decisions: `, ` · files: `,
` · traps: ` or ` · proof: ` key starts.

Field rules:

| field | content |
| --- | --- |
| `outcome` | The result a future agent needs first. One line, at most 240 chars. This line is the digest history text; the legacy compatibility rule is in §17.5. |
| `decisions` | Only decisions that constrain later work. Name decision ids when they exist. Do not copy every review remark. |
| `files` | Repo and path areas, not necessarily every file. Example: `teamengage:src/mcp/tools/read.ts, teamengage:web/**`. |
| `traps` | What cost time, what failed, what remains unverified, and what a later agent must not redo. Write `none` when empty. |
| `proof` | Commit refs and check results. Include important unverified legs. |

The digest body cap is **1,200 chars**, excluding the leading bullet and the
provenance trailer. The kernel checks the five fields, their fixed order and
the cap. Text over the cap is a validation warning, not a refusal: a slightly
long good digest is better than a rejected digest. The measured history-row
fallback is already small (median 68 chars, mean 80), so 1,200 chars holds the
outcome plus the four deep fields without becoming another walkthrough.

The digest writer is the configured **pruner** agent (`run.pruner` in
machine.yaml). Recommendation: standard tier is enough; heavy tier is not the
default because this is repeated work. Its model must differ from the model
that submitted the item. The kernel checks that rule, the record shape and the
cap. Before it writes a replacement digest, the pruner reads the live record
and the archive as one merged record. A prune run may first harvest a reusable
lesson through the existing lesson-candidate flow, but the digest itself is not
lesson storage. Quality control is in §17.7.

### 17.3 What stays live after prune

An item is eligible for a full prune when all of these hold:

- its status is `done` and it has no live claim;
- it is a work item (`task`, `bug`, `spike` in the first implementation);
- `finished_at` (or `updated` when absent) is older than the prune age — the
  design value is 14 days, with 30 days for the first migration run;
- no open problem item names it in `found_by`;
- the record is at least 3,000 chars for the semantic pass (a 500-char done
  item must not grow a digest plus an archive);
- it has a live digest for the semantic pass.

The fixed mechanical pass may run before a digest exists. It moves only data
whose meaning is already stored elsewhere: verify `output_tail`, routine
star/edit/archive log lines, superseded review rounds and temporary-path-only
lines. The semantic pass moves the redundant memory only after the digest
exists.

Live after a full prune:

- all identity, status, date, dependency, parent, relates and `found_by`
  front-matter, plus one small `pruned` block (`at` and the archive path) so a
  reader need not infer pruning from pointer text;
- the overlay source file, unchanged, because Summary and Acceptance are plan
  text and acceptance is small;
- `ai_review` only as verdict metadata: verdict, reviewer, time, summary and
  `needs_human`; its note, report, decision card and findings move;
- `## Digest`;
- the final lifecycle line in `## Log` (normally the accept line) and one
  archive pointer line;
- in `## For the human`, one mechanically copied `- what:` line. The copier
  uses the existing `- what:` line, or the same first-walkthrough-sentence
  rule `te history` uses today. This keeps the history row stable without AI;
- compact proof lines in `## Evidence` (`commit`, `tests`, `verified`,
  `provides`); long narrative and pasted output move;
- the first line of the final review verdict. Its report, findings and answer
  continuations move with the older rounds.

Every affected stream keeps one pointer line, whether the pass emptied it or only part of it moved. For example:

```markdown
- <ts> daemon archived log records — archive/items/TE/TE-0366.md#log <!-- te:rec … -->
```

The front-matter marker is:

```yaml
pruned:
  at: <iso-time>
  archive: archive/items/TE/TE-0366.md
```

### 17.4 Archive layout and sync

The archive is inside the plans repo, never machine-local:

```text
.teamengage/archive/items/<PREFIX>/<ID>.md
```

The file uses the same Markdown section grammar as an item record, so the
existing section parser can read it. Its first pass writes this small header
plus only the moved memory:

```markdown
---
archive_of: <ID>
created_at: <iso-time>
positions:
  log: [2, 5, 6]
  review: [1]
---

# Archive <ID>
```

`positions` is the stability key. Each number is the record's 1-based position
in its stream before the first prune. The list is sorted, and the archived
records under that stream's heading appear in the same order. A reader rebuilds
the original order by placing those records at their positions and filling the
gaps with the live records in live order. Pointer lines are housekeeping and
take no position. A record written after a prune takes the next position after
the rebuilt stream's end, so a later prune can use the same rule again.

It does not copy unchanged live text: git already holds the complete
pre-prune record in the prune commit's parent, and copying it would double
the sync cost. Verify output tails live under `## Verify output`. Later prune
passes append moved records under their original headings, keep each stream in
its original order and never duplicate a record already archived. Record
trailers stay byte-for-byte intact, so provenance survives the move.

One file per item is the recommendation. It keeps git and file-watcher cost
lower than one file per stream, and existing Markdown section parsers can read
it. The archive directory is not indexed as `items/`; readers open it on
demand. Because it is inside the plans repo, `te sync` carries it with the
same fast-forward and commit rules as every other plan change. A prune run is
one plans-repo commit. Nothing is compressed in v1: compression saves disk but
makes search, `why` and human inspection harder, and disk size is not the
problem this epic solves.

### 17.5 How readers use the archive

- **`te why <id> …`** first reads the live record exactly as today. When the
  asked stream, field or basis record is archived, the reader opens
  `archive/items/<PREFIX>/<ID>.md` and rebuilds each stream by the archive's
  `positions` map before it numbers records, resolves supersede chains or
  follows bases. `evidence:2` therefore names the same record before and after
  a prune. The printed answer keeps the same shape. Pointer lines are not
  treated as evidence records.
- **`te history <path>`** reads the live `- what:` line first. For pruned
  items this is the mechanically preserved line, so the answer does not depend
  on the digest writer's wording. Legacy items without that line fall back to
  the archived `For the human` and `Walkthrough` sections. On a pruned done
  item, `brief <id> more=history` is the archive drill-down and pages the
  archived parts with the existing page protocol.
- **`search`** keeps the live digest, summary, acceptance and compact proof in
  its normal corpus. For a pruned item it also reads the archive file lazily
  when building the query corpus, so a word that exists only in an archived
  review or walkthrough still finds the item. Archive text is cached by file
  mtime for one query run; it is not loaded into the permanent item index.
- **`found_by`** never moves. It is graph front-matter, and the `found_here`
  reverse roll-up derives exactly as before. An open problem found on the item
  also blocks the full prune, so a path with unresolved defect memory keeps
  its detail hot.
- **Context assembly** uses the digest outcome when this item appears as a
  similar done item or history row in another brief. It does not reopen the
  log to rank the item.

### 17.6 The two prune passes

| part | pass | live remainder |
| --- | --- | --- |
| verify `output_tail` | mechanical | check name, result, commit, actor, hash |
| repeated and routine log lines (duplicates, edit noise, star flips, archive bookkeeping) | mechanical | newest copy or one archive pointer |
| superseded review rounds and their answered-findings blocks | mechanical | final round |
| temporary-path-only lines | mechanical | one archive pointer |
| `ai_review.note/report/ask_human` and front-matter findings | digest-gated | verdict, reviewer, time, summary, needs_human |
| Review reports, findings and answer detail | digest-gated | final verdict first line + pointer |
| Walkthrough and For-the-human detail | digest-gated | digest + mechanical `- what:` line |
| Evidence narrative and pasted output | digest-gated | digest proof + compact commit/test/verified/provides lines |
| remaining raw Log chronology | digest-gated | final accept line + pointer |

The mechanical rules stay conservative:

- **Raw check output** is `output_tail` in `verify/<ID>.yaml`. The check's
  name, verdict, commit, actor and artifact hash stay live.
- **Repeated log lines** are records whose visible body is identical after the
  provenance trailer is removed. The newest copy stays live; older copies move.
  Routine star, human-edit and archive bookkeeping lines are repetitive even
  when their timestamps differ, so they move under the same rule family.
- **A temporary-path line** is a record whose whole payload is one or more
  paths under `/tmp`, `/var/tmp` or a `.te*-work` folder, plus punctuation.
  A useful line that merely mentions such a path stays live.
- **A superseded review round** is a Review record written before the final
  submission cycle. The final cycle starts at the newest submit or resubmit
  Log/event before acceptance. Its review stays live; earlier rounds move.

### 17.7 Open decisions for the human

1. **Should a done item's default brief suppress ranked work context?**
   Recommendation: **yes.** For a done item with a digest, `brief` returns
   header, digest, acceptance and archive pointers only. An item with no digest
   keeps today's brief. The measurement shows ranked context is the largest
   brief part (mean 4,812 chars against 2,138 for source), but it serves new
   work, not archaeology. `more=history` becomes the archive
   drill-down on a pruned done item; `full:true` keeps its current
   repeat-read meaning.
2. **Who checks digest quality?** Recommendation: the kernel checks shape,
   model mismatch and cap; a reviewer model audits the first 20 digests and any
   digest an agent flags as wrong, then correction-on-use is enough. Reviewing
   every digest doubles the recurring cost.
3. **When is an item old enough?** Recommendation: 14 days after finish for
   the normal rule, with 30 days for the first migration run. This matches the
   `--older 14d` acceptance of the fixed-pass task while giving review mistakes
   time to surface.
4. **Which types are in v1?** Recommendation: `task`, `bug` and `spike` only.
   Epics need roll-up rules, ideas/discussions are source documents, and review
   items are too few to drive the first format.
5. **Should search scan archives by default?** Recommendation: **yes, lazily.**
   The prune must not make knowledge unfindable, and search is an explicit
   deep query. The permanent index stays small; the disk scan cost is paid
   only when search runs.
6. **Is one archive file per item enough?** Recommendation: **yes.** It is the
   simplest syncable shape that existing parsers understand. Per-stream files
   or compression are later optimizations only if measurement proves a need.
7. **What size makes a semantic prune worth its cost?** Recommendation: 3,000
   chars. Below that, the digest plus pointers can cost as much as the record
   they replace. The mechanical pass still runs because it is cheap and often
   finds nothing.

## 18. Pack screens (TE-0578 / PS4)

A pack view can name its own screen. Two optional fields on a `views:` entry
in pack.yaml carry the declaration:

```yaml
views:
  - id: plans
    kind: tree
    screen: screens/plans.js   # a JS module inside the pack folder
    kit: 1                     # the screen-kit major the module needs
```

**Pack load checks both.** `screen` must resolve to a regular file inside the
pack folder — an absolute path or a `..` escape is a pack load error naming
the view, and so is a missing file. `kit` must equal the major half of
`KIT_VERSION` in `web/kit/index.js` (today `1`); a mismatch is a pack load
error naming the view. `WEB_KIT_MAJOR` in `src/core/pack/screens.ts` is the
kernel-side copy of that major and a unit test pins the two together, so a
kit bump cannot drift from the check.

**The daemon serves the module read-only.** `GET /api/view-screen/<id>`
answers the declared file's text as `text/javascript`, behind the same UI
token as every `/api` route. It re-checks the path at serve time, so a file
deleted after pack load answers 404 instead of a stale path. `/agent/view`
and `/api/view` are untouched — agents and API callers keep reading the
same query-shape data; only the web screen changes.

**The web renders it as a component.** `PackView` (`web/app.js`) reads the
declaration through `/api/pack` (`pack.viewSpec(id).screen`). When present,
`web/pack-screen.js` dynamic-imports the module and renders its default
export as a component with `{ data, onOpen, reload, kit }`:

- `data` — the `/api/view/<id>` answer (the same object the generic
  screens read: `view`, `filter`, `roots`/`rows`/`groups`);
- `onOpen(id)` — open an item's page;
- `reload()` — refetch the view data;
- `kit` — the whole screen kit namespace (`web/kit/index.js`), including
  `html`, the shared controls and the preact hooks. A served module is
  never bundled, so it cannot import preact or the kit itself — everything
  it needs arrives through this one argument.

**Failure falls back.** A view with no `screen:`, a module that fails to
load, a module with no default export, or a screen that throws while
rendering all show the generic tree, list or board — with one warning line
that names the error. A render throw is caught by an error boundary around
the screen component; a load failure is caught by the host's import.

Screens are pack data, not kernel code: they live next to `pack.yaml`
(e.g. `src/packs/<pack>/screens/`), the PS3 guard test scans them like the
generic views, and the trust rules for screens shipped by packs the
workspace does not ship are a later decision (PS7).

## 19. Mandates — scoped human-seat power (TE-0593 / DC4)

A **mandate** (M-NNNN) turns a text request into a standing grant: a scope
selector, a set of powers, a budget and stop rules. An agent proposes one
(`mandate_propose` MCP tool, or `te mandate propose`); it is inert until
the human confirms it (`te mandate confirm`, the inbox card, or the human
MCP `mandate_confirm`). From then on, a human-seat action that carries the
mandate id is checked by the kernel before it runs — every refusal names
the mandate.

**The record** lives in the plans repo at `mandates/M-NNNN.json`
(`src/daemon/mandate/mandates.ts`, schema in `src/core/mandate/mandate.ts`)
so it syncs between machines like every other shared record. Fields: the
request in the human's words, `scope` (a dispatch selector — `plan:TE-0574
-TE-0581`, `#domain`, an id pattern, `*` for all), `powers`, `budget`
(`max_runs`, `max_hours` from confirm, `max_cost`), `stop` (`no_progress`,
declared for the steward to enforce), `escalate` (powers or `all` that
always go to the human), and the lifecycle counters (`runs`, `cost`,
`state`, `notice`).

**The powers** are the human-seat levers: `approve`, `answer`, `accept`,
`reject`, `hold`, and dispatch `block`/`unblock`. `drop`, `delete`,
`rollback` and `push` are never grantable — refused at propose, not at
use. An action with no power mapping that carries a mandate id is refused.

**The check** (`WorkspaceOps.mandateCheck`) runs inside the human action
path: the mandate must exist, be `active`, grant the power, not escalate
it, and its scope must match the item — the same selector grammar the
dispatcher uses, minus `type` and `dispatch_push` so no node bypasses the
scope and a bare id can name any record. `plan:` scopes a plan's tasks
through the parent chain; the plan node itself is named by id. The budget
gates the action, not the count after it: a cap already crossed (hours
ran out between actions, cost already spent) ends the mandate inside
`mandateCheck` and refuses the use naming it. On allow, the action runs
and `mandateUsed` counts it — a use may report `cost`, which accumulates
into the `max_cost` cap — writes the `under M-NNNN` line into the item's
Log, and — when the use itself crosses a cap — ends the mandate in the
same write and posts its one-line notice to the inbox (`mandates`
section, acknowledged by `mandate_ack`).

**The surfaces:** `/api/mandates` (list/show/propose; the lifecycle levers
confirm/pause/resume/end/ack refuse an `x-te-session` header — human
only), `--mandate M-NNNN` on `te approve|answer|accept|reject|hold` and
`te dispatch block|unblock`, the `mandate_*` human MCP tools, the
`mandates` group on the web inbox, and `te mandate` for the human.

**One seat per item event** (TE-0709): an `active` mandate runs one seat
session over its scope (`Dispatcher.stewardSweep` wakes it when an
in-scope item's board fingerprint changes — never on a timer). Two active
mandates may cover the same item: `*` overlaps everything, and a narrow
selector sits inside a wide one. One item event still starts at most one
seat run — the item belongs to exactly one mandate for that event, chosen
in a fixed order: the narrower scope wins (the mandate that covers fewer
items), and a tie breaks to the oldest mandate id. A mandate that wins
nothing does not wake on that event; when the owner pauses or ends, the
item goes to the next mandate in the same order. The `approve` power gates
ownership the same way it gated scope before: a draft-approval event can
only belong to a mandate that grants `approve`. Proposing a mandate whose
scope overlaps an `active` one still succeeds, but the `POST
/api/mandates` reply and the `GET /api/mandates/preview` warnings carry an
`overlap` warning per overlapping mandate, naming its id — the Delegate
card's confirm dialog shows it before the human confirms.
