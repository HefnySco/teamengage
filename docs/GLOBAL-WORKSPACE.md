# GLOBAL-WORKSPACE — one hidden workspace for global objects (TE-0668)

This spike fixes the design for epic TE-0667. It changes no code. TE-0669
(registry and scope), TE-0670 (machine merge), TE-0671 (sync and import)
and TE-0672 (web) build what this document says. When this document and a
task summary differ, this document wins; say so in the task log.

## 0. The problem, as built

- The ops pack type `machine` reads `machines/*.machine.md` in each
  workspace (`src/packs/ops/pack.yaml:221`, `loadMachines` in
  `src/core/ops/machine.ts:218`).
- `mhefny-dt` and `mhefny-laptop` exist in both `de_tasks` and
  `teamengage_os`. The copies have drifted: the `de_tasks` copy of
  `mhefny-dt` has 19 `deploy` edges that the other copy has not, and the
  laptop's `sync` and USB-mirror edges are in one copy only.
- A machine is a physical fact. It must have one source.

## 1. The main design choice: the global workspace is NOT in `ctx.workspaces`

The daemon keeps its project workspaces in `ctx.workspaces`. Many places
treat that map as "the workspaces the human picks from": they count it,
they default to its only entry when it holds one, and they list its names
in the `--ws` refusal.

**Rule G1.** The daemon loads the global workspace into its own slot,
`ctx.global?: WorkspaceRuntime`. It never puts it into `ctx.workspaces`.

Reason: with G1, every loop below that must skip the global workspace
skips it with no change. Only the few places that must include it need
code. A missed place then fails safe: the global workspace is left out,
never leaked into the picker, the inbox or dispatch. The opposite design
(one map, a filter at each loop) fails unsafe: one missed filter puts
global items into a count or a pick.

**Rule G2.** CLI code that reads `~/.teamengage/workspaces.yaml`
directly gets the same split: `loadRegistry()` keeps its shape, and a new
`projectEntries(registry)` / `globalEntry(registry)` pair is the only way
to loop. A direct `Object.entries(registry.workspaces)` loop is a lint or
test finding after TE-0669.

## 2. Every loop over all workspaces, with a verdict

Grep used (TE-0668 summary): `workspaces.values()`, `workspaces.entries()`,
`workspaces.keys()`, for-of over `ctx.workspaces`, `workspaces.size`, plus
direct registry loops (`Object.entries|values(…registry….workspaces)`).
Test files are left out.

Verdicts:

- **skip** — the place must not see the global workspace. With G1 / G2
  this needs no code; TE-0669 adds a test where the column says so.
- **include** — the place must also handle `ctx.global` / the global
  entry. TE-0669 (or the task named) adds code and a test.
- **merge** — the place reads global nodes only through the machine merge
  of section 3 (TE-0670).

### 2a. Daemon

| Place | What it does | Verdict | Note |
|---|---|---|---|
| `src/daemon/main.ts:214` | loads each registry entry: store, watcher, overlay, links, dispatcher | **include** | the global entry loads store + watcher (+ overlay when its mode is overlay) into `ctx.global`; **no** Dispatcher, no `autoPushSoon` unless its `sync: auto`, no session idle limit |
| `src/daemon/main.ts:300` | prefix collisions across workspaces | **include** | the global prefix (default `GLB`) must not clash with a project prefix |
| `src/daemon/main.ts:317` | close watchers when a second daemon is found | **include** | close `ctx.global` too |
| `src/daemon/main.ts:336` | `workspaces:` list in the health reply | skip | add `global: <name>` beside it, not inside |
| `src/daemon/main.ts:358` | close watchers on shutdown | **include** | as :317 |
| `src/daemon/main.ts:369` | dispatch tick per workspace | skip | the global workspace has no dispatcher |
| `src/daemon/main.ts:387` | auto sweeps: accept, transitions, spawns, repeats, approve, plan done, archive, claim release | skip | no lifecycle in the global workspace (rule R3) |
| `src/daemon/main.ts:483` | start banner `N workspace(s)` | skip | add `+ global` to the banner |
| `src/daemon/server/context.ts:45` | `workspaceSelectError` — the "N workspaces registered" refusal | skip | the count and names stay project-only |
| `src/daemon/api/api.ts:116` | `wsrFor` — default to the only workspace | skip | `--ws <global-name>` is refused with "the global workspace is not a project — use te global …" |
| `src/daemon/api/api.ts:1489` | team page: claims and mail per workspace | skip | no claims there |
| `src/daemon/api/api.ts:1954` | dispatch route workspace pick | skip | |
| `src/daemon/api/api.ts:2207` | `discoverOrphans` per dispatcher | skip | |
| `src/daemon/api/api.ts:2359` | `/api/sync-all` (`te sync`) | **include** | TE-0671: sync the global plans repo first, then the project; one result row each |
| `src/daemon/api/api.ts:2491` | `/api/sync` status | **include** | TE-0671: add a `global` block to the reply |
| `src/daemon/api/api.ts:2505` | `/api/workspaces` — the web picker | skip | add `global: {name, root}` beside the list for the Sync and Machines pages |
| `src/daemon/api/ui.ts:63` | tagline from the loaded packs | skip | |
| `src/daemon/api/opsapi.ts:1279` | `opsWsr` — default to the only workspace | skip | |
| `src/daemon/api/opsapi.ts:1289` | ops job timeout sweep | skip | no jobs in the global workspace (section 4) |
| `src/daemon/links/links.ts:17` | `LinkedWorkspaces.load` — `links:` indexes, read once at boot | skip | do **not** model the global workspace as a link: link indexes are loaded once and go stale. The merge reads files (section 3) |
| `src/daemon/dispatch/**` | one Dispatcher per project workspace | skip | rule R3 |
| `src/daemon/sync/**` (`syncStatus`, `pullPlans`, `commitPlans`, `pushPlansAuto`) | per runtime | **include** | called with `ctx.global` by the sync routes above; no new loop |

### 2b. Agent API and MCP

| Place | What it does | Verdict | Note |
|---|---|---|---|
| `src/agent/http.ts:1065` | `bye` — default to the only workspace | skip | |
| `src/mcp/server/mcp.ts:260` | default MCP profile from every workspace | skip | |
| `src/mcp/server/mcp.ts:608` | route an item id to its owner by prefix | skip | a `GLB-` id resolves to no project — the reply says "global objects are not work items" |
| `src/mcp/server/mcp.ts:613` | `workspaceKey` — reverse lookup | skip | |
| `src/mcp/server/mcp.ts:648` | `pickWorkspace` — default and refusal | skip | |
| `src/mcp/server/mcp.ts:868` | session close — default workspace | skip | |
| `src/mcp/pack.ts:106` | primary packs for the MCP vocabulary | skip | |
| `src/mcp/tools/human.ts:33` | `dispatcherFor` reverse lookup | skip | |

### 2c. Core and CLI (direct registry reads)

| Place | What it does | Verdict | Note |
|---|---|---|---|
| `src/core/config/config.ts:94` | `loadRegistry` | — | keeps its shape; TE-0669 adds `global?: boolean` to `WorkspaceRegistryEntry` and the two helpers of G2 |
| `src/core/config/config.ts:147` | `registeredPrefixUses` — prefix clash check at `te init` | **include** | as `main.ts:300` |
| `src/core/config/config.ts:177` | `resolveWorkspace` — finds the entry by root for overrides | **include** | it must find the global entry too (overrides apply to it) |
| `src/core/config/config.ts:298` | `resolveWorkspaceByName` | **include** | used by `te global …` and `te validate --ws <global>` |
| `src/core/pack/load.ts:2422` `registryPlansDirs` (raw YAML read, used by `modulePackName` :2452 and `resolveModulePackPath` :2469) | picks the kernel's module pack: the one primary pack every registered workspace agrees on, else `teamengage` | **skip — critical** | the global workspace's primary is `ops`. If it counts, a machine whose projects all run `brainstorm` (or `focus`) gets two primaries and silently falls back to `teamengage`. This reader parses the YAML itself (no `loadRegistry`, to avoid a module cycle), so G2 does not reach it: TE-0669 must skip `global: true` entries here by hand and add a test |
| `src/cli/commands/init.ts:108` | writes the registry entry at `te init` | **include** | `te init --global` writes `global: true` and refuses when a global entry exists |
| `src/cli/commands/skills.ts:202` | pack skill plans per workspace | skip | |
| `src/cli/commands/agents-md.ts:31` | IDE rule file task roots | skip | no agent works there |
| `src/cli/commands/guard.ts:29` | guard hook: protected `.teamengage/` roots | **include** | the global workspace's tracking files get the same guard |
| `src/cli/commands/prune.ts:63` | pick the workspace from the cwd | skip | |
| `src/cli/commands/devin-scope.ts:296` | Devin `Write()` scope per workspace | skip | coders never write the global workspace |
| `src/cli/commands/machines.ts:72` | the CLI's own "N workspaces registered" text | skip | built from `/api/workspaces`, which stays project-only |
| `src/cli/commands/demo.ts:134,394` | demo homes copy the registry | skip | demo homes get no global entry unless a demo asks for one |
| `src/core/ops/machine.ts:218` `loadMachines` and its callers (`cli/commands/machines.ts`, `core/ops/{doccache,facts,rename,runner,unit}.ts`, `daemon/api/{opsapi,ops}.ts`, `mcp/tools/write.ts`) | read machine documents of one root | **merge** | TE-0670 — section 3 |

`te validate` (no loop of its own; it runs per runtime): **include** — TE-0669
makes `te validate` also report the global workspace's findings, under a
`global:` heading, and `te validate --ws <global>` reports only those.

## 3. The machine merge rule

### 3a. Field split

| Field | Home | Why |
|---|---|---|
| `id`, `aliases`, `title` | global | identity |
| `host`, `hostnames`, `ip`, `mount` | global | how to reach the box |
| `ssh` | global | references only (the pack already refuses secrets) |
| `kind`, `tier`, `sys`, `hardware`, `listeners` | global | what the box is |
| `roles` | global | runner / build / deploy is a fact of the box |
| `handled_by` | global | the agents and skills that know the box |
| `runner` | global `.machine.local` only | "this record is the computer I sit at" — per computer, never synced |
| edges of kind `sync`, `shadow_of`, `talks_to` | global | machine-to-machine facts |
| `apps` | overlay | an app is a project concept (`installed_on` → App) |
| edges of kind `deploy` | overlay | a deploy edge names a project's app (`to: machine/app`) |
| `folders`, `databases` | overlay | project paths on the box |
| `rules` | **both** | a global rule ("never reboot during flights") and project rules; lists concatenate |

`edges` is one field in the file. The split is by `kind`: the loader
reads `deploy` edges from the overlay and the other kinds from the base.

### 3b. Merge order

For machine `m` in project workspace `P`:

1. global base `machines/m.machine.md` (global workspace)
2. global `.machine.local` (per-computer overrides of global fields)
3. overlay `machines/m.machine.md` in `P`
4. overlay `.machine.local` in `P` (per-computer overrides of overlay
   fields, plus the `env:` pin of `src/core/ops/env.ts:186`, which names
   an env of `P`)

Scalars: a later step never sets a global scalar (see 3c). Objects
(`sys`, `ssh`): steps 1–2 only. Lists: section 3d.

### 3c. The cases

| Case | Result |
|---|---|
| base and overlay | one node: global fields from 1–2, overlay fields from 3–4 |
| base, no overlay in `P` | the node exists in `P` with no `apps`, no `deploy` edges, no `folders`/`databases`; the Machines view shows it (TE-0672 "add an overlay" hint) |
| overlay, no base | the overlay is **not** a machine node. `te validate` finding (error) `ops_machine_overlay`: "machines/m.machine.md: overlay for 'm' has no global machine — run te global import, or add m to the global workspace". Deploy edges that name `m` then report "edge to unknown machine" as today |
| overlay sets a global field (e.g. `host`) | the value is **ignored**, never merged. Finding (warning) `ops_machine_overlay`: "machines/m.machine.md: 'host' is a global field — set it in the global workspace". Warning, not error: a half-migrated file keeps working from the base |
| overlay `.machine.local` sets a global field | same warning; ignored. The global `.machine.local` is the place for per-computer global overrides |
| overlay has an edge of kind `sync`, `shadow_of` or `talks_to` | ignored + the same warning, naming the edge |
| base has a `deploy` edge or `apps`/`folders`/`databases` | ignored in every project + warning in the global workspace's validate: "'apps' is a workspace field — move it to a project overlay" |
| `rules` in both | base rules first, then overlay rules; an exact duplicate string is dropped |
| `aliases` in the overlay | ignored + warning (aliases are identity) |
| two overlays for one id in one workspace | the existing `unique_node` rule (`ops_machine`) reports it, as today |
| the global workspace is not registered | today's behaviour: the project's own `machines/*.machine.md` are full machines. The merge only starts when a global entry exists. This keeps every machine without a global workspace working, and makes TE-0670 safe to ship before the import |

### 3d. Lists in both places

Only `rules` and `edges` can come from both, and `edges` is split by kind
(3a), so the only real list merge is `rules` (concatenate, dedupe). Every
other list has one home; a copy in the wrong file is ignored with a
warning (3c). No list is merged by key — that keeps the rule simple and
makes drift visible instead of hidden.

### 3e. How an edge names a machine across the split

An edge `to:` stays `machine` or `machine/app` (`edgeTarget`,
`src/core/ops/machine.ts:34`). Ids are global, so `machine` resolves
against the merged machine set of the same project workspace:

- `deploy` edge in `P`'s overlay of `mhefny-dt`, `to: cloud-ardupilot/de_auth_node`:
  `cloud-ardupilot` must exist (base, or base + overlay), and
  `de_auth_node` must be in the **merged** `apps` of `cloud-ardupilot`
  in `P` — so in `P`'s overlay of `cloud-ardupilot`. The `edge_member`
  rule already reads `apps` of the target node; it reads the merged node.
- `sync` edge in the base of `mhefny-laptop`, `to: github-origin-local`:
  resolves against the global machine set; it is valid in every project.
- No `ws:` prefix is needed on a machine id: there is exactly one global
  machine set.

### 3f. Where the merge runs

In `loadMachines(root)` (`src/core/ops/machine.ts:218`), not in the
daemon: every caller (CLI `te machines`, the runner, facts, the ops API)
goes through it, with or without a daemon. TE-0670 gives it the global
root from `globalEntry(loadRegistry(home))`. The document cache key adds
the global tree's signature (`documentTreeSignature` and
`directorySignature` of the global `machines/`), so an edit in the global
workspace is seen at the next read, with no watcher link between
workspaces.

The validation nodes (`machineNodes`) are built from the merged machines,
so the pack's `validate:` rules (`unique_node`, `field_in`, `object_keys`,
`edge_member`) run on the merged node unchanged.

## 4. Registry shape, scope, and the other machine files

### 4a. Registry

```yaml
# ~/.teamengage/workspaces.yaml
workspaces:
  de_tasks:      { root: ~/droneengage/Tasks }
  teamengage_os: { root: ~/de_code/Tasks-TeamEngage-OS }
  global:        { root: ~/.teamengage/global, global: true }
```

- `global: true` is a new optional key on `WorkspaceRegistryEntry`
  (`src/core/model/workspace.ts:537`).
- **One global workspace only.** A second `global: true` entry: the
  registry loader refuses both global entries and loads the projects —
  daemon load error "two global workspaces registered (a, b) — keep one".
- **Default path** `~/.teamengage/global`, created by
  `te init --global [--root <path>] [--remote <url>]`. Name `global`,
  prefix `GLB`, `mode: standard` (no task folder; plans and documents in one
  git repo), `packs: [ops]`, `sync: manual`.
- It is a normal git repo with its own private remote. `~/.teamengage`
  holds machine-local state (tokens, logs, runs); the global repo is one
  sub-folder of it and its `.gitignore` covers `*.local`.

### 4b. `scope: global` on a pack type

- New optional key on a pack type: `scope: global | project`, default
  `project`.
- The loader refuses `scope: global` with `claimable: true`, with
  `statuses` beyond one standing status (a global node has no
  lifecycle), and with `workspace_collection:`.
- In the **global** workspace the loader indexes only `scope: global`
  types of its packs; other types of the same pack are not indexed there
  (so the ops pack's `job`, `playbook`, `env` and `target` are absent).
- In a **project** workspace a `scope: global` type is still indexed —
  as the merged node of section 3. For the ops `machine` type this is the
  only change: it gets `scope: global`.
- Rule R3: claim, dispatch, review, auto sweeps and every transition are
  refused for a node in the global workspace. The kernel guard is one
  check in the claim / transition path on `wsr === ctx.global`, plus the
  loader rule above.

### 4c. Ops jobs and step records

`.teamengage/ops/jobs/{machine}/{id}.yaml` and the step records stay in
the **project** workspace that ran the playbook. A job is work, not a
machine fact. `{machine}` keeps naming the machine id; the id is global
and resolves through the merge. No job file moves.

### 4d. `.machine.local`

Per-computer, git-ignored overrides. One in the global workspace (global
fields, `runner: true`, key paths) and one per project overlay (overlay
paths, the `env:` pin). See merge order 3b. The env pin writer
(`src/core/ops/env.ts:235`) keeps writing the **project** overlay's
`.machine.local`, because an env belongs to a project.

### 4e. `.machine.trans.md` (activity log)

- Job lines (written by the JobStore when a job ends) stay in the
  **project** workspace's `machines/<id>.machine.trans.md`, next to the
  job record they summarise.
- Ad hoc lines (`te machines trans <id> "text"`) describe the box itself
  and go to the **global** workspace's file.
- The machine page (TE-0672) shows both, merged by time, each line
  marked global or with its project name.

### 4f. `.agents.md` (agent scan detail, e.g. `rpi5.agents.md`)

A deep scan of the box — a global fact. It moves to the global
workspace's `machines/`. An overlay may not have one; `te validate` in a
project reports a project `.agents.md` as "move it to the global
workspace" (warning) once a global base exists.

## 5. Migration of the duplicate machines

`te global import` (TE-0671). Steps:

1. **Preconditions.** A global workspace is registered; every plans repo
   involved (`de_tasks`, `teamengage_os`, global) has no uncommitted
   changes, else refuse and name the repo.
2. **Collect.** For each project workspace, load its machines the old way
   (no merge). Group by machine id.
3. **Global fields.** For each id, compare the global fields of 3a across
   the copies. One value → take it. Different values → list them, by
   workspace, and the human picks (dry run prints the list and stops;
   `--choose <id>.<field>=<workspace>` or an interactive prompt sets the
   choice). Never pick silently.
4. **Machine-to-machine edges.** The union of `sync`, `shadow_of`,
   `talks_to` edges across copies, deduped by `kind` + `to`. A same
   `kind` + `to` with different notes is a choice like step 3. This is
   where the laptop's `sync` and USB-mirror edges, today in one copy,
   become global.
5. **Write the base.** One `machines/<id>.machine.md` in the global
   workspace: global fields, base edges, the body of the copy the human
   picks for the notes (default: the longest body). Move `<id>.agents.md`
   (step 4f) and the global part of `.machine.local` (`runner`, key
   paths).
6. **Rewrite the copies as overlays.** In each project: keep only `id`,
   `apps`, `deploy` edges, `folders`, `databases`, project `rules`. The
   19 `deploy` edges of `de_tasks`' `mhefny-dt` stay in `de_tasks`; the
   `teamengage_os` overlay keeps its own `apps`. A copy left with only an
   `id` is deleted (it adds nothing).
7. **Ad hoc trans lines** move to the global `.machine.trans.md`; job
   lines stay (4e).
8. **Check.** `te validate` in every workspace shows no `ops_machine` or
   `ops_machine_overlay` finding. Commit each repo with one message;
   never push (the human pushes, or `te sync`).

Machines that exist in one workspace only (`rpi5`, `cloud-ardupilot`, …)
take the same path with no choices: their global part moves, their
project part stays as an overlay.

## 6. What each task builds

| Task | Builds |
|---|---|
| TE-0669 | G1 (`ctx.global`), G2 (registry helpers), section 2 verdicts marked **include** except sync, the `te validate` global heading, `scope:` key and its loader rules (4b), R3 guard, `te init --global`, tests for the **skip** rows that touch the picker, the `--ws` count and dispatch |
| TE-0670 | section 3 in `loadMachines`, the `ops_machine_overlay` findings, `scope: global` on the ops `machine` type, 4d and 4e routing |
| TE-0671 | `/api/sync-all` and `/api/sync` include rows, `te global import` (section 5) |
| TE-0672 | merged machine page and Machines view, source marks, the two trans streams (4e) |

## 7. Open points for the human

These do not block TE-0669. Answer before TE-0670 starts.

1. `tier` (dev / test / prod) is in the global column. A box can be
   `test` for one project and `prod` for another. Keep it global, or move
   it to the overlay?
2. `roles` (runner, build, deploy) is global here. Same question.
3. The global prefix `GLB` and the name `global` — keep, or choose
   others?
