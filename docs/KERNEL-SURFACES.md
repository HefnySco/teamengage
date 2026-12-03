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
3. ~~An import mapping~~ — **landed (TE-0393)**: the pack's `import:`
   block declares `prefix_type` (filename CAPS prefix → `type`,
   `MEGAPLAN`→epic, `DISC`→discussion), `status_word` (folder word →
   `status`, `on_hold`→`hold`, `archive`→`dropped`) and
   `default_type`/`default_status`. `src/import/import.ts` reads it;
   `validatePack` refuses a map value the pack does not declare.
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

## `src/daemon/` — → TE-0391 (done)

Every quoted pack literal is cleared and the kernel guard now scans
`src/daemon`. The daemon reads its vocabulary once in
`src/daemon/pack.ts`, the same pattern `src/cli/pack.ts` set: statuses
by kernel phase (`phaseStatus`) or flag (`pauses`/`awaiting`), type
tests off the declared flags (`container`/`source`/`claimable`/
`problem`), relation fields off the relation's property, the feature
type off the delivers edge, the `unblocks_on` values off the blocking
edge plus the field enum, the review action off the peer-reviewer
transition and the hold action off the transition whose only target is
the pauses status. Phase-name compares go through `KERNEL_PHASES`;
wire words that only share a pack spelling (the promo queue's pending
state, the verify line's `passed`, the dispatch-stop lever's `stopped`,
the search-doc `kind`) use reviewed hidden forms and explicit guard
`ALLOW` entries.

`src/daemon/api/opsapi.ts` stays flagged — the ops pack's own surface
(machine types, playbook kinds, job exec states); it keeps an `ALLOW`
entry until K9.

A fresh scan on 2026-12-03 (3468d7d) finds 543 hits in 12 files. The
hits below are what the report still lists after the clear — route-table
action verbs, relation-field member or payload access the wider report
counts separately, wire names that only share a pack spelling, and the
ops-pack words under the K9 entry:

| File | Hits | Classes |
|---|---|---|
| `src/daemon/api/api.ts` | 63 | action (`act("…")` route table), relation-field (`.depends_on`/`.parent`/`.feature` body and member access), wire (`.machine`) |
| `src/daemon/api/events.ts` | 1 | wire (`.machine`) |
| `src/daemon/api/ops.ts` | 196 | action (`{type:"…"}` performs + `e.action ===`), relation-field (`.depends_on`/`.parent`/`.relates` member access), wire (`.machine`) |
| `src/daemon/api/opsapi.ts` | 83 | **ops pack — K9 scope** |
| `src/daemon/dispatch/dispatch.ts` | 38 | action (`dispatch_*` performs), wire (pick modes, `.machine`, `"run"` source) |
| `src/daemon/effects/notify.ts` | 4 | wire (`ev.action` comparisons, `.steps` job field) |
| `src/daemon/main.ts` | 3 | wire (notify kind names sharing action spellings) |
| `src/daemon/sessions/sessions.ts` | 6 | wire (`"start"` change kind, `.machine`) |
| `src/daemon/store/mail.ts` | 5 | wire (`MailVia` `"resume"`, `.machine`) |
| `src/daemon/store/store.ts` | 113 | action (`source_ready` perform, git `log`/`reset`), relation-field (`.depends_on`/`.parent`/`.feature` stored meta access), wire (`.machine`) |
| `src/daemon/sync/sync.ts` | 30 | wire (`.machine`, lock `.target`, `"locks"` dir — ops) |
| `src/daemon/watch/watch.ts` | 1 | wire (`.machine`) |

Zero-hit daemon files include `api/ui.ts`, `links/`, `overlay/`, `server/`,
and `sync/code.ts`.

## `src/agent/` + `src/mcp/` — → TE-0392 (done)

Every quoted pack literal is cleared and the kernel guard now scans
`src/agent` and `src/mcp`. The tools read their vocabulary once in
`src/mcp/pack.ts`, the same pattern `src/cli/pack.ts` and
`src/daemon/pack.ts` set: statuses by kernel phase (`phaseStatus`) or
flag (`pauses`), terminal reads off `pack.terminal`, type tests off the
declared flags (`container`/`source`), the idea/discussion type ids off
`source` + `display.kind`, relation fields off the relation's property
(`soleRelation`/`relationFields`), the review action off the
peer-reviewer transition (`REVIEW_MODE`), the handoff action off the
holder-agent transition, the record-stream section names off the
streams declaring them, and the finding-state enum off the kernel
model's `ReviewFinding`. Description and reply text spell the same
words through interpolation.

`packValues(ctx)` unions `types`/`tiers`/`roles` over every registered
workspace's primary pack — the propose `type` enum and the `role`/`tier`
enums are `enumOf(values.*)` z.enums built at registration, so a type a
workspace's own pack.yaml declares shows in tools/list with no code
change (`src/mcp/pack.test.ts` proves it).

`src/agent/ops-tools.ts` stays flagged — the ops pack's own surface (the
verify `passed` word); it keeps an `ALLOW` entry until K9.
`src/agent/http.ts` never held a quoted pack literal.

The hits below are what the report still lists after the clear — the
registered tool names are the MCP wire (the guard does not scan action
words), member access the guard does not scan, and the ops-pack words
under the K9 entry:

Zero hits: `src/mcp/shim/`, `src/mcp/index.ts`, `src/mcp/server-info.ts`,
`src/mcp/format.ts`, `src/mcp/pack.ts`.

| File | Hits | Classes |
|---|---|---|
| `src/agent/http.ts` | 3 | wire (`"start"` protocol verb shares an ops action spelling) |
| `src/agent/ops-tools.ts` | 17 | **ops pack — K9 scope** (the verify `passed` word under `ALLOW`) |
| `src/mcp/server/mcp.ts` | 29 | action (tool verb table — the registered names are the wire), wire (skills `resultType: "complete"`) |
| `src/mcp/tools/read.ts` | 7 | field (`.meta.parent`, `b.relates`, `b.found_by`, `session.machine`, `args.parent` — member access) |
| `src/mcp/tools/write.ts` | 16 | action (registered tool names), wire (`"resume"` mail-via enum, `WorkspaceOps["claim"]` type access) |

## `src/cli/` — → TE-0393 (done)

Every quoted pack literal is cleared and the kernel guard now scans
`src/cli`. The commands read the pack once in `src/cli/pack.ts`:
statuses by kernel phase (`phaseStatus`) or flag (`pauses`/`awaiting`),
action ids off the transition landing on the target status (`te hold`),
status-level words off the field enum (`unblocks_on` → review/done),
relation fields by relation property (`child` → the parent column) and
the feature type off the delivers edge. The pick mode compares against
the selector's `REVIEW_MODE`. The importer's maps (gap 3) moved into
the pack's `import:` block — `src/import/import.ts` reads them with the
workspace's primary pack passed in from the daemon.

`src/cli/commands/{ops,machines}.ts` stay flagged — the ops pack's own
surfaces (job exec states, the `job` trans kind, the `env` command
word); they keep `ALLOW` entries until K9. `te env`'s command word is
exported from machines.ts as `ENV_COMMAND` so `main.ts` needs no `env`
literal.

## `web/` — TE-0394 landed

TE-0394 moved every label/status-test/type-test off the literals:
`GET /api/pack` serves the workspace's loaded packs (statuses with
phase/flag/`display`, types with `display`, transitions with `ui` hints,
relations, `ui.action_groups`, kernel `finding_states`) and `web/pack.js`
feeds it to the pages. The kernel guard scans `web/*.js`; the only
`ALLOW` entry is `web/ops-floor.js` (K9).

The hits below are all **wire names**, not display vocabulary — API
action verbs sent to the daemon (`act("…")`, batch `op:`) and payload
field member access (`i.parent`, `i.depends_on`, `e.target` DOM). The
guard's quoted-literal rule does not flag either class; the ops-floor's
ops-pack words stay with K9.

| File | Hits | Classes |
|---|---|---|
| `web/app.js` | 227 | field (`.parent`/`.depends_on`/`.relates`/`.feature` payload access, `e.target` DOM, `.machine`), action (`act("…")`, batch `op:` verbs) |
| `web/advice.js` | 14 | action (advice op map + `GROUP_ORDER`) |
| `web/discussions.js` | 9 | wire (`e.target`, scroll `"start"`) |
| `web/item-actions.js` | 2 | action (`dispatch_push`/`unpush`) |
| `web/ops-floor.js` | 11 | action (`e.action === "review"`), label (`"accept"` label), wire (mode/`role` strings) — **ops — K9** |
| `web/decision-card.js` | 1 | action (`"accept"`) |
| `web/dialogs.js` | 1 | wire (`e.target`) |

## Outside the five surfaces

- **`src/import/import.ts` — landed (TE-0393)**: the filename→type and
  word→status maps moved into the pack's `import:` block (gap 3); the
  daemon passes the workspace's primary pack into `planImport`. The file
  sits outside `src/cli/**` — declared `extra_touches` on the TE-0393
  submission (with `src/daemon/api/api.ts`, which passes the pack in).
- **Guarded kernel folders — 261 hits**: `state/machine.ts` (175, the
  `Action` union + representative-call table — mostly `action` hits now
  that the scan names them), `model/item.ts`, `model/workspace.ts`,
  `model/actor.ts`, `model/errors.ts`, `pack/schema.ts`,
  `pack/context.ts`, `index/{index,feature,history,search}.ts`,
  `validate/validate.ts`. Already catalogued in `docs/KERNEL.md` and the
  guard's `ALLOW` map — TE-0395 removes them.
- **Zero hits outside the surfaces**: `src/index.ts`, `src/sync/`,
  `src/resources/` — nothing to scope.
