# te-tag — MORE: tag a dev checkout's range

The main path is in SKILL.md. Open this file only when a task asks you
to tag a checkout's claimable range directly (the dev-range endpoint).

## Tag a checkout's range

A claimable range = the unclaimed tasks inside one checkout that the
claim of a given id covers. This sets `domains` on every item in it —
the same replace semantics as `tag_tasks`:

```bash
curl -s -X POST $B/tag_range -H "$H" -d '{"id":"GMDE-0001","domains":["de_mavlink"]}'
```

Dry run first (no `domains` → returns the range without writing):

```bash
curl -s -X POST $B/tag_range -H "$H" -d '{"id":"GMDE-0001"}'
```

Use it when the task says "tag <checkout> <id>" — not for the general
bank-wide flow, which is `tag_tasks`.
