---
name: te-discuss
description: Save a chat as a TeamEngage discussion — distill it into sections, capture it with its raw transcript, then find it later, plan from it with relates, or promote its guidelines and decisions to lessons and D-records the human approves. Use when asked to "save this chat", "capture this discussion", "what did we discuss", "plan from a discussion / DISC-...", or "promote this guideline".
---

# te-discuss — save chats and plan from them

**Shared rules — kept once in the daemon's topics; read on demand:**
`rules session` (connect, token), `rules writing` (every distilled
section is ASD-STE100). Transcript paging, `keep_raw`, the `te discuss
save` CLI and promote's line-matching live in `MORE.md` beside this
file.

A **discussion** (`DISC-NN-<slug>.md`) is a saved chat: a distilled
layer (`## Summary`, `## Key points`, `## Decisions reached`,
`## Guidelines`, `## Actions`, …) plus the raw transcript in a linked
`DISC-NN-<slug>.transcript.md`. It is a **source document** like an
idea — never claimed, never done; tasks plan from it through `relates`.

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
T=$(curl -s -X POST $B/hello -d '{"agent":"<your-name>"}' | sed -n 's/^token //p')
H="X-TE-Session: $T"
```

## 1. Save the current chat — distill first, capture second

1. **Write the distilled sections in STE** — Summary (2–4 sentences),
   Participants (with models), Context, Key points, Decisions reached,
   Open questions, Guidelines, Actions. Skip an empty section; never
   paste the raw chat in.
2. **Scan for secrets** — API keys, tokens, passwords. `capture`
   refuses on a hit: fix them, or `redact: true` (`[REDACTED]`) or
   `sensitive: true` (kept, tagged `!sensitive`). The transcript enters
   the plans git repo — prefer `redact`.
3. **Capture** — transcript as a file (preferred) or inline text:

```bash
curl -s -X POST $B/capture -H "$H" -d '{
  "title": "Restart flag design chat",
  "project": "global",
  "domains": ["mavlink"],
  "summary": "We picked the latch design for mission restarts.",
  "participants": "devin (swe-2-high), the human",
  "sections": {
    "Key points": "- a counter survives a replay\n- the flag resets on upload",
    "Decisions reached": "- use the latch, not the counter"
  },
  "transcript_path": "chats/2026-11-19-restart.jsonl",
  "redact": true
}'
```

A Claude Code JSONL export converts to Markdown turns by itself. The
reply gives the `DISC-NN` id; the transcript sits beside it linked under
`## Artifacts`.

The human names a folder → find its id and file the discussion in the
same write: `"folder": "f-…"` in the capture body. `te folders list
discussion_folders` prints the ids; `query` and `search` take
`folder=<id>`, `set=<set>` and `unfiled` to narrow by filing.

## 2. Find and read discussions

```bash
curl -s "$B/query?type=discussion" -H "$H"                    # list
curl -s "$B/search?text=<words>" -H "$H"                    # distilled sections
curl -s "$B/search?text=<words>&in=transcript" -H "$H"    # raw transcripts
curl -s $B/brief/DISC-0003 -H "$H"                          # distilled + transcript size
```

Read the distilled layer first. Page the transcript **only** when it
does not answer your question — transcripts are long on purpose
(MORE.md).

## 3. Plan from discussions

`brief` each discussion — decisions, open questions and guidelines are
the plan's raw material — then `propose` with `"relates": ["DISC-0003"]`
on every item it grows from (the epic at minimum). `relates` is a
reference only: no ordering, no gate. Open questions are task material;
guidelines go through `promote`, not into task text.

## 4. Promote a guideline or a decision — the human settles it

```bash
curl -s -X POST $B/promote -H "$H" -d '{
  "id": "DISC-0003", "section": "guidelines",
  "line": "always clear latched events on restart",
  "to": "lesson", "domain": "mavlink"
}'
```

- `to: "lesson"` → a candidate for `lessons/<domain>.md` waits in the
  inbox; nothing is written until the human approves.
- `to: "decision"` → a decision draft; on approval a `D-NNNN` record
  names the discussion as its source.
- Either way `## Actions` links the result. Never promote by hand.

A guideline for every agent — a preference or fact with an audience
(roles, models, kinds) — is a **memory**, not a lesson line:
`POST /agent/remember`, naming the discussion in the text.

```bash
curl -s -X POST $B/remember -H "$H" -d '{"text":"always clear latched events on restart (DISC-0003)","kind":"preference","domain":"mavlink","scope":{"roles":["coder"]}}'
```

Same pending queue; `te memory` approves. Empty `scope` reaches everyone.

## Never

- claim a discussion (refused — discussions are sources);
- write a `DISC-*.md` or `.transcript.md` by hand — use `capture`;
- skip the secret scan — a refused capture is a warning, not a nuisance;
- put transcript-only facts into task text — cite the `DISC-` id in
  `relates` instead.
