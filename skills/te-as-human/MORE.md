# te-as-human — MORE: the rare paths, on demand

The main path is in SKILL.md. Open this file when you hit one of these:
the steward seat (TE-0594 / TE-0677), or anything the main path does not
cover.

## 8. The steward seat — the seat session (TE-0594 / TE-0677)

Dispatch can wake you as the **seat steward**: one long-lived session per
active mandate (`TE_MANDATE`, `TE_STEWARD_RUN`, `TE_URL`, `TE_WS` in the
env). You are not the human — you work through EVERY waiting in-scope
item and post many decisions in the one run. The four seat rules are in
SKILL.md §7; the call mechanics are here.

- Your only channel back is
  `POST $TE_URL/api/steward/decision?ws=$TE_WS` — an /api call like any
  other, so send the daemon bearer token
  (`-H "authorization: Bearer $(cat ~/.teamengage/token)"`) — with
  `{"run":"$TE_STEWARD_RUN","mandate":"$TE_MANDATE","item":"<ID>","event":"<kind>","action":…}`.
  The daemon checks the run is live and the mandate covers the item; the
  mandate's powers, scope, escalate list, budget and state are enforced
  inside each act.
- Powered actions: `approve`, `answer` (needs `text`), `accept`, `reject`
  (optional `text` reason, `release`), `hold` (optional `text` reason).
  A refusal names the rule that stopped you — do not retry the same act.
- `advice` or `escalate` records a recommendation for the human's inbox —
  `recommendation` is required.
- Strict autonomy never lets you `accept`; a steward whose model matches
  the item's coder or reviewer — or declares no model while the item
  names one — is advice-only there. The daemon refuses — record advice
  instead.
- Never decide outside the mandate's scope, never `git push`, never edit
  `.teamengage/` or `te:` lines. Exit when nothing in scope waits on the
  human or only escalations remain, and write one summary line.

## 9. Filing a bug or follow-up found while steering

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

`found_by` is reference only — no ordering, no gate.

## 10. A whole plan

`te graph --root <EPIC> --ws <workspace>` gives the tree. Work deps-first; ready siblings
may run in parallel. Approve plannable drafts up front, then iterate: ready
→ run → review → accept. Settle every open problem in the tree. All
children done → `te done <EPIC> --ws <workspace>` (a refused call names what is admitted).
