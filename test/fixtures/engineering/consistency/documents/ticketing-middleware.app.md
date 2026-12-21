---
id: ticketing-middleware
title: Middleware
status: active
kind: server
design_profiles: [middleware]
uses: [ticketing-database]
---

## Purpose

Enforce the ticketing business rules and provide the application API.

## Design status

- Confirmed: Middleware is a design unit of the ticketing system.
- Confirmed: The Middleware technology is Node.js (human decision, 2026-12-21).
- Proposed: The Middleware provides a REST API.
- Unknown: The authentication model and the error model.

## Technology

Node.js — selected by the human on 2026-12-21. The REST API shape is
still TBD.

## Open decisions

- Which technology implements the Middleware?
- Which authentication model applies?
- Which ticket transitions are legal?

## Source

- Synthetic evaluation fixture for the consistency procedure.
