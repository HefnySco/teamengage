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
| `src/core/model/` | The persisted shapes: `ItemMeta`, `Claim`, `DecisionMeta`, `Event`, `Session`, workspace/machine config, ref regexes, the error hierarchy. Field and enum definitions are derived from the pack at module load (TE-0270). |
| `src/core/state/` | `machine.ts` — the pure transition machine. Every status, phase, transition row, actor gate, `when` condition and type rule is read from the loaded pack (TE-0269). |
| `src/core/validate/` | `validate.ts` — the plan-graph health findings; started/finished/terminal status sets come from kernel phases and `pack.terminal`. |
| `src/core/index/` | `index.ts` (the in-memory graph + derived state), `feature.ts`, `history.ts`, `search.ts`, `overlap.ts`. Relations are picked by declared property (`child`, `blocks`, `pauses`, `rolls_up`, `effect: none` + `derives`), never by id (TE-0271). |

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
- **`actors`** — `agent | human | daemon`.
- **`types`** — node types with `claimable`, `container`, `source`,
  `problem`, `reusable` flags and the refusal `note` an unclaimable type's
  claim throws. `reusable` marks a shared resource node (TE-0273 / B6):
  never claimed itself, never ready work.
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
  `CONDITIONS`), optional `types` restriction.
- **`fields`** / **`fields_passthrough`** — the item frontmatter shape;
  unknown keys are preserved, never rejected.
- **`records`** — the append-only record streams a node carries.

Kernel vocabulary (fixed in `schema.ts`, not pack data): the six phases,
the actor gates, the named `when` conditions, the derived facets
(`idea_state`, `found_here`, `feature_plans`) and the child kinds
(`same_type`, `container`). A pack may only name members of these lists —
`validatePack` refuses anything else.

## A second pack: ops (TE-0280)

`src/packs/ops/pack.yaml` describes ops — playbooks, jobs, steps and
machines — in the same pack form, as the SE-0073 proof step: nothing
loads it at runtime, and `src/core/pack/ops-pack.test.ts` holds it to the
loader. Where the schema has no construct the pack keeps a `# GAP:` comment
instead of a hack; `docs/OPS-PACK-FIT.md` lists every gap and what the
kernel would need. The ops model is not part of the kernel — the pack is
a description of it, so `src/core/ops/` stays pack-flavoured code outside
the guarded folders for now.

## Still hard-coded (known residual surfaces)

Each allowed literal sits in `kernel-guard.test.ts`'s `ALLOW` map with a
comment. Removing one should remove its `ALLOW` entry too.

| File | Residual | Why |
|---|---|---|
| `src/core/state/machine.ts` | `"hold"`, `"review"` | The `Action` union and its dispatch still name pack action verbs — the action names are pack data, the mechanics generic. |
| `src/core/state/machine.ts`, `src/core/model/item.ts` | `"done"` | The `finding_states` field's value (`"done" \| "skipped"`) — a wire value that shares a status spelling, not an item status. |
| `src/core/index/index.ts` | `"draft"`, `"ready"`, `"in_progress"`, `"in_review"`, `"done"`, `"dropped"` | `phaseStatus()`/`FLIGHT_PHASES` name kernel phases (same spellings as statuses); `PlanState`/`IdeaState` are derived-state unions reusing the spellings; `"done"` in the DFS visit marker is not a status. |
| `src/core/index/feature.ts` | `"draft"`, `"ready"`, `"in_progress"`, `"in_review"`, `"waiting"` | `phaseStatus()` args + the `FeaturePartState` derived-state union. |
| `src/core/index/history.ts` | `"done"`, `"dropped"` | The `found_here` roll-up still compares stored statuses — should read `pack.terminal`. |
| `src/core/index/search.ts` | `"discussion"` | The search-result kind names the pack's source type. |
| `src/core/pack/schema.ts` | the five phase names | `KERNEL_PHASES` — the kernel's own lifecycle vocabulary; the pack's status ids share the spellings. |

Outside the guarded folders the split has not happened yet — these still
name pack vocabulary by design and join the scan as the cut widens:

- the rest of `src/core/` (`claims`, `events`, `files`, `address`,
  `domains`, `mermaid`, `config`, `guard`, `dispatch`, `metrics`, `ops`,
  `origin`, `verify`),
- `src/daemon/`, `src/cli/`, `src/agent/`, `src/mcp/` — routes, command
  tables and dispatch still name statuses, types and actions directly,
- `web/app.js` — the UI still labels itself from pack vocabulary
  (strategy-engage labels its UI from `GET /api/pack`; that port has not
  happened here).
