# OPS-PACK-FIT — does ops fit the pack form? (TE-0280 / C1)

Proof step from SE-0073: ops (playbook, job, step, machine) written as a
pack in `src/packs/ops/pack.yaml`, with no special kernel code. One row
per ops rule: the rule, where it lives today (`src/core/ops/`), and the
pack construct that holds it — or the `# GAP:` id the pack carries with
the SE-0073 construct the kernel would need.


## Gap status after K4, K-f, G1 and G3

This table is the live gap list. The tables below keep the original rule-by-rule
proof. State means the kernel construct, not the migration of the ops runtime.

| Gap | State | Task and what is still open |
|---|---|---|
| `gap-ordered` | closed | TE-0293 added `ordered` relation data. |
| `gap-instance-of` | closed | TE-0292 added `instance_of` and the pinned instance field. |
| `gap-lease` | closed | TE-0295 added `lease` with `exclusive`, `held_by`, `expires` and `paths`. |
| `gap-typed-refs` | closed | TE-0294 added edge objects and the `match` discriminator. |
| `gap-observed` | closed | TE-0311 added observed node values, TE-0326 added observed instance fields, and TE-0399 added bounded series. The ops probe consumer is not migrated yet; that is K9 work, not a missing kernel construct. |
| `gap-clock` | open — narrowed | TE-0310 added the Clock and TE-0398 made a date flag a legal `when` input. Open: ops needs a timeout deadline armed by a duration and a daemon transition that fires when the Clock passes it. TE-0456 is the auto-transition half; the K9 design names the ops half. |
| `gap-conditions` | closed | TE-0309 added field-only conditions on the same node. TE-0475 added gates across a declared relation, actor data and the writer machine. The ops pack uses them for optional skips, start policy and same-machine mutation. |
| `gap-per-type-fields` | open — narrowed | TE-0308 closed type membership and required fields. Open: one field name still has one global shape, so `kind`, `params`, `repos` and `started` cannot have different shapes per type. The migration can avoid most of this with type-specific field names, but the schema gap remains. |

## Node types

| Ops rule | Source | Pack construct or gap |
|---|---|---|
| playbook — ordered step list, document, no lifecycle | `playbook.ts` `Playbook` | type `playbook` (`claimable: false` — a document; `source` does not fit: it never derives done) |
| job — one run of a playbook | `job.ts` `Job` | type `job` (`claimable: false` — started, never claimed) |
| step — spec plus run state | `playbook.ts` `PlaybookStep`, `job.ts` `JobStepRecord` | type `step` (`claimable: false`), under `has_steps` (`child: container`) |
| machine — where ops work lands | `machine.ts` `Machine` | type `machine` (`claimable: false`, document node) |
| target — a named deployment slot | `workspace.yaml` `targets:` | type `target` (`reusable: true` — a live job's lease holds it) |
| env — expected network, positions, reach | `env.ts` `Env` | type `env` (`claimable: false`, document node) |

## Job states (JobState)

| Ops rule | Source | Pack construct or gap |
|---|---|---|
| `running` — steps run at the cursor | `job.ts` `JobState` | status `running` on phase `in_progress` |
| `waiting` — parked on an agent or gate step | `job.ts`, `settle()` | status `waiting` on `in_progress`, flag `awaiting` |
| `failed` — live, holds the target lock until resume/abort | `job.ts`, `releaseLock` | status `failed` on `in_progress`, flag `pauses` |
| `stopped` — `on_fail: stop` ended it, "checked, nothing to do" | `job.ts`, `PlaybookStep.on_fail` | status `stopped` on `done`, `terminal` |
| `succeeded` — cursor ran past the last step | `job.ts`, `settle()` | status `succeeded` on `done`, `terminal` |
| `aborted` — killed while live | `job.ts` `abort()` | status `aborted` on `closed`, `closed_as: dropped`, `terminal` |

## Job step states (JobStepState)

| Ops rule | Source | Pack construct or gap |
|---|---|---|
| `pending` — queued for its turn | `job.ts` `JobStepState` | status `pending` on phase `ready` |
| `running` — mid-flight | `job.ts` `JobStepState` | status `running` on `in_progress` (shared with the job) |
| `passed` — result ok | `job.ts` `stepResult()` | status `passed` on `done`, `terminal` |
| `failed` — result not ok; resume resets it to pending | `job.ts` `stepResult()`, `resume()` | status `failed` on `in_progress`, flag `pauses` (shared with the job) |
| `skipped` — an optional step bypassed with a reason | `job.ts` `skipStep()` | status `skipped` on `closed`, `closed_as: dropped`, `terminal` |

## Step kinds (StepKind)

| Ops rule | Source | Pack construct or gap |
|---|---|---|
| `cmd` — a shell step that may change things | `playbook.ts` `StepKind` | field `kind` enum value; executor gate `by: agent_or_human` on `run`/`finish` |
| `check` — a read-only shell step | `playbook.ts` `StepKind` | field `kind` enum value; the cmd/check split is data, both take the same transitions |
| `agent` — parks the job for an agent's evidence | `playbook.ts` `StepKind`, `job.ts` `settle()` | field `kind` enum + `waiting` status + the declared actor/kind gate |
| `gate` — parks the job for the human | `playbook.ts` `StepKind`, `opsapi.ts` `stepRefusal` | `approve` transition `by: human` plus a declared condition on the step `kind` |

## The target lock and rollback

| Ops rule | Source | Pack construct or gap |
|---|---|---|
| target lock — one live job per target, across machines; `failed` keeps it, terminal releases it; `unsynced` marks a lock taken with the remote unreachable | `lock.ts` `TargetLock`, `job.ts` `start()`/`releaseLock()`, `sync.ts` remote half | relation `locks` — `lease: {exclusive, held_by: [running, waiting, failed], paths: ops/locks/{target}.yaml}`: the lock is a stored lease record keyed on live job state with `ts`/`session`/`unsynced`, not a claim allocation; `expires` stays undeclared — the ops lock has no TTL today |
| rollback — a `kind: rollback` job that runs the source's passed steps' rollback commands in reverse, frozen in `step_specs`; `rollback_of`/`rollback_job` link the two | `job.ts` `startRollback()` | `rollback` transition (status untouched, creates the rollback job), relation `rollback_of` (`effect: none`), fields `rollback_of`/`rollback_job`/`step_specs` — the reversed order walks `has_steps`'s `ordered` list in reverse — the consumer's direction — the frozen spec snapshot is node data copied at creation, outside the `instance_of` edge pin |

## Machine edge kinds (MachineEdge.kind)

| Ops rule | Source | Pack construct or gap |
|---|---|---|
| `deploy` — this machine may deploy to `machine/app`, optionally from `repo:` | `machine.ts` `EDGE_KINDS`, `runner.ts` deploy guard | relation `deploys_to` — `match: {kind: deploy}` picks its `{kind, to, repo, note}` edge objects out of the shared `edges` list; `instance_fields` types `kind`/`repo`/`note` |
| `sync` — this machine syncs code to the target | `machine.ts` `EDGE_KINDS` | relation `sync_to` — `match: {kind: sync}` over the same `edges` field |
| `shadow_of` — this machine mirrors another | `machine.ts` `EDGE_KINDS` | relation `shadow_of` — `match: {kind: shadow_of}` over the same `edges` field |
| `talks_to` — a network dependency | `machine.ts` `EDGE_KINDS` | relation `talks_to` — `match: {kind: talks_to}` over the same `edges` field |

## The remaining ops rules

| Ops rule | Source | Pack construct or gap |
|---|---|---|
| steps run in declared order; the cursor admits results only at the front; rollback reverses | `job.ts` `cursor`, `guard()`, `startRollback()` | relation `has_steps` `ordered: true` — the `steps` list order is relation data, kept verbatim (never sorted, never deduped); forward is the execution order, reverse is the rollback |
| a job pins its playbook's sha256 (`OPS_PLAYBOOK_CHANGED` on drift); a rollback job freezes `step_specs` | `job.ts` `playbook_sha256`, `step_specs`, `guard()` | relation `instance_of` — `instance_of: true` plus the `sha256` instance field's `pin: sha256`: the `playbook` field stores an edge object `{to, sha256}`, the pin copied off the playbook at edge write and never rewritten; drift is the pin vs the playbook's current sha256. The `step_specs` freeze is node data, not edge data |
| probes print observed state: read-only, timestamped, machine-local, never synced; `probe_every` is the max age; the running-now view derives deployed/drift/unknown/not_reachable | `probe.ts` `ProbeResult`, `dueProbes`, `deployed.ts` | fields `probe`/`probe_every` declared — **gap-observed — closed as a kernel construct**: TE-0311, TE-0326 and TE-0399 give observed state with time, max age and bounded series; the probe consumer moves in K9 |
| step `timeout`, probe `PROBE_TIMEOUT_MS`, `probe_every` scheduling, lock `ts` — time gates the work | `playbook.ts` `timeout`, `probe.ts`, `lock.ts` `ts` | **gap-clock — open, narrowed**: TE-0310 and TE-0398 give the Clock and date flags; timeout deadlines and their daemon transition stay open |
| gate steps are human-only; skip needs `optional`; agent start needs `start`/`min_tier`; mutations need the job's own writer machine | `opsapi.ts` `stepRefusal`/`startPolicy`, `job.ts` `checkOwn`, `skipStep` | the ops pack's declared conditions cover them — relation-across reads the current step, actor clauses read kind/tier, and writer_machine covers same-machine mutation |
| `job.status` and `step.status` share the name with different enums; `kind`, `params`, `repos`, `started` differ per type | `job.ts` `Job`/`JobStepRecord`, `playbook.ts`, `machine.ts` | fields declared once as the union — **gap-per-type-fields — open, narrowed**: TE-0308 gives type membership and required fields; different shapes for one field name stay open |
| job files write per machine (`ops/jobs/<machine>/`), merged by timestamp | `job.ts` `JobStore` | records `event`/`step_output`/`job_trans`; per-machine single-writer folders are the storage contract, outside the pack schema — noted, not a gap |
| ssh fields hold references, never secrets; `.machine.local` overrides merge per runner | `machine.ts` `SSH_KEYS`, `deepMerge` | field `ssh` declared `object` with a comment — a validate-time content rule, not a schema construct — noted, not a gap |
| records: ops events, step output, machine trans ledger, probe stores, notes | `job.ts` `emit`, `trans.ts`, `probe.ts`, `opsapi.ts` `opsAddNote` | `records:` block (`event`, `step_output`, `job_trans`, `probe`, `reach_probe`, `note`) |

## E4-01 — generations on the ops side (TE-0856)

The ops half of the E4-01 study; the App-side model and the shared
example are in `docs/APP-PACK-FIT.md` 'E4-01 — parallel
generations'. Same synthetic `andruav` / `andruav-2026` pair: one
generation in production, one in design. All names are synthetic;
no machine, target or playbook changes.

### The deployment example

| Fact | gen `andruav` — production | gen `andruav-2026` — design |
|---|---|---|
| targets | `de_auth_node`, comm slots — live | none yet |
| machines | the production fleet, `installed_on` sightings current | none — nothing deployed |
| playbooks | deploy/rollback pinned to release builds | none — design phase |
| builds | `builds/{app}.jsonl` lines on release commits | none |
| results | `works` verdicts per (app, machine, artifact) | none |

When `andruav-2026` reaches pilot it needs deployment slots — new
targets (staging names) or existing machines under `role: test` /
`env: shadow`. Which one is a human decision, not a schema fact.

### Mapping a generation onto ops facts

The ops pack already carries every deployment fact — target → App
(`target_app`), machine → App install records (`installed_on` with
stored `role`/`env` and observed `version`/`artifact_hash`/`config`),
build and result streams, `version_match` on targets, per-target
leases. What it cannot say today is *which generation* a deployment
serves: `targets.app` resolves to the App, and the App serves two
generations.

Options:

**A. Generation as a node; ops edges name it — recommended.** The
generation node (App-side study, option A) is the single identity.
A target gains an optional generation reference — instance field or
relation — so `andruav-2026-staging` binds (target → App →
generation). `installed_on` sightings stay per machine; the build
record gains the generation binding (gap-generation-binding, named
in the App-side study) so a deployed artifact attributes to exactly
one generation.

**B. One target node per generation, no generation concept —
rejected.** `andruav-prod` vs `andruav-2026-staging` as separate
targets works until a shared App (`auth_service`, `protocol`) must
deploy to both — then the same App needs two targets anyway, the
"which generation" question survives inside playbooks, and nothing
links the two targets as one product line.

**C. Encode generation in `env` (`prod | shadow | gen2026`) —
rejected.** `env` is deployment intent on one machine (run beside
production vs replace it), not product lineage; overloading it
hides the generation inside an enum and breaks the stored
vocabulary.

### Reused observations

- `installed_on` observed `version`/`artifact_hash` history already
  answers "which build runs on which machine" — the generation
  attribution comes free once the build record binds the
  generation (commit → branch → generation, or an explicit field).
- `version_match` on a target can pin per generation once the
  target names it.
- Target leases already serialize deployments per target;
  generation-scoped targets keep `gen-andruav` and
  `andruav-2026-staging` locks separate by construction — a
  gen-2026 deploy cannot hold the production lock.
- `rollback_of`/`rollback_job` stay per job; a generation-scoped
  rollback walks only its own target's steps.

### Compatibility and proof on the ops side

- A deploy playbook for a shared App must name the generation(s) it
  serves; a playbook pinned to `gen-andruav` release builds must not
  deploy `andruav-2026` artifacts — the playbook's `instance_of`
  sha256 pin plus the generation field on its steps enforce it.
- `result` verdicts bind (App, machine, artifact_hash); with the
  generation binding they answer "does this generation's build work
  on this machine" — proof never crosses generations.
- Compatibility checks are per (App, generation): changing shared
  `protocol` wire v3→v4 obliges a check against every generation
  that consumes v3, run as that generation's own verify, not as a
  side effect of the v4 build.

### Decisions for the human

1. Whether ops targets carry an explicit generation reference or
   derive it from the App's generation membership — explicit is
   unambiguous when one App serves several generations; derived is
   enough while each target names one.
2. Whether pilot deployments reuse production machines under
   `role: test`/`env: shadow` or get dedicated machines — an ops
   policy question the schema does not decide.
3. Whether `env` stays `prod | shadow` (recommended) or gains a
   staging value — keep lineage out of deployment intent.

## Verdict

Verdict: six of the eight original gaps are closed. The relation gaps
(`gap-ordered`, `gap-instance-of`, `gap-lease`, `gap-typed-refs`) are
closed by TE-0292, TE-0293, TE-0294 and TE-0295. `gap-observed` is
closed as a kernel construct by TE-0311, TE-0326 and TE-0399.

Two gaps stay open in a narrower form:

- `gap-clock` — the Clock and date flags exist; timeout deadlines and
  their automatic transition do not.
- `gap-per-type-fields` — type field membership exists; different shapes
  for one field name do not.

So the ops model now fits the pack form for storage, relations and
observed state. The remaining move is not a schema proof. It is the K9
migration: generic work-node execution, condition gates and clock gates,
then deletion of the parallel ops runtime.

## C4 design map (TE-0283)

The C4 design (`docs/KERNEL.md`, "The relation layer") names the
construct that closes each gap — or why it stays out of the relation
epic:

| Gap | C4 design item |
|---|---|
| `gap-ordered` | `ordered` relation property — the field's list order is relation data; rollback walks it in reverse |
| `gap-instance-of` | `instance_of` + `pin` instance field — the edge stores the target's field value at write time, never updated |
| `gap-lease` | `lease` (`exclusive`, `held_by`, `expires`, `paths`) — a stored record keyed on the source's live statuses |
| `gap-typed-refs` | edge objects (`{to, …}`) + `match` discriminator — several relations over one object-list field |
| `gap-observed` | out of the C4 scope — a node state kind, not a relation property; belongs to the observed-state design line (the C2 spike's `local` field mark covers its storage half) |
| `gap-clock` | `lease.expires` lands the syntax; the Clock primitive — time as a gate input — is its own design item |
| `gap-conditions` | out of the C4 scope — pack-declared conditions on node fields are transition gate inputs, not relation properties; the C4 `access` gates cover who writes an edge, not when a transition may fire |
| `gap-per-type-fields` | partially covered — `instance_fields` types the data on an edge; per-type node field sets are a field-model change outside the relation epic |

## App-layer edges (TE-0323)

The App-layer design (`docs/KERNEL.md` 'The App layer') puts the App
type in a new `apps` pack and declares the ops side of each App edge
in this pack, on the node that owns the field:

| Ops rule | Field | Pack construct or gap |
|---|---|---|
| a machine's `apps:` entries name the installed apps and their per-machine facts (`path`, `port`, `env`, `paths`, `version`) | `apps` | relation `installed_on` — `resolve: {member: name}` (K-b) resolves each `{name, …}` entry against the App's keys with no stored change; `instance_fields` types the per-machine data and `version` is an observed instance field (**K-a**). The field is an object list whose entries are all edges of this one relation — K-b's `resolve` covers an object list with no `match` discriminator |
| a target's `app:` names the app it deploys | `app` | relation `target_app` — `resolve: keys` (K-b): the `targets.app` strings (`de_auth_node`) resolve unchanged |
| a playbook hooks a tool App before/after its steps | `hooks` | relations `prebuild`/`postbuild` — `ordered` + `match: {phase: …}` over one `hooks` object list of `{to, phase}` edge objects; the mechanics are schema constructs today (TE-0293/TE-0294), the job-side expansion is TE-0332 |
| brief/claim shows an App's location, build and install lines | `touches` (teamengage field) | `context: {show: [repo, build, installed_on], on: [brief, claim]}` on the teamengage-side `touches` relation — **K-c** |
