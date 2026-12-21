# MULTI-PACK — people and rules across packs (TE-0523)

This spike answers the two open DISC-09 questions. The examples use the
strategy demo pack and the PMO demo pack. This document changes no code.

## Verdict

1. **People need one stable identity shared by every pack.** A full person
   record must not be duplicated in each pack. But an owner or assignee
   must not point to the TE-0385 session Actor as it exists today. The
   actor model needs a split: a stable actor identity, and a runtime actor
   session.
2. **Cross-pack rules must read kernel phases or declared observed facts.**
   They must not read another pack's status names. TE-0298 already proves
   phase-mapped roll-up across packs. It is not yet a complete rule
   mechanism. Phase-aware conditions, phase-aware blocking, observed-value
   rule inputs and completion semantics are still missing.

## Question 1 — should an owner or assignee point to a kernel actor?

### The two meanings of “actor”

TE-0385 defines the **runtime actor**. It answers: who acts on the task
bank now? Its data is `{kind, session, machine, tier, model, role,
capabilities, exclude_domains}`. It also has liveness: live, away or dead.
This is the right model for claims, takeover, dispatch admission and audit
of the acting session.

It is the wrong ownership target as implemented:

- a session id is ephemeral;
- the fixed human actor does not name which human acted;
- the record is machine-bound;
- it carries execution capability, not organizational identity;
- a person can own work without ever opening TeamEngage.

Ownership and assignment answer a different question: who is accountable
or expected to act? That identity must survive sessions, machines and
packs.

### The demo evidence

The strategy demo already shows the problem. `ST-0300` has:

```yaml
owner: Mira Venn
```

The strategy pack resolves that string through `owned_by` to the
`strategy:person` document `ST-9001`. Mira Venn is an organizational
owner. She is not a TeamEngage session.

The PMO demo has no person type yet. `AST-0001` carries the free string:

```yaml
owner: "portfolio office — مكتب المحفظة"
```

If PMO adds its own person type, the same employee can become
`strategy:person ST-9001` in one pack and `pmo:person PRJ-9001` in the
other. The two records will drift. Their fields will also diverge, because
strategy wants ownership and reporting-period context while PMO wants
project assignment and portfolio context.

### Recommended model

Keep the TE-0385 runtime actor. Add the missing identity half:

```text
Actor identity — stable, shared, synced
  id, kind, display name, keys, optional contact or directory refs

Runtime actor — ephemeral, machine-bound
  TE-0385 fields, plus an optional ref to the actor identity

Pack profile — optional, pack-owned
  a ref to the actor identity, plus fields only that pack needs
```

Rules:

1. `owner` and `assignee` point to the stable actor identity, never to a
   session id.
2. Key resolution still lets a human write `Mira Venn`; the identity's
   keys resolve it to the stable id.
3. A runtime session may name the identity it acts for. Audit keeps the
   session record and adds the identity when the mapping is known.
4. A pack adds a profile node only when it needs extra fields. The profile
   never repeats the identity's name or keys as the source of truth.

Example, in conceptual form:

```yaml
# shared actor identity
id: PER-0001
kind: human
name: Mira Venn
keys: [Mira Venn, mira@example.test]

# strategy KPI objective
owner: PER-0001

# PMO project
assignee: PER-0001

# optional strategy profile, only if strategy needs extra fields
person: PER-0001
growth_scope: city pilots
```

A shared `org` pack is a possible migration step. It is not the best end
state. It makes one pack privileged, and it still cannot connect the fixed
human actor, a claim or a review verdict to the person who acted. The
identity belongs to the kernel actor contract; profile fields belong to
packs.

## Question 2 — can TE-0298 roll-ups and relations use phases or observed values?

### What already works

TE-0298 landed the first half. A relation may target `pack:type`, and a
roll-up maps every serving node's status through the serving node's own
pack. The reading pack never needs the serving pack's status spelling.

For example, a strategy objective could declare:

```yaml
- id: delivered_by
  field: delivered_by
  to: [pmo:project]
  rolls_up: true
```

The PMO demo currently stores its project files with `type: task` as a
compatibility shim for the mixed-pack document re-read gap. The semantic
target in this example is the intended `pmo:project` type. A combined proof
must remove that shim or account for it.

Then a PMO project status maps through the PMO pack first:

| PMO status   | Kernel phase  | Effect on the strategy roll-up |
| ------------ | ------------- | ------------------------------ |
| `ready`      | `ready`       | the objective stays open       |
| `in_progress`| `in_progress` | the objective becomes active   |
| `in_review`  | `in_review`   | the objective stays active     |
| `done`       | `done`        | successful terminal delivery   |
| `dropped`    | `closed`      | unsuccessful terminal delivery |

This is the right direction. The strategy pack never needs to know that
PMO labels `in_review` as `gate review`, or that PMO labels the completion
action as `pass`.

The example wording needs one correction. In the kernel lifecycle,
`closed` means dropped, archived or deleted. It does not mean successful
completion. A rule that means “the project finished successfully” must
read the `done` phase. A rule that treats cancellation as acceptable must
say so explicitly.

### What is still missing

1. **The packs must be in one workspace.** TE-0298 resolves refs in the
   shared index of one workspace. A `ws:ID` ref to a foreign workspace is
   not rolled up in the local index. The current demos are separate
   workspaces: `demo_strategy` with prefix `ST`, and `demo_pmo` with
   prefix `PM`. They cannot run this rule across the workspace boundary
   today.
2. **Blocking still compares status ids.** A `blocks.satisfied_by` list is
   validated in the pack that declares the relation. The strategy pack's
   `needs` relation is satisfied by `achieved` or `abandoned`. A PMO
   project ends at `done` or `dropped`. Adding `done` to the strategy list
   would copy a foreign status name and bake in the wrong contract. The
   kernel needs satisfaction by target phase. The item index also resolves
   its dependency relation from the primary pack today, so multi-pack
   dependency evaluation is part of the same gap.
3. **`across` conditions cannot read a target phase.** TE-0475 lets a
   condition read a field across a relation in the work-node executor, but
   `phase` is derived, not a stored field. Its `select.first_status_in`
   also names status ids. A cross-pack rule needs a target-phase read that
   is resolved through the target node's own pack. The normal item
   transition path must also receive the graph resolver before such a
   condition can gate item work.
4. **Roll-up is derived view state, not a transition.** `rollup_state` is
   calculated for container types. It does not write the container's
   status. It also does not cover a claimable non-container such as the
   strategy demo's `initiative`. `plan_auto_done` reads child-plan state,
   not the TE-0298 non-child roll-up. A completion rule therefore needs a
   transition or gate design, not only the roll-up value.
5. **Terminal is not the same as successful.** The current cross-pack
   roll-up treats `done` and `closed` together when every serving node is
   terminal. That answers “no work remains”. It does not answer “the
   delivery succeeded”. A success rule must read the exact `done` phase or
   an explicit outcome value.
6. **Observed values are not rule inputs yet.** Node and edge observations
   carry value, time, source, freshness and optional history. The context
   projection can show them. A transition condition cannot yet read them.

### When to use phase, and when to use observed state

| Need | Correct input |
| ---- | ------------- |
| The delivering project finished successfully | target kernel phase `done` |
| The delivering project is terminal, success or cancellation does not matter | target phases `done` or `closed`, declared explicitly |
| Delivery evidence is current and externally measured | a declared observed value with freshness |
| A pack-specific label or display wording | never use it as a rule input |

Use the phase for lifecycle truth. Use an observed value for a measured
fact. Do not mirror a status into an observed value just to bypass the
phase rule.

The demos already contain both kinds of data:

- PMO observes `rag` and `kpi` on the `deployed_at` edge of `AST-0001`.
- Strategy observes `kpi_value` for KPI objectives such as `ST-0300`.

A strategy initiative delivered by a PMO project should normally use the
project's `done` phase. A strategy objective that claims a business result
should use an observed KPI value or an explicit delivery outcome. The two
answers are not interchangeable.

### The rule shape to aim for

A concrete demo example would link strategy initiative `ST-0400` to PMO
project `PRJ-0001`:

```yaml
# conceptual data on ST-0400
delivered_by: [PRJ-0001]
```

The exact YAML syntax is implementation work. The shape should be this:

```yaml
# illustrative only — not current syntax
relations:
  - id: delivered_by
    field: delivered_by
    to: [pmo:project]
    effect: none

conditions:
  delivery_succeeded:
    across:
      relation: delivered_by
      field: $phase       # the target node's kernel phase
      equals: done
```

The initiative can then use `delivery_succeeded` as a gate on the action
that marks it achieved. A daemon `auto` row is possible, but it is not the
default answer. The strategy demo puts acceptance with the human. The
first use should therefore gate completion or acceptance, not silently
close the initiative.

For an observed fact, the shape should name the declared observation and
its freshness rule. An unknown or stale sighting must not satisfy an
automatic success rule unless the pack explicitly says otherwise.

## Proposed task list

| Proposed task | Scope | Tier |
| ------------- | ----- | ---- |
| Actor identity split | Add the stable actor identity model beside the TE-0385 runtime actor. Define storage, keys, session-to-identity mapping and audit meaning. Update kernel docs and model tests. | heavy |
| Shared people in the demos | Move the strategy demo's person example to the shared identity model. Add a PMO assignee example for the same person. Keep pack-specific fields in profile nodes. | standard |
| Phase-aware cross-pack predicates | Let `blocks` and `across` conditions read target kernel phases through the target node's own pack. Keep existing status-id behaviour for same-pack compatibility. Cover validation and evaluation tests. | heavy |
| Observed facts as rule inputs | Let declared conditions read node and edge observations across relations. Define fresh, stale and unknown semantics. Cover automatic-transition safety. | heavy |
| Terminal outcome and roll-up completion | Separate “no work remains” from “delivery succeeded” in roll-up semantics. Decide how non-child roll-up state may gate or drive completion. Cover `plan_auto_done` interaction. | standard |
| Combined strategy and PMO proof | Build one workspace that loads teamengage, strategy and pmo. Prove one shared person, a `delivered_by` edge, a phase-gated initiative completion and one observed-value rule. | standard |

---

# E2 — requirements, contracts and traceability (TE-0854)

This study answers the five questions of the E2 epic (PHASE-104):
requirement identity, shared Features, contract revisions, prior proof
and derived links. It uses the ticketing workspace — its three Apps
(`database`, `middleware`, `web`) and its confirmed rule that every
ticket type can add variable fields — and the teamengage kernel model:
nodes, declared relations, record streams, `te verify` results and App
result records. This document changes no code, no pack and no live
workspace.

## Verdict

1. **A requirement needs its own node.** A non-claimable document node —
   the same shape as `rule`, `skill` and `app` — gives the requirement a
   stable id, keys, a human-gated lifecycle and a place for relations.
   Embedded text cannot be cited by a contract, a decision, a check or a
   reverse lookup, and two copies of the same sentence drift apart.
2. **One requirement serves many Features.** The consumer names the
   requirement through a declared edge; the requirement's consumer list
   is a derived reverse facet, never a stored second copy. Many-to-many
   falls out of the edge direction.
3. **A contract keeps its revision twice.** A declared `version` on the
   contract node is the human-readable revision; the commit sha of the
   authoritative file is the precise one. Proof binds to both.
4. **Prior proof is never rewritten.** Verify results, App result
   records and `## Evidence` lines are append-only and stay bound to the
   revision and build they tested. "Does current proof cover the current
   revision" is a derived question, answered at read time.
5. **Store decisions, derive functions.** Edges, fields and records are
   stored facts with an owner and a write gate. Consumers, coverage,
   freshness and roll-ups are derived by the index and owned by the
   kernel. A new `engineering` pack can carry the requirement and
   contract types; the kernel needs no new mechanics for the first
   version.

## Question 1 — does a requirement need its own node?

The E2 trace chain runs source → requirement → Feature → App →
contract → decision → plan → task → commit → test → evidence. Every
arrow needs an addressable endpoint. A requirement sits in the middle:
it is written before the work, it is shared, and it is what proof is
ultimately about.

### The options

**Embedded in the Feature or task text** — a `## Requirements`
section or a line in the summary. This is how requirements live today:
the ticketing `FE-01` file states its rules in prose. It fails the
chain at once: there is no id to name in a contract, a decision, a
`## Checks` entry or a reverse lookup; two Features that need the same
rule each carry their own copy; and the requirement has no lifecycle —
it cannot be approved, revised or superseded on its own.

**A field on the Feature** — `requirements: ["ticket types add
variable fields"]`. The strings still have no identity, and the Feature
becomes the owner of a rule it does not own. A cross-cutting rule
belongs to no single delivery.

**A record-stream entry** — a line under a declared `records:` stream.
Records are append-only facts with provenance (SC-19…SC-22). That makes
them right for evidence and wrong for a contract carrier: a record is
not a node, carries no relations, has no lifecycle and cannot be the
target of an edge.

**A node type** — `requirement`, declared by a pack like `rule`,
`skill` or `app`: one document per requirement (`files:
'requirements/*.req.md'`), non-claimable, a human-only lifecycle
(`draft` → `ready` → `superseded`/`closed`), keys for short-name
resolution, and fields for the normative text, revision and source
refs. The `rule` type (TE-0431) and the `skill` type (TE-0753) are the
precedent: a document node with a standing, human-gated state.

### Recommendation

Own node. The requirement is a contract carrier: contracts cite it,
decisions amend it, tasks implement it and proof verifies it. Only a
node gives all four a stable address. The cost is one pack type and one
document folder — the same cost `rule` and `skill` already paid.

Two details the node must get right:

- **Normative text stays in the document.** The node's body is the
  requirement. Fields carry identity, revision, source refs and status —
  never a second copy of the text.
- **`source:` types are not requirements.** `idea` and `discussion`
  capture origins; they are `source: true` nodes that work is planned
  from. A requirement is the distilled, approved obligation that
  sources feed into. The edge between them is `relates`/`found_by`
  style — reference only, no gate.

## Question 2 — can several Features share one requirement?

Yes — that is the reason the requirement is a node and not a section.
The ticketing example needs it at once: "every ticket type can add
variable fields" is confirmed on all three Apps (`database`,
`middleware`, `web`), so it is one requirement serving three Features,
not three requirements.

### The edge direction

Two candidates:

- **The consumer names the requirement** — the Feature or task stores
  `requires: [REQ-0007]`. The requirement's consumer list is then a
  derived reverse facet, the TE-0560/OR1 `reverse` mechanism already in
  the index.
- **The requirement names its consumers** — the requirement stores
  `satisfied_by: [FE-…, TK-…]`. This inverts ownership: the requirement
  would have to be edited every time a new consumer appears, and the
  writer of the task could not express the need at proposal time.

### Recommendation

The consumer names the requirement. Precedent: `delivers` lets an
epic/task name its `feature`; `touches` lets a task name its Apps;
`governed_by` pins guidelines onto a claim. Each is an edge the work
item declares. The reverse direction — "which work requires this" — is
exactly what the declared `reverse` facet derives onto the target node,
the same pattern E1-09 wants for consumers of a `uses` edge.

Many-to-many then costs nothing: N Features name `REQ-0007`; one
Feature names N requirements. A separate `implements`/`satisfies` edge
(from the delivering task or Feature to the requirement) records which
work claims to satisfy it — kept distinct from `requires` so that
"needed by" and "delivered by" never blur. Both are `effect: none`
edges with `derives` facets; neither gates readiness.

The Apps join through the existing `touches` edge (task → `apps:app`),
so the trace needs no new App-side machinery: requirement ← requires —
Feature ← delivers — task → touches → App.

## Question 3 — how do contracts keep revision history?

A "contract" in the E2 sense is the agreement a change must not break
silently: the API contract (`openapi.yaml`), the data contract
(`schema.sql`), a pack contract, a guideline. Today the ticketing
middleware App already names its gap: "The REST API shape
(`openapi.yaml`) is still TBD."

### The options

**The file alone.** `openapi.yaml` lives in the repo; git keeps its
history. This gives precise content identity (a commit sha) but no
node: nothing can cite "revision 3 of the ticket API", a proof cannot
name a readable revision, and a file rename or move breaks every
reference silently.

**A document node with a `version` field.** The contract node carries
id, kind (`api`, `schema`, …), `refs` to the authoritative file, and a
`version` integer bumped by an approved change. This gives readable
identity — "contract rev 4" — and a lifecycle. But `version` alone does
not pin content: the file can change without a bump, and two contracts
in one commit stay ambiguous.

**Version plus commit sha.** The node `version` is the declared,
human-approved revision; the file's commit sha is the precise content
identity a proof record binds. The `governed_by`/`pin` mechanism is the
precedent for pinning a version at claim time: a consumer can record
which contract revision it was built against.

### Recommendation

Contract = document node + version + file reference, proof binds sha.

- The **contract node** (`contract` type, non-claimable document) holds
  `id`, `title`, `kind`, `version`, `refs` (repo path, optionally
  `path@repo`), `status` lifecycle and `supersedes` lineage. It never
  copies the contract text — E1-10's rule: reference the authoritative
  file and report it absent.
- A **revision** is one approved bump of `version`, recorded as a
  transition on the node (draft → ready for the new revision, or a
  `revision` record). The event stream already gives every bump a
  timestamp, actor and basis — the revision history is the node's own
  history, not a parallel store.
- **Proof binds both.** A verify result already records the `commit` it
  ran at; an App result record binds `artifact_hash` + `proof`. For a
  contract-governed check, the proof line names the contract
  `id@version` beside the commit — readable for humans, exact for
  machines.

What happens to prior evidence when the contract revises is Question 4.

## Question 4 — what happens to prior proof after a change?

### What counts as proof today

The kernel already separates "the work is done" from "the work is
proven":

| Carrier | Stored | Binds |
|---|---|---|
| `## Evidence` section lines | the task file | free text — weak |
| `verify/<ID>.yaml` (`te verify`) | synced record | check name, pass/fail, `commit` |
| App result records (`works`/`fails`) | `results/{node}.jsonl` | verdict, machine, `artifact_hash`, `proof` ref |
| ops job records | per-machine | steps, logs, gates |
| artifacts (`attach`) | `.artifacts/` | named files |

Records are append-only (SC-02, SC-19), take `supersede` corrections
that never delete the original (SC-22), and carry provenance — actor,
machine, basis (SC-21). A pre-contract record loads as `unknown`, never
refused (SC-18).

### The rule the study recommends

**Proof is a stored record that names what it proves and the
revision/build it ran against. `done` is lifecycle, not evidence.** A
closed task with no verify record and no result record has no proof —
exactly the megaplan's "a closed task with no test does not count as
proof".

After a requirement or contract revision:

- Old proof **stays**. Nothing rewrites `verify/TE-0854.yaml` or a
  result line because `REQ-0007` moved to rev 2.
- Old proof **keeps its binding** — the commit sha, the artifact hash,
  the `id@version` it named. It remains true forever: "rev 1 passed
  check X at commit C" does not become false.
- Coverage of the **current** revision is **derived**: for each
  requirement, the index answers "is there a passing proof whose
  revision/commit binding covers the current revision?" Absence is a
  reported gap — "rev 2 unproven" — never a silent pass and never a
  deletion of rev-1 evidence.
- Where old proof plausibly still covers the new revision (a comment
  change, a docs-only bump), a **human** says so — through a decision
  record or a waiver edge, the same shape as `waives`/`exempts`. The
  system derives the question; it does not answer it.

## Question 5 — which links are stored and which are derived?

The owner-of-fact rule the study recommends: **store a fact only when it
is a decision or an observation; derive everything that is a function
of stored facts.**

| Fact | Stored where | Derived by | Owner of the fact |
|---|---|---|---|
| requirement text, revision, status | the requirement node | — | human-approved writes |
| `requires` / `implements` / `satisfies` edges | item frontmatter fields | — | the writer, pack-validated |
| consumer lists ("required by", "implemented by") | — | index `reverse` facets | kernel |
| contract `version`, `refs`, status | the contract node | — | human-approved writes |
| contract revision history | node events + history | — | kernel records |
| decisions (choices, waivers) | decision records | — | the human |
| commits | git | — | the repo |
| verify results, App results, evidence lines | record streams | — | the writer, provenance-stamped |
| proof freshness / coverage of current revision | — | index read | kernel |
| version pin at claim time | instance-field `pin` on the edge | — | kernel write at phase entry |
| roll-ups, layouts, context projections | — | index | kernel |

Two stored shapes deserve a note:

- **Pins are deliberate snapshots, not duplication.** `governed_by`
  stores the guideline `version` in force at claim entry so the work
  remembers what rule set it ran under. A requirement/contract pin on a
  task would serve the same purpose: "this task implemented rev 2".
  The pin is written by the kernel at phase entry, never by the agent —
  the `writes:`/`pin:` precedent.
- **`supersedes` lineage is stored, coverage is derived.** The
  requirement's `supersedes` field names its predecessor (like `idea`'s
  field today); which proofs cover which revision is computed, not
  stored.

## Trace example — one requirement, end to end and back

The running example is the ticketing "variable ticket fields" rule,
which all three Apps already confirm. The trace uses placeholder ids;
the shapes are the pack's real ones.

**Forward — source to test:**

1. **Source** — a `discussion`/`idea` node in the ticketing workspace
   records the customer need: "each ticket type adds its own fields;
   some fields only apply in context" (variable fields + conditional
   visibility).
2. **Requirement** — `REQ-0007` "A ticket type may declare variable
   fields; a field may declare a visibility condition on another
   field's value", rev 1, status approved by the human.
3. **Features** — three Features name it through `requires`:
   web (render fields conditionally on create and edit), middleware
   (validate the condition server-side), database (store the field
   definitions and the condition).
4. **Apps** — the tasks under each Feature resolve `touches` to the
   `database`, `middleware`, `web` App nodes; brief/claim print each
   App's repo, build and installed_on state.
5. **API contract** — contract node `API-TICKETS` (`openapi.yaml`)
   rev 3 → rev 4: the field-metadata schema gains `visible_when`.
   Human-approved revision; decision `D-…` records "visibility is
   enforced server-side; the client hint is cosmetic".
6. **Tasks** — one TK item per App, each `requires: [REQ-0007]`,
   `touches:` its App, `## Checks` naming its test command.
7. **Commits** — one commit per repo, cited by the submit.
8. **Test results** — `te verify` writes `verify/TK-….yaml` binding
   check + commit; on machines, App result records bind
   `artifact_hash` + `proof`.

**Backward — from a red test to the source:**

A failing middleware check → its verify record names the commit → the
commit belongs to task TK-… → the task's `requires` edge names
`REQ-0007` → the requirement's rev and its `supersedes` chain name the
source discussion → the contract node shows whether `API-TICKETS` rev 4
was the revision under test. Every hop is a stored edge or record; the
index derives the joined path, the same way `why <id> <field>`
resolves provenance today.

## The change example — conditional visibility as a revision

The change under study: add conditional visibility for variable ticket
fields. Before any code, the trace must name what it touches. The
answer, per App:

| Layer | App | Affected |
|---|---|---|
| Storage | `database` | field-definition storage gains a condition expression — schema migration, constraint tests per engine (SQLite tests, PostgreSQL/MySQL candidates) |
| Validation | `middleware` | condition-expression validation on write; server-side enforcement on create **and** edit; error model for a hidden-field submission |
| Forms | `web` | dynamic show/hide on the create and edit paths; Arabic/English labels for condition hints; no layout regression on fixed fields |
| Contract | `API-TICKETS` | `openapi.yaml` rev bump — `visible_when` in field metadata, new error codes; contract tests diff the spec |
| Tests | all three | unit tests for condition evaluation, contract tests for the spec diff, form tests for show/hide; each task's `## Checks` names them |

On the TeamEngage side the same change produces: new tasks under the
three Features (or one task per App), each pinning `REQ-0007` rev 2 and
`API-TICKETS` rev 4 at claim; fresh verify records binding the new
commits. The rev-1 verify records and result lines stay untouched —
they still prove rev 1. Coverage then reads "rev 2: implemented,
unproven" until the new checks pass, and "rev 1: proven at commit C"
remains visible forever. That is the acceptance item "prior evidence
retains its revision" made concrete.

## Design approval, implementation and verification — three separate gates

The study keeps the three phases apart because they have different
actors and different records:

| Phase | Gate | Record | Who |
|---|---|---|---|
| Design approval | requirement rev and contract rev reach `ready`; decisions recorded | node transitions, decision records | the human — an agent proposes, never approves |
| Implementation | tasks claimed, commits landed, submission reviewed | task lifecycle, git, review verdicts | agents work; human accepts |
| Verification | checks pass at a named commit/build; results recorded | `verify/*.yaml`, result records, `## Evidence` | agents run; records carry provenance |

An item can be done in phase 2 and empty in phase 3. The coverage read
must show the three columns separately — the megaplan's dashboard
requirement — and a task with `status: done` but no verify record and
no result record reports **implemented, unproven**, not proven.

### Human decisions this study needs

1. **Node vs embedded** — recommendation: node (Q1). The human confirms
   the new type and its lifecycle.
2. **Revision scheme** — recommendation: `version` + commit sha (Q3).
   The human confirms what a "revision" officially is.
3. **Stale-proof policy** — recommendation: derive the gap, human
   waives (Q4). The human confirms whether old proof ever auto-covers a
   new revision (recommendation: never without a recorded decision).
4. **Engineering pack vs reuse** — see below.
5. **Requirement approval authority** — recommendation: human-only
   activation, the `rule`/`skill` precedent; agents propose revisions.

## Example with no proof

Requirement `REQ-0012` "ticket history is audit-preserved" — approved,
implemented by a done task with no `## Checks`, no verify record, no
result record. Coverage reads: design approved ✓, implemented ✓,
verified ✗. The gap is reported; the requirement is **not** counted as
proven. This is the case the whole design exists to expose.

## Engineering pack or reuse of current packs?

| Option | Shape | Cost | Fit |
|---|---|---|---|
| Dedicated `engineering` pack | new pack declares `requirement`, `contract`, trace edges; adopted via `packs: [engineering]` | one pack file + conformance tests; kernel untouched | cleanest boundary — traceability is opt-in per workspace; precedent: `ops`, `brainstorm` |
| Types inside `teamengage` pack | add the types to `pack.yaml` | smallest diff | every workspace inherits requirement machinery it may not want; the pack grows another domain |
| Reuse `apps` pack document types | requirements as `app`/`guideline`-like nodes | no new pack | wrong lifecycle and wrong edges — an App is a code location, a guideline is a standing rule; neither is an obligation with revisions and proof |

**Recommendation: a dedicated `engineering` pack.** The kernel already
everything the first version needs — document node types, human-only
lifecycle, `effect: none` + `derives` edges, `reverse` facets,
`instance_fields` + `pin`, record streams, verify results bound to
commit. The new work is pack data plus two small derived reads (consumer
lists, proof coverage). If a second pack later needs the same
requirement types, the pack is already the shared unit — the same
argument that made `brainstorm` a pack instead of kernel code.

## What the kernel still lacks (candidate tasks, not this study)

- `requires`/`implements`/`satisfies` relation declarations and their
  `reverse` facets — pack data, no kernel change.
- `contract` and `requirement` node types with `refs`, `version`,
  `supersedes` — pack data; possibly a `node_fields` entry for the
  normative-text pointer.
- Proof-coverage derivation — "passing proof whose binding covers the
  current revision" is a new index read; small kernel work.
- Revision-pinned proof queries — "proof for `API-TICKETS@4`" as a
  first-class lookup; extends the existing `why`/verify reads.
- Field-value conditional visibility — the product-side change the
  example traces; belongs to the ticketing Apps, not to TeamEngage.

## Proposed task list

| Proposed task | Scope | Tier |
|---|---|---|
| Engineering pack skeleton | `src/packs/engineering/pack.yaml` with `requirement` + `contract` document types, human-only lifecycle, `files:` folders; loader conformance test like `ops-pack.test.ts` | standard |
| Trace edges and reverse facets | `requires`/`implements`/`satisfies` relations (`effect: none` + `derives`), `reverse` facets for consumer lists, pack validation | standard |
| Proof-coverage read | index derivation "proof covering current revision" per requirement; report gaps in brief or a dedicated view | heavy |
| Contract revision pins | `pin:`-style instance fields so a task records the requirement/contract revisions it implemented | standard |
| Ticketing pilot | one workspace proves REQ → Features → Apps → contract → decision → tasks → commits → verify results, forward and back | standard |
