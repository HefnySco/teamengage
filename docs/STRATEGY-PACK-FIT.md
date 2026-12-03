# STRATEGY-PACK-FIT — does company strategy fit the pack form? (TE-0493)

Proof step for the demo kit. The pack is
`demos/strategy/packs/strategy/pack.yaml`. It is written new for the
current TeamEngage kernel. It uses no file and no design from the old
strategy fork.

The method is the TE-0323 method. The pack uses the kernel constructs
that exist now. A need that the kernel cannot express stays in the pack
as a `# GAP: <id> — <need>` comment. Each gap has one row here.

## The gap rows

| Construct                             | Gap                         | The kernel need                                                                                                                                                                                                                                                                                                    |
| ------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `part_of` and the `parent` tree       | `gap-tree-shape`            | Relation endpoint rules. A relation needs source types, union targets and optional depth rules with write-time checks. Validation rules can report a simple one-target parent rule, but they cannot express the strategy tree unions or refuse a bad write. Today the relation itself checks only the target type. |
| `scope` plus `applies_to` inheritance | `gap-transitive-scope`      | Transitive inheritance scope. A guideline on a cycle or pillar must reach the initiatives and check-ins under it through child edges. Today K-f reads direct resolved refs only, so the pack repeats ancestor ids in `scope`.                                                                                      |
| pillar `weight`                       | `gap-weighted-rollup`       | Weighted roll-up. Progress and state need contribution weights from the child node or from the edge. Today every non-container descendant counts the same.                                                                                                                                                         |
| KPI `target_value` and value kind     | `gap-per-type-fields`       | Per-type or discriminated field shapes. One KPI may be numeric, another a percentage, a currency amount, a boolean or a rank. This is the same open field-model gap that ops has, in a different shape.                                                                                                            |
| KPI attainment and pillar score       | `gap-derived-metrics`       | Pack-declared arithmetic over stored, observed and child values. Strategy needs attainment such as observed ÷ target, then weighted pillar and cycle scores.                                                                                                                                                       |
| `spawns` on `kpi_objective`           | `gap-spawn-parent`          | Spawn templates need source-node interpolation and a way to write the spawned node under the spawning node. Today the template is static data, the spawn copies only generic draft fields, and the new item gets only a `relates` link back.                                                                       |
| observed `kpi_value`                  | `gap-period-keyed-observed` | Dimension-keyed observed state. A KPI sighting needs a period key beside its value, time, source and series. The edge key covers site or machine cases, but not a reporting period.                                                                                                                                |

## What fits with no gap

The current kernel carries the base model:

- the six lifecycle phases carry the strategy lifecycle;
- `paused` uses the `pauses` flag and `waiting` uses the `awaiting` flag;
- `part_of` is a child relation with `rolls_up` and `pauses`;
- `owned_by` and `in_scope` use key-resolved refs;
- `kpi_value` is observed state with a bounded history, and its freshness
  cadence comes from the node's `review_every` field;
- `ends_on`, `target_date`, `next_checkin` and `period_end` drive date
  flags from the Clock;
- `next_checkin` recurrence fires `checkin_due`, and the KPI objective
  spawns a check-in through the landed spawn-recurrence construct;
- `applies_to` inherits `check` and `review_question`, `waives` exempts a
  node, and `governed_by` pins the guideline version at execution;
- the node types declare their own document sections;
- the pack declares the kernel record streams and a `checkin_entry` record
  stream for period facts;
- `approve_plan` is a human gate on the cycle and on every initiative;
- the pack ships `skills/strategy-ingest/SKILL.md` beside `pack.yaml` —
  a pack-scoped domain skill installed only into the strategy workspace
  (TE-0520).

## Comparison with the apps, ops and pmo packs

| Pack | What its gap list says                                                                                                                                                                                                                     | Overlap with strategy                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| apps | The App-layer rows are landed: key-resolved refs, document files, context projection, inherited checks and claim-time pins. No open app-specific gap remains in that document.                                                             | Strategy uses the same landed constructs. Its open inheritance need is narrower: inheritance must follow the strategy tree, not only direct resolved refs.                                                              |
| ops  | `gap-clock` is narrowed but open for timeout deadlines. `gap-per-type-fields` is open for shared field names with different shapes on job, step, machine and playbook data.                                                                | Strategy shares `gap-per-type-fields` for heterogeneous KPI values. Strategy does not need the ops timeout shape. Its time need is period generation and check-in linkage.                                              |
| pmo  | The PMO fit pack uses document files, keys, context projection, date flags, automatic daemon moves, observed series, recurrence, inherited checks, sections and action labels. Most marked rows in the fit document are landed constructs. | Strategy shares the PMO recurrence pattern, but both packs need the spawned item linked to its source. Both packs also use observed series in different dimensions: PMO per site or asset, strategy per KPI and period. |

## Common interfaces

These needs appear in two or more packs in different shapes. They are the
candidates for common kernel interfaces in the next round.

| Need                                 | Packs                    | Different shapes                                                                                                                       | Candidate common interface                                                                                               |
| ------------------------------------ | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Field shape by type or discriminator | strategy, ops            | Strategy KPI values differ by metric kind. Ops `kind`, `params`, `repos` and `started` differ by node type.                            | Per-type field maps, or discriminated field shapes validated by a type or kind member.                                   |
| Progress and roll-up metrics         | strategy, pmo, ops       | Strategy needs weighted pillar and KPI attainment. PMO needs milestone or gate progress. Ops needs step-count progress.                | A roll-up interface that reads contribution, weight and arithmetic rules from pack data.                                 |
| Dimension-keyed observed state       | strategy, pmo, ops       | Strategy keys a value by KPI and period. PMO keys a KPI or RAG value by site or asset edge. Ops keys probe state by target or machine. | Observed state with declared dimension keys, while time and history stay kernel-owned.                                   |
| Spawned work linked to its source    | strategy, pmo            | Strategy spawns a check-in for one KPI and period. PMO spawns an audit project for one checkup.                                        | A spawn-template interface that can copy or interpolate source-node values and write a declared child or reference edge. |
| Tree and endpoint validation         | strategy, ops, apps, pmo | Strategy has a strict company tree. Ops has job → step. Apps has guideline → app. PMO has project, asset and site relations.           | Relation endpoint declarations with source types, union targets and optional depth rules.                                |
| Time-driven work semantics           | strategy, pmo, ops       | Strategy has reporting periods. PMO has cadence and deadlines. Ops has timeouts and probe cadence.                                     | One clock interface that covers deadlines, recurrence, period identity and automatic transitions.                        |

## Proposed kernel task list for the next round

| Proposed task                    | Scope                                                                                                                                                                | Tier     |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Endpoint-aware relations         | Add source-type and union-target rules to relations. Add optional depth or tree-shape validation. Cover validation findings, write-time refusal and fit-pack tests.  | standard |
| Per-type or discriminated fields | Close `gap-per-type-fields`. Let a field shape vary by node type or by a declared discriminator. Keep validation and storage compatibility.                          | heavy    |
| Weighted and metric roll-up      | Add contribution weights and pack-declared arithmetic for roll-up progress. Cover KPI attainment, weighted pillar progress and equal-weight backwards compatibility. | heavy    |
| Dimension-keyed observed state   | Add declared dimension keys to observed values. Keep node, edge, time and history semantics. Cover period, site and target dimensions in fit packs.                  | heavy    |
| Spawn context and linking        | Let a spawn template read source-node values. Let the spawn write a declared parent or reference edge. Keep the exactly-once witness and missed-cadence rules.       | standard |
| Transitive inherited scope       | Let inherited checks follow declared child relations. Keep `paths` narrowing and waiver behaviour. Add cycle and large-tree tests.                                   | standard |
| Clock periods and deadlines      | Unify period identity, timeout deadlines and recurrence in one Clock design. Include the open ops timeout half and strategy period identity.                         | heavy    |
