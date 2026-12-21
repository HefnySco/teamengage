---
name: te-engineering
description: Read-only engineering analysis over TeamEngage document nodes — App design sections, decisions, artifacts and consistency reports with source citations. Use for questions about the design state of Apps, conflicting or stale decisions, and evidence behind a design claim. Full procedure lands with the skill task; this file is the catalog entry.
---

# te-engineering — read-only engineering analysis

Answers design questions from the document nodes a pack exposes, with a
citation for every claim. It reads only: no document edits, no task
creation, no state change.

## Consistency check

`references/consistency.md` holds the repeatable read-only procedure
that compares statements about the same subject and generation, reports
stale questions and real conflicts with document and section citations,
and marks undecided subjects as insufficient evidence.

## Rules

- Use the TeamEngage MCP read tools only (`query`, `brief`, `more=`,
  `full`). No local file inspection, no remote action.
- Cite the document and the `## ` section for every statement.
- Keep confirmed decisions, proposals, candidates, open questions and
  unknowns separate. Never invent an answer for an undecided subject.
- Report inaccessible information explicitly.
