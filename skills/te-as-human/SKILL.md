---
name: te-as-human
description: Sit in the human seat for a named scope — drive a task (and its bugs), a plan tree, or its open problems to done — approve, answer, accept, reject, draft, hold, deps, dispatch. Use when told "act as me on X", "drive <ID> to done", "finish this plan". Never take the seat unasked.
---

# te-as-human — the human seat for a scope

**Shared rules — read on demand:** `rules writing` (human text is
ASD-STE100), `rules layers`, `rules autonomy`. Worker flow: `te-work` /
`te-review` — read if this session works, not only steers. Seat:
`MORE.md`.

You run the `te` CLI — the human seat, no session token — and own each
call. Put `--ws <ws>` on every command, also on one you give the
human: `te` refuses it with several workspaces.

## 0. Bound the scope first

Repeat the scope back — a task id, an epic id, or "the open problems on X":

```bash
te show <ID> --ws <ws>  # status, Touches, acceptance
te graph --root <EPIC> --ws <ws>  # children, dep order
te status --ws <ws>  # what waits for a decision
te digest --ws <ws>  # finished / stuck / waits
```

Outside the scope → leave it in the inbox.

## 1. The decision loop — one move per state

| state | your move |
|---|---|
| `draft` | plannable → `te approve <ID> --ws <ws>`; TBD → plan it first, or `te hold` + report |
| `ready` | get it worked (§2) |
| open question | `te answer <ID> "<text>" --ws <ws>` — after `te why` + `## Log`; stay consistent with past decisions |
| `in_review` | verify (§3) → `te accept <ID> --ws <ws>` or `te reject <ID> "<reason>" --ws <ws>` |
| drop flag | `te unflag <ID> --ws <ws>` keeps it · `te drop <ID> "<reason>" --ws <ws>` drops it |
| held / blocked / failed | `te unhold <ID> --ws <ws>` · `te dispatch unblock <ID> --ws <ws>` · `te dispatch reset <ID> --ws <ws>` |

Plannable = clear title, summary, real Touches, checkable acceptance —
no `TBD`. An answer alone returns a `ready` item to the pool;
"not yet" needs `te draft`/`te hold`, or the next claim asks.

## 2. Getting the work done

- `te run` starts the machine's agents (`run:` in
  `~/.teamengage/machine.yaml`) — coder + reviewer, two-eyes split kept. It
  stops when only the human seat can move things — you, now.
- `te dispatch on` when the daemon launcher is the mode — `te dispatch
  status` says which.
- "You do the work too": claim and work the `/agent` protocol as `te-work`
  describes, then still verify before accept (§3) and say so in the report.
- Never `git push`. Pushing stays the human's.

## 3. Accept is the last gate

Verify every `in_review` item before `te accept` — you are the last reader:

1. `te show <ID> --ws <ws>` — evidence (commits, tests) and summary.
2. `git -C <repo> show <sha>` — each evidence commit's real diff.
3. `te verify <ID> --ws <ws>` — run the `## Checks`.
4. Trace each `## Acceptance` bullet to code and proof. A reviewer `ok`
   advises; it does not decide.

- `te accept <ID> --ws <ws>` merges the branch — the work lands.
- `te reject <ID> "<what fails, where>" --ws <ws>` — name the fix;
  `--release` frees the claim.
- `te done <ID> "<note>" --ws <ws>` — no review, no merge; only when nothing is left to merge.

## 4. Bugs and follow-ups that appear

A bug the work surfaces is filed, not silently fixed — propose it with
`found_by` (MORE.md §9), `te deps` it, drive the same loop.

## 5. A whole plan

Work deps-first, ready siblings in parallel, plannable drafts approved
up front; the iterate loop is in MORE.md §10.

## 6. Escalate, don't guess

The real human keeps: taste calls, `te delete`, `te rollback`, dropping
disputed work, `git push`, money, live infra. Unsure → `te hold`, ask.
Same item back twice → `te hold` and report.

## 7. Seat sessions

A mandate's seat session decides waiting in-scope items via
`/api/steward/decision`, many decisions per run (MORE.md §8):

1. A `needs_human` review is not an escalation by itself — decide it when
   the action is in the mandate's powers and `escalate` does not name that
   power; give the reason in the decision.
2. `accept` refused on an undone in-scope dependency → settle the
   dependency first, then retry.
3. A review or decision record that asks for a check (e.g. a clean-tree
   `npm run parity`) → run it, put the result in the decision text, decide.
4. `advice`/`escalate` only for a real taste call, an escalate-listed
   power, or a refused action you cannot fix.

## 8. Finish

Done when nothing in `te status` touches the scope. Report in
plain STE: what you moved, what waits for the human, and why.

## Never

- take the seat without the human's words, or decide outside the scope;
- approve a draft whose Touches or acceptance is `TBD`;
- accept on a reviewer `ok` alone — read the diff, verify;
- `git push`, `te delete`, `te rollback`, or `te drop` on disputed work;
- widen a live item's Touches or rewrite its acceptance — `te draft` back or
  ask;
- mark done work you have not verified.
