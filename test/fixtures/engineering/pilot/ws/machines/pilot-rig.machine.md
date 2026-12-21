---
id: pilot-rig
title: Pilot rig
host: pilot-rig.local
kind: generic
apps:
  - name: ticketing-web
    role: run
  - name: ticketing-middleware
    role: run
  - name: ticketing-database
    role: run
---

The shared pilot machine — one `apps:` attachment carries all three
Ticketing Apps.

## Artifacts

- _root/ticketing-nav-en.png — shared navigation capture kept on the pilot rig
  purpose: source
  revision: nav-en-2026-12-21
  source: DISC-ticketing-nav
