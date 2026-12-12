# Agent-facing output format

MCP tools return compact text — ids and one-liners, detail only on request.
This is principle 8 of the design: an agent's context window is precious, so
the daemon does the condensing, not the agent.

## Conventions

- Success is one short line (or a short list): `claimed WS-0001 v2`.
- Failure is one line starting `ERROR <code>: message`, returned with
  `isError: true` so MCP clients surface it as a tool error.
- Item one-liner: `WS-0001 ready "title"  held:agent@m#1 blocked`
  (flags only when they apply).
- `overview` is the small read-only orientation read. Its first line names
  the queue role, workspace, MCP profile and session role (`none` before
  `start`). `overview {"workspace":"name"}` selects the workspace once;
  a conflicting later name is `ERROR CONFLICT`, never a silent switch.
- `tools` prints the full profile capability list once per connection.
  A repeat answers `profiles unchanged — tools full:true resends all`.
- `brief` is the only verbose tool: summary, acceptance, dep outcomes,
  decisions, resolved targets — the minimum needed to do the work.
  Its context blocks are ranked, not dumped (TE-0405): `decision <id>
  [<relation>]` names why it applies (this item, a dependency, the parent
  plan, a shared path), lessons rank across all domains, `similar done
  items` shows the top 3 with the rejected options each one kept, and the
  flat `domain_decisions`/`history` lists stay behind `more=` — one marker
  line each in the default reply.
- `graph` returns a fenced-free Mermaid `flowchart LR` document. Plans
  (epics) wear a badge: `@{ shape: docs, label: "ID title · done/total" }`
  — a stacked-documents silhouette plus the finished-parts fraction; tasks
  are plain `["ID title"]` boxes. Fill colour still carries the status.
  Reviewed items end their label with `· AI ✓` / `· AI ✗` (+ `⚑` when the
  reviewer flagged needs_human, `⏱` when auto-accept is armed) — the same
  badge the board and inbox show.
- Agent-written text has two layers. The human's short lines —
  `what` (40 words) and `how` (60 words) on `submit`, `summary` (25 words
  on a plain ok), and the `ask_human` card (`problem` 40 words,
  `recommendation` 30 words, `options` of 2–3 labels of up to 4 words) —
  use plain words, no code names, and are word-limited; the daemon refuses
  over-limit text with the observed count. The agent layer — `walkthrough`,
  `note`, `report`, `findings`, `context` on `ask` — has no limit and
  carries the depth (files, functions, reasoning).
- Agents never see other sessions' data, credentials, or file paths outside
  the workspace unless they are resolved target paths.

## Measured size — the lean-flow proof (TE-0359)

`npm run mcp:meter` on the standard fixture (scripts/fake-workspace.ts,
seed 1, small), same day as the recorded baseline (2026-11-29).
Approximate tokens are chars / 4. Baseline rows marked * come from the
epic's earlier live-daemon baseline (2026-11-28); the rest are the task's
recorded fixture numbers.

| measurement | baseline | now |
|---|---|---|
| tools/list — all tools | 38 tools · 24,130 chars | 31 tools · 16,069 chars |
| tools/list — coder profile | — | 12 tools · 6,910 chars |
| tools/list — core (no profile) | — | 11 tools · 5,120 chars |
| tool descriptions | 15,556 chars* | 4,665 chars |
| server instructions | 3,385 chars* | 1,034 chars |
| `hello` reply (role coder) | 1,847 chars | 787 chars (an in-flight held-count shrink drops it to ~511) |
| `brief` reply (fixture FA-0003) | 1,893 chars | 2,256 chars (TE-0405: ranked context blocks in, domain/history folds out) |
| `brief` repeat, unchanged item | — | 56 chars |
| calls to start work | 4 (hello, next, brief, claim) | 1 (`start`) |
| `te agents-md` text | 4,686 chars | 1,065 chars |
| `GET /agent` | 22,767 chars | 1,076 chars (the guide sits behind `?role=`, 24,187 for coder) |
| te-work skill | 22,144 chars | 7,065 chars |
| **start of session total** | **54,700 chars** | **15,684 chars — 71.3% below** |

The start-of-session total is the tools/list of the coder profile, the one
`start` reply, the `te agents-md` text and the te-work skill. The baseline
counts its four-call start at the two recorded replies (hello 1,847 +
brief 1,893); the unrecorded `next` and `claim` replies make the true
baseline larger. The meter prints both totals and the % below.

Three real tasks of different tiers were dispatched on de_tasks to check
the live cost — for each, the calls its agent session made before the
first code change and the protocol tokens (`te metrics --protocol <ID>`):

| task | tier | calls before first code change | protocol |
|---|---|---|---|
| TE-0408 | light | 2 (hello + start) | 10 calls · ~4,937 tok |
| TE-0399 | standard | 1 (start) | 4 calls · ~3,259 tok |
| TE-0385 | heavy | 2 (hello + start) | 21 calls · ~30,859 tok |

(The protocol column counts every session on the item — work and review —
at measure time; TE-0399's review had not run yet.)

Generated-file check on this machine (2026-11-29): `te agents-md`
regenerated Tasks/AGENTS.md (committed as the 1,065-char form above),
`te skills --install` linked all seven te-* skills into ~/.claude,
~/.config/devin and ~/.codeium/windsurf, and `te agents-md --check`
reports "no stale protocol copies".

Hidden one-version aliases (hello, next, claim, withdraw, detach, tell,
ack, rescope, bounce): only `hello` was called during the proof (5 calls
across the TE-0356, TE-0345 and TE-0385 sessions) — stale instruction
copies still reach it.
All nine stay for this version; the verdict and reasons are recorded in
docs/FEATURES.md (mcp section). Removal is queued for next version as its
own task (mcp.ts + mcp.test.ts are outside this task's Touches).

## Error codes

| code           | meaning                                              |
| -------------- | ---------------------------------------------------- |
| `USAGE`        | bad arguments / ambiguous workspace                  |
| `NOT_FOUND`    | item, workspace, or resource does not exist          |
| `FORBIDDEN`    | human-only action attempted by an agent              |
| `CLAIM_REFUSED`| target overlap or item already claimed               |
| `CONFLICT`     | version mismatch / plans repo has unresolved merge   |
| `INVALID`      | transition not allowed from the current status       |
| `NO_SESSION`   | write tool called before `hello`                     |
| `INTERNAL`     | anything else (bug — report it)                      |
