# Focus demo

This demo is a personal "what do I do now" tool for one person. The Focus
pack is the workspace's only pack (`packs: [focus]`) — it stands alone,
with no Forge pack under it (TE-0647).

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

The Focus pack is a document-type pack and the workspace's only pack
(`packs: [focus]` — TE-0647 made it stand alone; it is also the daemon's
module pack). The document files carry their own `type: item|note|routine`
spellings — the mixed-pack `task`/`schedule` shims are gone.

1. **Pack-local work items.** Item, note and routine nodes are document
   nodes the pack's `files:` globs index. The routine's spawn template
   names `item` — the only work type the pack declares — and the spawned
   node lands as an item file under `items/`, exactly like the PMO
   checkup's spawned task.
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
