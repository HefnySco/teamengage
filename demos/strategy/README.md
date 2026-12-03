# Strategy demo — Fableline Robotics

This demo is a complete fictional company strategy workspace. It uses the
pack at `demos/strategy/packs/strategy/pack.yaml` through the workspace
line `packs: [teamengage, strategy]`. It does not use the old strategy fork.

Fableline Robotics, every person, every number and every fact in this demo
are fictional.

Run it:

```bash
te demo strategy
```

Then open the demo instance team page link that the command prints. Run the
printed `demo shell` export line before `te` commands or agent commands that
must talk to the demo. `SCRIPT.md` is the presenter path.

## What the demo shows

- one active cycle for Fableline Robotics;
- three weighted pillars under the cycle;
- strategic objectives under the pillars;
- KPI objectives with owners, baselines, targets and observed values;
- initiatives marked `executor: agent` or `executor: human`;
- one open check-in for the live human-approval moment;
- one active guideline whose review question reaches work in scope.

## Constructs the demo uses

The demo uses only constructs that load in the current kernel:

- pack document files and type-owned sections;
- the `parent` child relation with roll-up and pause behaviour;
- key-resolved owner and scope references;
- date-driven flags and check-in recurrence declarations;
- static spawn templates;
- observed values with bounded history;
- inherited review questions through `applies_to` and `scope`;
- human approval and accept gates.

## Gap constructs left out

The pack keeps each unsupported construct as a `# GAP:` comment. This demo
leaves every one of them out:

| Gap | Left out of the demo |
| --- | --- |
| `gap-tree-shape` | No typed tree endpoint or depth rule is used. The tree shape is data convention only. |
| `gap-transitive-scope` | No automatic descendant scope is used. Each initiative and check-in repeats its ancestor ids in `scope`. |
| `gap-weighted-rollup` | No weighted progress roll-up is used. Pillar weights are stored data only. |
| `gap-per-type-fields` | No discriminator or per-type KPI value shape is used. Every KPI value is numeric and `unit` carries the meaning. |
| `gap-derived-metrics` | No automatic attainment, pillar score or cycle score is used. The cycle scorecard is written narrative. |
| `gap-spawn-parent` | No source interpolation or automatic parent edge is used in spawn templates. Templates are static. |
| `gap-period-keyed-observed` | No period key is stored in observed KPI values. Period identity stays on check-in documents. |

## Note about the start command

`te demo` counts files under `items/` in its ready message. This pack keeps
its seed documents in the type folders that the pack declares, such as
`cycles/`, `pillars/` and `initiatives/`. The count can therefore say zero
while the board shows the full strategy tree.
