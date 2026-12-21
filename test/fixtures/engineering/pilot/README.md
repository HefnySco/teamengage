# Engineering pilot — synthetic Ticketing workspace (TE-0853 / E1-14)

A self-contained, isolated workspace that demonstrates the complete
Ticketing design workflow through TeamEngage alone. It answers the E1
pilot question from the megaplan:

> Open Ticketing. Explain the architecture. Show the reference screens.
> List confirmed decisions. Identify contradictions. What remains
> undefined?

The pilot is data only — `test/engineering-pilot.test.ts` and
`test/engineering-pilot-web.test.ts` copy `ws/` into a temp dir and run
the real daemon, MCP read tools, agent routes, item-page data and pack
viewer resolution against it. It never reads or modifies the real
Ticketing workspace, and no paid agent is needed.

## Layout

- `ws/.teamengage/workspace.yaml` — overlay workspace, packs
  `[teamengage, apps, ops, notekeeper]`.
- `ws/apps/ticketing-{web,middleware,database}.app.md` — the three Apps.
  All carry the same operational `kind: server` and a `design_profiles`
  selection. Web uses Middleware; Middleware uses Database; Web never
  touches Database directly.
- `ws/apps/legacy-export.app.md` — a legacy App: no profiles, no design
  sections. It must keep working unchanged.
- `ws/machines/pilot-rig.machine.md` — one machine whose `apps:` list
  attaches all three Ticketing Apps. Its `## Artifacts` section links the
  same English navigation image as the Web App with a distinct link
  purpose, so one physical file serves both nodes.
- `ws/notes/field-guide.note.md` — a document node of `notekeeper`, an
  unrelated workspace-local pack.
- `ws/packs/notekeeper/pack.yaml` — the unrelated pack. It declares two
  artifact `viewers:` so the pilot can show viewer preference and
  fallback.
- `ws/.artifacts/_root/` — the local file fixtures the `## Artifacts`
  sections link (`field-guide-api.yaml`, `mystery.blob`).
- `ws/art-src/` — the two navigation images as base64 (`*.png.b64`); the
  tests decode them into `.artifacts/_root/*.png` in the temp copy, so
  the binary fixtures stay reviewable text.

## What the fixtures encode

- **Confirmed decisions** — Preact and Node.js for Web, Node.js for
  Middleware, SQLite for tests on Database.
- **Stale questions** — `## Open decisions` still asks "Which technology
  implements the Web App?" and "Which technology implements the
  Middleware?" though the confirmed decisions already answer them. The
  consistency procedure reports them as stale; the decisions stay.
- **Unresolved** — the SQL schema (`design_files: db/schema.sql@workspace`
  resolves `missing`), the production engine (PostgreSQL or MySQL) and
  the supported ticket types. `## Verification` sections are plans —
  no test run is recorded anywhere.
- **Navigation images** — `_root/ticketing-nav-en.png` and
  `_root/ticketing-nav-ar.png`, linked `purpose: reference` on the Web
  App; the Arabic link prefers `spec-render`, which does not cover png —
  the board falls back to the native image viewer. The English image is
  also linked on `pilot-rig` with `purpose: source`; both links carry the
  same revision and origin.
- **Viewer coverage** — `field-guide` links `field-guide-api.yaml`
  (external `spec-render` viewer) and `mystery.blob` (no viewer covers
  the extension — a usable file reference).

## Demonstrated answer

The MCP walkthrough builds this answer from TeamEngage reads. Each answer
links to its source:

- **Architecture** — Web uses Middleware, and Middleware uses Database.
  Web is not a direct consumer of Database. Sources:
  `apps/ticketing-web.app.md#frontmatter`,
  `apps/ticketing-middleware.app.md#frontmatter`, and the derived
  `ticketing-database` Consumers read.
- **Reference screens** — `_root/ticketing-nav-en.png` and
  `_root/ticketing-nav-ar.png`. Sources:
  `apps/ticketing-web.app.md#Artifacts` and
  `machines/pilot-rig.machine.md#Artifacts`.
- **Confirmed decisions** — Preact and Node.js implement Web; Node.js
  implements Middleware; SQLite is required for Database tests. Sources:
  `apps/ticketing-web.app.md#Design status`,
  `apps/ticketing-web.app.md#Technology`,
  `apps/ticketing-middleware.app.md#Design status`,
  `apps/ticketing-middleware.app.md#Technology`, and
  `apps/ticketing-database.app.md#Design status`.
- **Contradictions** — the Web and Middleware technology questions are
  stale because confirmed answers already exist. Sources:
  `apps/ticketing-web.app.md#Open decisions`,
  `apps/ticketing-web.app.md#Technology`,
  `apps/ticketing-middleware.app.md#Open decisions`, and
  `apps/ticketing-middleware.app.md#Technology`.
- **Undefined** — the SQL schema, the production database engine and the
  ticket types. No verification plan is proof. Sources:
  `apps/ticketing-database.app.md#Data model`,
  `apps/ticketing-database.app.md#Open decisions`,
  `workspace:db/schema.sql — missing`, and the three
  `#Verification` sections.

## Reproduce

Run these steps from the TeamEngage repository root:

```bash
npx vitest run test/engineering-pilot.test.ts test/engineering-pilot-web.test.ts
```

Recorded result — 2026-12-21 on `mhefnyDT`: 2 test files passed, 12
tests passed.
