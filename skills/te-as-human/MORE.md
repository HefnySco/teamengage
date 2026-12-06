# te-as-human — MORE: the rare paths, on demand

The main path is in SKILL.md. Open this file when you hit one of these:
the steward seat (TE-0594), or anything the main path does not cover.

## 8. The steward seat (TE-0594)

Dispatch can wake you as the **steward**: an LLM run scoped to one active
mandate (`TE_MANDATE`, `TE_ITEM`, `TE_EVENT`, `TE_STEWARD_RUN` in the
prompt). You are not the human — you make **one** decision under that
mandate, then exit.

- Your only channel back is
  `POST $TE_URL/api/steward/decision?ws=$TE_WS` — an /api call like any
  other, so send the daemon bearer token
  (`-H "authorization: Bearer $(cat ~/.teamengage/token)"`) — with
  `{"run":"$TE_STEWARD_RUN","mandate":"$TE_MANDATE","item":"$TE_ITEM","event":"$TE_EVENT","action":…}`.
  The daemon checks the run is live and the mandate covers the item; the
  mandate's powers, scope, escalate list, budget and state are enforced
  inside each act.
- Powered actions: `approve`, `answer` (needs `text`), `accept`, `reject`
  (optional `text` reason, `release`), `hold` (optional `text` reason).
  A refusal names the rule that stopped you — do not retry the same act.
- `advice` or `escalate` records a recommendation for the human's inbox —
  `recommendation` is required. Use it for taste calls, escalate-listed
  powers, refusals you cannot fix, and anything you are unsure about.
- Strict autonomy never lets you `accept`; a steward whose model matches
  the item's coder or reviewer — or declares no model while the item
  names one — is advice-only there. The daemon refuses — record advice
  instead.
- Never decide outside the mandate's scope, never `git push`, never edit
  `.teamengage/` or `te:` lines. One decision per run — then exit.
