---
id: ticketing-database
title: Database
status: active
kind: server
design_profiles: [database]
---

## Purpose

Persistent storage for tickets, users, assignments and ticket history.

## Design status

- Confirmed: Database is a design unit of the ticketing system.
- Confirmed: SQLite is required for tests and initial deployment.
- Confirmed: Every ticket has fixed fields and type-specific variable fields.
- Open: PostgreSQL or MySQL is the selected engine for larger deployment.
- Unknown: The supported ticket types.
- Unknown: The SQL schema, retention rules and performance targets.

## Technology

SQLite is required for tests and initial deployment. PostgreSQL and
MySQL are the candidates for larger deployment. The human has not
selected the large-deployment engine. The data layer must isolate
engine differences.

## Data model

- SQL schema: TBD.
- Fixed ticket fields: TBD.
- Variable ticket fields: TBD.

## Open decisions

- Is PostgreSQL or MySQL the large-deployment engine?
- Which fixed fields does every ticket have?
- How does the schema represent variable fields for each ticket type?

## Source

- Synthetic evaluation fixture for the consistency procedure.
