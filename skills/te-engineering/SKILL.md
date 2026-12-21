---
name: te-engineering
description: Read-only engineering analysis over TeamEngage document nodes — App design sections, decisions, artifacts, design-file references and consistency reports with source citations. Use for design-state, confirmed-choice, proposal, open-question, consumer and evidence-gap questions. TeamEngage MCP read tools only; no claims, edits or state changes.
---

# te-engineering — read-only engineering analysis

Answer a design question from TeamEngage itself. This skill reads only. It never claims an item, writes a note, creates a task, edits a document or changes state.

## 1. Fix the scope

- Scope is the workspace plus the focused Apps: the Apps the user names or the session focus already selects. If unclear, list candidates with `query {type:"app"}` or `view`, then ask. Do not guess.
- Fix the generation or revision when named. Never compare across generations or revisions.
- If a needed read tool is not in the MCP profile, mark the information inaccessible through this connection.

## 2. Read the sources

Use only TeamEngage MCP read tools (`brief`, `query`, `view`, `search`, `history`, `why`, `graph`, `overview`, `actions`, `rules`) as the profile exposes them. No direct HTTP, local file inspection, shell, git, remote action or write tool.

For each App:

1. `brief {id:"<app>", full:true}` — read `document:`, fields, `references:` and the folded `## ` section index.
2. `brief {id:"<app>", more:"<section-slug>", page:N}` — request each relevant folded section. Page to the last page; `full:true` resends unchanged text.
3. Cite every statement: `<path>#<## Section>`, `<path>#preamble`, or `<path>#frontmatter`.
4. Direct consumers: read `Consumers:` / `linked_from` or query `~consumers` / `#~consumers`. Report direct consumers only unless asked for the chain. Cite the `uses` frontmatter.
5. Design files: read `references:`. It gives `locator — state` (`ok`, `missing`, `unavailable`, `undecided`, `outside`), never content. Do not treat a locator as proof you read the file.
6. Linked artifacts: read `## Artifacts` and its `purpose`, `revision`, `source`, `viewers` lines. `purpose: reference` means "look at this file"; `purpose: approval` only offers evidence — approval stays in decisions and status. An image is not design approval by itself.
7. Use `search`, `history`, `why`, `graph` or `overview` only for provenance, past work or relations. Cite the item and section.

## 3. Keep evidence kinds separate

Classify each statement: **source fact**, **proposal / candidate**, **decision**, **implementation**, or **proof**. A test plan is not a passed test. A linked image is not approval. `references: ok` proves the locator resolves, not that the design is approved. A commit or `done` item proves implementation happened, not that the design question is answered.

## 4. Check consistency when asked

For conflicts, stale open questions or evidence gaps, follow `references/consistency.md`. It gives the read-only same-subject, same-generation comparison and report format. Do not edit documents to resolve a conflict.

## 5. Answer format

Answer in STE. Lead with the direct answer, then give **Confirmed**, **Proposed / candidates**, **Open / unknown**, **Implementation / proof** when asked, and **Inaccessible** — each unread source and why: missing tool, unfolded section, non-`ok` reference, or artifact bytes the MCP read surface does not expose.

## Example

Question: "What is confirmed for the Ticketing design, and what remains open?"

Read tools only:

```text
brief {id:"app-web", full:true}
brief {id:"app-web", more:"technology", page:1}
brief {id:"app-web", more:"linked_from", page:1}
brief {id:"app-web", more:"artifacts", page:1}
brief {id:"app-database", more:"open-decisions", page:1}
```

```text
Confirmed:
- Web uses Preact and Node.js — apps/web.app.md#Technology; apps/web.app.md#Design status.
- Middleware is the only direct consumer of Database — app-database Consumers, from apps/middleware.app.md#frontmatter uses.

Proposed:
- React is a candidate UI library — docs/react-candidate.md#Proposal. It is not approved.

Artifact:
- mockups/web-home.png is linked with purpose: reference — apps/web.app.md#Artifacts. It is a visual reference, not design approval. A purpose: approval link would only offer evidence; approval stays in the decision record.

Proof:
- apps/web.app.md#Test plan names the checks to run. No evidence section reports a passed run, so verification is not proven.

Open:
- Production database engine — insufficient evidence (apps/database.app.md#Open decisions).

Inaccessible:
- schema.sql content — references state is unavailable; the brief gives the locator only.
```
