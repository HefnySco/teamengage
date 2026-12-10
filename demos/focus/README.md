# Focus demo

This demo is a personal "what do I do now" tool for one person. The Focus
pack is the workspace's only pack (`packs: [focus]`) — it stands alone,
with no Forge pack under it (TE-0647).

The bank has:

- twelve items (`captures/ITM-*.item.md`) covering every lane: one in the
  inbox due today, one overdue "to do", one "doing", three "waiting" (one
  on the human, one on Sara, one on Layla), one done, one dropped, one
  daily repeating item (`ITM-0008` — a `repeat: 1d` cadence spawns the
  next occurrence when it finishes, TE-0648), and two confirmed asks the
  digests raised — `ITM-0010` for Layla and `ITM-0012` for Omar, each
  carrying `about_person` plus a `source` back to its thread;
- one note (`notes/NOT-0001.note.md`) — a quick capture that never enters
  the lifecycle;
- three persons (`people/PER-*.person.md`) — Omar (manager, weight 5),
  Sara (colleague, weight 4) and Layla (friend, weight 2). A `for` string
  on an item resolves against a person's keys (its name, aliases and
  email addresses): ITM-0005's `for: Sara` links to her card, ITM-0011's
  `for: Layla` to hers. `about_person` names the person an item of mine
  concerns — ITM-0009's `about_person: Sara` lands on her card under "I
  owe them", while items waiting on a person list under "They owe me";
- four conversations (`conversations/CON-*.conversation.md`, each with a
  `.transcript.md` sidecar holding the raw words): two email threads —
  Sara's roadmap deck (`needs_reply`, overdue, so it leads the reply
  queue and the Now? pick) and Omar's steering notes — the Saturday-hike
  chat with Layla, and the roadmap 1:1 minutes with Omar (already
  digested — its `## Digest` witness makes a rerun a no-op, and the
  slice wrote the `## Timeline` line on Omar's card plus the confirmed
  ITM-0012 ask). `state` tracks who answers next: `needs_reply`,
  `waiting_on_them` or `closed`;
- no claims — the script's own `te claim` makes a live one, so no seeded
  claim goes stale on validate.

`POST /api/focus/conversations` captures a pasted thread, an `.eml` or an
`.mbox` — addresses resolve onto person keys and an address no card knows
lands one draft person in the inbox per capture. `skills/te-focus-digest`
(digest.mjs) slices one conversation through `/agent/focus_digest`: the
`## Summary` on the conversation, one dated `## Timeline` line on each
participant's card, draft asks in the inbox (`for`/`about_person` plus
`source` back to the thread) and `state`. A second run is skipped by the
`## Digest` witness.

The slicing model is local by default — an OpenAI-style chat call to
`digest_endpoint` (default the teaboy llama-server at
`http://localhost:8080/v1/chat/completions`), so nothing leaves the host.
`digest_model: claude` in `workspace.yaml` runs `digest_command` (default
`claude -p`) instead: the participant names, the whole raw transcript and
the output instructions go on stdin to the remote model — set it only for
threads that may leave the machine.

`GET /api/focus/replies` ranks the `needs_reply` threads by the pack's
`reply:` rules — an overdue or due-today `reply_by` first, then the
heaviest resolved participant's `weight`, a thread that blocks one of my
open items, then the longest wait; each row carries its one-line reason
and a reply joins the Now? pick with `reply_by` read as its due date.
The ask box (`GET /api/focus/ask`) answers "What do I need from
\<names\>?", "What do I owe \<name\>?", "Who should I answer first?" and
"Which emails must I answer today?" off the same data.

The pack has no `in_review` status and no agent turn: the human is the only
person in the loop. `GET /api/now` answers the one pick — CON-0001 wins on
the seed dates (an overdue reply joins the pick through `reply_by`;
behind it the order is priority marks first, a future `start_on` stays
out, then overdue beats due-today, waiting-on-me and fits-minutes).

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
