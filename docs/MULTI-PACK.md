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
