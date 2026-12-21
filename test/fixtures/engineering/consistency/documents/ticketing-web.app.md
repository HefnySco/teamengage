---
id: ticketing-web
title: Web
status: active
kind: server
design_profiles: [web]
uses: [ticketing-middleware]
---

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

## Open decisions

- Which technology implements the Web App?
- Which screens does version 1 include?
- Which user roles use each screen?

## Source

- Synthetic evaluation fixture for the consistency procedure.
