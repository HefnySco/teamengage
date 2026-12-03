---
name: te-ops
description: Run a TeamEngage ops playbook as an agent — find a playbook, start a job (only when the playbook allows agent starts), run `te ops exec`, write evidence for agent steps, and stop at gates. Use when asked to "run the deploy playbook", "do the ops job", "execute a playbook", or when a task tells you to run a named playbook. For task-bank work (claim, submit) use te-work.
---

# te-ops — run an ops playbook as an agent

**Shared rules — kept once in the daemon's topics; read on demand:**
`rules session` (connect, token), `rules writing` (every note and
evidence text is ASD-STE100). The full ops protocol (cursors, gates,
locks) is the OPS section of `GET /agent`. Applying a machine/playbook
note and recording a by-hand change on prod live in `MORE.md` beside
this file.

Playbooks live in `<task folder>/ops/*.playbook.yaml`. The daemon
records each job and step; only `te ops exec` runs the commands.

```bash
B=${TE_URL:-http://127.0.0.1:4747}/agent
T=$(curl -s -X POST $B/hello -d '{"agent":"<your-name>","tier":"standard"}' | sed -n 's/^token //p')
H="X-TE-Session: $T"
```

## 1. Find the playbook — `curl -s "$B/ops_playbooks" -H "$H"`

- `start: human` → **stop**. Only the human starts it. Tell them.
- `start: agent` → check `min_tier`; a lower session tier is refused.

## 2. Start the job

```bash
curl -s -X POST $B/ops_start -H "$H" -d '{"playbook":"<name>","params":{"<key>":"<value>"}}'
```

`ERROR OPS_TARGET_BUSY` → another job holds the target — wait, never
abort a job that is not yours. `NOT_FOUND` → wrong name.
`VALIDATION` → a required param is missing.

## 3. Run the steps — `te ops exec <job-id>`

| Exit | Means | Do |
|---|---|---|
| 0 | job succeeded or stopped | step 6 |
| 1 | a step failed | step 5 |
| 2 | waiting on an `agent` or `gate` step | step 4 |
| 3 | refused (order, changed playbook, busy) | read the error; don't retry blind |

Re-run `te ops exec` after each agent step you complete.

## 4. Agent and gate steps — `exit 2` prints the cursor step

- `agent` step → do the work, then post:
  `POST $B/ops_step/<job-id> -d '{"step":"<id>","status":"passed","evidence":"<what you did and checked, in STE>"}'`
  Write real evidence: what you changed, ran, saw.
- `gate` step → **stop**. Human-only — a result is refused `FORBIDDEN`.
  Tell the human the job id and the instruction.
- An optional step you cannot do → `ops_skip` with a real `reason`.

## 5. A step failed

- Transient → `te ops resume <job-id>`, then `te ops exec` again.
- A real defect → do not retry. Propose a bug task naming the job id and
  step in the summary so the human finds the record and its output tail.

## 6. Check the end state — `curl -s "$B/ops_job/<job-id>" -H "$H"`

`succeeded` is the clean end. `stopped` (a check with `on_fail: stop`)
is a clean stop, not a failure. `failed` → step 5.

## Never

- edit a playbook file while a job of it is live — `OPS_PLAYBOOK_CHANGED`;
- post a result for a step not at the cursor — `OPS_ORDER`;
- approve a gate — human-only;
- put a secret value in `evidence` or `output` — the record syncs
  everywhere;
- start a `start: human` playbook;
- run playbook commands yourself outside `te ops exec` — the record
  loses the step proof.
