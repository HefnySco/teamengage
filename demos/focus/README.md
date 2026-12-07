# Focus demo

This demo is a personal "what do I do now" tool for one person. It promotes
the Focus pack into a workspace pack beside the kernel `teamengage` pack.

The bank has:

- five items (`captures/ITM-*.item.md`) covering every lane: one in the
  inbox due today, one overdue "to do", one "doing", two "waiting" (one on
  the human, one on Sara), one done and one dropped;
- one note (`notes/NOT-0001.note.md`) — a quick capture that never enters
  the lifecycle;
- one routine (`routines/RTN-0001.routine.md`) that spawns one fresh task
  each day, like the PMO checkup;
- three human claims so the doing and waiting items show a holder.

The pack has no `in_review` status and no agent turn: the human is the only
person in the loop. `GET /api/now` answers the one pick — ITM-0002 wins on
the seed dates (overdue beats due-today, waiting-on-me and fits-minutes).

## Run

```bash
te demo focus --reset
# Run the printed demo shell export line in this terminal.
te validate --ws demo_focus
```

`te demo` copies this folder to `~/.teamengage/demos/focus/`, registers the
`demo_focus` workspace only in the isolated demo instance, and prints the
demo instance's team page link and shell export line.

The demo dates are fixed seed data. Refresh them when the demo becomes
old.

## Demo adaptations

The Focus pack is a document-type pack in a mixed-pack workspace
(`packs: [teamengage, focus]` — `teamengage` stays primary so kernel item
files keep their lifecycle). The same constraints demos/pmo/README.md names
apply:

1. **Pack-local work items.** Item, note and routine nodes are document
   nodes, not item files. A mixed-pack daemon still re-reads item files
   with the primary pack schema, so the document files carry
   `type: task|idea|schedule` as a compatibility shim. The document loader
   still exposes the live node as `item`, `note` or `routine`. The pack
   declares a narrow `task` shell type because the routine's spawn template
   may only name a primary-pack-safe type — the spawned item is a normal
   `task`, exactly like the PMO checkup.
2. **Status spellings.** The Focus words (inbox, to do, doing, waiting)
   live in the status `display.label`s; the stored status ids stay the
   kernel spellings (`draft`, `ready`, `in_progress`, `waiting`) so turns,
   parsing and the TE-0630 focus endpoint work unchanged. `in_review` is
   never declared — the human reviews their own work.
3. **Captures live in `captures/`, not `items/`.** `items/` is the kernel's
   own item-file scan; a document glob there would index every capture
   twice.
4. **The lifecycle moves are kernel actions.** Only kernel action names
   execute; the Focus words live in the transition `ui` hints. The human
   walks an item inbox → to do → doing → waiting → done (or dropped) with
   `te approve`, `te claim`, the focus `wait`/`park` ops, `te answer`,
   `te done`, `te drop`, `te draft` and `te undrop` — no agent and no
   review step anywhere.
