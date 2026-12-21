# Consistency evaluation set

Synthetic Ticketing documents for the read-only consistency procedure in
`skills/te-engineering/references/consistency.md`. The set is data for
the engineering skill tests; it is not loaded by the pack index.

## Layout

- `documents/` — the inputs. App documents use the `apps/*.app.md`
  shape (frontmatter plus `## ` sections). The generation note and the
  candidate note are plain design documents.
- `expected/consistency-report.md` — the report a correct run of the
  procedure produces for scope "ticketing, generation 1".

## What each fixture exercises

- `ticketing-web.app.md` — confirmed Preact and Node.js choices plus
  the obsolete question "Which technology implements the Web App?" in
  `## Open decisions`. Also carries React as an unapproved candidate.
- `ticketing-middleware.app.md` — confirmed Node.js choice plus the
  obsolete question "Which technology implements the Middleware?".
- `ticketing-database.app.md` — SQLite confirmed for tests, the
  production engine (PostgreSQL or MySQL) and the schema left open.
- `ticketing-generation-2.md` — a different generation with proposed
  different technology. It must produce no contradiction against the
  generation 1 confirmations.
- `ticketing-react-candidate.md` — an unapproved candidate proposal. It
  must produce no contradiction against the confirmed Preact decision.

## Rules the expected report encodes

- Every stale question cites the document and both section locations:
  the `## ` section with the confirmed decision and the `## ` section
  with the question. The decision is preserved, not removed.
- An undecided subject reports `insufficient evidence`, never an
  invented answer.
- A candidate or proposal is not a contradiction.
- A different generation is out of scope.
