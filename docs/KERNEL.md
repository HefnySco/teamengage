# KERNEL — the kernel / pack split (the B-series cut)

TeamEngage is being cut in place into a **kernel** — the generic engine that
knows nodes, a lifecycle, relations, transitions and records — and a
**pack** — the file that describes the teamengage rules on top of it
(`src/packs/teamengage/pack.yaml`). This document is the map of that split:
which modules are the kernel, what the pack contract is, and what is still
hard-coded.

The invariant is guarded by `src/core/pack/kernel-guard.test.ts`: no
non-test source file under the kernel folders may name a pack literal — a
node type, a stored status or a relation id from `pack.yaml` — outside
comments, and none may import a path under `src/packs/`. The literal set is
read from the pack itself, so a second pack is checked by the same test.

## The kernel modules

The guarded folders — code that must stay generic:

| Folder | Holds |
|---|---|
| `src/core/pack/` | The pack loader: `schema.ts` (the zod pack shape + the fixed kernel vocabulary: `KERNEL_PHASES`, `GATES`, `CONDITIONS`, `DERIVED_FACETS`, `CHILD_KINDS`), `load.ts` (`loadPack`, `validatePack`, the accessors `phaseOf`/`flagOf`/`typeSpec`/`phaseStatus`/`expandFrom`/`expandTo`, `PackError`). |
| `src/core/model/` | The persisted shapes: `ItemMeta`, `Claim`, `DecisionMeta`, `Event`, `Session`, `Actor`, workspace/machine config, ref regexes, the error hierarchy. Field and enum definitions are derived from the pack at module load (TE-0270). |
| `src/core/state/` | `machine.ts` — the pure transition machine; `work.ts` — the pack-free work-node effects executor (TE-0475). Every status, phase, transition row, actor gate, `when` condition and type rule is read from the loaded pack. TE-0476 lets the same executor evaluate date-driven flags on its injected Clock when it fires a declared transition. |
| `src/core/validate/` | `validate.ts` — the plan-graph health findings; started/finished/terminal status sets come from kernel phases and `pack.terminal`. |
| `src/core/index/` | `index.ts` (the in-memory graph + derived state), `feature.ts`, `history.ts`, `search.ts`, `overlap.ts`. Relations are picked by declared property (`child`, `blocks`, `pauses`, `rolls_up`, `effect: none` + `derives`), never by id (TE-0271). |
| `src/core/workflow/` | `process.ts` — the pack-free shell process runner (TE-0476): start one caller-declared command, write its machine-local full log, enforce its Clock deadline and mask caller-declared secret values. It knows no node type, status or relation. |

## The pack contract

`pack.yaml` declares, and the kernel consumes only through the loader:

- **`phases`** — the lifecycle the pack's statuses map onto, a subset of
  `KERNEL_PHASES` (`draft, ready, in_progress, in_review, done, closed`).
  Kernel code names a lifecycle state by phase — `phaseStatus(PACK, "done")`
  — never by a status literal.
- **`statuses`** — stored statuses with `phase`, `flag` (`pauses`,
  `awaiting`), `terminal`, `closed_as`. `pack.terminal` /
  `terminalStatuses()` replace hard-coded terminal sets.
- **`turn`** — which actor side each status belongs to (`turnOf`).
- **`actors`** — `agent | human | daemon`, drawn from the kernel
  vocabulary `ACTOR_KINDS`.
- **`capabilities`** — the capability names an actor may carry
  (`planner | coder | reviewer | ops`). A session's `role` and an
  `Actor`'s `role`/`capabilities` validate against the list; kernel code
  names no role or tier literal (TE-0385 / K4).
- **`types`** — node types with `claimable`, `container`, `source`,
  `problem`, `reusable` flags and the refusal `note` an unclaimable type's
  claim throws. `reusable` marks a shared resource node (TE-0273 / B6):
  never claimed itself, never ready work. A type may narrow the
  lifecycle with `statuses` + `initial` (its own status set; every
  transition row the type can fire must land inside it), relabel one
  status for its own nodes with `status_display`, and mark its terminal
  state a standing state — in use, never finished work — with
  `standing` (TE-0817: lifecycle sweeps never auto-archive it and
  finished-work rollups skip its nodes). A `document:` type may declare
  `status_line: true` (markdown form): the file's whole persisted
  lifecycle is its frontmatter `status:` line — a transition writes
  only that line, every other byte stays, and every other write path
  refuses the file.
- **`relations`** — the declared edges (`field`, `to`, `child`, `acyclic`,
  `rolls_up`, `pauses`, `blocks` with `satisfied_by` + `early`, `effect:
  none` + `derives`, `allocates` with `capacity`). The kernel picks them
  by property — `soleRelation`, `relationFields`, `metaRefs`/`metaRef` in
  `model/refs.ts` are the only place a relation resolves to its stored
  field. An `allocates` edge turns live claims into capacity allocations:
  a claim on a node naming a `reusable` target through the edge consumes
  one slot; the target's named `capacity` field holds the max (absent =
  exclusive), and `Index.resourceAdmission` is the single refusal the
  claim gate and the dispatcher both report. The slot lives only in the
  derived `allocations` list — release, withdraw, accept, reject and
  handoff already delete the claim, which frees it. Capacity, serial
  numbers, reachability and machine capability stay node frontmatter
  (config data), never kernel logic.
- **`transitions`** — the action table: `from`/`to` status specs, actor
  gate (`by`, drawn from `GATES`), named preconditions (`when`, drawn from
  `CONDITIONS`, a pack-declared `conditions:` entry, or a date field's
  `drives` flag), optional `types` restriction. A declared condition
  clause reads exactly one subject: the node's own field, Actor data
  (`actor`), the writer machine (`writer_machine`), or a field across a
  declared relation (`across`, with optional `select.first_status_in`)
  (TE-0475 / K9-2). `auto: true` (TE-0456) marks a daemon-gated row the
  daemon sweep performs when every `when` holds on the Clock; validation
  refuses `auto` on any other gate and refuses it without a `when`
  clause, since an unconditional automatic row would fire on every tick.
  One automatic row at most fires for an item in one tick — a chain
  waits for later ticks. Date flags read the sweep's Clock directly,
  never the index's derived snapshot.
- **`fields`** / **`fields_passthrough`** — the item frontmatter shape;
  unknown keys are preserved, never rejected. A `kind: date` field may
  carry `drives` (TE-0398 / G1): `flags` maps a flag name to a signed
  offset from the date (`due_soon: -7d` arms the flag for the week
  before, `overdue: 0d` once it has passed), or to the object form
  `{offset: -7d, attention: true}` (TE-0457). `recur` is the period the
  next date moves forward by after expiry, and on an
  `array items: object` field `member` names each entry's date. The
  index derives the flags off the Clock at read time — nothing is
  stored — and a flag name is a legal `when` clause. `recur` is either
  a fixed duration or `{field: <name>}` (TE-0460) naming a string field
  whose per-node value is the duration — the cadence then lives on the
  node, so one type serves a nightly and a weekly schedule alike. An
  armed attention flag also lands in the human inbox as
  `{id, flag, field, date}`; the item's status does not change.
- **`spawns`** (TE-0460) — a type-level declaration
  `{on, template, memory}`: when the date-driven flag `on` arms on a
  node of the type, the daemon sweep creates one fresh item from the
  object stored in the `template` field — through the same validation
  and id assignment as propose, with the daemon as actor — and writes
  the Clock time into the `memory` field. The memory write is the
  exactly-once witness: a later sweep compares the armed occurrence's
  trigger time against it and stands down. Under `recur` only the
  latest occurrence is live, so a clock jump over several cadences
  spawns exactly one item — missed cadences never catch up. A node in a
  `pauses` status spawns nothing; the sweep moves its driving dates
  forward in whole cadence periods while it sits, so resuming never
  back-fills the gap. A template declaring `maturity: ready` is
  approved at once; anything else lands as a draft. A malformed
  template surfaces as a `te validate` finding and spawns nothing. The
  spawned item references its schedule node through `relates`; a
  still-open item of the previous cadence joins the relates list, which
  is the declared create-anyway path of the duplicate-title check.
- **`editable`** (TE-0658) — a type-level list of field names the human
  may set on an existing node, after capture. `validatePack` refuses an
  entry that is not one of the type's fields and refuses the identity
  and review names (`id`, `type`, `status`, `version`, `created`,
  `updated`, `ai_review`, `question`, `submitted_model`, `attempts`,
  and the claim surface). `POST /api/items/<id>/fields` takes
  `{field: value, ...}`: each name must sit on the type's list, each
  value is checked against the field's declared `kind` (a `ref` must
  name an existing node), and the whole patch lands in one annotate
  write with one Log line naming each field's old and new value — so
  `te why <id> <field>` resolves. `null` clears an optional field.
  `te set <ID> field=value [--clear field]` is the CLI face, and the
  item page draws a Fields panel with one control per declared kind
  when `editable_fields` is non-empty.
- **`layout`** (TE-0662, TE-0665) — a type-level declaration of the
  item page: which kernel blocks draw and in what order, where the
  type's fields show and how they look. `header` entries draw as chips
  beside the title, `strip` entries as one band under it, `blocks`
  orders the kernel blocks above the sections, each `sections` entry
  folds like the kernel's own Notes/Thoughts, and a section string may
  name a kernel section block directly. The kernel blocks are `review`
  (the AI review banner, findings and drop flag), `dispatch_badge`,
  `claim`, `deps` (the waits-on/unblocks line), `body` (the task text),
  and the section blocks `notes`, `thoughts`, `history`,
  `dependencies`, `lessons`. A field entry is a field name or
  `{field | fields | block, widget, label, icon, hide_empty, span,
  relative, tone}` — `fields` names the two dates a `range` widget
  reads, `block` places one kernel block. The widget catalog is fixed —
  `chip` (enum, boolean, string), `date` (date), `range` (two dates),
  `text` (string, int, number), `markdown` and `link` (string), `tags`
  (array of string), `check` (boolean), `ref` (ref, array of ref) — and
  an absent widget takes the field kind's canonical one. `tone` maps a
  value to a theme tone (`danger`, `warning`, `success`, `accent`,
  `muted`): for enum and boolean the keys are the field's values, for
  date and range the keys are the date positions `overdue`, `today`,
  `soon` (within 7 days) and `future`, computed against the Clock — a
  range reads its end date. Block options sit beside the lists:
  `body: {tabs}` limits the body block's task-text tabs to one or more
  of `simple`, `technical`, `walkthrough`, `evidence`;
  `deps: {gate: false}` hides the unblocks_on choice; `agent_fold`
  names the blocks simple mode folds behind agent detail — `[]` hides
  the fold and the simple/full switch. `validatePack` refuses an
  unknown block name, a block placed twice, a field outside the type's
  set, a widget that does not fit the kind, a tone key the field cannot
  produce, a field placed twice, a duplicate or kernel-owned section
  id (`notes`, `thoughts`, `history`, `dependencies`, `lessons`,
  `details`), a section string that is not a kernel section block, an
  unknown body tab, an `agent_fold` entry that is not placed, and a
  `show_when` status the type does not declare — each reason names the
  type. `GET /api/items/<id>` serves the resolved layout as `layout`:
  `{header, strip, blocks, body, deps, sections, agent_fold, rest}` —
  field entries carry the field spec, the stored value, the widget, the
  matched `tone`/`tone_key`, `editable` when the field sits on
  `editable:`, and the entry's `icon`/`span`/`relative`; sections whose
  `show_when` misses the item's status and `hide_empty` entries with no
  value are left out, and `rest` lists the editable fields no entry
  places. A layout key the type leaves undeclared takes the default —
  a type with no `layout:` at all resolves to the page drawn before
  layouts existed: header `[dispatch_badge]`, blocks
  `[review, deps, body, claim]`, all four body tabs, `deps.gate` true,
  sections `[dependencies, notes, thoughts, history]` and `agent_fold`
  `[deps, body, thoughts, history]` — so `layout` is never null.

- **`records`** — the append-only record streams a node carries, each
  with its `storage` (`section` under a `## ` heading, or `file` at a
  templated path), the `fields` the read path lifts into
  `record.fields` (TE-0387 / K4) and an optional `correctable: false`
  mark — a fact stream that takes no `supersede` corrections
  (TE-0388 / K4).
- **`import`** — the importer's vocabulary (TE-0393 / K6): `prefix_type`
  maps a filename's CAPS prefix to a declared type (`MEGAPLAN` → epic),
  `status_word` maps a folder word to a declared status
  (`on_hold` → the pauses status), `default_type`/`default_status` name
  the type and status a file lands on when no key matches. Every value
  must name a declared type or status.

Kernel vocabulary (fixed in `schema.ts`, not pack data): the six phases,
the actor gates, the named `when` conditions, the derived facets
(`idea_state`, `found_here`, `feature_plans`) and the child kinds
(`same_type`, `container`). A pack may only name members of these lists —
`validatePack` refuses anything else.

## A second pack: ops (TE-0280)

`src/packs/ops/pack.yaml` describes ops — playbooks, jobs, steps and
machines — in the same pack form. TE-0474 put the static document
loaders on it; TE-0475 put job and step node storage, work-node effects
and lease mechanics on it. TE-0476 put process execution, step timeout
flags, rollback parity and the ops record-stream storage declarations on
it. `src/core/pack/ops-pack.test.ts` holds it to
the loader. Where the schema has no construct the pack keeps a `# GAP:`
comment instead of a hack; `docs/OPS-PACK-FIT.md` lists every gap and
what the kernel needs. The ops model is not part of the kernel — the
remaining execution-record and outer API files stay pack-flavoured code in
`OPS_PENDING` until their own K9 slices.

The ops `machine` type is the pack's one `scope: superglobal` type
(TE-0670 / GLOBAL-WORKSPACE §3–§4): machine facts — `host`, `ssh`,
`hardware`, machine edges — are shared across every project workspace
through the superglobal workspace's `machines/` documents, while each
project's `machine_merge: true` `workspace.yaml` flag turns its
`machines/<id>.machine.md` files into overlays that contribute only the
project-owned fields (`apps`, `folders`, `rules`, deploy edges). The merge
runs inside `loadMachines(root, {home})` and inside the `Index`'s
`scope: superglobal` document path, so every caller sees one node set;
`te validate` reports `ops_machine_overlay` findings for an overlay with
no base or an overlay that sets a superglobal field. Trans routing (§4e)
sends job lines to the project file and ad hoc lines to the superglobal
file, and `loadTrans` returns both merged by time with a `scope` mark.

## A third pack: brainstorm (TE-0400 / K10)

`src/packs/brainstorm/pack.yaml` is the proof that the kernel is generic:
a work pack with its own types (`forum`, `spark`, `seed`, `harvest`), its
own status words on the six kernel phases (`sparked` → `floated` →
`weighing` → `on_the_table` → `kept`/`killed`), a cross-pack edge
(`became` → `teamengage:task`), its own record stream (`voice`), a
`drives` date flag (`cold` on `updated`) and a pack-level observed value
(`heat`). A workspace adopts it with one data line — `packs: [brainstorm]`
in `workspace.yaml` — and `test/e2e/brainstorm.ts` walks a spark through
the whole agent/CLI/`/api/pack` surface on a second daemon bound to the
pack by `TE_PACK_PATH`; `run.ts` runs it as the `21-brainstorm-pack`
step. Where the schema or the kernel still needed code for a pack to
live, the pack keeps a `# GAP:` line instead — each names its proposed
task:

- `gap-node-fields` (TE-0419, landed) — a node pack declares its own
  frontmatter fields under `node_fields:` (the forum `prompt`, the
  spark `options` list): they flow to `ItemMeta` beside the kernel
  `fields:` map, and `validatePack` refuses a name colliding with a
  kernel field.
- `gap-module-pack` (TE-0420) — the daemon binds its module pack through
  `TE_PACK_PATH` or the tool dir, not through the workspace's `packs:`
  list; a brainstorm-only workspace still boots the kernel on the
  teamengage pack unless the env var points here.
- `gap-action-names` (TE-0421) — transition `action` ids are the agent
  HTTP surface's contract: statuses and types rename, but the verbs
  (claim, submit, review, accept) stay kernel-named.
- `gap-node-sections` (TE-0422, landed) — a type's declared `sections:`
  list is the node document's own template layer: propose/import render
  each `## <name>` head into the node file, filled from the draft's
  `sections` map (the spark's `## Options`, `## Weighing`). A type with
  no list keeps the kernel's own section set, and `validatePack` refuses
  a name a kernel section or a record stream's section already owns.

## The Actor contract (TE-0385 / K4)

One kernel description of who acts on the task bank, in
`src/core/model/actor.ts`:

- **`Actor`** — `{kind, session, machine, tier?, model?, role?,
  capabilities?, exclude_domains?}`. `kind` is a pack `actors:` member
  (`ACTOR_KINDS` is the kernel vocabulary); `role` and `capabilities`
  name members of the pack's `capabilities:` list; `exclude_domains` is
  the actor's domain access (machine.yaml `run.exclude_domains` rides it).
  A `Session` IS one Actor record — `actorOfSession()` projects the
  registered session; the stored session file is untouched.
- **Liveness** — `actorLiveness(obs, maxAgeMs, clock)` is the one derived
  answer every holder rule reads: `live` while the holder-liveness
  observation (TE-0311) says live and is fresh under the declared
  max_age, `away` when the last sighting was live but has gone stale,
  `dead` on a dead verdict or no observation at all. Freshness comes off
  the Clock (TE-0310) — never stored, never a second timer.
- **Takeover** — `mayTakeClaim(taker, claim, holderState, {flagged})` in
  `src/core/claims/takeover.ts` is the one rule for who may take a claim
  from an actor in each liveness state: only an agent, only on the same
  machine; a not-live agent holder's claim is takeable; a live holder's
  only when the submission is flagged (the AI `issues` verdict); a
  human-held claim is never taken. Claim resume and adopt (`hello`), the
  flagged-submission check in `claim` (`assertClaimable`), and the state
  machine's `takeover_flagged` / `takeover_dead_holder` conditions all
  call it — one answer for the same holder everywhere.

## Dispatch admission (TE-0386 / K4)

One pure function answers "may this actor take this item" — `admit(item,
actor, mode, ctx)` in `src/core/dispatch/selector.ts`. It reads the item
and the `Actor` record only: domain access, tier and model ride the
actor; the `AdmissionContext` carries the caller's live view (dispatcher
state, liveness, minted sessions, workspace bounds, the Clock) — never
machine.yaml fields or a command string, which are read exactly once, at
`actorOfCommand()`, when the run commands become actors.

- The **dispatcher** resolves every configured run command into an
  `Actor` once per pass, then folds the pool with `admitAny` — a
  candidate is admitted when one actor qualifies, and the qualifying
  actor rides the `Pick` so the spawner runs its command. Refusal
  reasons keep the texts the board has always shown.
- The **claim gate** (`ops.claim`) asks the same `admit()` with
  `actorOfSession(session)` — the machine's `run.exclude_domains` rides
  the session actor as domain access — so the same item and actor get
  the same answer from claim and from dispatch. The gate maps the claim
  to the pick mode it stands for (ready → work, flagged submission →
  fix, stranded in-progress → takeover) and runs the view with
  `dispatchGates: false` — the dispatcher's own breakers stay the
  dispatcher's (attempts, `dispatch_blocked`, fix rounds, takeover
  grace): they answer "the auto-dispatcher must not pick", never "no
  agent may claim", so a human-led session still takes an item the
  dispatcher gave up on. A refusal surfaces as a `ClaimRefusedError`
  carrying the reason the board shows.

## The Record contract (TE-0387 / K4)

One kernel shape for every append-only fact a node stores — a log line,
a review verdict, an evidence line, a handoff, a lesson, a decision —
in `src/core/model/record.ts`:

- **`Record`** — `{id, stream, node?, at, actor{session, machine},
  basis{kind, ref}, body, fields}`. `basis` names what the record comes
  from (`item | commit | discussion | record`, or `unknown` for a
  pre-contract write). `fields` carries the stream's declared extras —
  a review's `verdict`, an evidence line's `check`/`passed`/`commits`,
  a lesson's `domain`.
- **One append path** — `src/core/files/records.ts`. `appendRecord`
  writes a section-stream record (`## Log`, `## Review`, `## Evidence`,
  `## Handoff`), `appendRecordFile` a line-file record (lessons), and a
  file record (a decision) stores its provenance on the frontmatter
  keys via `provenanceFields` + `recordOfDecision`. The stored layout
  never changes: provenance rides a `<!-- te:rec <at> <session>
  <machine> <kind>:<ref> -->` trailer on the record's first line, so
  every existing `^- ` parser keeps working.
- **One typed read** — `readRecords`, `sectionRecords`,
  `recordOfDecision`, `recordView`. A pre-contract line loads with
  `basis: unknown`, never a refusal; `recordView` renders the readable
  form for brief (the trailer never shows; extra provenance renders
  ` (by <session>@<machine>, of <ref>)`). A stored `supersedes`
  record (TE-0388 / K4) marks the record it names — `fields.superseded`,
  `fields.live`, `fields.corrections` — and folds out of the live view
  (`liveRecords`, `recordView`, `liveDecisionTitle`), which shows the
  corrected value with a ` (N corrections)` mark.

The rules live in `docs/STORAGE-CONTRACT.md` as SC-18..22.

## Folder sets (TE-0526 / F1)

Folders are virtual organization only. A move never changes an item id,
prefix, status, claim, dispatch decision, selector result, guideline,
roll-up or gate. Behavior code never reads folder state; the kernel
guard scans for that boundary.

A pack declares `folder_sets`. Each set has an `id`, an `accepts` list of
type ids (`pack:type` is allowed), optional descriptive `fields`, and
optional `show` surfaces (`ui`, `docs`; empty means queries only). Folder
fields are display data only: `text`, `tag`, `color`, `icon` and `order`.
The loader refuses date, observed, relation and required-for-state
fields. One type may appear in one folder set only, across the whole
pack registry.

A folder node is one YAML file under `folders/<pack>/<set>/<id>.yaml` with
`id`, `name`, `pack`, `set`, optional `parent` and descriptive `fields`.
The id form is `f-` plus ten lowercase letters/digits (for
example `f-9f3ac27d10`). It never matches an item id, never consumes an
item number, and stays outside the TE-0516 item-prefix namespace. The id
survives rename and move. A folder has at most one parent, and the parent
must belong to the same set.

Filing is append-only: the item carries records in its `## Moves` section
on the kernel `move` stream. The visible line is
`- <at> <session> move set=<pack>:<set> folder=<folder-or-root> — <reason>`.
`set=none` means unfiled. Union merge may interleave two machines' lines,
so readers choose the newest timestamp; file order never decides. The
latest move is the item's filing.

The store owns tree rules. Sibling names are unique case-insensitively
while case is preserved. Cycles and cross-set moves are refused. Deleting
a folder moves its subfolders and filed items to the deleted folder's
parent; it never deletes an item. Creation of an accepted item writes a
root filing. A type change writes a root filing for the new type's set.
Validation reports a filing in a set that no longer accepts the item's
type, a move naming a missing folder, and broken folder trees; malformed
folder files are invalid-file findings. None of these fails load.

`te folders --md <set>` prints the docs view of one set whose `show` list
holds `docs` (TE-0530 / F5). The set id is the document heading, each
folder's current slash path is a heading, and each item prints as its id
and title. The command reads through the daemon API only; it writes nothing
to the plans repo. A set without `docs` in `show` is refused.

Item and discussion text can reference a folder as `folder:<folder-id>`.
The reference is the stable id, never the path, so a rename or move does not
break it. Renderers resolve it at display time: the web markdown view shows
the current slash path as a folder link, and the `--md` output writes the
same resolution as a markdown link whose target keeps the stable
`folder:<id>` address. Validation scans item text and overlay source text
outside code spans and fences; a reference to a missing folder is a
`missing_folder` warning. Code is literal text and never a reference.

## The storage contract (TE-0282 / C3)

`docs/STORAGE-CONTRACT.md` is the kernel-owned spec for how each machine
stores and merges plan state (the C2 decision D-0146: kernel owns the
mechanics, a pack declares content). It gives each rule an id
(`SC-NN`) — single-writer machine paths, merge-by-`at`, file-per-key and
CAS, the earlier-claim-wins conflict rule, the synced/local split, the
stale-copy rule, and the pack `records:` declaration — and
`test/storage-contract/` holds one conformance test per id (a rule the
store breaks today is an `it.todo` with a gap-list row in the spec).

## The relation layer — instance fields, cardinality and access control (TE-0283 / C4)

The C1 gap list (`docs/OPS-PACK-FIT.md`) names what the SE-0073 relation
model needs next. This section is the design; each build task it maps to
is a draft under TE-0279 for the human to approve.

Two decisions bound the design (the phase-C human decision on TE-0283):
no Job layer and no node-processes-node layer in the kernel — work is any
claimable type, an execution is a claim (a lease) plus the actor session
and run records, containers group work, sources feed plans. The ops job
stays an ops-pack type; a run-of-a-template concept enters the kernel
only when a third pack needs the same shape (TE-0163).

### Instance fields — data on an edge, not on a node

A relation today stores bare refs in a declared field (`kind: ref` or
`items: ref`). `instance_fields` puts typed data on the edge itself:

```yaml
- id: instance_of
  field: playbook
  to: [playbook]
  instance_fields:
    sha256: {kind: string, pin: sha256}
```

Storage: a ref-carrying field stores edge objects `{to: <ref>, …}`
instead of bare refs — `{to: PB-0007, sha256: "a1b2…"}`. `to` is the
fixed ref key (kernel vocabulary); `metaRefs()` resolves the `to` of each
object, so every existing consumer — `blocks`, `rolls_up`, `pauses`,
`acyclic`, `child` — reads edge objects unchanged.

Kernel rules:

- `pin: <field>` copies the named field off the target node at edge write
  time and never rewrites it — a fixed version on the edge. Drift is the
  pin vs the target's current value, and gates read it (the ops pack's
  `OPS_PLAYBOOK_CHANGED` is exactly that comparison).
- An instance field without `pin` is written by the actor with the edge
  (a lease's `session`, a machine edge's `note`).
- A scalar field holds one edge object; a list field holds one per ref,
  in stored order.

### New relation properties

**`ordered`** — the field's list order is relation data:

```yaml
- id: has_steps
  field: steps
  to: [step]
  child: container
  ordered: true
```

The kernel preserves the stored order verbatim — never sorts, never
dedupes; `metaRefs` returns it in order. The walk direction is the
consumer's: forward is the execution order (the job cursor), reverse is
the rollback order. Without `ordered`, list order carries no meaning
(today's behavior).

**`instance_of`** — the edge binds the source to a fixed version of the
target:

```yaml
- id: instance_of
  field: playbook
  to: [playbook]
  instance_of: true
  instance_fields:
    sha256: {kind: string, pin: sha256}
```

`instance_of: true` requires exactly one `pin` instance field. The
kernel captures the pin at edge write; later target writes never touch
it. The kernel gets only the pin mechanic — no run-of-template concept.

**`lease`** — a stored, state-bound, expiring hold on the target:

```yaml
- id: locks
  field: target
  to: [target]
  lease:
    exclusive: true                        # one live lease per target
    held_by: [running, waiting, failed]    # source statuses that keep it
    expires: {field: lease_ttl}            # optional: ts + holder field ends it
    holder_field: holder                   # record field carrying the holder id
    paths: "ops/locks/{target}/{holder}.yaml"  # the lease record's path template
```

A lease is its own file-per-key record at `paths` (`{target}` expands to
the ref id, `{holder}` to the holder id), carrying `{target, holder,
machine, session, ts, unsynced?}` — the record layout belongs to the
storage contract, not the pack. The literal path prefix before the first
placeholder is the lease root.
Kernel rules:

- A lease is **live** while its record exists, the holder node sits on a
  `held_by` status, and `expires` has not passed.
- `exclusive: true` refuses a second lease write on a target that has a
  live lease (`OPS_TARGET_BUSY`).
- The holder leaving `held_by` releases the lease (record deleted);
  `expires` frees a stale one — the Clock evaluates it.
- `unsynced` marks a lease taken while the plans remote was unreachable —
  the same fetch-before pattern claims use.
- `lease` ≠ `allocates`: `allocates` derives capacity consumption from
  live claims and stores no record; a lease is a stored record bound to
  the source node's own status, exclusive or expiring, at its own path.

**Typed refs (`match`)** — several relations may share one object-list
field, picked by a discriminator instance field:

```yaml
- id: deploys_to
  field: edges
  to: [machine]
  match: {kind: deploy}
  instance_fields:
    kind: {kind: enum, values: [deploy, sync, shadow_of, talks_to]}
    repo: {kind: string}
    note: {kind: string}
```

`match: {<instance-field>: <value>}` selects which edge objects in the
field belong to the relation. The unfiltered `metaRefs(field)` still
returns every object's ref; the relation-scoped read returns only the
matching ones — a machine's `edges` list holds deploy, sync, shadow_of
and talks_to edges as four declared relations over one stored field.

**`writes` (TE-0397 / K-f)** — the kernel writes the relation's edge set
at a phase entry, from an `inherits` scope:

```yaml
- id: governed_by
  field: governed_by
  to: [apps:guideline]
  effect: none
  instance_of: true
  instance_fields:
    version: {kind: int, pin: version}
  writes: {at: in_progress, from_inherits: apps:applies_to}
```

`writes.at` names a declared phase of the relation's own pack,
`writes.from_inherits` an `inherits` relation — bare `<id>` in this
pack, `pack:<id>` across packs (registry-validated like `exempts`). A
transition that lands the node on the `at` phase by emitting
`write_claim` (the claim's phase entry) writes one edge object per node
the `from_inherits` projection puts in scope; each `pin` instance field
copies its named pack field off the target at write. Kernel rules:

- The edge set is derived, never hand-written: a re-claim rewrites the
  whole list from the live projection, and a projection that shrank to
  nothing clears the field.
- A transition that merely revisits the phase (a send-back, an answer)
  emits no `write_claim` and keeps the pin — the version in force at
  claim is what a review checks.
- A `pin` instance field shown by the K-c projection marks the value
  "changed" when it differs from the target's current field.

### Cardinality

```yaml
- id: locks
  field: target
  to: [target]
  cardinality: {min: 1, max: 1}    # source end — the field's ref count
  to_cardinality: {max: 1}         # target end — edges landing on one node
```

- Source end `min`/`max` bounds the ref count the field carries. `max` is
  checked at write time — a write past max is refused. `min` is checked
  at the phase entry to `ready` — a node cannot leave draft without its
  required edges — and on every field write after that.
- Target end `to_cardinality.max` bounds how many nodes may hold an edge
  to one target at once, checked at write time on the writer. `max: 1` is
  the static exclusivity rule — distinct from `lease.exclusive`, which
  counts live leases, and from `allocates`, which counts claim slots.
- A violation that arrives through sync (a merge producing two edges on
  an exclusive target) is a plan-graph validation finding, never a
  silent rewrite.

### Access control

```yaml
- id: locks
  field: target
  to: [target]
  access: {write: agent_or_human, remove: daemon}
```

`access` puts an actor gate on the edge, drawn from the same `GATES`
vocabulary transitions use: a field write that adds a ref through the
relation must pass `access.write`; a write that drops one must pass
`access.remove` (default: the write gate). Gates evaluate against the
same actor context as transition gates — `holder*` gates read the node's
claim. Kernel-driven edge removal — a lease release on a terminal
status, a claim end freeing an allocation — needs no actor.

### Cross-pack relations (landed — TE-0298)

A node in one pack may name a `to` type in another pack — `pack:type`
(the phase-C decision's case: a strategy objective or a company branch, a
container, is served by teamengage work):

```yaml
# in a strategy pack, not the ops pack
- id: served_by
  field: served_by
  to: [teamengage:epic, teamengage:task]
  rolls_up: true
  access: {write: agent_or_human}
```

- A bare `to` type resolves in the pack's own type list (today's rule).
  A `pack:type` resolves against another pack loaded in the same
  workspace — the loader gains a pack-registry step: single-pack
  validation stays local, cross-pack `to` checks run at registry
  validation.
- The stored ref is a plain node id (or `ws:ID` cross-workspace, the
  existing `ITEM_REF_RE`). Resolution is id-keyed in the shared node
  index; a `pack:type` target checks the resolved node's pack name and
  type.
- `rolls_up` works across packs the same as within one: the container's
  derived state aggregates the serving nodes' phases — the objective
  shows progress from the work under it, and the reading pack needs no
  code from the serving pack.
- `cardinality`, `to_cardinality` and `access` apply unchanged.

### Gap map

Every C1 gap id and the design item that closes it — or why it stays out
of this epic:

| Gap | Design item |
|---|---|
| `gap-ordered` | `ordered` |
| `gap-instance-of` | `instance_of` + the `pin` instance field |
| `gap-lease` | `lease` (`exclusive`, `held_by`, `expires`, `paths`) |
| `gap-typed-refs` | edge objects + the `match` discriminator |
| `gap-observed` | out of scope — observed state is a node state kind, not a relation property; it belongs to the observed-state design line (the C2 spike's `local` mark covers its storage half) |
| `gap-clock` | `lease.expires` lands the syntax here, but the Clock primitive — time as a gate input — is its own design item, together with observed state |
| `gap-conditions` | out of scope — pack-declared conditions on node fields are transition gate inputs, not relation properties |
| `gap-per-type-fields` | partially covered — `instance_fields` types the edge data; per-type node field sets are a field-model change, not a relation one |

## The App layer (TE-0323)

The plan goal (TE-0322): an agent loses the location of a module because
an app is only a string — `targets.app`, the machine `apps` list, a
`**Touches:**` prefix. This section is the design that makes modules,
servers, tools and libraries kernel nodes — the App type, its edges,
the kernel gaps each edge needs, and the guideline type that binds
standing rules to an App. The rule the epic set itself: **the App type
is pack data only** — every mechanic it needs is a generic kernel
feature with its own build task; no code under `src/` names an App
literal (kernel-guard.test.ts proves it).

Landed (TE-0329): `src/packs/apps/pack.yaml` declares the `app` and
`guideline` types below; the ops pack carries `installed_on`,
`target_app` and the `hooks` relations (`prebuild`/`postbuild`), and the
teamengage pack carries the `touches` relation with its `context`
projection. App edges stay dormant wherever their target pack is not
loaded: a `packs:` list that omits `apps`/`ops` still type-checks the
refs against the resolvable pack files (`loadWorkspacePacks`), and the
no-`packs:` default keeps loading the single teamengage pack with no
registry pass at all. `waives` landed with the guideline-inheritance
work (K-f, TE-0396); `governed_by` landed with the claim-pin work (K-f,
TE-0397).

### Where the App type lives

A new pack — `src/packs/apps/pack.yaml` — not the ops pack:

- An App is not an ops rule. The ops pack describes playbooks, jobs,
  steps and machines; a module or a library is a permanent document a
  second domain (a PMO portfolio, a lawyer's filing) also carries —
  folding it into ops couples every later pack to ops vocabulary.
- A dedicated pack is the honest proof of K-d: the runtime registry is
  untested until a real second pack rides on it; riding the ops pack
  would prove only the single-pack path again.
- The seams already exist: cross-pack `to: [apps:app]` (TE-0298) lets
  the ops and teamengage packs declare their side of each App edge —
  `installed_on` and `hooks` live on ops nodes (machine, playbook,
  target), `touches`/`governed_by`/`waives` on teamengage work — so the
  apps pack declares only the App side, where the type and its kind
  vocabulary belong.

### The App type and its kind list

```yaml
# src/packs/apps/pack.yaml — the design in one file
name: apps
version: "0.1.0"
phases: [draft, ready, closed]
statuses:
  - {id: proposed,   phase: draft}
  - {id: active,     phase: ready}     # a standing state, never done
  - {id: superseded, phase: closed, terminal: true, closed_as: archived}
turn: {human: [proposed], agent: [active, superseded]}
actors: [agent, human, daemon]
types:
  - id: app
    claimable: false                  # a document node — never worked
    files: 'apps/*.app.md'            # K-e: one document per App
    keys: [id, repo, aliases]         # K-b: the strings that name it
    statuses: [active]
    initial: active
    fields: [id, title, status, kind, repo, build, run, cwd, args,
             aliases, domains, uses, version]
    required: [id, title, kind]
  - id: guideline
    claimable: false
    files: 'guidelines/*.guideline.md'
    statuses: [proposed, active, superseded]
    initial: proposed
    fields: [id, title, status, version, applies_to, derived_from,
             decision, check, review_question]
    required: [id, title, status]
```

- `kind` is an `enum` field whose `values` the pack declares:
  `module, server, tool, script, common_lib`. The list is **open**: it
  lives in pack data, so a workspace adds a kind by extending its pack
  file — K-d resolves a pack under the task folder before the tool's
  `src/packs/` — never by a code change. A stored kind outside the
  declared list is a `te validate` finding, not a refusal.
- `repo`, `build` say where the code is and how to build it;
  `run`/`cwd`/`args` matter for `tool` and `script` kinds.
- `keys` (K-b) — `id`, `repo` and `aliases` identify the node: the
  strings existing data already carries (`targets.app`,
  `apps[].name`, Touches prefixes) resolve against them.

### The edges

| Edge | Declared in | Field | Relation properties |
|---|---|---|---|
| `app_domain` | apps | `domains` | a name list, not a node edge — domains live in `domains.yaml`, not the node index; `te validate` flags an unknown name |
| `uses` | apps | `uses` | App → App; `effect: none` |
| `installed_on` | ops | `apps` | machine → App; the existing object list `{name, port, env, path, paths}` — `resolve: {member: name}` (K-b) resolves each `name`, instance fields type `path`/`port`/`env`, `version` is an observed instance field (K-a) |
| `touches` | teamengage | `touches` | task → App; `resolve: {extract: {before: ':'}}` (K-b) — `droneengage_mavlink: src/**` resolves on the prefix; `effect: none`; `context: {show: [repo, build, installed_on], on: [brief, claim]}` (K-c) |
| `target_app` | ops | `app` | target → App; `resolve: keys` (K-b) — `targets.app` strings resolve unchanged |
| `hooks` | ops | `hooks` | playbook → tool App; edge objects `{to, phase}` on one object list, two `ordered` + `match` relations (`phase: prebuild` / `phase: postbuild`); the job expands each to a step at start (TE-0332) |
| `applies_to` | apps | `applies_to` | guideline → App; `instance_fields.paths` narrows scope to a path glob (the K-b path scope); `inherits: [check, review_question]` projects the fields onto in-scope nodes (K-f) |
| `derived_from` | apps | `derived_from` | guideline → `teamengage:discussion`; `effect: none`; the `decision` field names a D-record |
| `governed_by` | teamengage | `governed_by` | task → guideline, kernel-written at claim; `instance_of` + `pin: version` fixes the version a review checks against |
| `waives` | teamengage | `waivers` | plan → guideline; `exempts: apps:applies_to` (K-f); `instance_fields` `{reason, approved_by}`; `access: {write: human}` |

Notes on the edges:

- `installed_on` points machine → App: the edge lives on the machine
  node, matching today's `apps:` list, and its per-machine data (`path`,
  `version`) stays edge data — it differs per machine.
- An object-list field whose entries are all edges of one relation
  needs no `match` discriminator — `resolve.member` names the string
  member when the stored key is not `to` (`name` today).
- `hooks` phase values (`prebuild | postbuild`) are pack data.

### The kernel gaps and their build tasks

| Gap | The construct | Build task |
|---|---|---|
| K-a | observed instance fields — an instance field with `observed: {max_age or max_age_field, local?, history?}` stores `{value, observed_at, source}` beside the edge in the observed store (single-writer machine paths, SC-13 for `local`; `history` keeps a bounded series in the same record, SC-17); freshness derives off the Clock, never stored; `max_age_field` reads the duration string from the node at read time (TE-0477); `pin` and `observed` never combine on one field | TE-0326, TE-0399, TE-0477 |
| K-b | key-resolved refs — a type declares `keys`, a relation `resolve:` turns a stored string into a node ref at index time (`member` picks the object member, `extract` transforms it first); no match or two matches is a `te validate` finding, never a silent pick, never a stored rewrite; the `paths` path scope on `applies_to` rides the same resolver | TE-0327 |
| K-c | relation context projection — `context: {show: […], on: [brief, claim]}` prints one line per linked node; a `show` entry naming a field prints it (with freshness when observed), one naming a relation id renders the target's edges on it with their instance fields | TE-0328 |
| K-d | runtime pack registry — `workspace.yaml packs:` names the packs; each resolves to `<task-folder>/packs/<name>/pack.yaml` first, then the tool's `src/packs/`; the daemon runs `validateRegistry` once at start; no `packs:` line keeps the single-teamengage default | TE-0324 |
| K-e | per-type document files — `files:` on a type names the glob the index loads as nodes (the strategy `context_files` `{path, kind}` shape reused at type granularity); a file that fails the type's field set is a `te validate` finding, never a load refusal. TE-0474 extends the construct: `document:` selects markdown or whole-file YAML, `workspace_collection:` reads workspace.yaml entries, and `validate:` declares pack-owned semantic rules over those nodes | TE-0325, TE-0474 |
| K-f | inherited checks + the claim pin — a relation declares `inherits` to project named fields of its source node onto every node in scope (a node is in scope when a `resolve` relation resolves one of its stored strings to the edge's target and the string's path part overlaps the edge's `paths`); a guideline's `check`/`review_question` lands on every task in its `applies_to` scope: `te verify` runs the check with the item's `## Checks`, the review answers the question (a missing answer refuses naming it); an `exempts` relation's edge (the `waives` edge) exempts the holder's plan and its parts; a relation's `writes` writes the `governed_by` edge set — pinned `version` included — at the claim's phase entry | TE-0396, TE-0397 |

### Guidelines — standing rules for an App

A D-record belongs to one item and only its dependents inherit it; a
lesson is a one-line gotcha per domain and brief shows only the newest
few. Neither carries "every change to `src/core/pack/**` must update
the fit packs". The guideline type fills that space — in the apps pack,
because a rule binds to the App it guards, not to a plan:

- Lifecycle: `proposed → active → superseded`, `claimable: false`; the
  human approves (`activate`/`supersede` are `by: human`).
- `applies_to` — edge objects `{to: <app>, paths: '<glob>'}`; `paths`
  absent means the whole App. A task is in scope when a `**Touches:**`
  entry resolves (K-b) to the App and its glob intersects `paths`.
- `derived_from` — the DISC or D-record the rule came from; `promote`
  gains `to: guideline` beside `lesson`/`decision` — a pending
  candidate the human activates, the same inbox flow as today.
- Version pin at claim (landed TE-0397): the claim writes `governed_by`
  edge objects `{to: <guideline>, version: <pinned>}` (`instance_of` +
  `pin: version` on a relation declaring `writes`), so a review checks
  the task against the version in force at claim — a guideline edited
  mid-work shows as pin ≠ current.
- Display (landed TE-0397): `context` (K-c) on `governed_by` and on the
  `touches` resolution shows each active guideline's title and pinned
  version in brief and claim, a drifted pin marked "changed".
- K-f inherited checks (landed TE-0396): `check` (the `## Checks` shape
  `{name, run, repo?, expect_exit, timeout?}`) and `review_question` on
  the guideline land on every in-scope task — `applies_to` declares
  `inherits: [check, review_question]`, `te verify` runs the check with
  the item's own checks, the verify result and the submit gate name it
  `<guideline id>: <check name>`, and the reviewer answers the question
  (a missing answer is refused with the question text — TE-0397).
- Plan × App is **derived, never stored**: the guidelines over a plan
  are the union of its tasks' resolved Apps. The only stored
  plan-to-guideline edge is `waives` — `{reason, approved_by}` behind a
  human write gate. The relation declares `exempts: apps:applies_to`;
  an exempted task shows the check "waived" with the edge's reason.
- A container's Apps are derived the same way (TE-0763): `resolved_apps`
  on an item is the union of the Apps its own App-link entries resolve
  to and every descendant's — children recursively, plus the plans a
  delivery edge names (`feature_plans`), so a feature inherits its
  plans' Apps. An App link is a relation declaring `resolve` (K-b) and
  `context` (K-c) whose `to` names a type of the apps pack — `touches`
  here, `grounded_in` in the brainstorm pack; a `to` of persons or
  references never feeds the set. The index computes it at read time;
  nothing is stored and no item file changes. An epic usually stores
  `Touches: TBD`, so its brief and claim print each derived App's K-c
  context lines (deduped, resolved Apps only), and the plan's page
  shows the Apps.
- Approval enforces the link (TE-0764): the teamengage pack's
  `approve_plan` rows for epic, task, bug, wish, spike, review and
  feature carry `when: [app_linked]` — a kernel condition the ops
  layer answers off the index (`TransitionCtx.appLink`, computed inside
  the store's write queue). It holds when the workspace loads no apps
  pack (dormant — approval behaves as before), when the item carries
  the cross-cutting mark, when every Touches entry that is not TBD
  resolves to exactly one App and at least one does, or when the item
  is a container whose derived `resolved_apps` is not empty. A refusal
  names the item, the reason (no Touches, TBD only, an unknown or
  ambiguous prefix, no App in the children) and the nearest App — the
  App nodes ranked by id, repo, aliases and domains against the item's
  title, summary and domains — and the next step (`--app <id>` or the
  cross-cutting mark). A resource is exempt, an epic's cascade approve
  skips a failing child into `skipped_children`, and an item already
  ready is never re-checked — the condition sits on the draft → ready
  row alone.

### The fit-pack proof (TE-0280 method)

Four packs test the design on paper — the real strategy pack (read
only, never rebuilt) and PMO, lawyer and personal packs written as
fixtures under `test/fixtures/fit-packs/`; only `fit-packs.test.ts`
loads them. Where the schema has no construct a fixture carries a
`# GAP: <id>` line, never a hack, and `docs/APP-PACK-FIT.md` lists
every gap row.

New gaps the fit packs found — each with its decision:

| Gap | What it is | Decision |
|---|---|---|
| G1 | dates that drive state — deadlines, expiry, recurrence (a limitation period, a policy renewal, a passport expiry); `max_age` measures stale data, not a due date | landed TE-0398 — `drives: {flags: {<flag>: <signed offset>}, member?, recur?}` on a `kind: date` field (or an `array items: object` field's `member` date) derives the flags off the Clock at read time; a flag name is a legal `when` clause on a transition. TE-0457 adds the object value `{offset, attention: true}` — an armed attention flag surfaces in the human inbox without a status change |
| G2 | read access — privileged or private nodes (client privilege, a passport scan); today `access` gates only edge writes; SC-13 `local` is the transport half of an answer | new epic — read-side access: per-node/per-field visibility marks carried through sync, the index and the surfaces |
| G3 | observed series — latest value + freshness + history together (a KPI trend); K-a lands the latest value with freshness | landed TE-0399 — `history: {keep: N}` or `{keep_for: <duration>}` on an observed declaration keeps a bounded series in the same record (SC-17) and the K-c projection renders it. TE-0477 adds `max_age_field`: an observed declaration may read its max age from a duration field of the node instead of one pack-wide `max_age`; the two forms are mutually exclusive |
| G4 | one kernel for teamengage and strategy-engage — the two pack schemas differ (per-type lifecycles, flag-bag statuses, pack modules, `context_files`, record layouts) | new epic — kernel convergence: the differences in `docs/APP-PACK-FIT.md`, one design item each |

### Migration — nothing stored changes

- `targets.app` strings, the `apps:` lists in `machines/*.machine.md`
  and every `**Touches:**` prefix resolve through K-b keys — the stored
  values never change, and no file under `.teamengage/` is edited.
- App documents are generated into `apps/*.app.md` in the task folder
  (TE-0330) — ordinary plan files, never `.teamengage/` state.
- Edge observations (a machine's `version` on `installed_on`) live in
  the observed store — machine-side single-writer paths under the
  storage contract — not in the machine document.

### Build, install and result — the App on a machine (TE-0438)

The App node is an identity with a location; it does not say which
binary a machine runs, with which configuration, or whether it works
there (the DISC-08 decision: an App carries four records — identity,
build, install on a machine, result on a machine). The identity is the
`.app.md` document; this section designs the other three. The epic's
rule still holds — every record is pack data: `installed_on` gains
instance fields, the apps pack declares two record streams, and the
kernel gaps get their own tasks.

#### The build record

A build is an append-only fact on the App node — a record stream the
apps pack declares:

```yaml
records:
  - {id: build, correctable: false,
     storage: {kind: file, path: "builds/{node}.jsonl"},
     fields: [artifact_hash, commit, machine, toolchain, flags],
     note: "one line per build of this App — the artifact hash is the key"}
```

| Field | Holds |
|---|---|
| `artifact_hash` | sha256 of the produced binary — the build's identity; install sightings and results name it |
| `commit` | the source commit of the App's `repo` the binary came from |
| `machine` | the machine node id that built it |
| `toolchain` | the compiler/toolchain identity — `gcc 12.2 / cmake 3.25`, `node 22 / npm 10` |
| `flags` | the build variant — `CMAKE_BUILD_TYPE=Release`, feature defines; absent means the default build |

- Synced, `correctable: false`: a build is a shared fact (the laptop
  compares what rpi5 built), and a mis-entry is answered by a corrected
  line — the fold keys on `artifact_hash` and takes the newest `at`.
- Writers: the postbuild `hooks` step of a build playbook (TE-0332),
  the facts probe on the build machine, or a manual record call — all
  write the same declared stream, so provenance (SC-21) rides the
  trailer.

#### The install record — `installed_on` instance fields

The edge already carries the stored deploy facts (`name`, `path`,
`paths`, `port`, `env`) and the observed `version`. Five fields join
it — one stored, four observed:

| Field | Shape | Holds |
|---|---|---|
| `role` | `enum [build, test, run]`, stored | the deploy intent the human/playbook declared — a machine lists the same App twice when it serves two roles |
| `artifact_hash` | `string`, observed `{max_age: 30d, history: {keep: 5}}` | sha256 of the installed binary — links the install to a build record |
| `libs` | `object`, observed `{max_age: 30d}` | the linked library versions as a `{name: version}` map |
| `config` | `object`, observed `{max_age: 30d, history: {keep: 5}}` | the sanitized config snapshot — the next section |
| `state` | `enum [ok, not_reachable]`, observed `{max_age: 7d}` | the probe's last reach of this install — a `not_reachable` sighting keeps the older facts readable |
| `version` | `string`, observed (already declared) | the version the binary reports |

System facts are machine-level, not edge-level: the ops pack declares
`observed: {facts: {max_age: 90d}}` — one `{os, kernel, arch, model,
cpu, cores, mem}` map per machine, written by the same probe. The
stored `sys` field stays the human's curated summary until consumers
move to the observed value (open decision 3 below).

#### The config snapshot

The snapshot is the `config` observed value on the edge — the machine
that read the file writes it, so it lands at
`observed/edges/<writer>/installed_on.config/<edge>.json`, on the
synced side by default: two machines' configs must diff on a third.

The raw file never leaves the machine. Before the write the probe runs
the capture secret scan (`src/core/files/secrets.ts`, TE-0157) over
the config text; the stored value is a map, never the file:

```yaml
config: {state: ok, path: /etc/de_capture/config.json, format: json,
         entries: {video.device: /dev/video0, auth.token: "<redacted:credential>"},
         removed: 1}
```

- Redactable hits — a `key=value` detector whose group isolates the
  value — land as `"<redacted:kind>"`; the key stays so diffs still
  compare shape.
- A hit the scan cannot isolate (a private-key block, a bare token
  line) stops the snapshot: the record stores `{state: refused, hits:
  [private_key]}` and no entries — no secret enters the plans repo,
  even mis-redacted.
- `local: true` on the declaration keeps even the sanitized map
  machine-side (SC-13) — the mark a sealed workspace flips.
- Full probe output (raw text, command tails) stays in the ops `probe`
  record — already `local` under `~/.teamengage/ops-probes/`.

#### The result record

The verdict for an (App, machine, build) triple — a second record
stream the apps pack declares:

```yaml
  - {id: result,
     storage: {kind: file, path: "results/{node}.jsonl"},
     fields: [verdict, machine, artifact_hash, proof],
     note: "works|fails per machine and build; the proof names the evidence"}
```

| Field | Holds |
|---|---|
| `verdict` | `works` or `fails` |
| `machine` | the tested machine node id |
| `artifact_hash` | the build the verdict is about |
| `proof` | the evidence ref — `verify:<ID>`, a job id, or an artifact name |

- The **last good build** for an App on a machine is a fold, never a
  stored field: the newest `works` line for that machine — the matrix
  reads it straight off the stream.
- A result carries provenance on its trailer (SC-21 — the item that
  made the test rides `basis`), takes `supersede` corrections (SC-22),
  and the write refuses a missing `proof` — the writer checks it; a
  declared `required:` on record fields waits for a second stream that
  needs it (gap table below).
- Writers: the `result` call (an agent stores a verdict in one call)
  and `te verify` on a task whose check names a machine.

#### The observed / stored split

| Value | Kind | Side |
|---|---|---|
| `role`, `name`, `path`, `port`, `env` on the edge | stored | synced — the machine document |
| `build`, `result` records | stored | synced — `builds/`, `results/` under `.teamengage/` |
| `version`, `artifact_hash`, `libs`, `config`, `state` on the edge | observed | synced — `observed/edges/<writer>/installed_on.<field>/` |
| `facts` system map | observed | synced — `observed/facts/<machine>.json` |
| raw config text, probe command output | never stored / local | the local `probe` record, `~/.teamengage/ops-probes/` |
| secrets | never stored | the machine that owns the file, only |

Two writers may observe the same edge value (a runner probing over ssh
and the machine's own daemon): each lands under its own writer key and
the read folds to the newest `observed_at` — the SC-02 rule, so any
two machines agree on the answer.

#### The kernel gaps

Each construct the design needs and where it stands — the TE-0323
pattern; `docs/APP-PACK-FIT.md` carries the same rows:

| Need | State | Task |
|---|---|---|
| `role` enum + stored edge fields | landed (C5 instance fields) | — |
| observed instance fields + history | landed (K-a TE-0326, G3 TE-0399) | — |
| file record streams, `{node}` path | landed (K4 TE-0387) | — |
| record provenance + supersedes | landed (SC-21/22, TE-0388) | — |
| node-level `observed:` values | landed (K3 TE-0311) | — |
| `local` records + the secret scan | landed (SC-13 TE-0305, TE-0157) | — |
| `gap-record-pack-scope` — record stream specs resolve on the bound module pack (`files/records.ts` reads `PACK`); `build`/`result` are apps-pack streams on app nodes — append, section-read and supersede must resolve the node's own pack through the registry | open — its own task | TE-0452 |
| `gap-record-required` — a record spec cannot mark a field required; the result call enforces `proof` writer-side | deferred — promote when a second stream needs it | — |
| `gap-observed-multi-writer` — two writer keys on one edge value fold by newest `observed_at` | read rule only — lands with the probe | TE-0442 |

#### Open decisions for the human

1. **Config snapshot form** — the observed map on the edge: the diff
   compares config keys for free and `history` shows drift. The
   alternative — a stored file `configs/{machine}/{node}` — keeps file
   fidelity (comments, order) but doubles the secret surface and gives
   no key-level diff. *Recommendation: the observed map; `local: true`
   is the escape hatch.*
2. **Result stream home** — `results/{node}.jsonl` on the App node:
   the matrix is an App-side read, and append-only union merge
   tolerates many writers. The alternatives — a machine-side stream
   (the App matrix then gathers one file per machine) or a section on
   the `.app.md` document (visible, but merges through the document's
   own git path) — cost more for the same answer. *Recommendation: the
   App-node file stream.*
3. **`sys` field vs observed `facts`** — add the observed `facts` map
   and leave the stored `sys` untouched: consumers prefer the fresh
   observation and fall back to the stored field; folding the two is a
   later cleanup. *Recommendation: observed `facts`, no migration.*
4. **Result proof as a pack rule** — the writer-side check (the
   `result` call refuses a missing `proof`): the pack still declares
   the field; only the refusal lives in the writer. *Recommendation:
   writer-side now — a declared `required:` on record fields when a
   second stream needs it.*

## The brief's knowledge budget (TE-0788)

The brief's knowledge blocks — the rules that apply, decisions, lessons
and the similar done items — share one character budget instead of a
cap per block. `workspace.yaml` sets it with
`brief_knowledge_budget` (chars, default 4000) and the optional
`brief_knowledge_budget_by_tier` map (`light`/`standard`/`heavy`) that
overrides the flat value per session tier. The fill order is fixed:
the rules that apply and the item's own decisions are spent first and
never cut; the ranked candidates — scope-matched lessons, context
decisions, context lessons, the similar top 3 — then fill what is left
by rank (tier, then newest first), each candidate showing its title
line first and its body only while budget lasts. When budget ends the
reply prints one line with the count left and the `more=knowledge`
call, which pages every candidate in fill order; the header's pack
section shows the use as `knowledge <used>/<budget>`. The per-block
line caps stay as upper limits.

## The document model and pack responsibilities (TE-0840 — proposal)

This is the E1-01 design contract. It records what the document surfaces
expose today, the read contract the E1 tasks implement, and the choices
still open. It changes no runtime path: `documentNodeFromText`,
`indexDocFile`, `indexMergedDoc`, `WorkspaceOps.brief`, `searchTextOf`,
`PlansStore` and the item page keep their current behavior until the
dependent tasks land.

### Confirmed today

- `documentNodeFromText` parses a pack document through the type's
  `document.form` (`markdown` or `yaml`), derives `id`, `type`, `status`
  and `sha256` when declared, fills pack defaults, and returns `meta`,
  `source`, `storedFields`, `preamble`, `sections` and `sha256`. It does
  not parse `## Artifacts` or `## Checks`, and it does not rewrite the
  file.
- `parseMarkdown` requires leading frontmatter, rejects conflict markers,
  splits the body on `## ` lines into `preamble` plus ordered
  `{heading, body}` sections, and keeps every stored frontmatter key.
  `serializeMarkdown` returns the original bytes when nothing changed and
  emits canonical frontmatter only when `meta` changed; it preserves the
  file's EOL style. `splitBodySections` in the MCP format layer is
  fence-aware; the index parser is not — a `## ` line inside a fence can
  become a stored section. The E1 read contract must use one fence-aware
  section view.
- `indexDocFile` stores an `IndexedItem` with `sections`, `preamble`,
  `stored_fields` and `invalid`; it sets `artifacts: []` and `checks: []`.
  A re-parse under a new id deletes the stale old-id node (TE-0816), and
  a parse failure keeps the previous node marked `invalid` while
  recording the file in `invalidFiles`.
- `indexMergedDoc` builds the same node shape from `MergedMachineDoc`
  for `scope: superglobal` types under `machine_merge: true`. It bypasses
  `documentNodeFromText`: fields are the base+overlay+`.machine.local`
  merge, `path` is the overlay file when present else the base path, and
  `stored_fields` is the union of keys stored on any side. The index does
  not keep per-field or per-section provenance today.
- `WorkspaceOps.brief` reads `meta.depends_on`, dep `Log`/`Evidence`
  sections by first heading match, `provides:` lines, Touches, resolved
  Apps and relation context. `source()` returns overlay task-file text
  only; a pack document node has no `b.source`, so `briefReply` prints an
  empty `summary:` line and `more=<slug>` pages only `it.sections` by
  first slug match.
- `searchTextOf` searches title plus a filtered section set for non-
  discussions (`summary|notes|thoughts|for the human|walkthrough|
  evidence|review|simple`), strips archive/trailer lines, and adds the
  overlay source file text with an mtime cache. `search()` admits
  discussions at any status and other items only when terminal; document
  nodes are mostly excluded because their `active` status is not
  terminal. `SearchDoc`/`SearchHit` carry no section identity today.
- `PlansStore.isDocNode` routes writes by the type's `files:` glob.
  `writeItemDoc` parses doc nodes through `parseDocFile`, keeps open
  frontmatter, refuses `document.status_line` files except the lifecycle
  transition, and does not bump `version`/`updated` for a doc-node
  annotate/meta patch. `attachArtifact`/`detachArtifact` still parse the
  node file with `parseItemFile` and write `## Artifacts` through the
  item path, so they do not yet support document nodes. `captureTranscript`
  is discussion-only.
- The item page uses the pack layout (`lay.blocks`, `lay.sections`,
  `lay.body.tabs`, `lay.agent_fold`). `technicalText` uses `b.source.text`
  for source items and falls back to `Summary` + `Acceptance` when
  `b.source` is absent — the exact gap E1-02 closes. Default body tabs are
  `simple`, `technical`, `walkthrough`, `evidence`; the artifact strip
  reads `it.artifacts`, which is empty for document nodes today.
- The ops pack is the non-App document example: `machine` is
  `scope: superglobal`, `files: 'machines/*.machine.md'`,
  `document: {id_case: kebab}`, `keys: [id, aliases]`, with record
  streams (file `job_trans`, section `note`, local `probe` and
  `reach_probe`) and observed probe state. `playbook` is a whole-file
  YAML document (`document.form: yaml`, derived `sha256`) with no
  markdown sections.
  The apps pack declares `app` (`files: 'apps/*.app.md'`, `keys:
  [id, repo, aliases]`, `kind` enum, `uses`, `skill`, layout) and
  `guideline` (`files: 'guidelines/*.guideline.md'`). Neither declares
  design profiles or section rules today.

### Ownership

Four owners stay separate:

- **File** — the stored document or item file owns bytes, frontmatter
  fields and body sections. The kernel reads and writes through codecs;
  it never invents a second stored copy of user text.
- **Kernel** — generic mechanics: parsing, indexing, identity derivation,
  lifecycle transitions, record streams, artifact file policy, budgets
  and the common read contract.
- **Pack** — vocabulary and rules: types, `files`/`document`/
  `workspace_collection`, fields, `keys`, statuses, relations, records,
  views, layout, validation rules, profiles and viewer declarations.
- **Skill** — semantic judgment: what a section means, whether statements
  conflict, how to answer a design question. Skills read through the MCP
  surface; they never own stored fields.

| Model item | Owner | Reader | Writer | Test |
|---|---|---|---|---|
| node id (`meta.id`) | file frontmatter `id`, else `document.id`, else filename; `document.id_case` converts | index, brief, page, search, refs | human file edit or document create; never a daemon rewrite | `src/core/pack/doc-files.test.ts`, `src/core/pack/doc-forms.test.ts`, `test/item-id-case.test.ts`, `test/document-reload.test.ts` |
| title / name | file frontmatter (`title`, or `name` for YAML docs) | `metaTitleText` on every surface | file edit; `documentNodeFromText` only reads | `test/doc-title-fallback.test.ts`, `src/core/pack/doc-files.test.ts` |
| status / lifecycle | pack statuses + kernel transition engine; `document.status_line` limits the write to that line | all surfaces | `PlansStore.perform` transition / `setFrontmatterScalar`; never section writers | `src/core/files/markdown.test.ts`, `test/skill-lifecycle.test.ts`, `src/core/pack/pack.test.ts` |
| stored vs derived fields | file stores `stored_fields`; kernel derives `type`, default `status`, `id`, `sha256`, empty relation lists | index, validate, surfaces | file edit for stored fields; index for derived | `src/core/pack/doc-files.test.ts`, `src/core/pack/doc-forms.test.ts`, `src/core/index/index.test.ts` |
| pack fields (`meta.*`) | pack `fields`/`required`/`editable`/`validate`; stored in the document | index, layout, brief, query | file edit or the fields route for `editable` | `src/core/pack/doc-files.test.ts`, `src/core/pack/doc-forms.test.ts`, `test/pack-layout.test.ts` |
| preamble + user sections | document body; kernel indexes order and text, pack/skill own meaning | page, brief, search | human/agent file edit through a document-aware path (E1 tasks); generic write must not rewrite user sections | `src/core/pack/doc-files.test.ts` (preamble/sections), `test/document-reload.test.ts` |
| managed sections | kernel template/state machine or a pack record stream's `section` storage | record readers, brief, page, search filters | store append/transition/record writers only | `src/core/files/markdown.test.ts`, `src/daemon/api/api.test.ts` (attach/detach), `src/daemon/api/overlay.test.ts` |
| artifact identity | file under `.artifacts/` or an allowed workspace path; path is location, bytes/hash are identity | artifact strip, artifact API, brief/search when linked | `attachArtifact` copy under `artifacts.max_mb` and type rules | `src/daemon/api/api.test.ts` (attach/detach/serve), `src/core/files/markdown.test.ts` (`parseArtifacts`) |
| artifact link | the `## Artifacts` line on the owning node: caption, domains, purpose, revision, source, viewers | item/doc artifact reads, MCP artifact metadata | attach/detach/share-link writers; detach removes the link, not the file | `src/core/files/markdown.test.ts`, `src/daemon/api/api.test.ts`, `test/shared-artifact-links.test.ts` (TE-0845) |
| design profiles / section rules | pack data (`profiles`, `sections`, `validate`); the document stores only selected profile ids | validate, layout, brief/search eligibility | pack author; document stores the selection field | `src/core/pack/apps-pack.test.ts`, `src/core/pack/pack.test.ts`, `src/core/validate/validate.test.ts` (TE-0846/TE-0847) |
| file references (`schema.sql`, `openapi.yaml`) | pack-declared reference field or document link plus a declared root/repo | validate findings, brief locator, page link | pack/human edit; no copy into `.artifacts/` | `test/design-file-references.test.ts` (TE-0849) |
| viewer preference | pack viewer declarations; link may name optional `viewers` | web viewer, MCP artifact metadata | pack author; link writer stores the preference only | `test/artifact-viewer.test.ts`, `src/core/pack/pack.test.ts` (TE-0851) |
| merged-machine provenance | ops pack merge rules (`SUPERGLOBAL_FIELDS`, `OVERLAY_FIELDS`) + kernel index | machine surfaces, brief, search | side-specific files: superglobal `.machine.md`/`.machine.local`, project overlay `.machine.md`/`.machine.local` | `src/core/ops/machine-merge.test.ts`, `src/core/ops/machine.test.ts`, `src/core/ops/doc-cache.test.ts`, `src/cli/commands/superglobal.test.ts` |

### The common read contract

Surfaces read one normalized `DocumentView`; they do not each re-derive
sections from raw text:

- `node` — canonical `id` (after `id_case`), `type`, `pack`, `status`,
  `title`, `aliases`, `path`, `archived`, `invalid`.
- `source` — `kind` (`item`, `document`, `collection`, `merged`), the
  file(s) that fed it, and `sha256` when the document form declares one.
  For `merged`, the view also carries enough provenance for a writer to
  route a change to the owning side (see unresolved choices).
- `fields` — `meta` plus `stored_fields`, so readers can tell stored
  data from kernel-derived plumbing.
- `preamble` — body text before the first `## ` heading.
- `sections` — every `## ` section in source order with `heading`,
  `slug`, `occurrence`, `body`, stable `ref`, `managed` class
  (`kernel`, `record`, `user`) and an optional digest. Repeated headings
  keep every occurrence; a name lookup returns occurrence 1 for
  compatibility, while detail refs address the exact occurrence.
- `artifacts` — identity (`path`, content hash/size when readable,
  sensitivity, domains) plus link (`caption`, `purpose`, `revision`,
  `source`, `viewers`).
- `checks`, `profiles`, `references`, `viewers` — present only when the
  pack/type declares them; absent means legacy behavior, not an error.

Rules:

1. For legacy task items, `b.source.text` remains the authoritative body
   and `it.sections` mirrors the parsed item file. For pack document
   nodes, the indexed document sections are authoritative; there is no
   second source file to prefer.
2. `managed` is decided by node class plus pack/record declaration, not
   by heading string alone. Work items and discussions keep the kernel
   section set; a pack document's `## Notes` is user text unless a record
   stream owns `Notes` for that type. A managed block name must never
   hide user text.
3. Every surface uses the same section order and the same stable refs.
   The item page may show full sections; the MCP brief shows a bounded
   section index and folds bodies behind `more=<slug> page=N`; search
   returns a heading/ref plus a ≤30-word snippet.
4. Bounded detail reuses the existing budgets: `TRANSCRIPT_PAGE_LINES`
   for `more=`/`page=`, `briefBudget` for context blocks and the
   TE-0788 `brief_knowledge_budget` for knowledge. Document sections do
   not get a private budget.
5. Unknown or undeclared sections are user data. They stay visible,
   searchable and referable; packs add meaning through profiles and
   validation, never by hiding them.

### Sections, profiles and compatibility

- Managed sections are the headings the kernel template, state machine or
  a pack record stream writes or reads as records (`Summary`,
  `Acceptance`, `Checks`, `Artifacts`, `Notes`, `Thoughts`, `Log`,
  `Evidence`, `Review`, `Handoff`, `Walkthrough`, `For the human`, the
  discussion layer, and any `records[].storage.section` target). A type's
  `sections:` and profile rules cannot claim a kernel-owned or
  record-owned heading (validatePack already refuses the collision).
- User sections are every other `## ` heading in a document, in source
  order, including headings no pack declares. Preamble is document text,
  not a section.
- Repeated headings are legal user data. The index keeps source order and
  assigns `occurrence` per slug. Managed lookups keep first-match
  semantics; a repeated managed heading is a validation finding unless
  the owning stream declares append semantics. Detail refs carry the
  occurrence so a second `Open decisions` is not lost behind the first.
- Aliases are identity keys, not content. `keys: [id, repo, aliases]`
  resolves stored strings to the canonical node; `id_case: kebab`
  converts case. Aliases never name sections or profiles, and a duplicate
  alias is a `te validate` finding, not a silent pick.
- Profiles are optional and plural. A pack declares profile ids and
  section rules; a document stores only the selected ids in a pack field
  (for apps, the recommendation is `design_profiles`, an array — `kind`
  stays the operational kind and one App can be database + web). No
  profile field means no profile rules; one profile applies its rules;
  several profiles union their rules. A heading required by two selected
  profiles is reported once. Case is converted, never refused.
- `types[].sections` stays the creation/template mechanism. Profile
  rules are validation and display metadata for documents already on
  disk; they do not create a new document type and they do not rewrite a
  file to satisfy a rule.
- Backward compatibility is structural: no read or index pass rewrites
  bytes; absent profiles, absent `## Artifacts`, absent references and
  absent viewers all mean legacy behavior; YAML and `workspace_collection`
  nodes expose fields/records and no fake markdown sections.

### Artifacts and file references

Attachment identity and link purpose are different things:

- **Identity** — the file: a workspace-relative path (usually under
  `.artifacts/`; overlay transcripts may use a sidecar path), its bytes,
  size and hash when readable, sensitivity and domains. One physical file
  can be linked by many nodes.
- **Link** — the `## Artifacts` entry on one node: caption, domains,
  `purpose`, `revision`, `source` and optional `viewers`. Detach removes
  that link only; the file stays, and other links to the same path keep
  resolving.
- `purpose` is why this node links the file: `reference` (default),
  `revision`, `approval` or `source`. `approval` means the link is
  offered as evidence for a decision — it never records approval.
  Approval state stays in decision records, status and `approved_by`.
- `revision` and `source` are separate from purpose. `revision` names the
  content version (git sha, schema version, capture id); `source` names
  where the content came from (a discussion, an upload, a repo path).
  A new revision does not silently replace prior evidence: readers show
  the stored revision/hash and treat a changed file at the same path as a
  new content identity.
- `file:`/reference fields point to authoritative files such as
  `schema.sql` or `openapi.yaml` without copying them into `.artifacts/`.
  They carry a declared root/repo locator; E1-10 distinguishes missing,
  unavailable and undecided references. An artifact line is not the place
  for an unchecked external path.
- `viewers` is optional link metadata naming pack-declared viewer ids.
  It never uploads content, launches a process or invokes an external
  tool; resolution and fallback are pack data (native → interactive →
  external → MCP → file reference). A pack without a viewer declaration
  keeps the current native/file behavior.
- An `interactive` viewer declaration covers only `html`. The pack and
  the link select the viewer only; the daemon always owns the security
  policy. ArtViewer's first Run is the human approval of the exact file
  bytes, stored on the machine under the TeamEngage home by workspace,
  artifact path and SHA-256 — never in the plans repository. An
  unapproved HTML artifact keeps the `sandbox` policy even when the
  interactive mode is requested. An approved byte version is served with
  exactly `sandbox allow-scripts allow-forms; default-src 'none';
  script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:;
  font-src data:; connect-src 'none'; form-action 'none'` — never
  `allow-same-origin`, `allow-popups` or `allow-top-navigation`. A
  missing or damaged approval record means not approved. Known limit:
  the page can still navigate its own frame (for example through
  `location` or a link); it cannot control the parent, and
  `form-action 'none'` blocks form submission.
- Proposed line format keeps legacy lines valid: the list line stays
  `- <path> — <caption> [#tags] [!sensitive]`; optional link metadata is a
  small indented `key: value` block under that line (`purpose`,
  `revision`, `source`, `viewers`). Legacy `parseArtifacts` ignores the
  indented lines, so old readers keep a clean caption.

### Examples

1. **Document without `Summary`** — `apps/web.app.md`:

   ```markdown
   ---
   id: web
   title: Web app
   kind: module
   design_profiles: [web]
   ---
   ## Purpose
   Customer-facing ticket UI.
   ## Technology
   Preact and Node.js.
   ## Open decisions
   - Which schema owns ticket state?
   ```

   Contract: node id `web`; sections `Purpose`, `Technology`,
   `Open decisions` with refs `web#purpose`, `web#technology`,
   `web#open-decisions`; the page technical tab renders them in source
   order; the brief prints a bounded `document:` section index and folds
   bodies behind `more=purpose`, `more=technology`, `more=open-decisions`;
   search may return `web#open-decisions` with a ≤30-word snippet. No
   empty `summary:` line is required.

2. **Legacy task** — an overlay task file keeps `## Summary`,
   `## Simple`, `## Acceptance`, `## Artifacts`, `## Log` and
   `**Touches:**`. Contract: `b.source.text` stays authoritative;
   managed sections keep their readers/writers; `more=notes` still pages
   the first `Notes`; artifact lines parse exactly as today; the document
   rules do not strip work sections or invent profile requirements.

3. **Machine with local and shared data** — superglobal
   `machines/rpi5.machine.md` stores `id`, `title`, `host`, `ssh`,
   `tier`; its `.machine.local` may store `runner`, and the runner's
   `.machine.local` may carry the raw `env:` pin `env.ts` reads without
   merging. Project
   `machines/rpi5.machine.md` stores only overlay fields (`apps`,
   `folders`, `databases`, `rules`, `tier`, `roles`) and edges.
   Contract: the
   merged node shows host/ssh from the base, apps/folders/rules from the
   overlay and runner from the superglobal local file; a write to a
   superglobal field routes to the superglobal side, an overlay field to
   the project overlay, and a local pin to the matching `.machine.local`.
   User sections concatenate base-first; until provenance lands, a
   section write must name the file it came from.

4. **Non-App pack** — `ops/deploy.playbook.yaml` is a whole-file YAML
   document (`document.form: yaml`, derived `sha256`, fields `name`,
   `title`, `target`, `steps`). Contract: the document model is generic —
   the node id comes from `document.id: name`, fields come from the YAML
   mapping, and there are no markdown sections, profiles or artifact
   lines to fake. Surfaces show fields and records; validation uses the
   pack's `validate:` rules.

### E1 surface map

| Surface | Reads | Writes | Bounded detail | Proof |
|---|---|---|---|---|
| Item page (TE-0841) | `DocumentView.sections`, `preamble`, `artifacts`, pack layout | none — display only | full user sections in source order; managed blocks keep their places | `test/pack-layout-web.test.ts`, `test/task-sheet.test.ts`, `test/page-refresh.test.ts`, `test/document-reload.test.ts` |
| MCP brief (TE-0842) | same view + deps/decisions/knowledge | none | section index + `more=<slug> page=N`; TE-0788 knowledge budget unchanged | `src/mcp/mcp.test.ts`, `src/mcp/budget.test.ts`, `test/app-knowledge.test.ts`, `test/rules-brief.test.ts`, `test/knowledge-budget.test.ts` |
| Search (TE-0843) | eligible document sections | none | heading/ref + ≤30-word snippet; existing ranking preserved | `src/daemon/api/search.test.ts`, `test/page-search.test.ts`, `src/mcp/mcp.test.ts` |
| Attach/detach docs (TE-0844) | document `## Artifacts`, writable document path | `## Artifacts` link lines and `.artifacts/` copies | preserves frontmatter, comments, EOL and unrelated sections | `src/daemon/api/overlay.test.ts`, `test/document-reload.test.ts`, `src/daemon/api/api.test.ts` |
| Shared links (TE-0845) | artifact identity + per-node link metadata | link metadata on each `## Artifacts` entry | one file, many links; detach one link only | `test/shared-artifact-links.test.ts`, `src/core/files/markdown.test.ts`, `src/daemon/api/api.test.ts` |
| Profiles (TE-0846/TE-0847) | pack profile declarations + document headings | none to the document — findings only | required/optional headings union across selected profiles | `src/core/pack/apps-pack.test.ts`, `src/core/pack/pack.test.ts`, `src/core/validate/validate.test.ts`, `test/pack-layout.test.ts` |
| File references (TE-0849) | declared reference fields/links + declared root | none — locator only | missing vs unavailable vs undecided; no content exposure outside root | `test/design-file-references.test.ts` |
| Viewers (TE-0851/TE-0876) | pack viewer declarations + artifact identity; machine-local interactive approval | interactive approval record only — never the plans repo | native → interactive → external → MCP → file reference; no launch/upload; approved interactive HTML uses the exact sandbox CSP above and can still navigate its own frame | `test/artifact-viewer.test.ts`, `src/core/pack/pack.test.ts`, `src/daemon/api/api.test.ts` |

### Unresolved choices

These are open, not confirmed behavior. Each has a recommendation and a
compatibility test.

| Choice | Recommendation | Compatibility test |
|---|---|---|
| Section ref wire spelling for repeated headings | Structured `(node, slug, occurrence)`; text form `node#slug` for occurrence 1 and `node#slug:occurrence` for later ones; `more=` accepts the same suffix | Legacy `more=notes` still pages the first `Notes`; a doc with two `Open decisions` answers `more=open-decisions` and `more=open-decisions:2`; a heading literally named `Open decisions: 2` still resolves by exact slug first |
| Whether `## Artifacts`/`## Checks` are managed on document nodes | `## Artifacts` managed on markdown document nodes when the type is writable; `## Checks` stays work-only | YAML docs and `status_line`/read-only docs refuse attach; legacy item artifacts and checks unchanged |
| Search eligibility for document nodes | Include unarchived pack document nodes (`files`/`workspace_collection`) at any lifecycle status — they are references, not work; keep ordinary items terminal-only and discussions as today | Active App found by a design phrase; open task stays out; archived doc stays out; existing done-item/decision/lesson ranking unchanged |
| Apps profile field name/shape | `design_profiles` as an array of pack-declared profile ids; `kind` remains operational | App with no field loads unchanged; `kind`, `aliases`, `skill`, `uses` untouched; case variants convert without error |
| Artifact link metadata encoding | Indented `key: value` block under the `- path — caption` line | Legacy `parseArtifacts` ignores the block and keeps caption/tags/sensitive; new parser reads legacy lines with default purpose `reference` |
| Merged-document write routing/provenance | Keep merged reads; add per-source provenance before E1-04/E1-05 writes need it | `machine-merge.test.ts` unchanged; a write test proves superglobal field → base, overlay field → project, local pin → `.machine.local` |
| Viewer declaration location | Pack declares available viewers/defaults per type or extension; link `viewers` is only a preference; the daemon owns interactive security policy | Pack without declarations keeps current behavior; invalid declaration is a pack-load error; preview never launches a tool; interactive HTML runs only after exact-version human approval |

## Design rules

- **The fit-pack rule** — a change to the pack schema or to a kernel
  spec section in this document must update the fit packs under
  `test/fixtures/fit-packs/` (a landed construct removes its
  `# GAP:` line; a dropped construct adds the line back) and keep
  `fit-packs.test.ts` green. The migration later turns this section
  into guideline nodes scoped to the teamengage App — until then the
  rule lives here so it travels with the code.

## Still hard-coded (known residual surfaces)

The guard walks all of `src/` and `web/` since TE-0395 — no folder list,
so a file in a new folder is scanned the same way. `ALLOW` holds one
entry, `src/core/pack/schema.ts` with the kernel phase names
(`KERNEL_PHASES` — the kernel's own lifecycle vocabulary; the pack's
status ids share the spellings). Wire words that share a pack spelling
ride object keys — `keyof { review: 0 }` for a literal type,
`Object.keys({ review: 0 })` for a runtime value — so the guard reads
identifiers, not literals.

TE-0478 closed the ops-surface residual list. `OPS_PENDING` is empty:
the ops runtime, API, CLI, agent tools and ops floor keep their wire
words behind object keys or derive them through the pack seam. The
kernel guard now scans every non-test source file under `src/` and
`web/`; the only exemption remains the kernel phase vocabulary in
`src/core/pack/schema.ts` through `ALLOW`.

The split landed everywhere else — the full file-by-file list with
classes lives in `docs/KERNEL-SURFACES.md` (TE-0389; regenerate with
`node scripts/kernel-surface-report.mjs`):

- `src/agent/`, `src/mcp/` — read the pack since TE-0392, the same
  pattern: `src/mcp/pack.ts` derives statuses off kernel phases and
  flags, type tests off the declared flags, the idea/discussion type
  ids off `source` + `display.kind`, the feature field off the
  delivers edge, relation fields off relation properties, the review
  and handoff actions off their transitions, and the record-stream
  section names off the streams declaring them; the tools'
  `type`/`role`/`tier` enums come off the bound workspace's loaded
  packs (`packValues` + `enumOf`), so a workspace's own pack words
  reach tools/list with no code change. The guard scans
  `src/agent/` and `src/mcp/`; `src/agent/ops-tools.ts` joined the scan in TE-0478,
- `src/daemon/` — reads the pack since TE-0391, the same pattern
  `src/cli/pack.ts` set: `src/daemon/pack.ts` derives statuses off
  kernel phases and flags, type tests off the declared flags, relation
  fields off relation properties, action ids off the transitions that
  carry them, and wire words that share a pack spelling ride object
  keys. The guard scans `src/daemon/`; `api/opsapi.ts` joined the scan in TE-0478,
- `src/cli/` — reads the pack since TE-0393: statuses come off their
  kernel phase or flag, action ids off the transition that lands on the
  status, relation fields off the relation's property and the
  `unblocks_on`/`feature` words off field enums and the delivers edge —
  all derived once in `src/cli/pack.ts`. The importer's
  filename-prefix/folder-word maps moved into the pack's `import:`
  block. The guard scans `src/cli/`; the two ops command files joined the scan in TE-0478,
- `web/` — labelled itself from `GET /api/pack` since TE-0394 (status
  and type display data plus the ordered action groups live in the
  pack's `ui` block; the web reads them through `web/pack.js`). The
  guard scans `web/*.js`; `web/ops-floor.js` joined the scan in TE-0478.
