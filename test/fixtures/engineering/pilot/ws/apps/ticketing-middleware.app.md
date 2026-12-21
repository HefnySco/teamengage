---
id: ticketing-middleware
title: Middleware
status: active
kind: server
repo: ticketing
design_profiles: [middleware]
uses: [ticketing-database]
---

The business-logic layer between Web and Database. It is the only App
that uses the Database.

## Purpose

Implement the ticketing business rules and broker every Database access
for the Web App.

## Design status

- Confirmed: Middleware is a design unit of the ticketing system.
- Confirmed: Node.js is the Middleware runtime (2026-12-21).
- Candidate: A second runtime stays a candidate only — not approved.
- Unknown: The final service split and the deployment topology.

## Technology

Node.js implements the Middleware. It is the only direct consumer of the
Database — see `ticketing-database.app.md`.

## Business rules

- Every ticket write validates the actor role before it reaches the
  Database.
- Assignment and status transitions follow the ticket type's rules —
  the type list itself is still open.
- The Middleware never exposes Database rows to Web unchanged; it maps
  them to the API contract — the contract document is not written yet.

## Verification

- Planned: rule tests for the assignment transitions once the ticket
  types are decided.
- No test run is recorded — this is a plan, not a passed test.

## Open decisions

- Which technology implements the Middleware?
- How are ticket assignments authorized per role?
- What is the API contract between Web and Middleware?

## Source

- Synthetic engineering pilot fixture — not the real Ticketing workspace.
