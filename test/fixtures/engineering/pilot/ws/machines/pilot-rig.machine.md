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
