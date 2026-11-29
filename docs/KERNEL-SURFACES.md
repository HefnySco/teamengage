# KERNEL-SURFACES — every hard-coded pack word outside the kernel

TE-0389 (the K6 spike): the full list of places where `src/` and `web/`
name pack vocabulary directly, so each surface task has its exact scope.
The companion to `docs/KERNEL.md`'s "Still hard-coded" section — that
table covers the guarded kernel folders; this document covers everything
else.

Regenerate the raw list with:

```bash
node scripts/kernel-surface-report.mjs          # text: file, line, hit
node scripts/kernel-surface-report.mjs --json   # machine-readable
```

## The scan

Same rule as `src/core/pack/kernel-guard.test.ts`, run over all of `src/`
(`.ts`, tests excluded — including the guarded kernel folders and
`src/core/ops/`) and all of `web/` (`*.js`, `web/dist` excluded).
Comments are stripped first. The literal set is read from every shipped
pack under `src/packs/` — wider than the guard's, on purpose:

- `type` — `types[].id` (task, epic, bug, …, plus ops/app types)
- `status` — `statuses[].id` (draft…dropped, plus ops statuses)
- `relation` — `relations[].id` (depends_on, locks, installed_on, …)
- `action` — `transitions[].action` — the guard does not scan these yet,
  but actions are pack data and every surface names them
- `field` — `.name` member access where `name` is a `relations[].field`
  — unquoted, so the guard's quoted rule can never see `meta.depends_on`

2,274 hits in 80 files (2026-11-29, 9faa2fa). Kernel folders hold 261 of
them — already catalogued in `docs/KERNEL.md` + the guard's ALLOW map;
they appear here once for completeness, not as new scope.

## The classes

Every hit sorts into one of these. The construct column is what replaces
the literal — where the pack has no construct yet, see *Missing
constructs* below.

| Class | A hit is… | Replaced by |
|---|---|---|
| `label` | a display string keyed on a status/type (badge text, glyph map, column head) | pack `glossary` (prose) + transition `ui` hints today; **missing**: per-status/per-type `display` data — gap 1 |
| `status-test` | `=== "ready"`, `case "hold"`, a status set | `phaseStatus(pack, phase)`, `pack.terminal` / `terminalStatuses()`, `flagOf` (`pauses`/`awaiting`), `phaseOf`, per-type `statuses`/`initial` |
| `type-test` | `=== "epic"`, `type: "task"`, a type set | `typeSpec()` flags — `claimable`, `container`, `source`, `problem`, `reusable` — never the id |
| `action` | `act("accept")`, `{type: "submit"}`, `e.action ===`, a verb table | `pack.transitions` action ids; `availableActions()` for actor-facing lists; tool/command tables built from the loaded pack |
| `relation-field` | `meta.depends_on`, `b.parent`, `list("relates")`, `**Depends on:**` line names | `relations[].field` resolved through `soleRelation` / `relationFields` / `metaRef` — the code reads the resolved field, not the name |
| `wire` | only shares a spelling: `e.target` (DOM), `ev.machine` (record field), `state: "pending"`, `"done"\|"skipped"` finding states, `e.action`-shaped mode strings, `"review"\|"done"` unblocks_on enum | nothing — it is not pack vocabulary. Keep it, or rename to a neutral spelling so the wider guard can scan it |

Two spelling collisions to keep in mind while reading the tables:

- `"review"` is at once a type, an action, a record stream and an
  `unblocks_on` value; `"hold"` is a status and an action; `"done"` is a
  status and a finding-state value. The scan tags each by pack set — the
  class column reflects how the site uses it.
- `field` hits on `.machine`, `.target`, `.app`, `.steps`, `.edges`,
  `.hooks`, `.playbook`, `.apps` are ops-pack relation field names.
  Outside ops code they are almost always kernel record fields
  (`Event.machine`, `Claim.machine`) or DOM access — `wire`. Inside
  `src/core/ops/` they are genuine relation fields — that surface is K9
  scope, flagged below.

## Missing pack constructs

What the classes need that the pack schema does not have yet — one line
each; the surface tasks add them as they go (schema.ts + pack.yaml +
fit-packs):

1. **`display` on statuses and types** — `label`, `color`, `icon` per
   status and type. `web/app.js` badge maps, `DG_PART_LAB`,
   `OPS_JOB_BADGE` and mermaid's `CLASS_FOR`/glyph map all hard-code it;
   `glossary` gives prose only. (TE-0394 step 2 assumes this exists.)
   TE-0390 landed the first slice: `types[].display.kind` — the render
   kind template.ts and mermaid's glyph map were built on. `label`,
   `color` and `icon` per status/type are still open.
2. **An ordered action-bar group list** — transition `ui` hints name
   `group` ids but nothing declares the groups or their order;
   `web/item-actions.js` `ACTION_GROUPS` does.
3. **An import mapping** — filename pattern → `type` (`MEGAPLAN`→epic,
   `DISC`→discussion) and word → `status` (`on_hold`→`hold`,
   `archive`→`dropped`). `src/import/import.ts` holds both maps; no pack
   construct declares them. (TE-0393 step 2 assumes this exists.)
4. **A `findings` field spec** — `fields.findings` is `array of object`
   with no sub-schema, so the `state: "done" | "skipped"` enum is free
   text that collides with status spellings.
5. **Surface verb aliases** — names that differ from the action id:
   CLI `approve`→`approve_plan`, `draft`→`to_draft`, `push`→`dispatch_push`;
   today every caller keeps its own map. A `transitions[].aliases` (or
   per-surface name) keeps one list.
6. **Dispatch pick modes** — `work` / `review` / `resume` in the
   selector; `review` and `resume` share action spellings. Candidate:
   declare the modes in pack data, or keep them kernel and rename — the
   surface task decides.

## rest of `src/core/` — → TE-0390 (done)

Non-guarded core folders (`address`, `claims`, `dispatch`, `events`,
`files`, `mermaid`, `metrics`, `observed`, `origin`) — every quoted
pack literal is cleared and the kernel guard now scans them all (the
scan is every `src/core/` folder except `ops`). `src/core/ops/` stays
flagged — it is the ops runtime and moves in K9.

What the report still lists below is what the guard does not scan:
`field` hits are genuine member access (`claim.machine`,
`meta.depends_on`, `clauses[0].target`) — TS field names, not pack
literals; `action` hits are kernel dispatch-mode words (`"resume"`,
`"work"` — gap 6) and the `"log"` record-stream id.

| File | Hits | Classes |
|---|---|---|
| `src/core/claims/claims.ts` | 3 | field (`.machine` on claims) |
| `src/core/claims/takeover.ts` | 2 | field (`.machine`) |
| `src/core/dispatch/selector.ts` | 16 | action (pick modes — gap 6), field (`.target`, `.parent`, `.machine`) |
| `src/core/events/log.ts` | 7 | field (`Event.machine`) |
| `src/core/files/lessons.ts` | 2 | field (`.machine` on actor) |
| `src/core/files/markdown.ts` | 1 | action (`"log"` record-stream id) |
| `src/core/files/records.ts` | 9 | field (`.machine` on actor) |
| `src/core/files/template.ts` | 10 | field (`.depends_on`/`.parent`/`.relates`/`.found_by`/`.touches` on the doc object) |
| `src/core/mermaid/mermaid.ts` | 9 | field (`.parent`/`.depends_on`/`edges` locals) |
| `src/core/metrics/digest.ts` | 4 | action (`e.action ===`), field (`.machine`) |
| `src/core/metrics/metrics.ts` | 12 | action (event `case` names — pack `transitions[].name` covers the spelling; `case` labels are not literals the guard scans) |
| `src/core/observed/observed.ts` | 2 | field (`.machine` option) |
| `src/core/ops/` (14 files: `apps`, `deployed`, `env`, `job`, `lock`, `machine`, `notes`, `playbook`, `probe`, `rename`, `runner`, `trans`, `version`, `watch`) | 324 | **ops pack — K9 scope**: status-test, action, type-test, relation-field throughout |

## `src/daemon/` — → TE-0391

Zero hits: `api/ui.ts`, `links/`, `server/`, `store/` siblings not
listed.

| File | Hits | Classes |
|---|---|---|
| `src/daemon/api/api.ts` | 90 | action (`act("…")` route table), status-test, type-test, relation-field (`b.parent`, `b.feature`, `list("depends_on")`…), wire (`.machine`, `"pending"` state, `unblocks_on` enum) |
| `src/daemon/api/events.ts` | 1 | wire |
| `src/daemon/api/ops.ts` | 338 | action (`{type:"…"}` performs + `e.action ===`), status-test, type-test (incl. `workTypes` set), relation-field (`.depends_on`/`.parent`/`.relates`/`.found_by`/`.feature`/`.touches`), wire (`.machine`, `"pending"`, `"skipped"`), label (query-hint texts) |
| `src/daemon/api/opsapi.ts` | 66 | **ops pack — K9 scope** |
| `src/daemon/dispatch/dispatch.ts` | 59 | action (`dispatch_*` performs), status-test, relation-field (`.parent`), wire (pick modes, `.machine`, `"run"` source, `"stopped"` lever text) |
| `src/daemon/effects/notify.ts` | 9 | action (`ev.action ===`), status-test (`ev.to`, job `waiting` → ops), wire (`.steps`) |
| `src/daemon/main.ts` | 3 | wire (notify kind names sharing action spellings) |
| `src/daemon/overlay/tracker.ts` | 1 | wire (watcher `"ready"` event) |
| `src/daemon/sessions/sessions.ts` | 6 | wire (`"start"` change kind, `.machine`) |
| `src/daemon/store/mail.ts` | 5 | wire (`MailVia` `"resume"`, `.machine`) |
| `src/daemon/store/store.ts` | 126 | relation-field (bulk: meta reads+writes + doc-line setters), type-test, status-test, action (`source_ready` perform), wire (`.machine`, `"pending"`, `git log`/`reset`, `unblocks_on` enum) |
| `src/daemon/sync/code.ts` | 2 | status-test |
| `src/daemon/sync/sync.ts` | 33 | wire (`.machine`, lock `.target`, `"locks"` dir — ops) |
| `src/daemon/watch/watch.ts` | 1 | wire (watcher `"ready"`) |

## `src/agent/` + `src/mcp/` — → TE-0392

Zero hits: `src/mcp/shim/`, `src/mcp/index.ts`, `src/mcp/server-info.ts`.

| File | Hits | Classes |
|---|---|---|
| `src/agent/http.ts` | 3 | wire (`"start"` protocol verb shares an ops action spelling) |
| `src/agent/ops-tools.ts` | 17 | **ops pack — K9 scope** |
| `src/mcp/format.ts` | 1 | label (`"ready"` flag text) |
| `src/mcp/server/mcp.ts` | 32 | action (tool verb table), type-test (`"review"` type list), label (`{status:"ready"}` hint), wire (`"supersede"` apps action as tool name) |
| `src/mcp/tools/read.ts` | 27 | relation-field (`"parent"`, `.relates`, `.found_by`), type-test, status-test, wire (record names `review`/`handoff`) |
| `src/mcp/tools/write.ts` | 33 | action (tool verb table), status-test, wire (`"done"\|"skipped"` finding states — gap 4, `"resume"` via enum) |

## `src/cli/` — → TE-0393

Zero hits: `src/cli/{client,index}.ts` and
`commands/{agents-md,artifacts,backfill,devin-scope,digest,discover,
discuss,domains,import,init,skills,vision}.ts`.

| File | Hits | Classes |
|---|---|---|
| `src/cli/main.ts` | 23 | action (verb table → `act()`), wire (`run`/`env`/`feature`/`start`/`done` subcommand names — gap 5) |
| `src/cli/commands/actions.ts` | 29 | action (`act("…")` per command), relation-field (printed field reads), wire (`unblocks_on` enum) |
| `src/cli/commands/advise.ts` | 12 | action (advice op map), wire (`inbox.drafts` group, `.machine`) |
| `src/cli/commands/dispatch.ts` | 3 | action (subcommands → `dispatch_*` — gap 5) |
| `src/cli/commands/guard.ts` | 8 | wire (`.hooks` settings) |
| `src/cli/commands/machines.ts` | 13 | **ops pack — K9 scope** |
| `src/cli/commands/metrics.ts` | 2 | label (column heads) |
| `src/cli/commands/ops.ts` | 40 | **ops pack — K9 scope** |
| `src/cli/commands/read.ts` | 8 | relation-field, label (`"ready"` flag, `"done"` column) |
| `src/cli/commands/restart.ts` | 1 | wire (`npm run`) |
| `src/cli/commands/run.ts` | 22 | status-test, wire (pick modes — gap 6, `.machine`) |
| `src/cli/commands/verify.ts` | 2 | wire |

## `web/` — → TE-0394

Zero hits: `markdown.js`. Ops-only vocabulary in `app.js` (ops statuses,
`.playbook`/`.steps`/`.target`/`.edges` fields, ops types) stays with the
ops-floor/K9 path; it is counted in the hits but flagged `ops`.

| File | Hits | Classes |
|---|---|---|
| `web/app.js` | 397 | label (`DG_PART_LAB`, badge maps, `OPS_JOB_BADGE`), status-test, type-test, action (`act("…")`), relation-field (`.parent`/`.depends_on`/`.relates`/`.found_by`/`.feature`), wire (`e.target` DOM, `.machine` display, `"active"` class, `"app"` element id), **ops — K9** (job statuses + fields) |
| `web/advice.js` | 14 | action (advice op map + `GROUP_ORDER`) |
| `web/decision-card.js` | 1 | action (`"accept"`) |
| `web/dialogs.js` | 1 | wire (`e.target`) |
| `web/discussions.js` | 9 | wire (`e.target`, scroll `"start"`) |
| `web/item-actions.js` | 7 | action (`dispatch_push`/`unpush`, `review`), label (`ACTION_GROUPS` — gap 2) |
| `web/ops-floor.js` | 11 | action (`e.action === "review"`), label (`"accept"` label), wire (mode/`role` strings) |

## Outside the five surfaces

- **`src/import/import.ts` — 37 hits**: type-test (the filename→type
  map), status-test (the word→status map), relation-field. This is
  TE-0393's step 2 work — the import mapping moves to pack data (gap 3)
  — but the file sits outside `src/cli/**`, so TE-0393's `**Touches:**`
  does not cover it. It needs a scope add on TE-0393 (or declared
  `extra_touches`); no separate task is proposed since the work is
  already written into TE-0393.
- **Guarded kernel folders — 261 hits**: `state/machine.ts` (175, the
  `Action` union + representative-call table — mostly `action` hits now
  that the scan names them), `model/item.ts`, `model/workspace.ts`,
  `model/actor.ts`, `model/errors.ts`, `pack/schema.ts`,
  `pack/context.ts`, `index/{index,feature,history,search}.ts`,
  `validate/validate.ts`. Already catalogued in `docs/KERNEL.md` and the
  guard's `ALLOW` map — TE-0395 removes them.
- **Zero hits outside the surfaces**: `src/index.ts`, `src/sync/`,
  `src/resources/` — nothing to scope.
