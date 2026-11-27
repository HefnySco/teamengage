---
id: CH-0101
type: task
title: Freeze the state machine
status: in_progress
project: teamengage
domains: [core, test]
targets: ["@teamengage:test/characterization/**"]
depends_on: [CH-0102, mcp:SL-0007]
parent: CH-0100
relates: [CH-0300]
found_by: [CH-0103]
priority: 2
version: 4
created: 2026-10-01
updated: 2026-10-08
legacy_id: TASK-13
imported_from: tasks/TASK-13.md
source: teamengage/TASK-13.md
simple_source: teamengage/TASK-13.simple.md
unblocks_on: review
tier: standard
attempts: 1
submitted_model: swe-2-high
authored_tier: light
vetted_by: agent-two@desktop#b2b2
star_color: yellow
starred_at: 2026-10-08T10:00:00Z
question:
  text: widen Touches?
  options: [yes, no]
  asked_by: agent-one@desktop#a1a1
  asked_at: 2026-10-08T09:00:00Z
peer_answer:
  by: agent-two@desktop#b2b2
  text: yes
  at: 2026-10-08T09:30:00Z
ai_review:
  verdict: issues
  reviewed_by: agent-two@desktop#b2b2
  reviewed_at: 2026-10-08T10:00:00Z
  note: tests fail
findings:
  - text: acceptance 2 fails
    where: x.ts:1
    severity: must
custom_field: keep me
---

# Freeze the state machine

**Depends on:** CH-0102
**Parent:** CH-0100
**Touches:** teamengage: test/characterization/**

## Summary
Write the tables.

## Checks
- name: unit tests
  repo: teamengage
  run: npm test
  timeout: 600

## Artifacts
- teamengage/ch-0101-table.png — the matrix [#test] !sensitive

## Notes
- a note
