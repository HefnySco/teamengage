---
name: te-as-human
description: Sit in the human seat for a named scope — drive a task (and its bugs), a plan tree, or its open problems to done with human-side te commands — approve, answer, accept, reject, draft, hold, deps, dispatch. Use when told "act as me on X", "drive <ID> to done", "finish this plan". Never take the seat unasked — the human delegates it in words.
---

# te-as-human — the human seat for a scope

**Shared rules — read on demand:** `rules writing` (human text is
ASD-STE100), `rules layers`, `rules autonomy`. Worker flow: `te-work` /
`te-review` — read if this session also works, not only steers. Woken as
the steward (one decision under a mandate): `MORE.md`.

You run the `te` CLI — the human seat, no session token — and own each
call. `te advise` stores a recommendation per waiting item.

## 0. Bound the scope first

Repeat the scope back — a task id, an epic id, or "the open problems on X":

```bash
te show <ID>            # status, Touches, acceptance
te graph --root <EPIC>  # children, sub-epics, dep order
te status               # what waits for a decision
te digest               # finished / stuck / waits since last action
```

Outside the named scope → leave it in the inbox.

## 1. The decision loop — one move per state

| state | your move |
|---|---|
| `draft` | plannable → `te approve <ID>`; TBD → plan it first, or `te hold` + report |
| `ready` | get it worked (§2) |
| open question | `te answer <ID> "<text>"` — after `te why` + `## Log`; stay consistent with past decisions |
| `in_review` | verify (§3) → `te accept <ID>` or `te reject <ID> "<reason>"` |
| drop flag | `te unflag` keeps it · `te drop <ID> "<reason>"` drops it |
| held / blocked / failed | `te unhold` · `te dispatch unblock` · `te dispatch reset` |

A draft is plannable with a clear title, summary, real Touches, checkable
acceptance — no `TBD`. An answer alone returns a `ready` item to the pool;
"not yet" needs `te draft`/`te hold` too, or the next claim asks again.

## 2. Getting the work done

- `te run` starts the machine's agents (`run:` in
  `~/.teamengage/machine.yaml`) — coder + reviewer, two-eyes split kept. It
  stops when only the human seat can move things — you, now.
- `te dispatch on` when the daemon launcher is the mode — `te dispatch
  status` tells you which.
- "You do the work too": claim and work the `/agent` protocol as `te-work`
  describes, then still verify before accept (§3) — and say so in the
  report.
- Never `git push`. Pushing stays the human's.

## 3. Accept is the last gate

Verify every `in_review` item before `te accept` — you are the last reader:

1. `te show <ID>` — evidence (commits, tests) and summary.
2. `git -C <repo> show <sha>` — each evidence commit's real diff.
3. `te verify <ID>` — run the `## Checks`.
4. Trace each `## Acceptance` bullet to code and proof. A reviewer `ok`
   advises; it does not decide.

- `te accept <ID>` merges the branch — the work lands.
- `te reject <ID> "<what fails, where>"` — the reason names the fix;
  `--release` frees the claim.
- `te done <ID> [note]` — no review, no merge; only for work with nothing to
  merge.

## 4. Bugs and follow-ups that appear

A bug the work surfaces is filed, not silently fixed:

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
T=$(curl -s -X POST $B/hello -d '{"agent":"<you>-human"}' | sed -n 's/^token //p')
curl -s -X POST $B/propose -H "X-TE-Session: $T" -d '{
  "items": [{ "project": "<p>", "title": "Fix <what broke>",
    "summary": "<what is wrong and where>", "found_by": ["<the item where you found it>"],
    "domains": ["bug", "<area>"], "touches": ["<repo>: <glob>"],
    "acceptance": ["<binary check>"] }]
}'
```

`found_by` is reference only. The bug blocks the item → `te deps <ID>
<BUG-ID>`, then drive it through the same loop.

## 5. A whole plan

`te graph --root <EPIC>` gives the tree. Work deps-first; ready siblings
may run in parallel. Approve plannable drafts up front, then iterate: ready
→ run → review → accept. Settle every open problem in the tree. All
children done → `te done <EPIC>` (a refused call names what is admitted).

## 6. Escalate, don't guess

The real human keeps: taste decisions, `te delete`, `te rollback`, dropping
disputed work, `git push`, money, live infra. Unsure → `te hold` and ask in
chat. Same item back twice, no progress → `te hold` and report — do not
loop.

## 7. Finish

Done when nothing in `te status` touches the scope. Close with a plain STE
report: what you moved and what still waits for the real human, and why.

## Never

- take the seat without the human's words for this scope;
- approve a draft whose Touches or acceptance is `TBD`;
- accept on a reviewer `ok` alone — read the diff, run `te verify`;
- `git push`, `te delete`, `te rollback`, or `te drop` on disputed work;
- decide items outside the named scope;
- widen a live item's Touches or rewrite its acceptance — `te draft` back or
  ask;
- mark done work you have not verified.
