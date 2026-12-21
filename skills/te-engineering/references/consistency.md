# Consistency check — report conflicting decisions with source references

A read-only procedure for the engineering skill. It compares what the
design documents say about the same subject in the same generation and
revision. It reports stale questions, real conflicts, proposals and
genuine unknowns. It never changes a document. The kernel does no
semantic judgment: this procedure is agent work over MCP reads only.

## Inputs

- A scope: one workspace, one generation or revision of the design.
  Generations are separate scopes. A statement in generation 2 never
  contradicts a confirmed decision in generation 1.
- The document nodes of that scope: App documents and design documents
  that the pack exposes as document nodes.

## Steps

1. **List the documents.** Find the document nodes in scope with the
   read tools (`query`, `brief`). Each document node brief prints a
   `document:` line with the path and the section count, then one
   folded block per `## ` section.
2. **Read each section.** Request the full text of a section with
   `brief <id> more=<section-slug>`. A repeat brief omits unchanged
   text; `full: true` restores the complete overview. Read every
   section that can hold a statement about a subject: `Design status`,
   `Technology`, `Open decisions`, `Data model`, `Provides`, `Uses` and
   any profile section the pack declares.
3. **Collect statements.** For each subject (for example "web UI
   library", "middleware runtime", "production database engine"),
   list every statement about it. Give each statement:
   - a class: `confirmed`, `proposed`, `candidate`, `open-question` or
     `unknown`;
   - a citation: the document path and the `## ` section heading, for
     example `apps/web.app.md#Technology`.
4. **Compare inside the scope.** Compare only statements about the same
   subject in the same generation:
   - a `confirmed` decision plus an `open-question` that the decision
     already answers → a **stale question**. Report it. The decision
     stays; the report does not delete or rewrite the question.
   - two `confirmed` decisions that disagree → a **conflict**. Report
     both citations.
   - a `proposed` or `candidate` statement next to a `confirmed`
     decision → **no contradiction**. A candidate is not a decision.
   - a subject with no confirmed decision → **unknown**. Report
     `insufficient evidence` and name what is missing. Do not invent an
     answer.
   - statements in a different generation or revision → **out of
     scope**. Do not compare them.
5. **Report.** Emit the report in the format below. The check is
   read-only: no document edit, no task creation, no state change. Run
   it again on unchanged inputs and get the same report.

## Report format

```text
consistency report — <scope name> — generation <n|current>

subject: <subject>
  decision: <confirmed statement> — <doc>#<section>
  stale: "<question text>" — <doc>#<section>
  conflict: none | <doc>#<section> vs <doc>#<section>
  unknown: <what stays undecided> — insufficient evidence
```

One block per subject. Cite the document and both section locations for
every stale question or conflict: the section that holds the confirmed
decision and the section that holds the stale question or the opposing
statement.

## Evaluation set

`test/fixtures/engineering/consistency/` holds a synthetic Ticketing
evaluation set. `documents/` carries the inputs; `expected/` carries
the report a correct run produces. `README.md` there maps each fixture
to the acceptance rule it exercises.
