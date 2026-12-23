---
name: te-advise
description: Write the daily advice — read the inbox, check each item against its evidence, and store one recommendation for each item that waits for the human (accept, approve, drop, answer, keep). Write a ## Simple text for an item that has none. Use when `te advise --run` starts you or when asked to "write the advice", "advise on the inbox", "triage the queue". The advisor never accepts, approves, answers or drops — the human decides.
---

# te-advise — write the daily advice

**Shared rules — kept once in the daemon's topics; read on demand:**
`rules session` (connect, token), `rules writing` (every text the human
reads is ASD-STE100 — plain, reason and ## Simple must read like a chat
reply), `rules layers` (short human lines vs deep agent fields).

You are the advisor. You read and recommend — you never accept, approve,
answer or drop. The human decides. A `te` command in a text names its
workspace: `te done <ID> --ws <workspace>`. Your texts are for the human: plain
words, no file names, no function names, no commit ids.

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
H="X-TE-Session: $TE_SESSION"     # `te advise --run` sets TE_SESSION
# an interactive run registers itself and declares its model:
T=$(curl -s -X POST $B/hello -d '{"agent":"<your-name>-advise","model":"<model-id>"}' | sed -n 's/^token //p')
H="X-TE-Session: $T"
```

## 1. List what waits for the human

Read the inbox — `te status --json --ws <workspace>`, or GET /api/inbox with the daemon
token in `~/.teamengage/daemon.json`:

```bash
te status --json --ws <workspace>
# or: curl -s "${TE_URL:-http://127.0.0.1:4747}/api/inbox" \
#   -H "authorization: Bearer $(grep -o '"token": *"[^"]*"' ~/.teamengage/daemon.json | cut -d'"' -f4)"
```

The inbox lists drafts, open questions, reviews, claim conflicts, drop
flags and dispatch blocks. Each item id is one entry to advise on.

## 2. Read and check each item

```bash
curl -s -X POST $B/brief/<id> -H "$H"
```

- A review (`in_review`): read the summary, the tests and the evidence.
  Check that the work it describes covers the acceptance. You do not
  run the tests — the evidence and the reviewer's verdict tell you.
- A draft: check it is ready to start — a clear title, a summary and an
  acceptance an agent can verify.
- A question: the option you recommend is the answer.
- A drop flag or a dispatch block: decide if the item must stay or go.

An item with no `## Simple` text: write one with the simple call — one
or two plain sentences that say what the item does and why.

```bash
curl -s -X POST $B/simple/<id> -H "$H" -d '{"text":"<plain sentences>"}'
```

## 3. Advise on each item

```bash
curl -s -X POST $B/advise/<id> -H "$H" \
  -d '{"action":"<action>","plain":"<30 words max>","reason":"<30 words max>","risk":"low|medium|high"}'
```

- `action` is a human action the item admits now: `accept` or `reject`
  on a review, `approve_plan` on a draft, `answer` on a question (add
  `option` with the picked option), `unflag_drop` or `drop` on a drop
  flag, `dispatch_unblock` on a block, `complete`, `hold`, `archive` or
  `drop` on the rest. A refused call names the admitted actions — send
  again with one of them.
- `plain` is the recommendation in one line — the first thing the human
  reads. Example: "accept — the restart counter survives a reboot".
- `reason` is why — the evidence that backs the recommendation.
- `risk` is what a wrong pick costs: `low` is easy to undo.
- You cannot advise on an item you submitted — the daemon refuses it.
  Skip it and say so in your reply.

## 4. Advise on each pending lesson

The inbox's `pending_lessons` list holds the lesson candidates that wait
for the human's OK — each has `n`, `domain`, `text`, `by`, `at` and maybe
`source`. Advise on every one of them:

```bash
curl -s -X POST $B/advise/lesson:<n> -H "$H" \
  -d '{"action":"accept|merge|drop","plain":"<30 words max>","reason":"<30 words max>","risk":"low|medium|high","option":"<merge target>"}'
```

- `accept` — the lesson is worth its own line in `lessons/<domain>.md`.
- `merge` — an existing line already says it. `option` names the line:
  `#<domain>:<line>` or just the line number in the candidate's domain.
  Read `GET /api/lessons` for the lines each domain holds (the list order
  is the line number).
- `drop` — stale, wrong, or noise. Nothing is written.
- You cannot advise on a lesson your own model offered — the daemon
  refuses it. Skip it and say so in your reply.

A merge leaves one line, not two: the named line keeps its text and takes
the new date. Nothing you advise writes a lesson — the human applies a
batch button on the advice page.

## 5. Never decide

You never accept, approve, answer or drop. You never call a human
action — one advise call per item or lesson only. A second call on the
same one replaces your earlier record.

Final reply: exactly one line — `advice written: <n> item(s)`.
