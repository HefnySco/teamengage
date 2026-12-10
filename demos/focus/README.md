# Focus demo

This demo is a personal "what do I do now" tool for one person. The Focus
pack is the workspace's only pack (`packs: [focus]`) — it stands alone,
with no Forge pack under it (TE-0647).

The bank has:

- eight items (`captures/ITM-*.item.md`) covering every lane: one in the
  inbox due today, one overdue "to do", one "doing", two "waiting" (one on
  the human, one on Sara), one done, one dropped, and one daily repeating
  item (`ITM-0008` — a `repeat: 1d` cadence spawns the next occurrence
  when it finishes, TE-0648);
- one note (`notes/NOT-0001.note.md`) — a quick capture that never enters
  the lifecycle;
- two persons (`people/PER-*.person.md`) — Sara (colleague) and Omar
  (manager). A `for` string on an item resolves against a person's keys
  (its name, aliases and email addresses): ITM-0005's `for: Sara` links
  to Sara's card. `about_person` names the person an item of mine
  concerns — ITM-0009's `about_person: Sara` lands on Sara's card under
  "I owe them", while items waiting on her list under "They owe me";
- three human claims so the doing and waiting items show a holder.

The pack has no `in_review` status and no agent turn: the human is the only
person in the loop. `GET /api/now` answers the one pick — ITM-0002 wins on
the seed dates (priority marks rank first, a future `start_on` stays out,
then overdue beats due-today, waiting-on-me and fits-minutes).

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
module pack). The document files carry their own `type: item|note`
spellings — the mixed-pack `task`/`schedule` shims are gone.

1. **Pack-local work items.** Item and note nodes are document nodes the
   pack's `files:` globs index. A repeating item carries `repeat` — the
   item type's `repeats` construct (TE-0648) spawns one fresh item of the
   same type when the node lands on a terminal status, shifting its
   `start_on`/`due` dates one cadence forward.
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
