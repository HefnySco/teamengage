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
id: cloud                    # lowercase kebab — 'Cloud-VPS' becomes 'cloud-vps'
title: vps.example.com
host: vps.example.com
tier: prod
kind: vps                    # node icon: laptop|desktop|server|vps|sbc|mcu|git|usb|router|generic — optional, a name heuristic guesses it otherwise
sys: { os: "Ubuntu 24.04", kernel: "6.8.0-142-generic", arch: x86_64, model: "VPS", cpu: "vCPU", cores: 2,
       mem: "3.8 GiB", storage: "78 GB — 46 GB free", scanned: "2026-11-12" }   # machine tab — all fields optional; scanned says when/how verified
ssh: { user: root, key: ~/.ssh/vps_deploy_key }   # references only — never secrets
roles: [auth-server]
apps:
  - { name: de_auth_2026, port: 8401, env: prod, role: run, path: /srv/app/droneengage_authenticator }
  - { name: de_auth_shadow, port: 8402, env: shadow, role: test, path: /srv/app_shadow/droneengage_authenticator }
folders:
  - { path: /srv/app, purpose: production app root }
rules:
  - never overwrite server.config in /srv/app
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

Run the facts probe with:

```bash
te ops probe <machine>/<app>
# or: te ops probe --machine <machine> --app <app>
```

The probe is read-only. It runs locally when the machine is this runner,
otherwise over the machine's ssh reference. It reads the binary the App's
`run` declaration names, hashes it with sha256, asks it for `--version`
(then `-v`), reads its linked libraries with `ldd`, reads the config file
named by `-c` or `--config`, and scans the machine's OS, kernel,
architecture, model, CPU, cores and memory. The sightings land under the
runner machine's writer key in the observed store; when two runners saw
the same edge, readers fold to the newest `observed_at`.

The raw config never leaves the machine. The stored `config` value is a
flat key map: a detected secret value becomes `<redacted:kind>`, and a
hit with no key=value shape to isolate stores `{state: refused}` with no
entries. When the machine does not answer, the probe writes only
`state=not_reachable`; the last artifact, version, library and config
sightings stay as they are.

A deploy playbook runs the same probe as an ordinary final cmd step:

```yaml
- id: facts
  title: record the installed facts
  run: te ops probe droneengage-local/de_camera
```

An env file is `envs/<id>.env.md` — one diagram: the expected network,
the machines with their positions, and the reach edges true there:

```markdown
---
id: home
network: [HOME-WIFI]
machines:
  - { id: laptop, row: 0, col: 0 }
  - { id: mydesk, row: 0, col: 2 }
  - { id: cloud, row: 1, col: 1 }
reach:
  - { from: laptop, to: mydesk, via: ssh }
  - { from: laptop, to: cloud, via: ssh }
---

The home network: laptop reaches the desktop and the VPS.
```

One machine can be in many envs — reach differs per network
(myDesk is only reachable on HOME-WIFI). `te validate` reports an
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
     - { kind: deploy, to: cloud-vps/de_web_shadow, repo: ~/de_code/droneengage_webclient_react }
   ```

2. **Target** — in `.teamengage/workspace.yaml` under `targets:`, with
   `machine:` and `app:` that exist in `machines/`:

   ```yaml
   targets:
     cloud-web-shadow:
       machine: cloud-vps
       app: de_web_shadow
       service: web
       env: shadow
       probe: 'curl -sk -m 10 https://vps.example.com:8443/version.json'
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
### 2026-11-13T14:22:10.000Z · adhoc · my-desk
edited de_web_shadow build/config.local.json — DISABLE_DE_PILOT: true

### 2026-11-13T15:02:44.000Z · job my-desk-0042 · my-desk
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


## Units

A unit is one drone, rover, boat, plane or sitl vehicle that carries
DroneEngage — a permanent document like a machine or an env: no claim,
no lifecycle transitions, only a standing `status`. One file per unit,
`units/<id>.unit.md`, frontmatter plus free markdown notes:

```markdown
---
id: DRONE-01                  # item-ref shape — a task names it in uses:; NOT kebab-folded
title: unit_example
kind: drone                   # drone|rover|boat|plane|sitl
status: active                # active|grounded|repair|retired — absent reads as active
de:                           # the DroneEngage identity (de_comm.config.module.json)
  unit_id: unit_example
  group_id: group_example
  server: server.example.com
  account: account_example    # a reference only — never an email or a secret
fc: { board: cubeorange, firmware: "4.5.0", version: "2026.1" }
companion: machine_example    # a machine node id, or an App node id (the Andruav phone is an App node)
companion_note: carries de_comm + de_mavlink on the Pi image
modules:
  - { name: de_comm, on: true }
  - { name: de_tracker, on: false }
peripherals:
  - { name: "IMX500 camera", detail: "CSI port — check live before use" }
rules:
  - "stop the previous unit's de_* services before powering this board on (shared bus identity)"
---

Free notes for the human — wiring, battery care, flying rules.
```

The id keeps the item-ref shape (`DRONE-01`, `ROVER-02`) on purpose:
a task's `uses:` field stores item refs, so the unit id must match
`X-N`. The DroneEngage identity is `de.unit_id`, not the id — two
units may share a title but never an active `de.unit_id`.

`companion` names the machine or App that carries the unit — a Linux
board with the DE modules, or the Andruav phone (the
`andruav_android_app` App document). `companion_note` is the human's
note beside the reference. `modules` lists the DE module Apps on the
unit and whether each runs; `peripherals` the cameras, SDR and other
kit; `rules` the lines agents read before touching the unit.

`te validate` reports: an unknown companion (not a machine or App node
id), two active units sharing one `de.unit_id`, one machine companioned
by two active units, a `de` or `fc` member outside the declared keys,
and secret-looking text in `de.account` — the same references-only rule
machine `ssh` fields follow. Retired, grounded and repair units sit
outside the two active-only checks.

A task uses a unit by naming its id in `uses:`:

```markdown
uses: [DRONE-01, RES-3]
```

On `brief` and `claim` the `uses` context prints the unit's standing —
`uses DRONE-01 title=… status=active kind=drone de.unit_id=unit_example
companion=machine_example` — the same mechanism the App matrix uses
for `touches`.

The ops screen shows the units under `#/ops/units` — one card per unit
with its status, DroneEngage id, companion, modules and peripherals —
and `#/ops/units/<id>` for the full record. The daemon answers
`GET /api/ops/units` and `GET /api/ops/units/<id>`.


## K9 migration design — ops on the kernel

This section is the TE-0402 spike design. TE-0474 landed its first
slice: playbooks, targets, machines and envs now load as kernel document
nodes, playbook hashes derive from file bytes, target entries in
`workspace.yaml` need no migration, and the static semantic checks are
pack-declared validation rules. TE-0475 landed the second slice: new
job writes are work nodes with ordered child step nodes, the cursor is
derived, target locks read the declared lease template, and the generic
work-node executor creates nodes and children, writes fields and edges,
appends records and fires pack transitions. `JobStore` remains the
compatibility surface: its public zod shapes, job ids, machine paths and
legacy embedded-step reads do not change. TE-0476 landed runner
execution, rollback records and Clock timeout transitions on those work
nodes. TE-0477 landed probe and reach evidence as observed state.
TE-0478 landed the outer surface slice: the daemon API and the machines
CLI read probe evidence from the observed store first, keep legacy
fixture files readable for one release, dual-write new probe evidence
for that compatibility window, and keep their REST, CLI and agent-tool
wire keys unchanged. The ops surface files no longer carry pack literals,
and `OPS_PENDING` is empty.

### Migration rule

Use the strangler pattern. Add the kernel-backed path behind a workspace
flag, keep the current path as the default, and run the same scenario
through both paths. A slice becomes the default only when its parity
suite is green. The old file then leaves `OPS_PENDING` or is deleted.
No slice may put an ops type, status or relation literal into kernel
code. The ops pack owns those words.

Three kernel needs are part of the move:

1. **Document forms.** TE-0474 landed the pack-declared YAML document
   form and the workspace-collection node form. Playbooks load without a
   rewrite, and target entries in `workspace.yaml` load as reusable
   nodes with no migration. Job and step YAML records use the same
   document form in their later slices.
2. **Work-node effects.** TE-0475 landed the pack-free executor in
   `src/core/state/work.ts`. It creates a node, creates ordered child
   nodes, writes fields, writes relation edge objects, appends records
   and fires pack transitions. It does not know jobs or steps by name.
   `src/core/files/worknodes.ts` persists mutable YAML document nodes at
   the type's declared `document.path`.
3. **Condition gates.** TE-0475 extended declared conditions. A clause
   may read a node field, actor data, the writer machine, or a field
   across a declared relation. Gate steps, optional skips, start policy
   and same-machine mutation use these pack clauses.

### Playbooks as template nodes

A playbook stays at `ops/<name>.playbook.yaml`. The file text and its
sha256 do not change. The ops pack declares the playbook type with this
file glob and the YAML document form. The index derives `sha256` from
the file bytes. The value is never written into the file.

A playbook is a template node. It is never claimed and never done. Its
steps are template data, not live step nodes. `prebuild` and `postbuild`
stay ordered, matched relations to tool Apps. A job start resolves the
hook edges, expands each hook into a command step spec, and freezes the
expanded list in the job's `step_specs`. This keeps the present rule:
editing a playbook or an App after start never changes a running job.

The job's `playbook` field is an `instance_of` edge object. Its `sha256`
pin copies the playbook node's derived hash at job creation. Drift is
the pin compared with the current hash, the same rule as
`OPS_PLAYBOOK_CHANGED` today.

Parity proof:

- The same valid playbook files load with the same defaults and the same
  sha256 values.
- The same invalid files produce the same validation findings: unknown
  target, duplicate step id, missing `run`, forbidden `run`, bad
  `version_from`.
- A hooked playbook expands prebuild hooks, own steps and postbuild
  hooks in the same order. A hook to an App without `run` is refused
  with the same message.
- Editing a playbook after job start makes the next post fail with the
  same playbook-changed refusal.

### Targets, machines and envs as nodes

A target stays in `workspace.yaml` under `targets:`. The ops pack
declares it as a reusable target node through the workspace-collection
form. The entry stays configuration data. Runtime state never writes to
it. The lease relation, not the target file, carries liveness.

A machine is already a document node through `machines/*.machine.md`.
The env type gets the same document treatment for `envs/*.env.md`.
Machine edge kinds stay four `match` relations over one `edges` object
list. A target's `machine` and `app` strings resolve through the
declared relations and K-b keys. The stored strings do not change.
TE-0474 landed this static-node half; the deploy guard still runs on the
compatibility surface while later slices move execution.

The deploy guard becomes a read over relations:

1. Select `deploys_to` edges whose target machine and app match the
   job target.
2. Admit only a runner machine holding one of those edges.
3. When the edge names `repo`, compare it with the job's local repo
   dirs as today.

Parity proof:

- `te ops targets`, `te machines`, `te machines graph` and `te env`
  print the same rows for the fixture workspace.
- Machine and env validation produces the same findings, including a
  secret in `ssh`, a duplicate id, an unknown machine, a bad edge kind
  and a bad reach `via`.
- The deploy-guard fixture matrix gives the same admit/refuse answer for
  machine-only edges, machine/app edges, missing runner edges and repo
  mismatches.
- A machine rename rewrites the same file, env, edge, target, probe and
  job references as today.

### Jobs as work nodes

A job is a work node of ops-pack type `job`. It is never claimed. A new
job enters at `running`, or at `waiting` when its first live step is an
agent or gate step. Its id keeps the `<machine>-<NNNN>` form.

The target layout is one YAML file per job at
`.teamengage/ops/jobs/<machine>/<job-id>.yaml`. The machine folder keeps
the single-writer rule. A compatibility reader loads a legacy job file
with embedded steps during the move. New writes use the node layout.
The compatibility reader leaves the file unchanged.

The job node carries the stored run facts: writer machine, params,
start actor and time, target edge, playbook edge, kind, repo states,
version, rollback links and frozen step specs. `cursor` becomes derived
state: the first step in the ordered child list whose status is pending
or running. Rollback pre-skipped steps stay visible but never become the
cursor, exactly as today.

Job terminal states keep their current meaning. `stopped` and
`succeeded` sit on done. `aborted` sits on closed. `failed` is live,
pauses the work and keeps the lease. The machine activity ledger record
is appended by the same terminal transition.

Parity proof:

- Job ids allocate in the same per-machine sequence.
- Required params, defaults and unknown or missing values behave as they
  do today.
- The job and step files stay the only synced execution evidence; full
  logs stay in `~/.teamengage/ops-logs/`.
- A foreign-machine job is read-only on this machine.
- Terminal jobs append the same machine trans line with playbook, target,
  status and version.
- The legacy fixture files load without a rewrite, and their statuses
  and step results read the same.

### Steps as work nodes

A step is a work node of ops-pack type `step`, child of its job through
the ordered `has_steps` relation. The target layout is one YAML file per
step beneath its job, for example
`.teamengage/ops/jobs/<machine>/<job-id>/<step-id>.step.yaml`. Its node
id is `<job-id>-<step-id>`, so a step id is unique without a central
allocator.

The step node carries a copy of the spec it runs: kind, command, cwd,
expected exit, timeout, failure policy, optional mark, rollback command
and instruction. It also carries the run state: status, start and end
times, exit code, output tail, output hash, evidence, skip reason and
session. The copy is deliberate. It is the frozen audit record.

Only the cursor step may start, take a result or be skipped. A passed
step moves the cursor forward. A failed command or check either fails
the job or stops it when the spec says `on_fail: stop`. An agent or
gate cursor step parks the job as waiting. A skipped optional step needs
a reason. These rules are pack transitions plus the new condition
gates. They are not kernel literals.

Parity proof:

- A result for any step other than the cursor is refused with the same
  order error.
- Exit-code comparison against `expect_exit` gives the same pass/fail
  result.
- Output keeps the same 100-line tail and sha256; secret values are
  masked before the write.
- `on_fail: fail` and `on_fail: stop` produce the same job state.
- An agent step accepts evidence; a gate step refuses an agent session
  and admits the human approval.
- A non-optional skip is refused; an optional skip without a reason is
  refused; an optional skip with a reason advances the cursor.
- `version_from` reads the same last non-empty line and never applies
  to a rollback job.

### Target locks as lease relations

The job's `target` field is the declared `locks` relation. Its lease
record keeps the current shape and path:
`.teamengage/ops/locks/<target>/<job>.yaml` with target, job, machine,
session, time, `unsynced` and `conflicted`. The ops pack declares the
holder field as `job` and the write template as
`ops/locks/{target}/{holder}.yaml`; the fixed root is the literal prefix
before the first placeholder. Readers still accept the older
`ops/locks/<target>.yaml` and `<target>/<machine>.yaml` layouts. New
writes stay file-per-job.

The lease is live while the record exists, the holder job is running,
waiting or failed, and no expiry passed. `exclusive` refuses a second
job for the same target. A terminal job releases the lease. A failed job
keeps it. A rollback may take the source job's lease. A double take over
a sync gap resolves to the earlier timestamp, with machine and job id as
tie-breakers, as SC-10 says.

Parity proof:

- A second start on a live target is refused with the same busy error.
- A failed job still blocks a second job; resume refreshes the session
  on the lease.
- succeeded, stopped and aborted release the target.
- Two offline takes merge cleanly, the earlier take wins, and the loser
  is marked conflicted rather than deleted.
- An `unsynced` mark survives the same cases as today.

### Probes as observed state

A target's `probe`, `probe_every` and `version_match` stay stored target
configuration. A probe result is not stored in the target node. It is
observed state: value, time, source and bounded history. The raw output
stays machine-local, as today. The probe record never enters the plans
repo.

The observed declaration carries this rule as pack data:
`max_age_field: probe_every`. `probe_every` is a duration field on the
target, not one pack-wide duration. Freshness resolution reads that field
on the target node at read time and derives fresh, stale or unknown off
the Clock. A target with no readable `probe_every` has no fresh/stale
verdict; its probe evidence still displays as an observation.

A successful probe writes two facts when the target names an App: the
probe result on the target node, and the observed `version` on the
machine-to-App `installed_on` edge. The target probe observation is
machine-local and keeps the bounded series. It carries the same ok,
timeout, exit code, version, output tail, `by` and machine fields as the
legacy result. The version write keeps the writer machine in the observed
path. Reach probes are observed values on env reach edges, keyed by
`env>from>to>via` because reach is env configuration. `not_expected` and
`not_probed` run no command.

Parity proof:

- `te ops probe` stores the same ok, timeout, exit code, version and
  output tail fields, with `by` and machine provenance.
- `te ops watch` chooses the same due targets from `probe_every`, skips
  the same unreachable targets and never runs inside the daemon.
- Probe history keeps the bounded series needed for uptime, state flips
  and version changes.
- The running-now view gives the same deployed, drift, unknown,
  no_target and not_reachable states for the fixture matrix.
- A probe writes the same installed-version observation on the matching
  `installed_on` edge, and no observation for a target without an App.

TE-0477/TE-0478 status: landed. New probe evidence lands in the observed
store. The API, `te machines show` and running-now join read observed
evidence first. Legacy probe files remain readable fixtures for one
release and still receive a compatibility copy, so older machine-local
data and external readers do not break during the window.

### Timeouts as Clock gates

A running step gets a `timeout_at` date when it starts: the Clock time
plus the step's timeout duration. The ops pack declares that date field
with a zero-offset `timed_out` flag. A timeout is therefore a Clock
gate, not a hidden timer comparison.

The executor still kills a live command at the same timeout. That is
runner mechanics. The Clock gate is the consistency rule: when the time
passes and no result landed, the daemon timeout sweep fires the ops
pack's daemon transition and fails the step and the job. The step row is
the TE-0456 automatic row; the job row is the declared cascading daemon
move in the same sweep. A late result after the timeout refusal is out
of order and is refused.

Probe timeouts are configuration durations read by the probe runner.
`probe_every` is the max-age input for scheduling. Lease expiry uses the
lease construct's `expires` field when a target declares one. Current
ops locks have no TTL, so expiry stays undeclared in the first move.

Parity proof:

- A FakeClock test shows no timeout flag before `timeout_at` and the
  flag after it, with no stored freshness value.
- A command killed at its timeout posts the same exit result and output
  note as today.
- A crashed runner leaves a step that the daemon auto transition fails
  after the same deadline; a late post is refused.
- Lease expiry tests keep the existing no-TTL behaviour when no expiry
  field is declared.


### Secrets, logs, notes and machine ledgers as records

`secret_env` stays a list of names. A value never enters a node, a record
or the plans repo. The runner reads the secret on the machine that runs
the step. Before it posts output, it replaces each secret value with its
masked form. The same rule covers machine access: `ssh` fields hold key
references, never key text.

A step node keeps only the bounded output tail and its sha256. The full
output stays a machine-local log under `~/.teamengage/ops-logs/`. The
`step_output`, `job_trans`, `probe`, `reach_probe` and `note` record
streams stay declared in the ops pack. Machine activity ledger entries
become `job_trans` records on the machine node. Human notes become
`note` records on the machine or playbook node; the task proposal that
applies a note stays ordinary teamengage work.

Parity proof:

- The secret-mask fixture replaces the same values in output and leaves
  key text out of every synced file.
- The output tail keeps the same 100-line bound and hash.
- Full logs stay in the same machine-local directory.
- A terminal job writes the same readable machine ledger line.
- A human note opens the same apply-note task draft and marks the note
  applied only after that work lands.

### Env selection and reachability

The manual env choice still wins. Without one, the wifi network name
selects the matching env. With no match, no env applies. This selection
is a small pure function over workspace config and observed network
state. It is not daemon policy.

Reach edges stay machine configuration. `ssh` means direct reach,
`not_expected` means no probe, `not_probed` means no probe yet, and
`via` names the path through another machine. Probe results become
observed state on those edges: the relation is declared over the env's
`reach` object list, and the result is a local observed instance field
with bounded history. The runner uses the same selection before it runs
a playbook or a probe. A target that is not reachable is a skip or a
waiting state, never a hidden command run.

Parity proof:

- The env-selection fixture gives the same manual, wifi-match and none
  outcomes.
- A target behind `via` probes through the same machine path.
- `not_expected` and `not_probed` run no command.
- An unreachable target gives the same watch skip and the same
  not_reachable running-now state.

### Rollback and hooks

Rollback is node creation from ordered relation data. The source job's
passed steps are walked in reverse order. Each step with a rollback
command becomes a pending command step. Each step without one is stored
as skipped with the reason `no rollback command`. The rollback job
freezes these specs, links to the source through `rollback_of`, and the
source names it through `rollback_job`.

The rollback job names the same playbook through its own `instance_of`
edge. It uses the current playbook hash, as today. It never sets a
deployed version. The target lease moves only when the source still
holds it; a live lease of another job refuses the rollback start.

Parity proof:

- The rollback step order is exactly the reverse of the source's passed
  steps.
- Missing rollback commands become skipped steps in the same positions.
- A second rollback of the same source is refused.
- The lease transfer and busy cases match the current lock matrix.
- A rollback job never writes `version`, even when a command prints one.

### K9-3 execution, timeout, rollback and records parity matrix

| Surface | Behavior that must not change | Kernel-backed path | Proof |
|---|---|---|---|
| command execution | only the runner executes commands; the daemon stores and validates | `src/core/workflow/process.ts` runs the shell command; `src/core/ops/runner.ts` only adapts ops jobs to it | `src/core/workflow/process.test.ts`, `src/core/ops/runner.test.ts`, `src/cli/commands/ops.test.ts` |
| exit codes | `te ops exec` exits 0 done, 1 failed, 2 waiting, 3 refused | unchanged CLI/reporting surface over the same runner outcome | `src/cli/commands/ops.test.ts` |
| step start | a command step becomes running and writes `timeout_at` when execution starts | the runner posts the start through the step transition route before it spawns the command | `src/core/ops/runner.test.ts`, `src/core/ops/job-timeout.test.ts` |
| timeout kill | the command is killed at its timeout, posts exit `-1`, and keeps the same output note | the pack-free process runner owns the timer and kill | `src/core/workflow/process.test.ts` |
| timeout recovery | a crashed runner's step fails after the same Clock deadline; a late post is refused | `timeout_at` drives the pack's derived `timed_out` flag; the daemon sweep fires the declared daemon transitions | `src/core/state/work.test.ts`, `src/core/ops/job-timeout.test.ts` |
| output storage | the node keeps the last 100 lines plus sha256; the full log stays machine-local | unchanged result mutation over the runner's masked full output | `src/core/ops/execution-parity.test.ts`, `src/cli/commands/ops.test.ts` |
| secrets | declared secret values are `***` in posted output and never enter synced records | the runner masks values before posting; the full local log is machine-local | `src/core/workflow/process.test.ts`, `src/cli/commands/ops.test.ts` |
| rollback order | passed steps run in exact reverse order | rollback construction reads the ordered step relation data through the compatibility store | `src/core/ops/rollback-parity.test.ts`, `src/cli/commands/ops.test.ts` |
| rollback gaps | a step without a rollback command is stored skipped with `no rollback command` | unchanged frozen rollback spec list | `src/core/ops/rollback-parity.test.ts`, `src/cli/commands/ops.test.ts` |
| rollback lease | the target lease moves only from the source job; another live lease refuses start | unchanged lease matrix over the pack-declared lease path | `src/core/ops/rollback-parity.test.ts`, `src/core/ops/lock.test.ts` |
| single rollback | a source job names one rollback; a second start is refused | unchanged source back-link guard | `src/core/ops/rollback-parity.test.ts` |
| rollback version | a rollback never writes a deployed version | `settle` skips version extraction for rollback jobs | `src/core/ops/rollback-parity.test.ts` |
| machine ledger | a terminal job writes the same readable machine activity line | `job_trans` resolves its file path from the ops pack record stream | `src/core/ops/trans.test.ts` |
| human notes | machine and playbook notes keep the same readable block text and apply-note draft flow | the `note` stream's declared section supplies the notes heading | `src/core/ops/notes.test.ts` |
| kernel boundary | runner, trans and notes carry no quoted pack type, status or relation literal | compatibility wording uses pack-derived constants; generic execution/record helpers live under kernel folders | `src/core/pack/kernel-guard.test.ts` |

### Runner, API, CLI, agent tools and the ops floor

The daemon still never runs playbook commands. The runner is the only
executor. In the target design it is a pack-free process runner: it
reads the cursor step, runs its declared command, observes the Clock
deadline, masks declared secret values and posts the result through the
node transition API.

The daemon API becomes a thin actor boundary. It resolves the actor,
checks the pack transition and applies the returned effects. It no
longer implements job order, skip policy or rollback construction. The
CLI, agent tools and ops floor read node state, relations, observed
values and record streams. Their visible words come from the ops pack,
like the rest of the UI reads its own pack.

TE-0478 status: the visible surface contract is preserved while the
backing data is kernel-shaped. Jobs and steps remain work nodes behind
the existing compatibility zod view; static documents come from document
nodes; probe and reach evidence come from observed state. The REST keys,
agent-tool keys, CLI output and exit codes did not change.

Parity proof:

- `te ops exec` keeps the same exit codes: 0 done, 1 failed, 2 waiting,
  3 refused.
- The REST route shapes and agent tool replies keep their current keys
  for one release, even when their implementation reads nodes.
- The ops floor shows the same jobs, waiting gates, machine cards,
  running-now states and probe buttons.
- The kernel guard passes with no entry for the migrated file in
  `OPS_PENDING`.

### Removal order

1. Document nodes and validation: playbooks, targets, machines and envs.
2. Job and step nodes, the work-node effects runner, condition gates and
   leases.
3. Runner execution, rollback, timeouts and records.
4. Probes and running-now as observed state.
5. API, CLI, agent tools and the ops floor, including the machine and
   env commands.
6. Delete the compatibility reader and the old runtime files only after
   the full parity matrix is green on both stores.

The draft build tasks under TE-0339 follow this order: TE-0474,
TE-0475, TE-0476, TE-0477 and TE-0478. Each task names the
`OPS_PENDING` files it removes. No task deletes the old path before
its parity proof is green. TE-0468 through TE-0472 are superseded
proposals: autonomy solo auto-approved them, while this spike requires
human-reviewed drafts.

## Where the records live

| What | Path |
|---|---|
| Playbooks | `<task folder>/ops/*.playbook.yaml` |
| Machines | `<task folder>/machines/*.machine.md` (+ git-ignored `*.machine.local`) |
| Machine activity logs | `<task folder>/machines/*.machine.trans.md` |
| Envs | `<task folder>/envs/*.env.md` |
| Job records | `.teamengage/ops/jobs/<machine>/<job-id>.yaml` |
| Target locks | `.teamengage/ops/locks/<target>/<job>.yaml` |
| Full step logs (local only) | `~/.teamengage/ops-logs/<job>/<step>.log` |

Job files, locks and events sync through the plans repo like every other
TeamEngage record — `te sync` carries them. The ops-logs folder stays on
the machine that ran the steps.
