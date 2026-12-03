---
name: te-tag
description: Plan and apply domain tags across the TeamEngage task bank — group untagged tasks, present a proposal, then tag_tasks after the human's OK. Use when asked to "tag domains", "tag the tasks", "add #tags", or when te-tag is named in your prompt. Prefer it for bulk tagging; for one task's missing domain a worker uses tag <id> instead.
---

# te-tag — tag the task bank

**Shared rules — kept once in the daemon's topics; read on demand:**
`rules session` (connect, token), `rules writing` (STE). The dev-range
tagging call lives in `MORE.md` beside this file.

Domains = lowercase `#tag`s naming the domain a task belongs to
(de_mavlink, webclient, server, ui, docs). The first two letters of a
wider task's id give a starting guess (GMDE- → de_mavlink).

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
T=$(curl -s -X POST $B/hello -d '{"agent":"<your-name>"}' | sed -n 's/^token //p')
H="X-TE-Session: $T"
```

## 1. List what needs tags

```bash
curl -s "$B/query?ready=1" -H "$H"                    # each item's domains field
curl -s "$B/query?status=draft" -H "$H"               # drafts may need them too
```

Skip items that already have `domains`. For the rest, `brief` the
unclear ones and read `summary` + `touches` (`de_mavlink:` → de_mavlink,
`webclient:` → webclient).

## 2. Present the plan — before applying

Group by proposed domain and present it:

```
Proposed domain tags — say "ok" to apply, or correct me:

  #de_mavlink (12 tasks)
    GMDE-0034 …    GMDE-0087 …
  #webclient (5 tasks)
    GDWC-0009 …
```

Wait for the human's OK or corrections.

## 3. Apply

```bash
curl -s -X POST $B/tag_tasks -H "$H" -d '{"tags":{"GMSE-0032":["webclient","config"],"GMDE-0034":["de_mavlink"]}}'
```

Domains are replaced, not merged — include existing ones to keep. The
MCP tool for one task is `tag <id> {domains:[...]}`.

## 4. Report the result

Reply with per-domain counts (12 tagged #de_mavlink, 5 #webclient, …)
and any items you left untagged with why.

## Never

- apply tags before the human sees the plan — present, wait, apply;
- drop an existing domain the task still touches — merge it;
- tag a live item's file by hand — use `tag_tasks`/`tag`.
