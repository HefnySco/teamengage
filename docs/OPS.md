# OPS — repeatable playbooks, jobs and targets

Ops turns a runbook (deploy, sync, migrate) into a **playbook**: a YAML
file the daemon can check and `te ops` can run. Each run is a **job**:
TeamEngage records every step in order, the exit code, and the last 100
lines of output. The record lives in the plans repo, so every machine
sees the same history.

The daemon never runs playbook commands. `te ops exec` runs them on the
machine you call it on and posts each result back.

## Concepts

- **Playbook** — `<task folder>/ops/<name>.playbook.yaml`. Ordered
  steps, a default target, who may start it.
- **Target** — a named deployment slot in `workspace.yaml` (`targets:`).
  One live job per target across all machines — a target lock in
  `.teamengage/ops/locks/` enforces it.
- **Job** — one run of a playbook. Stored at
  `.teamengage/ops/jobs/<machine>/<job-id>.yaml`. Job ids are
  `<machine>-<NNNN>`.
- **Steps** — `cmd` and `check` run under bash. `agent` waits for an
  agent to post evidence. `gate` waits for the human. Each step has a
  strict order: results only count at the cursor, in order.
- **Secrets** — env names in `secret_env` are masked (`***`) in the
  output a job posts. The full local log under
  `~/.teamengage/ops-logs/<job>/<step>.log` keeps the real output; it
  never leaves the machine.
- **Pinning** — the job stores the playbook's sha256. Change the file
  mid-job and later results are refused (`OPS_PLAYBOOK_CHANGED`).

## Writing a playbook

```yaml
name: demo-deploy            # required — matches the file name
title: Deploy the demo service
description: Pull, build, deploy, verify
start: human                 # human | agent — who may start a job
min_tier: standard           # least agent tier (only for start: agent)
target: prod                 # default target id from workspace.yaml
cwd: .                       # step working dir, relative to the task folder
secret_env: [DEPLOY_TOKEN]   # env names masked in posted output
version_from: verify         # step whose last output line is the version
params:
  - {name: ref, default: master}
  - {name: build_id, required: true}
steps:
  - id: pull
    kind: cmd                # cmd | check | agent | gate
    run: git pull --ff-only
  - id: build
    kind: cmd
    run: npm ci && npm run build
    timeout: 15m             # default 10m
  - id: deploy
    kind: cmd
    run: ./deploy.sh $ref $build_id
    rollback: ./deploy.sh --undo $ref   # shell run by `te ops rollback`
  - id: smoke
    kind: check              # a check must exit 0 — a probe, not a change
    run: curl -fsS localhost:8080/health
    on_fail: stop            # fail | stop — "stop" ends cleanly, not failed
    optional: true           # optional steps may be skipped with a reason
  - id: signoff
    kind: agent
    instruction: Post the smoke output and the diff range as evidence.
  - id: gate
    kind: gate               # human-only approval
    instruction: Check the dashboard, then approve on the Ops page.
  - id: verify
    kind: check
    run: curl -fsS localhost:8080/version | jq -r .version
```

Field rules `te validate` enforces:

- `run` is required on `cmd`/`check`, forbidden on `agent`/`gate`.
- Step ids are unique.
- `target` names a `targets:` key in `workspace.yaml`.
- `version_from` names a step id.
- `expect_exit` (default 0), `timeout` (default `10m`), `on_fail`
  (`fail` | `stop`, default `fail`), `optional`, `rollback`,
  `instruction`.

Targets in `workspace.yaml`:

```yaml
targets:
  prod:
    title: production host
    service: myapp
    env: prod
    probe: ssh prod 'systemctl is-active myapp'   # read-only version probe the daemon may run
    probe_every: 5m      # `te ops watch` re-runs the probe on this cadence (unset = manual only)
    version_match: '(\d+\.\d+\.\d+)'   # drift rule: one capture group compared on both sides
    ssh_opts: -i ~/.ssh/prod_key
```

A playbook may name the repos it deploys:

```yaml
name: auth-shadow-deploy
target: cloud_auth
repos: ["../droneengage_authenticator"]   # HEAD commit + dirty flag recorded at job start
steps: ...
```

The job record keeps each repo's commit and a `dirty` flag when the
checkout had uncommitted changes — the job view shows them, and an
accepted task's page lists the jobs whose recorded HEAD contains one of
its Evidence commits.
```

### Hooks: run a tool App before or after the steps

A tool or script **App** (`apps/<id>.app.md`) is a document that holds
how to run it — `run`, `cwd`, `args`. A playbook names Apps in
`hooks:`:

```yaml
hooks:
  - {to: lint-rules, phase: prebuild}    # becomes the job's first step
  - {to: smoke-report, phase: postbuild} # becomes the job's last step
```

At job start every `prebuild` hook expands to an ordinary `cmd` step
(`prebuild-<app id>`) placed before the playbook's own steps, and every
`postbuild` hook to one placed after (`postbuild-<app id>`), each in its
listed order. The App's `run` plus `args` is the step's `run`; its `cwd`
is the step's `cwd`, resolved against the playbook `cwd`.

The expanded step list is frozen into the job record like the playbook
sha256 — editing the App afterwards does not change a running job. A
hook to an App with no `run` is refused at job start, with an error that
names the App. An App is never a second playbook: it has no steps,
gates or rollback.

Two append-only record streams sit on the App node (TE-0439): a build
writes one `builds/<app>.jsonl` line per build — `artifact_hash` (the
key), `commit`, `machine`, `toolchain` and `flags`; a run on a machine
writes a `results/<app>.jsonl` line — `verdict` (`works` or `fails`),
`machine`, `artifact_hash` and `proof`. The last good build for an App
on a machine is the newest `works` line — a fold, never a stored field.

## Running a job

```bash
te ops list                      # playbooks
te ops targets                   # declared targets
te ops jobs                      # all jobs, every machine
te ops start <playbook> [--target t] [--param k=v]…
te ops exec <job> [--step id]    # run the steps — the only executor
te ops status <job> [--json]     # job + step states
te ops approve <job>             # approve the cursor gate (human only)
te ops resume <job>              # retry a failed job at the cursor
te ops abort <job>               # abort a live job
te ops rollback <job>            # roll back a failed/finished job
te ops exec <job> --json         # machine-readable end state
```

A typical run:

```bash
te ops start demo-deploy --param build_id=214
te ops exec de-laptop-0007       # runs cmd/check; stops at agent/gate
# ... agent posts its step, then:
te ops exec de-laptop-0007       # continues
te ops approve de-laptop-0007    # human gate
```

A failed job keeps its target lock. `te ops resume <job>` retries the
failed step; `te ops abort <job>` ends it; `te ops rollback <job>`
starts a rollback job that runs each passed step's `rollback` command
in reverse order.

## Exit codes (for scripts and CI)

| Code | Meaning | Suggested handling |
|---|---|---|
| 0 | succeeded, stopped, or single-step done | continue |
| 1 | a step failed | alert; inspect `te ops status <job>` |
| 2 | waiting on an agent or gate step | poll later or notify the human |
| 3 | refused — bad order, changed playbook, busy target, usage | retry later or escalate |

## systemd timer example

Runs a nightly job and uses the exit code for service state:

```ini
# /etc/systemd/system/te-ops-nightly.service
[Unit]
Description=TeamEngage nightly ops job
After=network-online.target

[Service]
Type=oneshot
User=deploy
Environment=HOME=/home/deploy
# start the job, then exec it — the service result is the exec exit code
ExecStart=/bin/sh -c 'job=$(te ops start nightly --json | jq -r .id) || exit 3; exec te ops exec "$job"'
# 2 = waiting on an agent/gate — do not count it as a service failure
SuccessExitStatus=0 2
```

```ini
# /etc/systemd/system/te-ops-nightly.timer
[Unit]
Description=Nightly ops job

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true

[Install]
WantedBy=timers.target
```

```bash
systemctl daemon-reload
systemctl enable --now te-ops-nightly.timer
systemctl status te-ops-nightly.service   # shows the exec exit code
```

Treat exit 2 as "parked for a human or an agent" — `te ops status <job>`
says which step waits. Treat 3 as a transient refusal (busy target) or a
real rejection (changed playbook) — `te ops status <job> --json` has the
error field.

## CI example (GitHub Actions)

```yaml
- name: Run ops playbook
  id: ops
  run: |
    job=$(te ops start deploy-staging --param ref=$GITHUB_SHA --json | jq -r .id)
    echo "job=$job" >> "$GITHUB_OUTPUT"
    te ops exec "$job"; code=$?
    [ "$code" -eq 2 ] && { echo "::warning::job waits on a gate — approve it in the Ops page"; exit 0; }
    exit "$code"
- name: Roll back on failure
  if: failure() && steps.ops.outputs.job != ''
  run: |
    te ops rollback "${{ steps.ops.outputs.job }}"
    rb=$(te ops jobs --json | jq -r '.[] | select(.rollback_of=="${{ steps.ops.outputs.job }}") | .id')
    te ops exec "$rb"
```

The pattern: code 1 fails the step and rolls back; code 2 warns and
waits for a human gate; code 3 retries later or fails as a misconfig.

## Machines and envs

Machines and envs record where ops work lands — one file each, synced
with the plans repo. They are documents: no status, no claim.

A machine file is `machines/<id>.machine.md` — frontmatter plus free
markdown notes:

```markdown
---
id: cloud                    # lowercase kebab — 'Cloud-ArduPilot' becomes 'cloud-ardupilot'
title: cloud.ardupilot.org VPS
host: cloud.ardupilot.org
tier: prod
kind: vps                    # node icon: laptop|desktop|server|vps|sbc|mcu|git|usb|router|generic — optional, a name heuristic guesses it otherwise
sys: { os: "Ubuntu 24.04", kernel: "6.8.0-142-generic", arch: x86_64, model: "VPS", cpu: "vCPU", cores: 2,
       mem: "3.8 GiB", storage: "78 GB — 46 GB free", scanned: "2026-11-12" }   # machine tab — all fields optional; scanned says when/how verified
ssh: { user: root, key: ~/.ssh/ardupilot_cloud_key }   # references only — never secrets
roles: [auth-server]
apps:
  - { name: de_auth_2026, port: 19408, env: prod, role: run, path: /home/ap_cloud/de_server/droneengage_authenticator }
  - { name: de_auth_shadow, port: 19409, env: shadow, role: test, path: /home/ap_cloud/de_server_shadow/droneengage_authenticator }
folders:
  - { path: /home/ap_cloud/de_server, purpose: production app root }
rules:
  - never overwrite server.config in de_server
handled_by:
  skills: [de-cloud-deploy]
edges:
  - { kind: shadow_of, to: rpi5, note: rpi5 is the shadow/demo machine }
---

The auth VPS. The webclient shadow sits on :8002 next to the auth
shadow. See the de-cloud-deploy skill for the full path map.
```

`<id>.machine.local` next to the file is git-ignored (`*.local`) — put
per-runner paths and key paths there; its values replace the shared
file's.

An `apps:` entry is the install record of an App on the machine
(TE-0439). `role` is a stored field — `build`, `test` or `run` — the
deploy intent the human or a playbook declared; a machine may list the
same App twice under two roles. The live facts are observed values a
probe writes, never fields in the file: `version`, `artifact_hash`
(the sha256 of the installed binary), `libs` (the linked library
versions), `config` (the sanitized config snapshot — the probe redacts
secrets before the write) and `state` (`ok` or `not_reachable`). The
store keeps a short history of sightings, so a version or config change
is visible. The machine's own system facts land in the `facts` observed
value beside the stored `sys` field.

An env file is `envs/<id>.env.md` — one diagram: the expected network,
the machines with their positions, and the reach edges true there:

```markdown
---
id: home
network: [MHEFNY4G]
machines:
  - { id: laptop, row: 0, col: 0 }
  - { id: mhefnydt, row: 0, col: 2 }
  - { id: cloud, row: 1, col: 1 }
reach:
  - { from: laptop, to: mhefnydt, via: ssh }
  - { from: laptop, to: cloud, via: ssh }
---

The home network: laptop reaches the desktop and the VPS.
```

One machine can be in many envs — reach differs per network
(mhefnyDT is only reachable on MHEFNY4G). `te validate` reports an
unknown machine id in an env or an edge, duplicate ids, a secret in an
ssh field and a machine/edge kind or a reach via outside the lists.

### Add a machine

There is no form and no `add` command. You write the file.

1. Make `machines/<id>.machine.md`. Copy a similar machine to start.
   Use a lowercase kebab id — other case is converted.
2. Set the fields you need: `host`, `tier`, `ssh` (paths and user
   names only), `roles`, `apps`, `folders`, `databases`, `rules`,
   `handled_by` and `edges`. Write free notes below the frontmatter.
3. Add the machine to one or more env files under `machines:`, with
   its `row` and `col`. Add the `reach` edges that are true in that
   env.
4. Run `te validate`, then `te machines show <id>`.

### Edit a machine

1. Edit `machines/<id>.machine.md`. Keep the `id`: env files, edges
   and targets use it. To rename, change every reference too —
   `te validate` reports the ones you miss.
2. Put values that differ per computer in `<id>.machine.local` next to
   the file (git-ignored). Its values replace the shared ones. Mark the
   computer you work on with `runner: true` in its own `.machine.local`.
3. Run `te validate`. Open `#/ops/machines` to see the diagram.

### Add a deploy

A deploy has three parts. Make all three.

1. **Deploy edge** — in the file of the machine that runs the deploy:

   ```yaml
   edges:
     - { kind: deploy, to: cloud-ardupilot/de_web_shadow, repo: ~/de_code/droneengage_webclient_react }
   ```

2. **Target** — in `.teamengage/workspace.yaml` under `targets:`, with
   `machine:` and `app:` that exist in `machines/`:

   ```yaml
   targets:
     cloud-web-shadow:
       machine: cloud-ardupilot
       app: de_web_shadow
       service: web
       env: shadow
       probe: 'curl -sk -m 10 https://cloud.ardupilot.org:8002/version.json'
   ```

3. **Playbook** — `ops/<name>.playbook.yaml` with `target:` set to the
   target id. Use `start: human` and a gate step for production.

Run `te validate`, then `te ops start <playbook>`.

The deploy guard (`deployGuard` in `src/core/ops/runner.ts`) runs at
`te ops start` and `te ops exec`. It refuses a job when:

- no deploy edge allows the target. An edge to `machine/app` allows
  only the target with that `app:`. An edge to `machine` alone allows
  every target on that machine — `te validate` warns about it;
- the runner machine does not hold one of the allowing edges;
- the runner's edge names a `repo:` and the job deploys from another
  local repo. The job's local repos are its `*_dir` params (resolved
  against the playbook `cwd`) that are git work trees on this
  computer — paths on the server are skipped. With no such param, the
  playbook `cwd` counts when it is a git work tree.

`te validate` reports an edge whose app part is not in the target
machine's `apps:` list.

### Notes: write it in your words, an agent writes the YAML

You do not need to edit YAML by hand. Add a note in your own words:

- the **notes** box in the machine side panel (`#/ops/machines`) or on
  the playbook view (`#/ops/playbook/<name>`);
- or `te machines note <id> "text"` and `te ops note <playbook> "text"`.

What happens (`opsAddNote` in `src/daemon/api/opsapi.ts`):

1. TeamEngage keeps your words in the file, with a date and the mark
   `pending`:
   - a machine note goes under `## Human notes` in the machine file body;
   - a playbook note goes in `ops/<name>.notes.md`. The playbook YAML
     does not change, so its sha256 and the jobs that pin it do not
     change.
2. TeamEngage opens a **ready** task "Apply note to machine <id>" (or
   playbook <name>). Its Touches name only that file.
3. An agent claims the task, changes the YAML (te-ops skill, section
   "Apply a machine or playbook note"), runs `te validate`, changes
   the mark to `applied`, and submits with the diff.
4. You review the diff and accept it. A playbook note task is a key
   task (`unblocks_on: done`), so auto-accept never takes it — you
   accept every playbook change.

Only you can add a note: an agent session is refused (403). The
daemon never runs an LLM; the conversion is normal agent work.

A note block in the file:

```markdown
## Human notes

### note 2026-11-12T13:30:00.000Z · pending · DE-0150
rpi5 holds the IMX500 camera on /dev/video0 — never unplug it while de_camera runs
```

### Running now: what each app on a machine runs

The machine side panel (`#/ops/machines`) and `te machines show <id>` show
a **running now** section — one line per app of the machine. TeamEngage
joins the records for you: the targets that name this machine and app,
the last **succeeded** job of each target (its version is the deploy
ledger), and the last stored probe of each target.

Each app has a state:

| State | What it means |
|---|---|
| `deployed` | a job and a probe agree, or a job ran and there is no probe |
| `drift` | the stored probe version differs from the job version |
| `unknown` | a target names the app, but it has no job and no probe — or a `version_match` rule could not extract the version |
| `not_reachable` | every target of the app has no reach edge from the runner in the selected env — the probe is never run |

When the selected env's reach edges give the runner no path to a
target's machine, the target is `not_reachable`: `te ops probe` answers
without running (and stores nothing), `te ops watch` skips it with one
log line, and the machine panel shows the app grey with the env name.
An `expected: false` edge counts as unreachable. No env selected or no
runner machine means there is nothing to decide with — probes run as
before.

`version_match` normalizes the two texts before the compare: a regular
expression with one capture group applied to the job version and to the
probe version — `Andruav Communication Server version: "6.0.2"` and
`node 6.0.2` match with `(\d+\.\d+\.\d+)`. With no rule the raw
strings compare. A text the rule does not match reports `unknown`, never
drift. `te validate` reports a rule that is not a valid one-group
expression.
| `no_target` | no target names this app |

The line shows the app name, port, `prod` or `shadow` badge, the version,
how long ago the evidence landed, and a link to the job. A failed or
aborted job never counts as deployed. In the side panel the section sits
right after the rules on a prod machine and after the apps on other
tiers.

The view runs nothing: it shows the stored job records and the stored
probe results only. To refresh a probe, use the probe buttons — they
stay human-only.

### Scheduled probes — `te ops watch`

`te ops watch` is a long-running command on the runner machine. Every
second it checks each target with `probe_every` in `workspace.yaml` and
runs the ones whose last stored result is older than that interval (a
target with no result runs at once). It runs the probe itself and posts
the result to the daemon — the daemon only stores it, stamped
`by: "watch"` and the machine name, so the DESIGN §14.5 boundary stays:
the daemon never runs a probe on a schedule. A target without
`probe_every` is manual-only. `te ops probe [<target>]` stays the
human's run-now; Ctrl+C stops the watch.

### The machine activity log (trans)

`machines/<id>.machine.trans.md` is an append-only ledger of what
happened to a machine, newest at the bottom. Two producers write it:

- **you or an agent** — `te machines trans <id> "text"` appends an
  `adhoc` entry; the runner machine is the actor. Convention: log a
  manual change on a `tier: prod` machine — a config edit, a restart,
  a hotfix over ssh. Local and test machines do not need it.
- **the job store** — a job that reaches a terminal state (succeeded,
  stopped, failed, aborted) appends one `job` line to the machine of
  its target, with the playbook, the status and the version.

One entry is one block:

```markdown
### 2026-11-13T14:22:10.000Z · adhoc · mhefny-dt
edited de_web_shadow build/config.local.json — DISABLE_DE_PILOT: true

### 2026-11-13T15:02:44.000Z · job mhefny-dt-0042 · mhefny-dt
webclient-shadow-deploy on cloud-web-shadow — succeeded · version 2bde9e57
```

The machine side panel shows it as the **log** tab, newest first; job
entries link to the job record. `te machines show <id>` prints the
last five entries. `te validate` warns on a `.trans.md` file whose
machine does not exist.

### Machine and env commands

| Command | What it prints |
|---|---|
| `te machines` (or `te machines list`) | one line per machine: id, tier, host, roles |
| `te machines show <id>` | rules, then `running now` (the four states above), then the fields, then the notes |
| `te machines graph [--env <id>]` | machines in dev, test and prod rows, one line per edge; with `--env`, the env network and its reach edges |
| `te machines probe [--env <id>]` | runs the reach probes of the env (the active env when `--env` is not given); one line per edge with status and reason |
| `te env` | the active env and how it was selected (`manual` or wifi) |
| `te env use <id>` | stores a manual env choice in the runner's `.machine.local` |
| `te machines note <id> "text"` | adds a human note to the machine and opens a ready task to apply it |
| `te machines trans <id> "text"` | appends an ad-hoc entry to the machine's activity log |
| `te machines rename <old> <new>` | renames a machine: file, id and every env/edge/target/probe reference |
| `te ops note <playbook> "text"` | adds a human note to `ops/<playbook>.notes.md` and opens a ready task to apply it |

Env selection order: the manual choice wins; else the env whose
`network:` list holds the current wifi name; else none. `te env use`
needs a runner machine — a `.machine.local` with `runner: true`.

## Where the records live

| What | Path |
|---|---|
| Playbooks | `<task folder>/ops/*.playbook.yaml` |
| Machines | `<task folder>/machines/*.machine.md` (+ git-ignored `*.machine.local`) |
| Machine activity logs | `<task folder>/machines/*.machine.trans.md` |
| Envs | `<task folder>/envs/*.env.md` |
| Job records | `.teamengage/ops/jobs/<machine>/<job-id>.yaml` |
| Target locks | `.teamengage/ops/locks/<target>.yaml` |
| Full step logs (local only) | `~/.teamengage/ops-logs/<job>/<step>.log` |

Job files, locks and events sync through the plans repo like every other
TeamEngage record — `te sync` carries them. The ops-logs folder stays on
the machine that ran the steps.
