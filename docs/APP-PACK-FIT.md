# APP-PACK-FIT — does the App layer fit the pack form? (TE-0323)

Proof step from TE-0322, the TE-0280 method: the App layer design
(`docs/KERNEL.md` 'The App layer') tested against four packs — the
planned `apps` pack and three imagined packs (PMO, lawyer, personal)
written as fixtures under `test/fixtures/fit-packs/`. Only
`src/core/pack/fit-packs.test.ts` loads them. One row per `# GAP:`
comment: the pack, the construct, the gap id and the kernel need that
closes it. The real strategy pack
(`~/code/mcp/strategy-engage/src/packs/strategy/pack.yaml`) is checked
by reading, never rebuilt.

## The gap rows

| Pack | Construct | Gap | The kernel need |
|---|---|---|---|
| apps | nothing loads the pack at runtime | K-d | runtime pack registry — `workspace.yaml packs:` + `validateRegistry` once at start |
| apps | `files: 'apps/*.app.md'`, `files: 'guidelines/*.guideline.md'` on types | K-e | per-type document files — a type declares the glob the index reads as nodes |
| apps | `keys: [id, repo, aliases]` on app | K-b | key-resolved refs — declared key fields identify a node for string resolution |
| apps | `applies_to` instance field `paths` | K-b | path scope — the edge applies where a resolved Touches path intersects the glob |
| apps | `check` / `review_question` on guideline | K-f | inherited checks — `inherits` projects the named fields onto in-scope nodes (`te verify` runs the check, review answers the question); `waives` declares `exempts` (landed TE-0396) |
| apps | `repo_dir` flag on a `show` field | K-c | the field's value names a workspace repo — the context line renders the machine-local checkout dir beside it (`path=<dir>`); declared on the teamengage pack's touches show vocabulary (`repo`), landed TE-0414 |
| apps | `governed_by` `writes: {at: in_progress, from_inherits: applies_to}` | K-f | kernel-written edge set at a phase entry — a relation's `writes` emits one edge object per `from_inherits`-projected source when a `write_claim` transition lands on `at`; each `pin` instance field copies its named pack field off the target — the claim pins the guideline `version` (landed TE-0397) |
| pmo | `files:`/`keys:` on asset, site, guideline | K-e / K-b | same as the apps rows |
| pmo | `deployed_at` observed instance fields `{rag, kpi}` | K-a | observed instance fields — `{value, observed_at, source}` on an edge, freshness derived off the Clock |
| pmo | `deployed_at` `context: {show: [rag, kpi], on: [brief]}` | K-c | relation context projection — the linked node's fields in brief/claim |
| pmo | `deadline`, `milestones` `drives` | G1 | dates that drive state — approach/expiry turns into derived flags via the Clock (landed TE-0398); `due_soon` uses the object form `{offset, attention: true}` so its armed flag surfaces in the human inbox (TE-0457) |
| pmo | `cancel` `by: daemon` `when: [overdue]` `auto: true` | auto-cancel | pack-declared automatic transitions — the daemon sweep performs a due daemon row as its own Clock-driven move (landed TE-0456) |
| pmo | `deployed_at` `kpi` `history: {keep: 12}` | G3 | observed series — latest + freshness + a bounded sighting series in the same record (SC-17, landed TE-0399) |
| pmo | `checkup` `spawns: {on: fire, template, memory: last_spawn_at}` | — | spawn recurrence — a type declares the flag that fires the spawn, the object field holding the item template and the date field the daemon writes as the exactly-once witness; `recur: {field}` reads the cadence off the node itself (landed TE-0460) |
| pmo | `check` / `review_question` on guideline | K-f | inherited checks (as the apps row — landed TE-0396) |
| lawyer | `files:`/`keys:` on asset, party, guideline | K-e / K-b | same as the apps rows |
| lawyer | `filed_in` instance field `filing_status` observed | K-a | observed instance fields (as the pmo row) |
| lawyer | `limitation_date` `drives` | G1 | dates that drive state — a limitation period's approach flags the matter, its passing closes it (landed TE-0398) |
| lawyer | `privileged` on client assets | G2 | read access — visibility marks on nodes/fields, not only write gates; SC-13 `local` is the transport half |
| lawyer | `check` / `review_question` on guideline | K-f | inherited checks (as the apps row — landed TE-0396) |
| personal | `files:`/`keys:` on asset, place, guideline | K-e / K-b | same as the apps rows |
| personal | `warranty_until`, `expires` `drives` | G1 | dates that drive state — a lapsed warranty or expiring passport flags the asset (landed TE-0398) |
| personal | `private` on the passport | G2 | read access (as the lawyer row) |
| personal | `observed` `mileage`/`warranty_state` `history` | G3 | observed series — a bounded sighting series on the node-level `observed:` declaration (SC-17, landed TE-0399) |
| personal | `check` / `review_question` on guideline | K-f | inherited checks (as the apps row — landed TE-0396) |
| lawyer/pmo/personal/apps | `folder_sets` virtual trees | — | pack-declared folder sets — descriptive fields only, one type in one set, `show` surfaces (`ui`/`docs`); landed TE-0526 |

What the fit packs prove lands with no gap: the guideline lifecycle
(`statuses`/`initial` on the type, human-gated `activate`/`supersede`
transitions), the ordered+match hook relations (`checks_before`/
`checks_after`, `routines_before`/`routines_after` — the same pattern
the ops `hooks` edges use), the `instance_of` + `pin` version pin
(lawyer's `amends`), the `access:
{write: human}` waiver edge, `cardinality` on `client_of`, the
node-level `observed:` block (personal's mileage/warranty_state), the
pack-owned `node_fields:` map (personal's `nickname`, landed
TE-0419 — extra node fields flow to ItemMeta with no kernel field map
edit; a name colliding with a kernel `fields:` entry is refused), and
the per-type `sections:` list (pmo's `project` — landed TE-0422 — the
node document template carries the declared `## ` heads, filled from
the draft's `sections` map; a name a kernel section or a record
stream's section owns is refused), the agent action labels
(pmo's `ui.actions` — landed TE-0421 — a transition action id keeps its
wire name while the agent surface prints the pack's display label; a
label naming no declared action is refused), folder sets (TE-0526 — every fit pack declares virtual trees;
folder fields stay descriptive and a type appears in one set only),
pack-scoped skills (TE-0520 — a real pack directory may carry
`skills/<pack>-<name>/SKILL.md` beside `pack.yaml`; the loader refuses a
name outside the pack namespace, a kernel-skill collision or a missing
SKILL.md, and `te skills --install --ws` links them only into that
workspace's project agent dirs — the flat fixtures cannot hold one sibling
skills dir per pack, so the construct is proved by the pack-skill tests and
the strategy demo), and localized display
strings (pmo's `meta.title`, status/type labels, transition `ui.label`
and field `label` — landed TE-0506 — each accepts a plain string or a
strict `{en, ar}` map; malformed maps fail the pack loader).

## The real strategy pack (read-only findings)

Facts found in planning, confirmed against the repo at
`~/code/mcp/strategy-engage/` (pack.yaml under
`src/packs/strategy/`, schema in `src/core/pack/pack.ts`):

- **Departments and persons are context files, not nodes** —
  `context_files` (pack.yaml ~L226) declares
  `org/departments/*.dept.md` and `org/persons/*/*.person.md`; the index
  never sees them as nodes, so nothing can ref them. With K-e each
  becomes a `dept`/`person` type with a `files:` glob — the same
  documents on disk, as nodes.
- **`assignee` is a string that resolves against `org/departments/`**
  (pack.yaml `fields.assignee`, "dept or dept/person — resolves against
  org/departments/") — exactly the `targets.app` problem: K-b resolves
  it once departments are nodes carrying `keys: [id, name]`.
- **`context_files` vs K-e** — the strategy pack already declares path
  globs for non-item files (`{id, path, kind}`,
  `src/core/pack/pack.ts` `PackContextFile` ~L169). K-e reuses that
  design at type granularity (`files:` on a type) instead of inventing
  a third one: `context_files` is "files that are not nodes", K-e is
  "files that ARE nodes of one type". A later convergence can fold the
  first into the second plus a `source`-style mark.
- **Check-in history vs K-a** — KPI current values are `checkin`
  record streams (pack.yaml `records.checkin`, stored as
  `checkins/<machine>/<ID>.jsonl`, `merge: by_at`): the whole series
  is stored. K-a gives only the latest value with freshness on an edge
  — the trend (G3) needs the observed series: the observed store keeps
  a bounded history (landed TE-0399, SC-17), or an observed value names
  the record stream it summarizes.

## G4 — the kernel differences that block a strategy pack

The two packs are forks: the strategy schema grew per-type lifecycles
and pack-shipped modules while the teamengage schema grew the kernel
phases, relations and storage contract. Each row names the difference
and both file references:

| # | Difference | strategy-engage | teamengage |
|---|---|---|---|
| 1 | Status model — flag-bag statuses (`terminal`, `success`, `ready`, `pauses`, `started`, `awaiting`, several booleans each, no phases) vs the fixed six-phase lifecycle (`phase` ⊆ KERNEL_PHASES, one `flag`, `closed_as`) | `src/core/pack/pack.ts` `PackStatus` (~L30) | `src/core/pack/schema.ts` `StatusSpec`, `KERNEL_PHASES`, `STATUS_FLAGS` |
| 2 | Per-type lifecycle — a type carries its own `statuses`, `transitions`, `default_status`, `legacy_statuses` (SE-0047) vs one transition table plus `types[].statuses`/`initial` (TE-0299) | `src/core/pack/pack.ts` `PackType` (~L112), `TypeState` (~L434) | `src/core/pack/schema.ts` `TypeSpec` (~L242), `transitions` table |
| 3 | Transition extras — `guards` (named + inline `{name, field, message}` field guards), `sets`, `clears`, `log` templates vs `when` (kernel `CONDITIONS` + declared field-only `conditions:`) | `src/core/pack/pack.ts` `PackTransition` (~L62-83) | `src/core/pack/schema.ts` `TransitionSpec`, `CONDITIONS`, `FieldConditionSpec` |
| 4 | Type parent rule — `parent: {type, required}` on the type spec vs `child: container`/`same_type` relations on fields | `src/core/pack/pack.ts` `PackType.parent` (~L101) | `src/core/pack/schema.ts` `RelationSpec.child`, `CHILD_KINDS` |
| 5 | File naming in the pack — `prefix`, `aliases`, `default_type`, `default_prefix`, `removed_types` vs `workspace.yaml projects:` prefixes | `src/core/pack/pack.ts` `PackType`/`PackSchema` (~L88-186) | `src/core/model/workspace.ts` `projects` |
| 6 | `context_files` — non-node file globs `{id, path, kind}` vs nothing (K-e covers type documents, not context files) | `src/core/pack/pack.ts` `PackContextFile` (~L169) | — |
| 7 | Records — `{path, merge, fields}` map: storage layout + typed record fields in the pack vs a `{id, local, note}` list (the storage contract owns layout) | `src/core/pack/pack.ts` `PackRecord` (~L160) | `src/core/pack/schema.ts` `RecordSpec`, `docs/STORAGE-CONTRACT.md` |
| 8 | Field model — recursive `PackField` (`shape`, `items: PackField`, `required` in shape, `roll_weight`) vs flat `FieldSpec` (`items: string\|ref\|object`) | `src/core/pack/pack.ts` `PackField` (~L123-158) | `src/core/pack/schema.ts` `FieldSpec` (~L273) |
| 9 | Pack modules — `rollup`, `modules: {derived, context, records, guards, views, tools, commands}`: pack-shipped code vs kernel vocabulary (`DERIVED_FACETS`, pack-free code) | `src/core/pack/pack.ts` (~L201-209), `src/core/pack/modules.ts` | `src/core/pack/schema.ts` `DERIVED_FACETS` |
| 10 | Policy/data blocks — `skills`, `docs`, `sweeps`, `cli_aliases`, `field_order`, `guards`, `metrics`, `imports`, `vocabulary`, `render`, `flags`, `legacy_statuses` have no slot vs required `turn` (+ required `phases`/`actors`) | `src/core/pack/pack.ts` `PackSchema` (~L210-260) | `src/core/pack/schema.ts` `PackSpec` (`turn`, `phases`, `actors` required) |
| 11 | Loader — parses with `{merge: true}` (the pack uses `<<: *container_lifecycle` merge keys) vs plain `YAML.parse` | `src/core/pack/pack.ts` `loadPack` (~L401) | `src/core/pack/load.ts` `loadPack` (~L603) |
| 12 | Actor vocabulary — 5 actors (`any|human|agent|daemon|human_or_daemon`) vs the 12-member `GATES` (`holder*`, `peer_reviewer`, `reviewer_or_human`, …) | `src/core/pack/pack.ts` `PackActor` (~L15) | `src/core/pack/schema.ts` `GATES` |

## The build/install/result rows (TE-0439)

The TE-0438 machine records tested against the same constructs — the
design lives in `docs/KERNEL.md` 'Build, install and result'. One row
per need; a landed construct has no gap, an open one names its task.

|| Pack | Construct | Gap | The kernel need |
|---|---|---|---|---|
|| apps | `build` record stream `builds/{node}.jsonl` | — | file record streams on a `{node}` path — landed (K4, TE-0387); `correctable: false` on a fact stream — landed (TE-0388) |
|| apps | `result` record stream `results/{node}.jsonl` | — | as the build row; `supersede` corrections — landed (SC-22, TE-0388); provenance on the trailer — landed (SC-21) |
|| apps | `build`/`result` streams on app nodes | gap-record-pack-scope | record specs resolve on the bound module pack (`files/records.ts` reads `PACK`); append, section read and supersede must resolve the node's own pack through the registry — task TE-0452 |
|| apps | `result` refuses a missing `proof` | gap-record-required | deferred — the result call enforces it writer-side; a declared `required:` on record fields waits for a second stream that needs it |
|| ops | `role` enum + stored edge fields on `installed_on` | — | instance fields on an object-list edge — landed (C5, TE-0292) |
|| ops | `artifact_hash`, `libs`, `config`, `state` observed on `installed_on` | — | observed instance fields `{value, observed_at, source}` beside the edge (K-a, TE-0326), `history` series (G3, SC-17, TE-0399) |
|| ops | two writers on one edge value | gap-observed-multi-writer | read rule only — the synced path carries the writer machine (SC-16) and the read folds newest `observed_at`; lands with the probe (TE-0442) |
|| ops | `facts` system map on a machine | — | node-level `observed:` values (K3, TE-0311) |
|| ops | config snapshot synced, secrets removed | — | `local` marks for a sealed workspace (SC-13, TE-0305); the secret scan is `src/core/files/secrets.ts` (TE-0157) — no kernel change, the probe gates the write |

One open kernel gap: `gap-record-pack-scope` (task TE-0452). The two
deferred rows are design decisions in `docs/KERNEL.md`, not missing
constructs.

## E4-01 — parallel generations: the App side (TE-0856)

Design study for the E4 epic, from the Andruav 2026 scenario in
TE-0833 (DISC-24 §4): the product stays in production while a new
generation — C++ components, a new UI — is designed beside it. All
names below are synthetic; no product code, branch or machine is
changed. The ops half of the same study is in `docs/OPS-PACK-FIT.md`.

### The example

One product, `andruav`, two generations at the same time:

| App (kind) | gen `andruav` — production | gen `andruav-2026` — design | Disposition |
|---|---|---|---|
| `andruav_android_app` (module) | Java UI, release line, live on devices | C++ core, new UI, design only | replaced |
| `comm_server` (server) | Java service, in production | C++ service, being designed | replaced |
| `webclient` (tool) | existing UI | new UI, being designed | replaced |
| `protocol` (common_lib) | wire v3 | wire v4 with a migration window | shared, revised |
| `auth_service` (server) | unchanged contract | unchanged contract | shared |
| `storage_server` (server) | unchanged | unchanged | unchanged |
| `udp_proxy` (server) | unchanged | unchanged | unchanged |

A generation spans Apps; an App serves zero, one or several
generations. "Shared" and "unchanged" are per-(App, generation)
facts, not properties of the App alone — `protocol` is shared but
revised, `auth_service` is shared and unchanged.

### The six concepts, kept apart

| Concept | Meaning | Where it lives today |
|---|---|---|
| Generation | a product design line that spans Apps | nothing — the gap this study names |
| Phase | the generation's lifecycle stage (concept, design, development, verification, pilot, production, maintenance, deprecated, retired) | nothing — App `status` is `active`/`superseded` only |
| Release | a specific deliverable of a generation | nothing |
| Branch | a git development line | not data — agent knowledge only |
| Build | a compiled output | `builds/{node}.jsonl` record stream, keyed `artifact_hash` |
| Deployment | a build installed on a machine | `installed_on` edge + observed `version`/`artifact_hash` |

The App node's `status` stays `active`: the App document describes
the component family (`apps/*.app.md`, keys `id`/`repo`/`aliases`),
not one generation's state. Per-generation facts — technology, UI,
phase, branch — attach to the generation; per-(App, generation)
facts — which repo path, which branch, which build command — need a
scoped place the App fields do not have.

### Options for generation identity

**A. A `generation` node type with an App↔generation relation —
recommended.** The generation is a document node (pack data, like
`app` itself): fields `phase`, `release_line`, `branch`, `repo`,
`migration`, `compatible_with`; a relation `member_of` (or `serves`)
App → generation carries instance fields `disposition`
(`shared | replaced | unchanged`), `branch`, `repo`, `build`. This
reuses K-b keys, document nodes and edge objects; nothing in `src/`
names a generation literal, same rule as the App type.

**B. Generation fields on the App — rejected.** One App serves two
generations; a flat `generation`/`branch`/`phase` field can hold one
value. Two-valued fields or per-generation sub-objects recreate the
edge-object pattern badly and stay unqueryable.

**C. One App node per (App, generation) — rejected.** Splits App
identity: `uses`, `installed_on`, `touches` and the key fields would
all fork or need re-pointing; "is this the same component?" becomes
a join the model cannot answer. The transcript's own tree keeps the
Apps under the generations, not duplicated per generation.

**D. Encode the generation in branch/repo strings only — rejected.**
An agent cannot resolve "which generation does `Dev-V2.0` mean?"
from a string; the ambiguity the human named ("prevent an agent
from choosing a production branch by mistake") survives.

### Agent focus and ambiguous requests

Session focus already pins workspace + Apps (TE-0793,
`SessionFocus`). The generation extends that pin: a task or session
names `generation: andruav-2026`, and Touches/brief resolution stays
inside that generation's member Apps.

- **Explicit generation** — the item, the focus or the App edge
  names `andruav-2026`: the agent does not ask again (the
  transcript's rule).
- **Ambiguous request** — "add support for the new camera interface
  to Andruav" with no generation: the agent reports the ambiguity or
  asks. It never defaults to production silently; production is a
  generation like any other, and a wrong-branch commit is the exact
  failure the human named.
- **"Dev-V2.0" as a selector** — a branch name selects
  `andruav-2026` only with sufficient context: the generation is
  named, or the (App, branch) pair is unambiguous in the workspace.
  A bare branch string is weak evidence — branches are data on the
  generation, not the generation itself.

### A design with no repository

`andruav-2026` in phase `design` has no repo, no branch, no builds
and no deployments — and that is normal, not an error. The App
fields already allow it: `repo`, `build`, `run` are optional, and
`apps/*.app.md` documents carry the TE-0832 design sections
(Purpose, Technology, Contracts, Design assets) instead of build
facts. The `build`/`result` record streams simply have no lines for
the generation's members yet. The model must not treat "no
repository yet" as a missing App — the App exists as a design
target before its code does.

### Migration obligations, compatibility and proof

- **Migration obligations** are per replaced App: `protocol` needs a
  wire-version mapping and a dual-run window; each replaced server
  needs a cut-over plan. They are fields/relations on the
  generation (`migration`, `compatible_with`), reviewed per
  generation, not global checklist items.
- **Compatibility checks** bind (App, generation) pairs: a change to
  shared `auth_service` or `protocol` must be checked against every
  generation that consumes it — the contract version each generation
  pins, not just "does it build".
- **Proof is per generation.** `result` records bind
  (App, machine, artifact_hash); the artifact's commit/branch
  attributes it to a generation. A `works` verdict for a
  `gen-andruav` build does not verify `andruav-2026` — evidence
  never crosses generations automatically. The generation binding
  (explicit field on the build line, or derived from branch) is a
  kernel need this study names: **gap-generation-binding**.

### Recommendations, rejected options, decisions for the human

Recommendations:

1. Model the generation as a node type with an App↔generation
   relation carrying `disposition`, `branch`, `repo` — option A.
2. Extend session/task focus with an optional generation so the
   agent's target is pinned, and make ambiguity an explicit
   report/ask, never an implicit production default.
3. Keep phase on the generation, never on the App; keep release,
   branch, build and deployment as the separate concepts the
   transcript table names.
4. Bind proof to the generation through the build record
   (gap-generation-binding) before any release claims evidence.

Rejected: options B, C, D above — each loses either identity,
queryability or the parallel-generations property.

Decisions for the human:

1. Where the generation type lives — an extension of the `apps`
   pack, or the new engineering pack TE-0833 recommends for
   requirements, contracts and generations.
2. Whether `branch` is stored data on the generation/member edge or
   derived from the repo — storing it makes "Dev-V2.0" resolvable.
3. Whether a task carries an explicit generation field or resolves
   it through focus + Touches — explicit is unambiguous, derived is
   less noisy for single-generation workspaces.

## Verdict

Verdict: the App layer fits the pack form the same way the relation
layer did — the schema's landed constructs carry most of it (edge
objects, `match`, `ordered`, `instance_of`/`pin`, `access`,
`cardinality`, node-level `observed`, per-type `statuses`/`initial`),
and the remaining needs are the named kernel gaps (K-a…K-e, each
with its build task or marked *new task needed*) plus four wider gaps
(G1–G4) that are their own epics or a follow-up task, per the
decisions in `docs/KERNEL.md` 'The App layer'.
