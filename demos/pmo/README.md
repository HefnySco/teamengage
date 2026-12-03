# PMO demo

This demo is a fictional programme-management office. It promotes the PMO
fit pack into a workspace pack and adds one small programme.

The programme has:

- three projects: finance close automation, warehouse label rollout and
  supplier master cleanup;
- one deadline that is due soon on PRJ-0001, so the human inbox shows it;
- one gate on PRJ-0002 that waits for the human;
- one recurring portfolio checkup that spawns one fresh task on each fire;
- one observed KPI series for the Northstar ERP deployment at the
  Rotterdam site.

## Run

```bash
te demo pmo --reset
# Run the printed demo shell export line in this terminal.
te validate --ws demo_pmo
```

`te demo` copies this folder to `~/.teamengage/demos/pmo/`, registers the
`demo_pmo` workspace only in the isolated demo instance, and prints the
demo instance's team page link and shell export line.

The demo dates are fixed seed data. Refresh them when the demo becomes
old.

## Demo adaptations

The fit pack was written as a design probe. Some constructs are still
open gaps in a mixed-pack workspace. This demo removes or narrows those
constructs instead of changing kernel code:

1. **Pack-local work items.** Project nodes are document nodes here, not
   normal item files. A mixed-pack daemon still re-reads item files with
   the primary pack schema, so a pack-local `project` item cannot pass a
   transition. The project files carry `type: task` as a compatibility shim for
   that re-read. The document loader still exposes the live node as a
   `project`. The pack declares a narrow `task` shell type for the same
   reason. CHK-0001 carries `type: schedule` so the spawn witness write
   can re-read it through the same mixed-pack path.
2. **Custom transition names.** `start`, `gate`, `pass_gate`, `fail_gate` and
   `cancel` are removed. The current state machine executes only kernel
   action names. The demo uses `complete` for a gate pass and `drop` for a
   cancel; the pack labels them with the bilingual pass/cancel forms. The web
   action list still reads the primary pack, so the script passes the gate with
   `te done` instead of a pack action button.
3. **Pack-local status spellings.** The original spellings `planned`,
   `in_flight`, `gate_review`, `cancelled`, `proposed`, `active` and
   `superseded` are not used as live status ids. Turn assignment still
   reads the primary pack. The demo uses `ready`, `in_progress`,
   `in_review`, `draft` and `dropped`; the pack display labels keep the
   PMO words.
4. **The writer-machine gate.** `own_writer_machine` is removed with
   `pass_gate`. A copied demo cannot know the machine name before it
   starts.
5. **Guideline activation transitions.** `activate` and `supersede` are
   removed because their original status spellings are part of the open
   mixed-pack status gap. The seeded guideline is already in force.
6. **Spawned projects.** The recurring checkup spawns a normal primary-pack
   `task`, not a pack-local `project`, because only primary-pack items are
   safe work items in a mixed-pack workspace.

The automatic cancel behaviour is kept through the kernel `drop` action.
Its fit-pack gap has landed, so the demo pack has no gap-marker lines.
