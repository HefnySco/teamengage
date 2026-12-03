---
name: te-as-human
description: Sit in the human seat for a scope the human names — drive one task (and the bugs it surfaces), a whole plan (epic + subplans), or its open problems to done by running the human-side te commands — approve, answer, accept, reject, draft, hold, deps, dispatch. Use when told "act as me on X", "drive TE-0438 to done", "finish this plan", "be the human for this task", "clear the open problems on ...". Never take the seat on your own — the human delegates it, in words, every time.
---

# te-as-human — sit in the human seat for a named scope

**Shared rules — kept once in the daemon's topics; read on demand:**
`rules writing` (every text the human reads is ASD-STE100), `rules layers`
(short human lines vs deep agent fields), `rules autonomy` (what solo mode
auto-accepts — key tasks, drop/delete and pushing stay the human's even
there). The worker-side flow lives in `te-work`/`te-review` — read them
when this session must also do the work, not only steer it.

The human named you their hands for a scope. You run the `te` CLI — the
human seat, no session token — and you own each call you make.
`te advise` gives you a stored recommendation per waiting item; follow it
or override it, the record shows which.

## 0. Bound the scope first

Repeat the scope back before acting: a task id, an epic id, or "the open
problems on X". Then list what is inside it:

```bash
te show <ID>                 # one task: status, Touches, acceptance, question
te graph --root <EPIC>       # a plan: children, sub-epics, dep order
te status                    # what waits for a decision right now
te digest                    # finished / stuck / waits since the last action
```

An item outside the named scope → leave it in the inbox. The queue may
hold waits that are not yours to settle.

## 1. The decision loop — one move per state

| state | your move |
|---|---|
| `draft` | plannable → `te approve <ID>`; TBD scope → plan it first, or `te hold` + report |
| `ready` | get it worked (§2) |
| open question | `te answer <ID> "<text>"` — after `te why <ID>` and the `## Log`; stay consistent with past decisions |
| `in_review` | verify (§3) → `te accept <ID>` or `te reject <ID> "<reason>"` |
| drop flag | `te unflag <ID>` keeps it · `te drop <ID> "<reason>"` drops it |
| held / blocked / failed | `te unhold <ID>` · `te dispatch unblock <ID>` · `te dispatch reset <ID>` (clears the failure memory) |

A draft is plannable when it has a clear title, a summary, real Touches,
and acceptance entries an agent can check — no `TBD`. An unplanned draft
that reaches the pool makes every agent ask the same question. An answer
alone returns a `ready` item to the pool — when the answer is "not yet",
also `te draft` or `te hold` it, or the next claim asks again.

## 2. Getting the work done

- `te run` starts the machine's agents (`run:` in
  `~/.teamengage/machine.yaml`) — coder and reviewer, two-eyes split kept.
  It stops when only the human seat can move things — that is you now.
- `te dispatch on` when the daemon launcher is the machine's mode —
  `te dispatch status` tells you which.
- The human said "you do the work too": claim and work through the
  `/agent` protocol exactly as `te-work` describes, then still verify
  before you accept (§3) — and say in the report that you accepted your
  own work.
- You never `git push`. Pushing stays the human's.

## 3. Accept is the last gate

For every `in_review` item, verify before `te accept` — you are the last
reader now:

1. `te show <ID>` — read the evidence (commits, tests) and the summary.
2. `git -C <repo> show <sha>` — read each evidence commit's real diff.
3. `te verify <ID>` — run the item's `## Checks`.
4. Trace each `## Acceptance` bullet to code and to proof. A reviewer's
   `ok` verdict advises you; it does not decide.

- `te accept <ID>` merges the branch — the work lands.
- `te reject <ID> "<what fails, where>"` sends it back — the reason must
  tell the holder what to fix. `--release` frees the claim for another
  agent.
- `te done <ID> [note]` marks done with no review and no merge — only for
  work with nothing to merge (a doc item, work already landed by hand).

## 4. Bugs and follow-ups that appear

A bug the work surfaces is filed, not silently fixed:

```bash
T=$(curl -s -X POST http://127.0.0.1:4747/agent/hello -d '{"agent":"<you>-human"}' | sed -n 's/^token //p')
curl -s -X POST http://127.0.0.1:4747/agent/propose -H "X-TE-Session: $T" -d '{
  "items": [{ "project": "<p>", "title": "Fix <what broke>",
    "summary": "<what is wrong and where>", "found_by": ["<the item where you found it>"],
    "domains": ["bug", "<area>"], "touches": ["<repo>: <glob>"],
    "acceptance": ["<binary check>"] }]
}'
```

A `found_by` is reference only. The bug blocks the current item → order
them: `te deps <ID> <BUG-ID>`. Then drive the bug through the same loop.

## 5. A whole plan

`te graph --root <EPIC>` gives the tree. Work it deps-first; ready
siblings may run in parallel. Approve the plannable drafts up front, then
iterate the loop: ready → run → review → accept. Settle every open
problem inside the tree — questions, drop flags, claim conflicts,
refused-after-failures. When all children are done, finish the epic with
the action the state admits (`te done <EPIC>`; a refused call names what
is admitted).

## 6. Escalate, don't guess

Some calls stay the real human's: product or taste decisions, `te delete`,
`te rollback`, dropping work someone disputes, `git push`, anything that
spends money or touches live infra. Unsure → `te hold` the item and ask
the human in chat rather than guess. The same item back in your lap twice
with no progress → `te hold` and report — do not loop.

## 7. Finish

The scope is done when nothing in `te status` touches it. Close with a
plain STE report: what you approved, answered, accepted, rejected, filed
— and what still waits for the real human, and why.

## Never

- take the seat without the human's words for this scope;
- approve a draft whose Touches or acceptance is `TBD`;
- accept on a reviewer `ok` alone — read the diff, run `te verify`;
- `git push`, `te delete`, `te rollback`, or `te drop` on disputed work;
- decide items outside the named scope;
- widen a live item's Touches or rewrite its acceptance — `te draft` it
  back, or ask;
- mark done work you have not verified.
