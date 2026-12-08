# GLOBAL-WORKSPACE — the superglobal workspace: one hidden workspace for objects shared by every workspace (TE-0668)

**Name.** The shared workspace is called **superglobal** (prefix `SGL`),
not "global". "global" already means two other things: the `de_tasks`
project `global` (prefix `GL`, folder `global/`) and `te agents-md
--global` (the IDE's global rules file). Names are lowercase; every CLI
flag, registry key and config value converts `superGlobal` or
`SuperGlobal` to `superglobal` and accepts it — case is never an error.
In code the runtime slot is `ctx.superGlobal`.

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

## 1. The main design choice: the superglobal workspace is NOT in `ctx.workspaces`

The daemon keeps its project workspaces in `ctx.workspaces`. Many places
treat that map as "the workspaces the human picks from": they count it,
they default to its only entry when it holds one, and they list its names
in the `--ws` refusal.

**Rule G1.** The daemon loads the superglobal workspace into its own slot,
`ctx.superGlobal?: WorkspaceRuntime`. It never puts it into `ctx.workspaces`.

Reason: with G1, every loop below that must skip the superglobal workspace
skips it with no change. Only the few places that must include it need
code. A missed place then fails safe: the superglobal workspace is left out,
never leaked into the picker, the inbox or dispatch. The opposite design
(one map, a filter at each loop) fails unsafe: one missed filter puts
superglobal items into a count or a pick.

**Rule G2.** CLI code that reads `~/.teamengage/workspaces.yaml`
directly gets the same split: `loadRegistry()` keeps its shape, and a new
`projectEntries(registry)` / `superglobalEntry(registry)` pair is the only way
to loop. A direct `Object.entries(registry.workspaces)` loop is a lint or
test finding after TE-0669.

## 2. Every loop over all workspaces, with a verdict

Grep used (TE-0668 summary): `workspaces.values()`, `workspaces.entries()`,
`workspaces.keys()`, for-of over `ctx.workspaces`, `workspaces.size`, plus
direct registry loops (`Object.entries|values(…registry….workspaces)`).
Test files are left out.

Verdicts:

- **skip** — the place must not see the superglobal workspace. With G1 / G2
  this needs no code; TE-0669 adds a test where the column says so.
- **include** — the place must also handle `ctx.superGlobal` / the superglobal
  entry. TE-0669 (or the task named) adds code and a test.
- **merge** — the place reads superglobal nodes only through the machine merge
  of section 3 (TE-0670).

### 2a. Daemon

| Place | What it does | Verdict | Note |
|---|---|---|---|
| `src/daemon/main.ts:214` | loads each registry entry: store, watcher, overlay, links, dispatcher | **include** | the superglobal entry loads store + watcher (+ overlay when its mode is overlay) into `ctx.superGlobal`; **no** Dispatcher, no session idle limit |
| `src/daemon/main.ts:98` | `autoPushSoon` — the sync:auto trailing push | **include** | resolve `ctx.superGlobal` when the workspace is the superglobal one, so `sync: auto` still pushes its plans repo |
| `src/daemon/main.ts:300` | prefix collisions across workspaces | **include** | the superglobal prefix (default `SGL`) must not clash with a project prefix |
| `src/daemon/main.ts:317` | close watchers when a second daemon is found | **include** | close `ctx.superGlobal` too |
| `src/daemon/main.ts:336` | `workspaces:` list in the health reply | skip | add `superglobal: <name>` beside it, not inside |
| `src/daemon/main.ts:358` | close watchers on shutdown | **include** | as :317 |
| `src/daemon/main.ts:369` | dispatch tick per workspace | skip | the superglobal workspace has no dispatcher |
| `src/daemon/main.ts:387` | auto sweeps: accept, transitions, spawns, repeats, approve, plan done, archive, claim release | skip | no lifecycle in the superglobal workspace (rule R3) |
| `src/daemon/main.ts:483` | start banner `N workspace(s)` | skip | add `+ superglobal` to the banner |
| `src/daemon/server/context.ts:45` | `workspaceSelectError` — the "N workspaces registered" refusal | skip | the count and names stay project-only |
| `src/daemon/api/api.ts:116` | `wsrFor` — default to the only workspace | skip | `--ws <superglobal-name>` is refused with "the superglobal workspace is not a project — use te superglobal …" |
| `src/daemon/api/api.ts:1489` | team page: claims and mail per workspace | skip | no claims there |
| `src/daemon/api/api.ts:1954` | dispatch route workspace pick | skip | |
| `src/daemon/api/api.ts:2212` | `discoverOrphans` per dispatcher | skip | |
| `src/daemon/api/api.ts:2364` | `/api/sync-all` (`te sync`) | **include** | TE-0669 lands this api.ts hunk (TE-0671's Touches do not list api.ts): with `ctx.superGlobal`, run its plans-repo sync first — dry-run reports it, real run calls `syncNow` with no code repos and no claim release — then the project; the reply gains `superglobal` beside `plans`/`code` |
| `src/daemon/api/api.ts:2492` | `/api/sync` status | **include** | TE-0669 same hunk: the reply gains `superglobal: syncStatus(ctx.superGlobal)`; its claim/delivery fields stay empty |
| `src/daemon/api/api.ts:2508` | `/api/workspaces` — the web picker | skip | add `superglobal: {name, root}` beside the list for the Sync and Machines pages |
| `src/daemon/api/ui.ts:63` | tagline from the loaded packs | skip | |
| `src/daemon/api/opsapi.ts:1279` | `opsWsr` — default to the only workspace | skip | |
| `src/daemon/api/opsapi.ts:1289` | ops job timeout sweep | skip | no jobs in the superglobal workspace (section 4) |
| `src/daemon/links/links.ts:17` | `LinkedWorkspaces.load` — `links:` indexes, read once at boot | skip | do **not** model the superglobal workspace as a link: link indexes are loaded once and go stale. The merge reads files (section 3) |
| `src/daemon/dispatch/**` | one Dispatcher per project workspace | skip | rule R3 |
| `src/daemon/sync/**` (`syncStatus`, `pullPlans`, `commitPlans`, `pushPlansAuto`) | per runtime | **include** | called with `ctx.superGlobal` by the sync routes above; no new loop |

### 2b. Agent API and MCP

| Place | What it does | Verdict | Note |
|---|---|---|---|
| `src/agent/http.ts:1065` | `bye` — default to the only workspace | skip | |
| `src/mcp/server/mcp.ts:260` | default MCP profile from every workspace | skip | |
| `src/mcp/server/mcp.ts:608` | route an item id to its owner by prefix | skip | a `SGL-` id resolves to no project — the reply says "superglobal objects are not work items" |
| `src/mcp/server/mcp.ts:613` | `workspaceKey` — reverse lookup | skip | |
| `src/mcp/server/mcp.ts:648` | `pickWorkspace` — default and refusal | skip | |
| `src/mcp/server/mcp.ts:868` | session close — default workspace | skip | |
| `src/mcp/pack.ts:106` | primary packs for the MCP vocabulary | skip | |
| `src/mcp/tools/human.ts:33` | `dispatcherFor` reverse lookup | skip | |

### 2c. Core and CLI (direct registry reads)

| Place | What it does | Verdict | Note |
|---|---|---|---|
| `src/core/config/config.ts:94` | `loadRegistry` | — | keeps its shape; TE-0669 adds `superglobal?: boolean` to `WorkspaceRegistryEntry` and the two helpers of G2 |
| `src/core/config/config.ts:147` | `registeredPrefixUses` — prefix clash check at `te init` | **include** | as `main.ts:300` |
| `src/core/config/config.ts:177` | `resolveWorkspace` — finds the entry by root for overrides | **include** | it must find the superglobal entry too (overrides apply to it) |
| `src/core/config/config.ts:298` | `resolveWorkspaceByName` | **include** | used by `te superglobal …` and `te validate --ws <superglobal>` |
| `src/core/pack/load.ts:2424` `registryPlansDirs` (raw YAML read, used by `modulePackName` :2454 and `resolveModulePackPath` :2471) | picks the kernel's module pack: the one primary pack every registered workspace agrees on, else `teamengage` | **skip — critical** | the superglobal workspace's primary is `ops`. If it counts, a machine whose projects all run `brainstorm` (or `focus`) gets two primaries and silently falls back to `teamengage`. This reader parses the YAML itself (no `loadRegistry`, to avoid a module cycle), so G2 does not reach it: TE-0669 must skip `superglobal: true` entries here by hand and add a test |
| `src/cli/commands/init.ts:114` | writes the registry entry at `te init` | **include** | `te init --superglobal` writes `superglobal: true` and refuses when a superglobal entry exists; a project `te init` writes `machine_merge: true` when a superglobal entry is registered (4b) |
| `src/cli/commands/skills.ts:202` | pack skill plans per workspace | skip | |
| `src/cli/commands/agents-md.ts:31` | IDE rule file task roots | skip | no agent works there |
| `src/cli/commands/guard.ts:29` | guard hook: protected `.teamengage/` roots | **include** | the superglobal workspace's tracking files get the same guard |
| `src/cli/commands/prune.ts:63` | pick the workspace from the cwd | skip | |
| `src/cli/commands/devin-scope.ts:296` | Devin `Write()` scope per workspace | skip | coders never write the superglobal workspace |
| `src/cli/commands/machines.ts:72` | the CLI's own "N workspaces registered" text | skip | built from `/api/workspaces`, which stays project-only |
| `src/cli/commands/demo.ts:134,394` | demo homes copy the registry | skip | demo homes get no superglobal entry unless a demo asks for one |
| `src/core/ops/machine.ts:218` `loadMachines` and its callers (`cli/commands/machines.ts`, `core/ops/{facts,rename,runner,unit}.ts`, `daemon/api/{opsapi,ops}.ts`, `mcp/tools/write.ts`); the doc-cache signature in `core/ops/doccache.ts` | read machine documents of one root | **merge** | TE-0670 — section 3. The cache stats every file under `machines/`; it must also stat the superglobal `machines/` dir, or a superglobal edit would not invalidate a project's cached machines |

`te validate` (no loop of its own; it runs per runtime): **include** — TE-0669
makes `te validate` also report the superglobal workspace's findings, under a
`superglobal:` heading, and `te validate --ws <superglobal>` reports only those.

Sync route contract (the api.ts hunks are TE-0669's; TE-0671 lands the CLI
print, the Sync-page row, `te superglobal import` and the docs):

- `POST /api/sync-all`: when `ctx.superGlobal` exists, its plans repo syncs
  before the project's. Dry-run reports `superglobal` with the same shape as
  `plans` (`plansGitStatus` + mirrors + clashes, nothing changed). A real run
  calls `syncNow(ctx.superGlobal, …)` — no `syncCode`, no `--leave` claim
  release (the superglobal workspace has no claims) — and puts the result or
  `{error}` in `superglobal`. The project `plans`/`code` fields are unchanged.
- `GET /api/sync`: the reply keeps the project's `SyncStatus` and adds
  `superglobal: syncStatus(ctx.superGlobal)`. `unsyncedClaims`, `notPushed`
  and `pushed` are empty there — the superglobal workspace holds no items.

## 3. The machine merge rule

### 3a. Field split

| Field | Home | Why |
|---|---|---|
| `id`, `aliases`, `title` | superglobal | identity |
| `host`, `hostnames`, `ip`, `mount` | superglobal | how to reach the box |
| `ssh` | superglobal | references only (the pack already refuses secrets) |
| `kind`, `sys`, `hardware`, `listeners` | superglobal | what the box is |
| `tier`, `roles` | superglobal default, **overlay may override** | a box can be `test` for one project and `prod` for another (human decision, TE-0668) |
| `handled_by` | superglobal | the agents and skills that know the box |
| `runner` | superglobal `.machine.local` only | "this record is the computer I sit at" — per computer, never synced |
| edges of kind `sync`, `shadow_of`, `talks_to` | superglobal | machine-to-machine facts |
| `apps` | overlay | an app is a project concept (`installed_on` → App) |
| edges of kind `deploy` | overlay | a deploy edge names a project's app (`to: machine/app`) |
| `folders`, `databases` | overlay | project paths on the box |
| `rules` | **both** | a superglobal rule ("never reboot during flights") and project rules; lists concatenate |

`edges` is one field in the file. The split is by `kind`: the loader
reads `deploy` edges from the overlay and the other kinds from the base.

### 3b. Merge order

For machine `m` in project workspace `P`:

1. superglobal base `machines/m.machine.md` (superglobal workspace)
2. superglobal `.machine.local` (per-computer overrides of superglobal fields)
3. overlay `machines/m.machine.md` in `P`
4. overlay `.machine.local` in `P` (per-computer overrides of overlay
   fields, plus the `env:` pin of `src/core/ops/env.ts:186`, which names
   an env of `P`)

Scalars: a later step never sets a superglobal scalar (see 3c), except
`tier` and `roles`: an overlay value replaces the base value for that
project (a list replaces, it does not concatenate). No other field can be
overridden. Objects
(`sys`, `ssh`): steps 1–2 only. Lists: section 3d.

### 3c. The cases

| Case | Result |
|---|---|
| base and overlay | one node: superglobal fields from 1–2, overlay fields from 3–4 |
| base, no overlay in `P` | the node exists in `P` with no `apps`, no `deploy` edges, no `folders`/`databases`; the Machines view shows it (TE-0672 "add an overlay" hint) |
| overlay, no base (in a `machine_merge: true` project) | the overlay is **not** a machine node. `te validate` finding (error) `ops_machine_overlay`: "machines/m.machine.md: overlay for 'm' has no superglobal machine — run te superglobal import, or add m to the superglobal workspace". Deploy edges that name `m` then report "edge to unknown machine" as today |
| overlay sets a superglobal field (e.g. `host`) | the value is **ignored**, never merged. Finding (warning) `ops_machine_overlay`: "machines/m.machine.md: 'host' is a superglobal field — set it in the superglobal workspace". Warning, not error: a half-migrated file keeps working from the base |
| overlay `.machine.local` sets a superglobal field | same warning; ignored. The superglobal `.machine.local` is the place for per-computer superglobal overrides |
| superglobal `.machine.local` sets an overlay field (`apps`, `folders`, …) | ignored + warning in the superglobal workspace's validate — per-computer overlay paths live in the project `.machine.local` |
| `runner` in any `.machine.md` (base or overlay) | ignored + warning — `runner` is per-computer; it lives only in the superglobal `.machine.local` |
| overlay has an edge of kind `sync`, `shadow_of` or `talks_to` | ignored + the same warning, naming the edge |
| base has a `deploy` edge or `apps`/`folders`/`databases` | ignored in every project + warning in the superglobal workspace's validate: "'apps' is a workspace field — move it to a project overlay" |
| overlay sets `tier` or `roles` | allowed; the overlay value wins in that project, the base value stays in every other project. No finding |
| `rules` in both | base rules first, then overlay rules; an exact duplicate string is dropped |
| `aliases` in the overlay | ignored + warning (aliases are identity) |
| two overlays for one id in one workspace | the existing `unique_node` rule (`ops_machine`) reports it, as today |
| no superglobal entry, or the project `workspace.yaml` has no `machine_merge: true` | today's behaviour: the project's own `machines/*.machine.md` are full machines. The merge for a project starts only when both are true — a registered superglobal workspace alone never switches a project to overlays. This keeps every machine without a superglobal workspace working, lets an unmigrated project keep full machines beside a migrated one, and makes TE-0670 safe to ship before the import |

### 3d. Lists in both places

Only `rules` and `edges` can come from both, and `edges` is split by kind
(3a), so the only real list merge is `rules` (concatenate, dedupe). Every
other list has one home; a copy in the wrong file is ignored with a
warning (3c). No list is merged by key — that keeps the rule simple and
makes drift visible instead of hidden.

### 3e. How an edge names a machine across the split

An edge `to:` stays `machine` or `machine/app` (`edgeTarget`,
`src/core/ops/machine.ts:34`). Ids are superglobal, so `machine` resolves
against the merged machine set of the same project workspace:

- `deploy` edge in `P`'s overlay of `mhefny-dt`, `to: cloud-ardupilot/de_auth_node`:
  `cloud-ardupilot` must exist (base, or base + overlay), and
  `de_auth_node` must be in the **merged** `apps` of `cloud-ardupilot`
  in `P` — so in `P`'s overlay of `cloud-ardupilot`. The `edge_member`
  rule already reads `apps` of the target node; it reads the merged node.
- `sync` edge in the base of `mhefny-laptop`, `to: github-origin-local`:
  resolves against the superglobal machine set; it is valid in every project.
- No `ws:` prefix is needed on a machine id: there is exactly one superglobal
  machine set.

### 3f. Where the merge runs

In `loadMachines(root)` (`src/core/ops/machine.ts:218`), not in the
daemon: every caller (CLI `te machines`, the runner, facts, the ops API)
goes through it, with or without a daemon. TE-0670 gives it the superglobal
root from `superglobalEntry(loadRegistry(home))`. The document cache key adds
the superglobal tree's signature (`documentTreeSignature` and
`directorySignature` of the superglobal `machines/`), so an edit in the superglobal
workspace is seen at the next read, with no watcher link between
workspaces.

`machine_merge` is the per-project switch (3c): a boolean on the project
`workspace.yaml`, added to `WorkspaceConfig` by TE-0669. `loadMachines`
applies section 3 only when the superglobal entry exists **and** the project's
`machine_merge === true`. `te superglobal import --apply` writes the flag in
each migrated project's `workspace.yaml` in the same commit as the overlay
rewrites; `te init` writes it for a new project when a superglobal entry is
registered, so new projects never mint full machine files again.

The merged set feeds both `loadMachines` callers and the workspace `Index`'s
ops `machine` nodes (TE-0670 touches `src/core/index/**` for this): a
base-only machine is a node in every `machine_merge: true` project although
no overlay file exists. A registered but unloadable superglobal workspace is
a load error; the merge then treats unreadable or missing base files like
the overlay-no-base case — it never falls back to a full project machine
while the project flag is on.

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
  superglobal:        { root: ~/.teamengage/superglobal, superglobal: true }
```

- `superglobal: true` is a new optional key on `WorkspaceRegistryEntry`
  (`src/core/model/workspace.ts:537`).
- **One superglobal workspace only.** A second `superglobal: true` entry: the
  registry loader refuses both superglobal entries and loads the projects —
  daemon load error "two superglobal workspaces registered (a, b) — keep one".
- **Default path** `~/.teamengage/superglobal`, created by
  `te init --superglobal [--root <path>] [--remote <url>]`. Name `superglobal`,
  prefix `SGL`, `mode: standard`, `plans: "."`, `packs: [ops]`,
  `sync: manual`. `plans: "."` is the load-bearing part: the workspace root
  is the plans dir and the git repo, so `workspace.yaml`, `machines/` and the
  plans streams (`items/`, `claims/`, `decisions/`, `events/`) sit at the repo
  root and sync together. There is no `.teamengage/` inside it.
- It is a normal git repo with its own private remote. `~/.teamengage`
  holds machine-local state (tokens, logs, runs); the superglobal repo is one
  sub-folder of it. Its `.gitignore` covers `*.local` — `te init --superglobal`
  adds that line, because plain `te init` writes only `*.tmp` and
  `worktrees/`. `machines/*.machine.local` must never sync.
- The superglobal `workspace.yaml` does **not** carry `machine_merge`; that
  flag lives in each project `workspace.yaml` (3f).

### 4b. `scope: superglobal` on a pack type

- New optional key on a pack type: `scope: superglobal | project`, default
  `project`.
- The loader refuses `scope: superglobal` with `claimable: true`, with
  `statuses` beyond one standing status (a superglobal node has no
  lifecycle), and with `workspace_collection:`.
- In the **superglobal** workspace the loader indexes only `scope: superglobal`
  types of its packs; other types of the same pack are not indexed there
  (so the ops pack's `job`, `playbook`, `env` and `target` are absent).
- In a **project** workspace a `scope: superglobal` type is still indexed —
  as the merged node of section 3 when the project's `machine_merge` is
  `true`, and as a normal project document while it is not (the pre-import
  state). For the ops `machine` type this is the only change: it gets
  `scope: superglobal`.
- Rule R3: claim, dispatch, review, auto sweeps and every transition are
  refused for a node in the superglobal workspace. The kernel guard is one
  check in the claim / transition path on `wsr === ctx.superGlobal`, plus the
  loader rule above.

### 4c. Ops jobs and step records

`.teamengage/ops/jobs/{machine}/{id}.yaml` and the step records stay in
the **project** workspace that ran the playbook. A job is work, not a
machine fact. `{machine}` keeps naming the machine id; the id is superglobal
and resolves through the merge. No job file moves.

### 4d. `.machine.local`

Per-computer, git-ignored overrides. One in the superglobal workspace (superglobal
fields, `runner: true`, key paths) and one per project overlay (overlay
paths, the `env:` pin). See merge order 3b. The env pin writer
(`src/core/ops/env.ts:235`) keeps writing the **project** overlay's
`.machine.local`, because an env belongs to a project.

### 4e. `.machine.trans.md` (activity log)

- Job lines (written by the JobStore when a job ends) stay in the
  **project** workspace's `machines/<id>.machine.trans.md`, next to the
  job record they summarise.
- Ad hoc lines (`te machines trans <id> "text"`) describe the box itself
  and go to the **superglobal** workspace's file.
- The routing lives in `src/core/ops/trans.ts`, not in the callers, so
  `te machines show|trans`, the ops API and the web page need no workspace
  argument: `appendTrans(root, id, entry)` writes `kind: "job"` to `root`
  and `kind: "adhoc"` to the superglobal root from
  `superglobalEntry(loadRegistry(home))` when one exists (else `root`, as
  today). `loadTrans(root, id)` returns the project's job lines plus the
  superglobal adhoc lines, merged by `ts`; each entry carries a `scope`
  mark (`"superglobal"` or the project name) for the page. `transFindings`
  checks superglobal trans files against superglobal machine ids and
  project trans files against the merged ids.
- The machine page (TE-0672) shows both streams, merged by time, each line
  marked superglobal or with its project name.

### 4f. `.agents.md` (agent scan detail, e.g. `rpi5.agents.md`)

A deep scan of the box — a superglobal fact. It moves to the superglobal
workspace's `machines/`. An overlay may not have one; `te validate` in a
`machine_merge: true` project reports a project `.agents.md` as "move it to
the superglobal workspace" (warning) once the superglobal base exists.

## 5. Migration of the duplicate machines

`te superglobal import` (TE-0671). Steps:

1. **Preconditions.** A superglobal workspace is registered; every plans repo
   involved (`de_tasks`, `teamengage_os`, superglobal) has no uncommitted
   changes, else refuse and name the repo.
2. **Collect.** For each project workspace, read its `machines/` files the
   old way — never through the merge, even for a project a stopped run
   already flagged. Group by machine id. If a
   previous `--apply` stopped after writing superglobal bases, collect also
   reads the superglobal `machines/` files, so a rerun never loses the
   superglobal fields already moved.
3. **Superglobal fields.** For each id, compare the superglobal fields of 3a across
   the copies. One value → take it. Different values → list them, by
   workspace, and the human picks (dry run prints the list and stops;
   `--choose <id>.<field>=<workspace>` or an interactive prompt sets the
   choice). Never pick silently.
4. **Machine-to-machine edges.** The union of `sync`, `shadow_of`,
   `talks_to` edges across copies, deduped by `kind` + `to`. A same
   `kind` + `to` with different notes is a choice like step 3. This is
   where the laptop's `sync` and USB-mirror edges, today in one copy,
   become superglobal.
5. **Write the base.** One `machines/<id>.machine.md` in the superglobal
   workspace: superglobal fields, base edges, the body of the copy the human
   picks for the notes (default: the longest body). Move `<id>.agents.md`
   (step 4f) and the superglobal part of `.machine.local` (`runner`, key
   paths).
6. **Rewrite the copies as overlays.** In each project: keep only `id`,
   `apps`, `deploy` edges, `folders`, `databases`, project `rules`, and
   `tier` / `roles` when the copy's value differs from the base default
   (so a different `tier` is an override, not a choice to lose); set
   `machine_merge: true` in that project's `workspace.yaml`. The
   19 `deploy` edges of `de_tasks`' `mhefny-dt` stay in `de_tasks`; the
   `teamengage_os` overlay keeps its own `apps`. A copy left with only an
   `id` is deleted (it adds nothing).
7. **Ad hoc trans lines** move to the superglobal `.machine.trans.md`; job
   lines stay (4e).
8. **Check, then commit.** With the flags and files written (still
   uncommitted), `te validate` in every workspace shows the merged result
   and no `ops_machine` or `ops_machine_overlay` finding. Then commit each
   repo with one message; never push (the human pushes, or `te sync`).

Machines that exist in one workspace only (`rpi5`, `cloud-ardupilot`, …)
take the same path with no choices: their superglobal part moves, their
project part stays as an overlay.

## 6. What each task builds

| Task | Builds |
|---|---|
| TE-0669 | G1 (`ctx.superGlobal`), G2 (registry helpers), `machine_merge` on `WorkspaceConfig` and the project `te init` default, section 2 verdicts marked **include** (including the two sync-route api.ts hunks), the `te validate` superglobal heading, `scope:` key and its loader rules (4b), R3 guard, `te init --superglobal` (4a layout), tests for the **skip** rows that touch the picker, the `--ws` count and dispatch |
| TE-0670 | section 3 in `loadMachines` and the `Index` machine nodes, the `ops_machine_overlay` findings, `scope: superglobal` on the ops `machine` type, 4d and 4e routing |
| TE-0671 | `te sync --status` print and the Sync-page row for the `superglobal` fields TE-0669 adds, `te superglobal import` (section 5, writes `machine_merge`), AGENTS.md/help docs |
| TE-0672 | merged machine page and Machines view, source marks, the two trans streams (4e) |

## 7. Decisions of the human (were open points)

1. `tier` and `roles`: the superglobal base gives the default; a project
   overlay may override them (3a, 3b, 3c). Every other superglobal field
   stays locked in the base.
2. Name `superglobal`, prefix `SGL` (section header). Any case is accepted
   and converted to lowercase.
