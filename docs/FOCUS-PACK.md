# FOCUS-PACK.md — the personal "what do I do now" pack

The Focus pack is a personal task tool for one person — the human is the
only actor, no status ever passes through `in_review`, and every move is
a human-gated kernel action. It ships standalone: `demos/focus/` is a
workspace whose only pack is `packs: [focus]` (TE-0647), and the pack is
also the daemon's module pack, so its document files carry their own
type spellings with no Forge shim.

Run the demo: `te demo focus --reset`, then `demos/focus/SCRIPT.md`
walks the whole flow. `demos/focus/README.md` lists the seeded bank.

## Types

The pack declares four types — two claimable-side documents (`item`,
`note`) and two entity cards (`person`, `conversation`).

### item — `captures/*.item.md`

One captured thing to do or answer. `title` alone is a valid item; a
one-line capture lands in the inbox (`draft`). The personal fields sit
beside the kernel's: `for` (who it waits on), `about_person` (who it
concerns), `role`, `size`, `due`, `priority`, `start_on`, `repeat`,
`context`, `source`. A `repeat: 1d`-style cadence spawns the next
occurrence at done — `repeated_at` is the exactly-once witness
(TE-0648). Statuses are the kernel spellings with Focus display labels:
inbox / to do / doing / waiting / done / dropped. `claim` is the
"focus" lever — the human claims their own item.

### note — `notes/*.note.md`

A quick note — never worked, one status (`ready`). The close-time
"Anything to remember?" link stores its `about` item; the item lists it
in `remembered` (TE-0631).

### person — `people/*.person.md` (TE-0695)

A card for who an item is for or waits on — never claimed, an entity
document. Fields:

- `id` — `PER-NNNN`.
- `name` — the display name.
- `keys` — the resolution keys: the name's aliases and email addresses.
  A `for`, `about_person` or `participants` string written as a name or
  an address resolves to the same card; an unknown string stays plain.
- `relation` — `manager | colleague | customer | friend | family |
  other`.
- `weight` — how heavy this person's asks are; the heavier participant
  ranks a `needs_reply` conversation higher in the reply queue.
- statuses `draft | ready` — `draft` lets the conversation capture land
  an unknown sender in the inbox as a half-made card; the human
  confirms or drops it.

Reverse facets on the person page: `they_owe_me` ("They owe me") lists
items `for:` this person, `i_owe_them` ("I owe them") lists items
`about_person:` them, `conversations` lists the threads they join.

### conversation — `conversations/*.conversation.md` (TE-0697)

A captured thread — a pasted chat, one `.eml`, or one thread of an
`.mbox` — lands as the document file plus a `.transcript.md` sidecar
that keeps the raw words. Fields:

- `kind` — `email | chat | meeting | call`.
- `participants` — the people in it; each captured address or display
  name resolves against person keys, so a conversation is in scope for
  every person in it. An address no card knows captures one draft
  person in the inbox instead.
- `source` — the provenance string (paste, filename, mail box).
- `reply_by` — the answer-by date; editable, and a `needs_reply` thread
  joins the Now? pick with `reply_by` read as its due date (TE-0699).
- `state` — who answers next: `needs_reply | waiting_on_them | closed`
  (editable); `needs_reply` rows feed the reply queue.

`POST /api/focus/conversations` captures `{text}` (paste or `.eml`) or
`{path}` (`.eml` / `.mbox` file). `GET /api/focus/conversations` lists
the strip; `GET /api/focus/conversations/:id/transcript` serves the
sidecar. An item's `source:` field names the conversation a digest
sliced it from — the conversation's `asks` reverse facet lists them.

## The digest (TE-0698)

`skills/te-focus-digest` (digest.mjs) is the slicing agent: it reads one
conversation's input with `GET /agent/focus_digest/<id>`, calls the
workspace's model, and posts the slice back with
`POST /agent/focus_digest/<id>`. The daemon writes the files: the
`## Summary` on the conversation, one dated `## Timeline` record line on
each participant's person card, draft ask items in the inbox
(`for`/`about_person` plus `source:` back to the thread — the human
confirms or drops; nothing lands approved), and `state` for who answers
next. A `## Digest` witness line makes a second run a no-op.

### Privacy — which model slices

The model setting lives in `workspace.yaml`:

```yaml
digest_model: claude      # absent = the local teaboy endpoint
digest_endpoint: http://… # teaboy only, default http://localhost:8080/v1/chat/completions
digest_command: claude -p # claude mode only, split on whitespace and run
```

- **Local (default).** The script POSTs one OpenAI-style chat request
  to the teaboy llama-server on the host (`model.endpoint` in the input
  reply). Nothing leaves the machine.
- **`digest_model: claude`.** The script runs `digest_command` with the
  prompt on stdin. The remote model receives the participant names, the
  whole raw transcript and the output instructions — the full slice
  leaves the host. Set it only for threads that may leave the machine.

## The reply queue and the ask box (TE-0699)

`GET /api/focus/replies` ranks the `needs_reply` threads by the pack's
`reply:` rules, each row with its one-line reason:

```yaml
reply: [reply_overdue, reply_due_today, person_weight, blocks_my_item, wait_age]
```

An overdue or due-today `reply_by` first, then the heaviest resolved
participant's `weight`, a thread that blocks one of my open items, then
the longest wait. A pack that declares no `reply:` key gets the kernel's
default order.

The ask box (`GET /api/focus/ask?q=…`) answers off the same data:

- "What do I need from \<names\>?" — `for:` strings of waiting items,
  grouped per person, oldest first (TE-0696).
- "What do I owe \<name\>?" — `about_person` items of mine.
- "Who should I answer first?" — the reply queue's first row.
- "Which emails must I answer today?" — `needs_reply` rows due today or
  overdue.

## Now? picks

`GET /api/now` merges replies into the item pick through `reply_by`: an
overdue reply outranks an overdue item, and behind it the item order
stays — marked priority first (now before soon before later), a future
`start_on` stays out, then overdue, due today, waiting on me, and what
fits the minutes.
