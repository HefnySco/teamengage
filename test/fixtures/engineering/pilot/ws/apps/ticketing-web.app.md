---
id: ticketing-web
title: Web
status: active
kind: server
repo: ticketing
design_profiles: [web]
uses: [ticketing-middleware]
---

The customer and employee interface of the ticketing system. It talks to
the Middleware only — never to the Database directly.

## Purpose

Provide the customer and employee interface for the ticketing system.

## Design status

- Confirmed: Web is a design unit of the ticketing system.
- Confirmed: The UI library is Preact — the human prefers Preact over React (2026-12-21).
- Confirmed: Node.js serves the webclient server side (2026-12-21).
- Candidate: React is an example candidate only, not an approved decision.
- Unknown: The final screen inventory and the final visual design.

## Technology

Preact is the selected UI library. Node.js runs the webclient server
side. The Middleware technology is Node.js — see
`ticketing-middleware.app.md`.

## UI surfaces

- Navigation renders in English and Arabic. The two navigation mockups
  are the reference screens for both locales.
- The screen inventory for version 1 is not fixed yet.

## Verification

- Planned: component tests for the navigation bar in both locales.
- Planned: a smoke check that the Web App never calls the Database.
- No test run is recorded — this is a plan, not a passed test.

## Open decisions

- Which technology implements the Web App?
- Which screens does version 1 include?
- Which user roles use each screen?

## Artifacts

- _root/ticketing-nav-en.png — navigation mockup, English locale
  purpose: reference
  revision: nav-en-2026-12-21
  source: DISC-ticketing-nav
- _root/ticketing-nav-ar.png — navigation mockup, Arabic locale
  purpose: reference
  revision: nav-ar-2026-12-21
  source: DISC-ticketing-nav
  viewers: spec-render

## Source

- Synthetic engineering pilot fixture — not the real Ticketing workspace.
