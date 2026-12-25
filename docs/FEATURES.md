# Feature inventory

One row for each user-visible feature, with the test that covers it or the
word **GAP**. This list is the parity contract for TeamEngage-OS: a feature
that is not in it can get lost.

How to read a row: `file › "test name"` names the vitest file (path relative
to `src/` unless it starts with `test/`) and the `it()` name. Where a CLI
command or route is a thin shell over tested code, the row cites the test of
the underlying operation.

Sources scanned (2026-11-27, v2.7.3): `te help all` + `src/cli/commands`,
routes in `src/agent` + `src/daemon/api`, tools in `src/mcp/tools` +
`src/agent/ops-tools`, views in `web/*.js`, `src/daemon/sync`,
`src/core/ops`, `src/daemon/effects`.

## cli — `te` commands

| feature | test |
|---|---|
| `te init` — create a workspace (also renders its generated opener skill `te-<workspace>` and links it into the installed agent dirs, TE-0824) | cli/commands/init.test.ts › "--overlay tracks the task folder in place: skeleton + config, no plans git repo" · "plain mode builds the plans dir as its own git repo with an initial commit" · "re-running init keeps an existing workspace.yaml" · "TE-0824 generates the workspace opener skill and links it into installed agent dirs" |
| `te run` — start agents on ready tasks | cli/commands/run.test.ts › "respects concurrency, running items, tried items, --max and a pending claim" |
| `te wait` — block until something needs the human | test/e2e/run.ts › step 20-meta-cli (`te wait --any` exits 0 and prints the seeded inbox lines) |
| `te sync` — plans + code pull/push | daemon/sync/plans-git.test.ts › "sync now pulls, commits and pushes in one run" · daemon/sync/code.test.ts › "work machine pushes open work and accepted merges, prunes finished branches" |
| `te worktrees clean` / `te worktrees remove <path>` — list leftover agent worktrees with keep/remove verdicts, remove the safe ones with `--apply` or after a typed confirmation; `worktree_cleanup` drives the daemon's daily sweep and every removal lands in the event log | test/worktree-clean.test.ts › "removes only the safe worktrees and keeps every unsafe case with its reason" · "every removal lands in the event log with path, HEAD, branch and item" · "refuses an agent session at the API" · "report removes nothing; auto gives the same result as --apply" |
| `te ops list\|targets\|jobs\|start\|exec\|status\|approve\|abort\|resume\|probe` — playbook jobs | cli/commands/ops.test.ts › "a 3-step echo playbook ends succeeded — 3 results in order" · daemon/api/ui.test.ts › "job list filters and job detail serve the ops page" |
| `te ideas` — idea table (a `superseded` mark names an idea a newer one's `supersedes` field covers or whose every referrer is closed; the ideas page and item detail show the same chip, TE-0406) | daemon/api/api.test.ts › "ideas return idea_state, idea_progress and idea_refs in list and item; other types do not" |
| `te folders` — folder tree management; `te folders --md <set>` prints a docs tree and folder references render their current path | cli/commands/folders.test.ts › "TE-0530: --md prints a docs tree, renders live folder references and writes nothing" · test/folder-references.test.ts › "web markdown renders the current path as a folder link" · "reads overlay source text and accepts a reference while the folder exists" |
| `te ls` — item table with filters | daemon/api/api.test.ts › "lists items with derived flags" |
| `te show` — one item | daemon/api/api.test.ts › "brief resolves dep outcomes and target resources" |
| `te graph` — dep tree / mermaid | daemon/api/api.test.ts › "q matches like the board; linked adds one step of neighbours" · core/mermaid/mermaid.test.ts › "output parses as a real mermaid flowchart" |
| `te history` — done items that touched a path | daemon/api/history.test.ts › "returns done items that touched the path, with the what line; open items excluded" |
| `te why` — who wrote a stored value, when, on what basis (same lines as the agent call) | test/why.test.ts › "the surfaces agree (TE-0407)" |
| `te search` — deep search (finished items, decisions, lessons, discussions, unarchived document sections — TE-0843) | daemon/api/search.test.ts › "two words return the done items that hold both, with a snippet; open items excluded" |
| `te glossary` — one sentence per tool word | core/pack/glossary.test.ts › "every status, type, tier, verdict, human action and page has an entry" |
| `te validate` — workspace findings (incl. `simple_missing` info for a draft or in_review item with no simple text, `stale_lesson` for a lesson with no confirm inside `lessons_stale_after`, and `conflicting_decisions` for a live `conflicts_with` pair — TE-0406) | core/validate/validate.test.ts › "reports every finding kind" · "TE-0366: simple_missing — info for a draft or in_review item with no simple text, naming the simple call" · test/memory-hygiene.test.ts › "a stale lesson is flagged and a submit's lessons_used clears it" · "a conflicts_with pair surfaces as a finding" |
| `te verify` — run an item's ## Checks | cli/commands/verify.test.ts › "a passing check prints pass and the repo commit id" |
| `te kit check <dir> [--workspace <dir>]` — scan a folder for IP addresses, private hosts, home paths, emails, tokens, private markers and machine names before a Contributor Kit goes public; `kit.yaml` and `machines/` count as reference input only when `--workspace` names the scanned folder | core/kit/leak-gate.test.ts › "finds each private shape with file and line" · "ignores loopback and documentation IPv4 addresses" · "finds machine ids and hosts from the workspace machines folder" · "scans copied reference files unless the caller names the folder as its workspace" · "fails closed when kit.yaml or a machine file is invalid" · "checks file and folder names for private markers and machine names" · "scans an export folder against a separate reference workspace" · "te kit check exits 0 for a clean folder and 1 with file:line:rule hits" |
| Contributor Kit marks — an App card may carry `public` + `public_repo` or the contributor-seeking `stub` status, a workspace skill may carry `public: true`, items use the `good-first` domain as the public seed mark, and optional root `kit.yaml` declares the kit title/author/license/badge/url_map/include_lessons; `te validate` reports wrong shapes and a public App with no source URL | test/kit-marks.test.ts › "accepts an App card with public: true and public_repo" · "reports public: \"yes\" as the wrong type" · "accepts an App card with status: stub" · "reads public: true in skill frontmatter and treats its absence as not public" · "reports a skill public mark with the wrong type" · "accepts kit.yaml with url_map entries" · "reports kit.yaml with url_map as a string" · "stores good-first as the public seed domain on an item" |
| `te kit export --ws <workspace> --out <dir>` — write the allowlisted public copy: public App cards with `public_repo` as `repo`, public skills with `SKILL.public.md` as `SKILL.md`, good-first seed items without plans state, the agent protocol, the domain vocabulary, optional lessons, README and kit.json; every text passes through url_map and the output passes through the leak gate, with an incomplete mark on a hit | test/kit-export.test.ts › "exports only the allowlisted parts of the fixture workspace" · "writes kit.json with the format and kit versions" · "writes the README author, import command and badge only when badge is true" · "copies lessons only when include_lessons is true and strips their provenance" · "prints a leak hit, exits 1 and marks the output incomplete" · "never calls git, even when a fake git is first on PATH" |
| `te init --from <git-url|dir>` — import a Contributor Kit as a registered overlay workspace: validate format_version 1 and the manifest files, copy or clone the kit, load the apps pack and kit domains, install public lessons and kit skills, propose every seed as a draft, refuse an incomplete kit, a bad version or a repeated workspace name before writing, and print the `te ui` / `te run` next steps | test/kit-import.test.ts › "imports a fixture kit as a registered overlay workspace with seed drafts and installed skills" · "converts --name My_Kit to the lowercase workspace name my_kit" · "refuses an unknown format_version and names the supported version" · "refuses a repeated workspace name and writes nothing for the second import" · "clones a git kit source instead of copying its untracked files" · "installs exported lessons as the workspace's live domain lessons" · cli/commands/init.test.ts › "--from needs a source" · "--from refuses a missing option value before it reads the kit" · "--from refuses incompatible init modes" |
| inherited checks (K-f, TE-0396) — a guideline's `check`/`review_question` lands on tasks in its `applies_to` scope; a `waives` edge exempts a plan's parts and brief/verify show "waived" with the reason | test/inherited-checks.test.ts › "an in-scope task inherits the active source's fields" · "a waives edge on the plan exempts its parts and keeps the reason" · "the submit gate treats an inherited check as an item check" |
| the claim pin + review answers (K-f, TE-0397) — a claim writes `governed_by` edge objects with the pinned `version` (a `writes` relation at phase entry from an `inherits` scope); brief/claim show the guideline title + pin, a drifted pin marked "changed"; a review answers each inherited `review_question` — a missing one refused with the question text | test/governed-by.test.ts › "a claim on an in-scope task writes the pinned edge" · "a pin that differs from the current version shows as changed" · "a review with a missing answer is refused with the question text" |
| `te status` — what needs the human now | daemon/api/api.test.ts › "findings + inbox endpoints work" |
| `te metrics` — scorecards (incl. the advice section: followed / overridden / run per advice type, and the lesson-candidate counts: harvested / accepted / dropped) | core/metrics/metrics.test.ts › "model scorecard + reviewer table (GL-0365" · "counts followed and overridden per advice type and keeps the current run" · test/lesson-harvest.test.ts › "accept lands the line in lessons/<domain>.md; drop leaves no line; metrics counts both" |
| `te metrics --protocol` + protocol roll-up — the daemon's own call cost per session, on submit/review/handoff/bye events | daemon/protocol.test.ts › "an HTTP fixture session's submit event holds the per-tool counts" · "an MCP fixture session's submit event holds the per-tool counts + tools/list size" · core/metrics/metrics.test.ts › "sums calls and chars per item, rolls up by role and kind, picks top 3 tools" |
| `te digest` — since-your-last-action summary | core/metrics/digest.test.ts › "groups accepted items by their top-level plan" |
| `te advise` / `te advise --run` — print the stored advice by action group / start `run.advisor` once over the inbox | cli/commands/advise.test.ts › "prints the advice in one group per action, no-advice items last" · "--run starts run.advisor with a prompt that names the te-advise skill" · daemon/no-model-api.test.ts › "no file under src/daemon names an API key variable or a model API host" |
| `te vision` — feature quality + graph gaps | cli/commands/vision.test.ts › "prints one line per feature with headline, progress, open problems and unfinished parts" |
| `te dispatch on\|off\|status` — daemon agent launcher | daemon/dispatch/dispatch.test.ts › "te dispatch on/set/status/off supports --max and --filter and prints issues, filter, matched, and running" |
| `te dispatch reviewer-conflicts` · `te dispatch reviewer-select` — list and answer grouped reviewer-selection questions | daemon/api/reviewer-selection.test.ts › "lists one grouped inbox entry, refuses agents and stewards, and applies the te command answer" |
| `te mandate list\|show\|propose\|confirm\|pause\|resume\|end\|ack\|amend` — mandate records and the fixed stewards: every workspace carries the light, full and custom slots; list marks each slot; amend accepts a slot name in any case and prints the exclusive-filter move or refusal; an empty scope = off; every amend lands in the mandate's amend history | test/mandate.test.ts › "te mandate list marks the fixed stewards with their slots" · "te mandate amend converts a slot's case and prints the exclusive move" · "te mandate amend prints the exclusive-filter refusal" · test/fixed-steward.test.ts › "amend changes a fixed steward's scope, accepts an empty scope, and records both in history" |
| `te batch list\|show\|confirm\|add\|remove\|close\|report` — the human's batch lifecycle against the daemon: list and show read the seeds, members, held rows, end rules and limits; confirm may record the human's words; add needs a reason; remove and close write their audit entries; report prints the stored morning report or says none is stored. A batch id in any case converts, never refuses | mcp/batch.test.ts › "list, show, confirm, add, remove, close and report work against the daemon with any id case" · "usage errors stay local and add requires a reason" |
| `te discover` — reattach orphaned agents | daemon/api/api.test.ts › "reattaches an orphan over a real /proc scan — session live, claim adopted, old token answers again" |
| `te approve` / `te claim` / `te release` | daemon/api/api.test.ts › "human actions: approve → reject → drop lifecycle" · daemon/effects/effects.test.ts › "human claim is refused when it overlaps a live agent claim" · core/state/machine.test.ts › "releases a claim but keeps branches, never merges, clears the question" |
| `te accept` — take the work, merge its branch | daemon/effects/effects.test.ts › "agent commits in the worktree; accept merges --no-ff, cleans up, records delivery" |
| `te answer` — answer an agent's question | daemon/api/api.test.ts › "a ready item with an open question shows in the inbox, is answerable and stays ready" |
| `te reject` (incl. `--release`) | daemon/api/api.test.ts › "reject --release frees the claim → ready; the next claim resumes" |
| `te drop` / `te undrop` / `te unflag` | daemon/api/api.test.ts › "flag → inbox → unflag keeps it; flag → drop drops it and clears the flag" · test/characterization/machine.test.ts › matrix row "dropped →undrop→ draft" |
| `te deps` — replace depends_on | daemon/api/api.test.ts › "set, clear, and validation — missing / self / cycle refused" |
| `te origin-backfill` — depends_on → found_by moves | cli/commands/backfill.test.ts › "--apply moves ids to found_by and keeps the ids named by --keep" |
| `te found-by` — set where a problem was found | daemon/api/overlay.test.ts › "found_by: written to meta + file line, validated, reference only, absent when unused" |
| `te relate` — replace relates | daemon/api/overlay.test.ts › "relates: batch refs, file line, brief both directions, relate endpoint" |
| `te hold` / `te unhold` | daemon/api/api.test.ts › "held items leave next and can't be claimed; resume and to-draft work" |
| `te tier` — model tier an item needs | daemon/api/api.test.ts › "gates reviews by declared model and item tier; next hides what a model may not review" |
| `te key` — dependents wait for acceptance | daemon/api/api.test.ts › "a key task holds its dependents until accepted, even with review_unblocks on; and the reverse" |
| `te archive` / `te unarchive` | daemon/api/api.test.ts › "archived items leave items/next/inbox/graph, show on archived=true, and come back" |
| `te star` / `te unstar` — colour bookmarks | daemon/api/api.test.ts › "starred items keep their place; colour flips; ?starred=true lists only them; unstar clears" |
| `te delete` — remove from tracking | daemon/api/overlay.test.ts › "removes tracking, untags the task file, ignores its path; refusals name the reason" |
| `te draft` — send back to draft | daemon/api/api.test.ts › "a done item goes back to draft and reopens the lifecycle" |
| `te done` — mark done, no review | daemon/api/api.test.ts › "draft → done, and a claimed item → done with its claim released" |
| printed `te` commands name their workspace — daemon refusals, the item sheet and usage lines carry `--ws` | test/te-command-hints.test.ts › "the no-commits accept refusal names the item's own workspace" · "no daemon message prints an item command without --ws" |
| `te renumber` | core/address/refs.test.ts › "renumber rewrites refs and renames files" |
| `te reparent` — set/clear parent epic | daemon/api/overlay.test.ts › "edit rewrites the draft's task file + meta; flag/drop and deps flow end to end" |
| `te feature` — an epic names its feature | daemon/api/api.test.ts › "an existing epic names a feature — set, clear, and the type rules hold" |
| `te rollback` — restore claim snapshots | daemon/effects/effects.test.ts › "snapshot and rollback cover only the claimed subtrees" · "rollback on a done item is refused without --force" |
| `te import` — import Markdown task files | import/import.test.ts › "apply creates items idempotently (imported_from dedup" |
| `te attach` / `te detach` — item artifacts; pack document nodes too (the `## Artifacts` section of their own document file — yaml documents, status_line documents and shared superglobal bases refuse); one `.artifacts/` file links to many items, each link carrying its own purpose/revision/source/viewers metadata | test/document-reload.test.ts › "document node artifacts (TE-0844)" · "merged machine artifacts (TE-0844)" · test/shared-artifact-links.test.ts › "shared artifact links (TE-0845)" · daemon/api/api.test.ts › "attach copies the file, writes the line and logs; detach removes only the line" |
| `te artifacts import` — attach loose .artifacts files | daemon/api/api.test.ts › "dry-run plans; --apply attaches and moves; reruns are no-ops" |
| `te apps link <app> <workspace:app>` — the human's cross-workspace App link (TE-0874): one validated write adds the consumer `links` entry and the local `uses` name; `--publish`/`--publish-fields` merges the producer grant in the same two-file transaction, a producer failure restores the consumer, reruns change nothing, unknown names and conflicting local names write nothing, `--dry-run` prints each file diff, and no agent session or MCP tool reaches the write | test/app-link-command.test.ts › "links two Apps, resolves the use, and is idempotent" · "the route is human-only and no MCP tool exposes the write" · src/cli/commands/apps.test.ts › "te apps link command" |
| `te discuss save` — save a chat as a discussion | daemon/api/overlay.test.ts › "te discuss save reads a JSONL file and captures it as Markdown turns" |
| `te mcp` — stdio MCP shim · `--print-config <profile>` | mcp/shim/shim.test.ts › "the built stdio shim (as Devin / IDEs launch it" · "te mcp --print-config coder prints the IDE config block with the coder profile (TE-0353)" · mcp/shim/shim-liveness.test.ts › "IDE crash (SIGKILL, no goodbye" |
| `te agents-md` — print the agent protocol snippet | test/e2e/run.ts › step 20-meta-cli (prints the protocol header, the live daemon's port and the hello/supersede steps) |
| `te template` — print the task-file template | core/files/template.test.ts › "te template example uses the same renderer" |
| `te domains` (list, suggest, untagged) / `te domain add\|rename\|rm` / `te tag` | daemon/api/overlay.test.ts › "describe, rename, merge (keywords unioned), delete — every item follows" · "suggestions come from keywords; apply only adds" · "tagging auto-adds to the vocabulary; filters work for board, next and query" |
| `te hooks` — Claude Code guard hooks | cli/commands/guard.test.ts › "adds both hooks, keeps everything else, is idempotent" |
| `te devin-scope` — Write() + Exec() grants for spawned Devin | cli/commands/devin-scope.test.ts › "covers the workspace root and every repo dir, with realpath for symlinks" |
| `te skills` — link kernel skills into agent dirs and pack skills into one workspace; a workspace skill's agent links follow its lifecycle (done links, hold/draft unlinks); generated workspace opener skills `te-<workspace>` render on init/daemon start/document change, install/check/uninstall with the rest, and `--hold`/`--activate` is the human-only switch (TE-0824); `--author <ws>` asks the daemon for an opener-skill author run now and the report lists each generated skill's last run time and result (TE-0825) | cli/commands/skills.test.ts › "classifies linked, stale copy, synced copy, missing, broken" · "--install --ws links pack skills into project dirs and never into the home dirs" · test/skill-agent-links.test.ts › "done adds one link in each agent skill folder that exists" · "--install --ws --home links only done skills; --check flags a held link" · core/skills/generated.test.ts › "the human's hold removes the links and no render brings them back" · "--install renders and links the generated skill; --check sees it; --uninstall removes the link" · "te skills --author (TE-0825)" › "refuses a missing workspace name, and an unregistered one fails before the daemon starts" · "the report lists each generated skill's last author run from the plans dir" |
| `te guard` — hook handler (SessionStart names each candidate workspace's generated opener skill and the load-before-tool-calls rule, TE-0824) | cli/commands/guard.test.ts › "denies with the reason; allows silently; TE_GUARD=off disables" · core/guard/guard.test.ts › "anything under .teamengage/ is refused, in every workspace" · "TE-0824 names the workspace's generated opener skill and the load rule" |
| `te daemon` — run the daemon | daemon/server/server.test.ts › "binds 127.0.0.1, writes daemon.json 0600, serves /health" |
| `te restart` — restart + web bundle rebuild | cli/commands/restart.test.ts › "rebuilds when web/app.js is newer than dist/app.js" |
| `te machines list\|show\|graph` | cli/commands/machines.test.ts › "lists id, tier, host and roles" · "show prints the rules before the notes body" · "graph prints dev/test/prod rows and one line per edge; --env adds reach lines" |
| `te machines probe` | cli/commands/machines.test.ts › "probe runs the env's reach edges through the daemon — wrong wifi answers not_expected" |
| `te machines note` / `te machines trans` | core/ops/notes.test.ts › "appends a pending note to the machine body, keeps the words, and the machine still loads" · core/ops/trans.test.ts › "appendTrans creates the file with a title and entries parse back" |
| `te machines rename` | core/ops/rename.test.ts › "moves the file, rewrites every reference and migrates runner state" |
| `te env` (show) / `te env use` | cli/commands/machines.test.ts › "with no manual choice a wifi name picks the env that lists it" · "use pins the env in the runner's .machine.local; env prints it as manual" |
| `te ui` — print + open the board URL | daemon/api/ui.test.ts › "/ui serves index.html with token auth" |
| `te help` / `te help all` | cli/main.test.ts › "no args or --help prints the short usage, which names the loop commands" · "te help all prints USAGE_ALL — every dispatched command has a usage row" · "an unknown command prints the short usage and exits 2" · test/e2e/run.ts › step 20-meta-cli |

## agent — `/agent` HTTP verbs (src/agent)

| feature | test |
|---|---|
| `GET /agent` — the protocol guide | agent/http.test.ts › "GET /agent describes the protocol without any token" |
| `POST /agent/hello` — mint a session token | agent/http.test.ts › "full loop: hello → next → brief → claim → log → ask; errors map to HTTP codes" |
| `POST /agent/start` — one setup call: hello + claim + brief in one reply (mints the token when the caller has no session) | agent/http.test.ts › "start with an item id mints the token, claims and returns the brief — the path form works too" · "a refused claim returns the token, the session line and the claim refusal — no brief" |
| `GET\|POST /agent/:tool` · `GET\|POST /agent/:tool/:id` — every MCP tool over HTTP (arg coercion, error→status mapping) | agent/http.test.ts › "works with plain curl (form content-type body, path id" |
| `/agent/bye` — end the session | agent/http.test.ts › "bye ends the session; hello again resumes the claim" |
| `/agent/pid` — attach a process id | agent/http.test.ts › "pid attaches a process id to the caller's session; a bad pid is USAGE" |
| `/agent/advise` — store a recommendation for an item that waits for the human (HTTP only, no MCP tool) | agent/http.test.ts › "advise is an HTTP-only call — named in the guide, guarded like every call, stored via ops" · daemon/api/advice.test.ts › "stores a recommendation, refuses the submitter, and drops the record once the item moves" |
| `/agent/opener-text` · `/agent/opener-miss` · `/agent/opener-run` — the opener-skill author's callbacks: store validated purpose/triggers/example/hints and re-render, record a wrong opening for the next run, ask the dispatcher for a run (HTTP only, TE-0825) | agent/http.test.ts › "opener-skill author endpoints (TE-0825)" · core/skills/author.test.ts › "submitOpenerText" |
| loopback-only + no-Origin guard (browser refusal) | agent/http.test.ts › "refuses browsers: any Origin header, or a non-loopback Host (DNS rebinding" |
| token rebind for a rediscovered orphan | daemon/api/api.test.ts › "reattaches an orphan over a real /proc scan — session live, claim adopted, old token answers again" |
| session liveness — idle limit vs attached pid | daemon/sessions/sessions.test.ts › "a session with a live pid attached stays live past the idle limit without touch" |

## api — daemon HTTP routes (src/daemon/api)

### reads

| route | test |
|---|---|
| `GET /api/items` (incl. `has_simple` per item — TE-0366) | daemon/api/api.test.ts › "lists items with derived flags" |
| `GET /api/items/:id` | daemon/api/api.test.ts › "brief resolves dep outcomes and target resources" |
| App consumers — the apps pack `uses` relation resolves App keys and declares the `consumers` reverse facet, so an App's direct consumers show on the item payload, brief and `~consumers`/`#~consumers` query fields | test/app-consumers.test.ts › "lists only the direct consumer on the brief, the query fields and the item data" · "moves the consumer on the next derive when the uses link changes" |
| App design profiles — the apps pack declares the profile ids as pack data and the `app` type stores the selection in `design_profiles` (an array of strings; an App with none keeps the legacy shape), drawn as tags in the item layout | core/pack/apps-pack.test.ts › "design profiles (TE-0846)" · test/pack-layout.test.ts › "GET /api/items/<id> layout (TE-0662)" |
| App design files — the apps pack `design_files` field is a `file_ref`: bare paths resolve under the App's `repo` checkout, `@workspace`/`@<repo>`/`@repo` qualify another root; `te validate` reports missing, unavailable (the repo has no checkout here — never a false missing), undecided and outside-root references, and the brief prints each locator with its state — never file content | test/design-file-references.test.ts › "file_ref resolution states (TE-0849)" · "validate findings (TE-0849)" · "the brief names the source locator (TE-0849)" · "validatePack guards the declaration (TE-0849)" |
| App link notes — a `links` entry on an App document may add the consumer's own `purpose`, `aliases`, `domains`, `rules`, `tests`, `deployment` and `compatibility`; `WorkspaceOps.linkedApps` composes them per read with the producer's read projection, each part with its source. Any other member is a claim: it is reported as agrees, differs or unverified and never replaces the owner value. An unavailable source leaves the local record only, and nothing published becomes an active skill, command or policy (TE-0861) | test/app-link-overlay.test.ts › "App link overlay (TE-0861)" |
| Live and pinned contract revisions — a `links` entry may carry `pin: {version, sha256}`, the consumer's selected revision of the producer App document (TE-0865). The apps pack derives the content sha256 from the file bytes; the revision list is derived from the producer's own git history, never stored. A live link follows the latest published revision. A pinned read resolves the exact pinned bytes — working tree or git object — through the same open/private rule as a live read (TE-0875): an open producer workspace exposes every stored part of the pinned bytes except links and publishes, and a private one filters them through the producer's CURRENT publication grant, so a narrowed or revoked grant applies to old revisions too. The composition shows the selected and the latest visible revision separately: a newer publication prompts a review and moves nothing — no pin, local fact or deployment changes, and proof of the pinned revision does not verify a newer one. An unknown, removed or inaccessible revision is an explicit `REVISION_UNAVAILABLE` gap and the latest revision is never substituted; a malformed pin is a `te validate` finding and the same gap. A contract revision never mixes with a release artifact hash or an unversioned source, and a pin is declaration data — written when the link is declared or re-selected, never by an agent mid-read | test/app-link-revisions.test.ts › "live and pinned link revisions (TE-0865)" |
| Profile section rules — a pack declares `profiles:` ids, a type names the field that stores the selection (`profile_field`) and the `## ` headings the selection unions (`profile_sections`: `common` plus per-profile `required`/`optional`); `te validate` reports each absent or blank required heading as a `missing_section` warning on any pack — shared headings dedup, an edit clears the finding, and validatePack refuses declarations that do not resolve to pack data or claim a kernel-owned heading | core/pack/pack.test.ts › "profile section rules (TE-0847)" · core/validate/validate.test.ts › "TE-0847: profile section rules — absent or blank required headings report on a non-App pack, an edit clears them, shared headings dedup" |
| Artifact viewers — a pack declares `viewers:` (id, kind `native`/`interactive`/`external`/`mcp`, `extensions`, `types`, `tool`/`server`/`note`); an artifact link's `viewers` metadata prefers declared ids and the board resolves native → interactive → external → mcp → file reference — external/mcp panes name the tool or server and keep the file link usable; nothing launches, uploads or invokes, and a pack without declarations keeps the legacy preview | test/artifact-viewer.test.ts › "artifactViewer — pack-declared viewers (TE-0851)" · src/core/pack/pack.test.ts › "artifact viewer declarations (TE-0851)" |
| Interactive HTML artifacts — an `interactive` pack viewer covers only `html`. ArtViewer shows the path, the approval state and a Run button; the first Run is the human's approval of that exact byte version, stored machine-locally under `~/.teamengage/` by workspace + path + SHA-256, never in the plans repo. Before approval the file keeps the `sandbox` policy; after approval the daemon serves exactly `sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'`. One changed byte or a damaged/missing record returns to `sandbox`; agents cannot approve. Known limit: the page can still navigate its own frame (for example through `location` or a link), though it cannot control the parent and form submission is blocked | daemon/api/api.test.ts › "interactive artifact approval (TE-0876)" · test/artifact-viewer.test.ts › "an interactive declaration covers html and the link preference may name it" |
| Engineering pilot — the synthetic Ticketing workspace (`test/fixtures/engineering/pilot`) answers the E1 pilot question end to end through TeamEngage alone: architecture via direct consumers only, confirmed decisions with citations, both stale technology questions, the unresolved schema/engine/ticket types, one navigation artifact linked to the Web App and the pilot machine with distinct link purposes, profile validation, artifact viewer preference and fallback, a legacy App and an unrelated pack — over the real MCP read path and the item page data, identical after a full reload | test/engineering-pilot.test.ts › "the pilot question through the MCP read path (TE-0853)" · "pilot coverage — machine, profiles, viewers, legacy and unrelated pack (TE-0853)" · test/engineering-pilot-web.test.ts › "the pilot on the item page and artifact viewers (TE-0853)" |
| `GET /api/items/:id/problems` | daemon/api/api.test.ts › "GET /api/items/:id/problems returns the chip's set — open first; non-epics get none" |
| `GET /api/items/:id/followup-hints` | daemon/api/api.test.ts › "followup-hints: default title names the source; suggested domains merge its own with inferred (TE-0250)" |
| `GET /api/items/:id/artifacts` · `GET /api/artifacts` · `GET /api/artifacts/file` | daemon/api/api.test.ts › "serves files under .artifacts, refuses escapes, lists per item and workspace" |
| `POST /api/artifacts/import` | daemon/api/api.test.ts › "dry-run plans; --apply attaches and moves; reruns are no-ops" |
| `GET /api/artifacts/approval` · `POST /api/artifacts/approval` — the read and the write are human-only; approval binds workspace + path + SHA-256 on this machine (TE-0876) | daemon/api/api.test.ts › "interactive artifact approval (TE-0876)" |
| `GET /api/search` — hits carry `section` (the document heading) when the match is a document section (TE-0843) | daemon/api/search.test.ts › "two words return the done items that hold both, with a snippet; open items excluded" · "TE-0843: an active document section matches by text and names its heading" |
| `GET /api/history` | daemon/api/history.test.ts › "returns done items that touched the path, with the what line; open items excluded" |
| `GET /api/why` | test/why.test.ts › "the surfaces agree (TE-0407)" |
| `GET /api/glossary` | core/pack/glossary.test.ts › "every status, type, tier, verdict, human action and page has an entry" |
| `GET /api/next` | daemon/api/api.test.ts › "role picks next's pool: reviewer sees others' submissions, no role sees ready items" |
| `GET /api/graph` | daemon/api/api.test.ts › "under=<epic> scopes the graph to the plan subtree — no ancestors or outside dependents" |
| `GET /api/graph/data` — deterministic structured nodes and edges for the same graph query, with count, shown, hidden and direct-search highlights | daemon/api/api.test.ts › "/api/graph/data returns deterministic structured nodes and edges" · "/api/graph/data follows filter, linked, root and depth like /api/graph" · "/api/graph/data folds hidden nodes with max and sends no synthetic node" |
| `GET /api/findings` | daemon/api/api.test.ts › "findings + inbox endpoints work" |
| `GET /api/sessions` | daemon/api/api.test.ts › "/api/sessions lists live sessions with their role" · "sessions list each live session's held items (GL-0329)" |
| `GET /api/claims` | daemon/api/api.test.ts › "GET /api/claims serves the live claim records (TE-0266)" |
| `GET /api/advice` — current agent recommendations grouped by the advised action, stale ones dropped | daemon/api/advice.test.ts › "stores a recommendation, refuses the submitter, and drops the record once the item moves" · "advise answer needs the picked option; word-limit overflow warns" |
| `GET /api/advice/trust` — per advice type (action, item type, tier, project, risk): followed, overridden and the current run, replayed from the `advice_outcome` events | daemon/api/advice.test.ts › "an accept on advised accept records followed; a reject on the same advice records overridden" · "the counts come from the events — a fresh replay gives the same rows" |
| `POST /api/trust/decision` — the human's answer to a trust card: `on` writes the suggested rule to workspace.yaml, `snooze` hides until the run doubles, `keep`/`off` settle an override card (TE-0369) | daemon/api/trust.test.ts › "'turn on' writes the rule into workspace.yaml" · "'not now' snoozes the card until the run doubles" · "a second override brings the card back; 'turn off' removes the rule" |
| `GET /api/inbox` (incl. `cards` — one decision card per draft, question, review and drop flag: plain line, recommendation, risk, action, source — TE-0363; `trust_suggestions` and `trust_rule_checks` — the trust cards, TE-0369) | daemon/api/api.test.ts › "findings + inbox endpoints work" · "TE-0363: /api/inbox returns one decision card per draft, question, review and drop flag" · daemon/api/trust.test.ts › "a suggestion appears after trust_suggest_after followed low-risk outcomes in a row" · test/decision-card.test.ts › "the plain line" · "the recommendation chain" |
| `GET /api/metrics` · `GET /api/metrics/drill` | core/metrics/metrics.test.ts › "model scorecard + reviewer table (GL-0365" · "keeps the item ids behind each count for drill-down" |
| `GET /api/digest` | core/metrics/digest.test.ts › "starts at the last human event, falls back when there is none" |
| `GET /api/vision` | cli/commands/vision.test.ts › "--json writes machine-readable feature rows and gap rows" |
| `GET /api/workspace` | daemon/api/overlay.test.ts › "the web UI can capture one: POST /api/propose as the human" |

### item actions (POST /api/items/:id/*)

| route | test |
|---|---|
| `approve` · `reject` · `drop` | daemon/api/api.test.ts › "human actions: approve → reject → drop lifecycle" |
| `accept` | daemon/api/api.test.ts › "the Accept button moves an in_review item to done and writes no D-record (DE-0249)" |
| `answer` · `change_answer` | daemon/api/api.test.ts › "a ready item with an open question shows in the inbox, is answerable and stays ready" · "revises the latest answer of an in-progress item in place" |
| `send_back` | daemon/api/api.test.ts › "the decide route is gone; send_back moves the item, writes no D-record" · "send_back on a dead holder releases the claim to ready" |
| `withdraw` | core/state/machine.test.ts › "another session is refused, as is a withdraw outside in_review" |
| `unflag` | daemon/api/api.test.ts › "flag → inbox → unflag keeps it; flag → drop drops it and clears the flag" |
| `deps` | daemon/api/api.test.ts › "set, clear, and validation — missing / self / cycle refused" |
| `relate` · `found-by` | daemon/api/overlay.test.ts › "relates: batch refs, file line, brief both directions, relate endpoint" · "found_by: written to meta + file line, validated, reference only, absent when unused" |
| `undrop` | test/characterization/machine.test.ts › matrix row "dropped →undrop→ draft" |
| `complete` | daemon/api/api.test.ts › "draft → done, and a claimed item → done with its claim released" |
| `hold` · `unhold` | daemon/api/api.test.ts › "held items leave next and can't be claimed; resume and to-draft work" · "hold parks a claimed review: claim released, item held" |
| `draft` | daemon/api/api.test.ts › "a done item goes back to draft and reopens the lifecycle" |
| `archive` · `unarchive` | daemon/api/api.test.ts › "archived items leave items/next/inbox/graph, show on archived=true, and come back" |
| `star` · `unstar` | daemon/api/api.test.ts › "starred items keep their place; colour flips; ?starred=true lists only them; unstar clears" |
| `stop-auto-accept` | daemon/api/api.test.ts › "follow-ups land ready, ok reviews auto-accept after the delay; strict is unchanged" |
| `rescope` — alias of `edit` (touches / add_acceptance) | daemon/api/overlay.test.ts › "a draft's Touches is replaced and acceptance appended; anything but draft is refused" |
| `tier` | daemon/api/api.test.ts › "gates reviews by declared model and item tier; next hides what a model may not review" |
| `delete` | daemon/api/overlay.test.ts › "removes tracking, untags the task file, ignores its path; refusals name the reason" |
| `simple` | daemon/api/overlay.test.ts › "an agent writes the plain-English version: created, tagged, linked; replaced on a second call" |
| `note` · `delnote` | daemon/api/api.test.ts › "go into the item's ## Notes section" · "delnote removes the block identified by its ts · who header" |
| `unblocks` | daemon/api/api.test.ts › "B can start once A is submitted; rejecting A flags B; off → B waits for done" |
| `reparent` | daemon/api/overlay.test.ts › "edit rewrites the draft's task file + meta; flag/drop and deps flow end to end" |
| `feature` | daemon/api/api.test.ts › "an existing epic names a feature — set, clear, and the type rules hold" |
| `domains` | daemon/api/overlay.test.ts › "tagging auto-adds to the vocabulary; filters work for board, next and query" |
| `attach` · `detach` | daemon/api/api.test.ts › "attach copies the file, writes the line and logs; detach removes only the line" |
| `claim` · `release` | daemon/effects/effects.test.ts › "human claim is refused when it overlaps a live agent claim" · core/state/machine.test.ts › "releases a claim but keeps branches, never merges, clears the question" |
| `rollback` | daemon/effects/effects.test.ts › "rollback on a done item is refused without --force" |
| `verify` (`POST /api/items/:id/verify`) | cli/commands/verify.test.ts › "the item API returns each result with passed, commit and time" |

### propose, import, discussions, batch, decisions

| route | test |
|---|---|
| `POST /api/propose` | daemon/api/overlay.test.ts › "the web UI can capture one: POST /api/propose as the human" · "renders TASK-NN / PHASE-NN files from the template, tagged and tracked" · "refuses a title an open item of the same project already has — the error names the id" |
| `POST /api/items/:id/promotions/:n` | daemon/api/overlay.test.ts › "promote moves a guideline to an approved lesson and a decision line to a D-record (TE-0160" |
| `POST /api/discussions` · `GET /api/discussions/:id/transcript` | daemon/api/overlay.test.ts › "capture writes the DISC file and the .transcript.md sidecar, linked in ## Artifacts" · "query type=discussion lists only discussions; search finds key points, transcripts only with in:transcript; brief pages the chat" |
| `POST /api/import` | daemon/api/api.test.ts › "subfolder import, then its parent: same files are not imported twice" |
| `POST /api/batch` — accept, approve, archive plus reject, drop and answer ({id, option} pairs); an item whose advice for the op went stale is skipped and named | daemon/api/api.test.ts › "accept all takes the ok-reviewed, approve takes a plan's drafts, archive takes finished — agents get FORBIDDEN" · "reject, drop and answer are human-only; a stale advice is skipped and named" |
| `GET /api/decisions/review-card-picks` | daemon/api/api.test.ts › "review-card-picks lists legacy card decisions; domain_decisions excludes them" |
| `POST /api/decisions/:id/process` | daemon/api/api.test.ts › "a pick lists under decisions; an agent cannot process; a human's process removes it" |

### focus routes (Focus pack — TE-0695 … TE-0699)

| route | test |
|---|---|
| `POST /api/focus/conversations` — capture `{text}` (paste or `.eml`) or `{path}` (`.eml` / `.mbox`); unknown senders land one draft person | daemon/api/focus-conversation.test.ts › "a pasted chat becomes one conversation with its transcript file" · "an .eml maps From, To and Cc onto existing persons by email key" · "an .mbox with three threads makes three conversations" · "an unknown sender lands exactly one draft person — a second capture adds none" · "the secret scan refuses a paste that leaks a key" |
| `GET /api/focus/conversations` · `GET /api/focus/conversations/:id/transcript` | test/focus-only-workspace.test.ts › "the daemon boots and serves the workspace — item and note index" · daemon/api/focus-conversation.test.ts (capture serves the transcript sidecar) |
| `GET /api/now` — the one pick; `needs_reply` threads merge in with `reply_by` read as the due date (TE-0699) | test/focus-only-workspace.test.ts › "the Focus flow works — Now? picks, the human moves an item, a pack-degraded route is absent" · core/now/reply.test.ts › "the Now? merge (TE-0699)" |
| `POST /api/focus/capture` — one line lands a draft item in the inbox; `POST /api/items/:id/focus` — `wait`/`start` ops park on a person or resume (TE-0630) | test/focus-only-workspace.test.ts › "the Focus flow works — Now? picks, the human moves an item, a pack-degraded route is absent" |
| `GET /api/focus/replies` — the needs_reply queue in the pack's `reply:` order, each row with its reason | test/focus-only-workspace.test.ts › "the reply queue ranks needs_reply threads by the pack's reply: rules (TE-0699)" · core/now/reply.test.ts › "a pack's own reply: list overrides the default order" |
| `GET /api/focus/ask` — "what do I need from \<names\>?" (TE-0696), "what do I owe \<name\>?", "who should I answer first?" and "which emails must I answer today?" (TE-0699) | daemon/api/search.test.ts › "'What do I need from Sara and Omar?' groups the waiting items per person, oldest first" · test/focus-only-workspace.test.ts › "the ask box answers the reply questions off the same queue (TE-0699)" |
| `POST /api/focus/remember` — close-time note link, `about` ↔ `remembered` (TE-0631) | daemon/api/focus-remember.test.ts › "writes the note with about, links the item, and both detail payloads carry the reverse facet" |

### domains and lessons

| route | test |
|---|---|
| `GET /api/domains` · `POST /api/domains` · `POST /api/domains/:name/rename` · `POST /api/domains/:name/delete` | daemon/api/overlay.test.ts › "describe, rename, merge (keywords unioned), delete — every item follows" |
| `GET /api/domains/suggest` · `POST /api/domains/suggest/apply` | daemon/api/overlay.test.ts › "suggestions come from keywords; apply only adds" |
| `GET /api/lessons` · `POST /api/lessons/delete` | daemon/api/api.test.ts › "GET /api/lessons lists lines per domain; delete removes one — agents get FORBIDDEN" |
| `POST /api/lessons/pending/:n` | daemon/api/ops.test.ts › "an agent lesson does not change the file until the human accepts it" · "a 26th lesson stays pending and needs the human's drop line" |
| `POST /api/renumber` | core/address/refs.test.ts › "renumber rewrites refs and renames files" |

### plans-git and sync

| route | test |
|---|---|
| `GET /api/plans-git` | daemon/sync/plans-git.test.ts › "lists every remote; push and pull go only where chosen" |
| `POST /api/plans-git/pull` | daemon/sync/plans-git.test.ts › "pulls over dirty colliding task files via stash" |
| `POST /api/plans-git/commit` | daemon/sync/plans-git.test.ts › "commits the task folder without pushing" |
| `POST /api/plans-git/push` | daemon/sync/plans-git.test.ts › "refuses to push while behind, rebases a diverged history, and reports a real conflict" |
| `POST /api/plans-git/sync-now` | daemon/sync/plans-git.test.ts › "sync now pulls, commits and pushes in one run" |
| `POST /api/sync-all` | daemon/sync/code.test.ts › "work machine pushes open work and accepted merges, prunes finished branches" |
| `GET /api/sync` | daemon/sync/sync.test.ts › "reports ahead/behind vs upstream" |
| `GET /api/handoff` | daemon/sync/handoff.test.ts › "reports a claim pushed from the laptop that the desktop has not pulled" |

### mandates

| route | test |
|---|---|
| `GET /api/mandates` · `GET /api/mandates/:id` · `POST /api/mandates` — mandate records: propose is inert until confirm, scope selects the covered items, powers are the only grantable seat actions, and budget stops end the mandate with one inbox notice | test/mandate.test.ts › "a proposed mandate is unusable until the human confirms; confirm is human-only" · "runs powered actions under the mandate, logs 'under M-NNNN', and the budget stop ends it with one inbox line" |
| `POST /api/mandates/:id/confirm\|pause\|resume\|end\|ack` · `POST /api/mandates/:id/amend` — human-only lifecycle levers. Fixed stewards are the permanent light, full and custom slots; their scope filters are exclusive, an exact item move adds the exclusion on the old slot, an overlapping pattern refuses before any write, an empty scope = off, powers amend only on custom, and every accepted amend appends old/new scope or powers to the amend history | test/fixed-steward.test.ts › "daemon start creates the light, full and custom slots once, active and off" · "amend changes a fixed steward's scope, accepts an empty scope, and records both in history" · "moves an explicitly named item, excludes it on the old steward, and writes both histories" · "refuses a pattern that covers items another fixed steward covers, naming each item and steward" |

### batches

The night-batch flow is:

1. Scan the ready work in chat.
2. Choose items. Give a reason for each item.
3. Save the choice with `batch_propose`.
4. Confirm it through the human seat. The seat records the human's words.
5. Let the night run drive the open batch.
6. Close the batch.
7. Read the stored morning report.

TEO-0016…TEO-0019 implement the rest of this contract:

- Growth adds a newly created item when its `found_by` names a member.
  Growth also adds a newly created item when a member gains a new
  `depends_on` on it. The rule is transitive.
- Relates-only links, epics, ideas, discussions and items that existed
  before the batch opened do not join.
- `max_grown` and `max_depth` stop runaway growth. An item above a limit
  waits in the batch's held list for the human.
- The dispatch filter and item search use `batch:` for the open batch's
  members, `batch:seed`, `batch:grown`, `batch:B-NNNN`, and `-batch:` for
  negation.
- At confirm the custom fixed steward takes `batch:` as its scope with the
  night's powers. The old dispatch filter, scope and powers are saved on the
  batch and restored at close. A seat action outside the members is refused.

| route | test |
|---|---|
| `GET /api/batches` · `GET /api/batches/:id` · `POST /api/batches` — B-NNNN batch records in the plans repo: seeds carry a reason each, end rules require `on_empty` and may carry `until`, `max_failures` and `max_questions`, limits default to `max_grown` 10 and `max_depth` 2, one live batch per workspace, and a bad seed is refused by name | test/batch.test.ts › "POST /api/batches creates a proposed batch and the reply gives the B-NNNN id" · "a second propose while one is proposed is refused naming the batch that exists" · "end rules and limits round-trip with their values" |
| `POST /api/batches/:id/confirm` · `POST /api/batches/:id/members` · `POST /api/batches/:id/close` · `GET /api/batches/:id/report` · `POST /api/batches/:id/ack` — the human-seat lifecycle: an agent session confirms only with the human's recorded words, the direct human needs no words, membership edits are human-only and audited, close records a case-converted reason, writes the frozen morning report and posts one inbox card, the report route serves that stored report, and acknowledgement clears only the card | test/batch.test.ts › "an agent session without the human's words cannot confirm" · "a seat session confirms with the human's words and the record keeps them" · "the human seat adds a member — one history entry records it" · "close moves open to closed and records the reason" · "a closed batch stays readable at GET /api/batches/:id, in any case" · test/batch-report.test.ts › "close writes every report section with item state, reason, commits and cost" · "the inbox carries one linked card and acknowledgement clears only the card" |

### dispatch

| route | test |
|---|---|
| `GET /api/dispatch` · `POST /api/dispatch` | daemon/api/api.test.ts › "dispatch: status is open, on/off/max_issues/filter are human-only and validated (GL-0328, TE-0203)" · "dispatch forced levers: pause/block/unblock/reset work for the human, 403 for agents (TE-0209)" |
| `GET /api/dispatch/reviewer-conflicts` · `POST /api/dispatch/reviewer-selection` — grouped reviewer conflicts and the human-only selection that answers every item in a group | daemon/api/reviewer-selection.test.ts › "lists one grouped inbox entry, refuses agents and stewards, and applies the te command answer" · daemon/dispatch/dispatch.test.ts › "reviewer conflict escalation (TE-0873)" |
| `GET /api/dispatch/log` | daemon/api/api.test.ts › "dispatch log tail: human-only, tails the newest run log, 404 on none (TE-0229)" |
| `POST /api/dispatch/discover` | daemon/api/api.test.ts › "reattaches an orphan over a real /proc scan — session live, claim adopted, old token answers again" |
| `GET /api/daemon` · `POST /api/daemon/restart` — the soft restart: moves the daemon's agent cohort out of the unit's cgroup into a `te-agents-*` scope, then kills only the teamengaged unit's main pid so running agents survive; the team page's `restart` button confirms, then polls /health until a different daemon pid answers and reloads | daemon/api/api.test.ts › "soft restart: 403 for agents, 409 with the reason outside the unit, schedules the main-pid kill under it" · "the agent cohort leaves the unit's cgroup before the kill fires" · "refuses the restart when the cohort cannot move out of the cgroup" · "the boot scan runs discoverOrphans on every dispatcher at start" · MANUAL: `te ui` → #/team — the restart button restarts the daemon and the agents keep working |
| `touch_overlap: hold` workspace setting — a ready item on paths an in-flight claim holds leaves `next`, the dispatch selector refuses it naming the holder, an agent claim is refused with the holder id | daemon/api/api.test.ts › "next holds it, an agent claim is refused with the holder id, the human claim passes, and it frees when the holder leaves in progress" · core/dispatch/selector.test.ts › "refuses a work pick on a ready item whose paths a claimed in-flight item holds — the reason names the holding item" |
| `dead_session_release_after` · `dispatch_retry_after` workspace settings — a claim whose holder is provably dead (gone pid, ended session's tombstone, or a persisted minted id with nothing left) sweeps at the short bound (cause `pid gone` / `last_seen stale` on the release note and `claim_swept` event); the freed item's next pick waits the retry backoff, persisted and cleared by `te dispatch reset` | test/sweeps-clock.test.ts › "dead-holder claims release early under one clock (TE-0423)" · daemon/dispatch/dispatch.test.ts › "a swept release holds the item's next pick (TE-0423)" · core/dispatch/selector.test.ts › "a claim swept for a dead session holds the pick for dispatch_retry_after (TE-0423)" |
| opener-skill author runs (TE-0825) — the dispatcher scans each workspace's generated opener on a 60 s cadence: a new workspace, a changed App set, a failed-run retry or a due interval starts one `run.skill_author` agent run (default interval 30m, `run.skill_author_interval` overrides; a burst of App edits debounces into one run; consecutive failures stop at 3 unless the human asks). Accepted text lands in the workspace's plans dir (`opener-skill.yaml`) so every machine renders the same skill; a human-written purpose or triggers always wins | daemon/dispatch/opener-author.test.ts › "OpenerAuthorRunner" · core/skills/author.test.ts |

### ops routes (opsapi.ts)

| route | test |
|---|---|
| `GET /api/ops/playbooks` · `GET /api/ops/targets` · `GET /api/ops/jobs` · `GET /api/ops/job/:id` | daemon/api/ui.test.ts › "job list filters and job detail serve the ops page" |
| `GET /api/ops/probes` | daemon/api/ui.test.ts › "/api/ops/* answer the cookie auth the UI uses" |
| `POST /api/ops/probe/:target` | daemon/api/ui.test.ts › "POST /api/ops/probe runs the target probe and stores the result machine-local" |
| `GET /api/ops/reach` | daemon/api/ui.test.ts › "a target with no reach edge answers not_reachable — no run, no stored result" |
| `GET /api/ops/targets/:id/probes` | daemon/api/ui.test.ts › "GET /api/ops/targets/:id/probes serves the history and the last ok→fail time" |
| `POST /api/ops/probe/:target/result` | daemon/api/ui.test.ts › "POST /api/ops/probe/:target/result stores a watch result — the daemon runs nothing" |
| `GET /api/ops/machines` · `GET /api/ops/machines/:id` | daemon/api/ui.test.ts › "/api/ops/machines and /api/ops/envs serve the fixture data" · "GET machines/<id> and envs/<id> return deployed — last job + stored probe, no probe runs" |
| `POST /api/ops/machines/:id/rename` | core/ops/rename.test.ts › "moves the file, rewrites every reference and migrates runner state" |
| `GET /api/ops/envs` · `GET /api/ops/envs/:id` | daemon/api/ui.test.ts › "/api/ops/machines and /api/ops/envs serve the fixture data" · "GET machines/<id> and envs/<id> return deployed — last job + stored probe, no probe runs" |
| `GET\|POST /api/ops/machines/:id/notes` | daemon/api/ui.test.ts › "POST /api/ops/machines/:id/notes appends a pending note and opens one ready task on that file" |
| `GET\|POST /api/ops/playbooks/:id/notes` | daemon/api/ui.test.ts › "POST /api/ops/playbooks/:id/notes writes ops/<name>.notes.md and leaves the playbook sha256 as it was" |
| `POST /api/ops/envs/:id/probe` | daemon/api/ui.test.ts › "POST /api/ops/envs/:id/probe is human-only; the wrong wifi answers not_expected without ssh" |
| `POST /api/ops/start` | agent/ops-tools.test.ts › "start → strict order → succeed; ops_step out of order is ERROR OPS_ORDER" |
| `POST /api/ops/step/:id` | daemon/api/ui.test.ts › "a step result records the real actor — agent session or human" |
| `POST /api/ops/skip/:id` | core/ops/job.test.ts › "skips an optional step only with a reason" |
| `POST /api/ops/approve/:id` | agent/ops-tools.test.ts › "an agent session gets a refusal on ops_approve" · cli/commands/ops.test.ts › "a gate step makes exec exit 2 and print the instruction" |
| `POST /api/ops/abort/:id` | core/ops/job.test.ts › "abort ends a live job and it takes no more results" |
| `POST /api/ops/rollback/:id` | cli/commands/ops.test.ts › "rollback runs the passed steps in reverse; steps without rollback show skipped" |
| `POST /api/ops/resume/:id` | core/ops/job.test.ts › "a failed job resumes at the same cursor — the failed step retries" |

### ui, events and auth

| route | test |
|---|---|
| `GET /` · `GET /ui` (index) | daemon/api/ui.test.ts › "/ui serves index.html with token auth" |
| `GET /favicon.svg` · `GET /favicon.ico` · `GET /logo.svg` · `GET /assets/:file` | daemon/api/ui.test.ts › "cookie token authenticates API + assets" |
| token auth on /api + /ui (cookie, bearer, traversal block) | daemon/api/ui.test.ts › "rejects without token; blocks traversal" · daemon/api/api.test.ts › "rejects unauthenticated requests" |
| `GET /events` — SSE event stream | daemon/api/api.test.ts › "streams committed events with resumable ids" · "multiple clients each receive the same events" |
| `GET /health` | daemon/server/server.test.ts › "binds 127.0.0.1, writes daemon.json 0600, serves /health" |
| `/mcp` — streamable-HTTP MCP endpoint | mcp/mcp.test.ts › "lists all tools" · "write tools require hello first (new binding" |

## mcp — MCP tools (src/mcp/tools) and ops tools (src/agent/ops-tools)

TE-0352: tools/list hides the merged aliases and stays under the size caps
budget.test.ts holds (`npm run mcp:meter` measures). Nine twin tools merged into
one name each — the old names stay callable as hidden one-version aliases,
are filtered out of tools/list, never disable under a profile, and their
replies name the replacement: hello→`start`, next→`start {pick:true}`,
claim→`start {item:"<id>"}`, withdraw→`release` (in_review picks the
withdraw path), detach→`attach {remove:true}`, tell→`mail {action:"send"}`,
ack→`mail {action:"ack"}`, rescope→`edit` (add_acceptance rides it),
bounce→`review {verdict:"issues"}`.

TE-0359 proof verdict on the aliases: only `hello` was called during the
proof sessions (5 calls across TE-0356, TE-0345 and TE-0385) — stale
instruction copies are still live enough to reach it. The other eight saw no calls, but all
nine stay for this version: the `hello` calls prove the deprecation net is
still catching real callers (two global rule files on this machine still
taught the hello→next→claim flow until the proof's `agents-md --check` pass
fixed them), and removal is a code+test change (mcp.ts, mcp.test.ts) that
belongs to its own task next version — not to a proof task's scope.

Read tools:

| tool | test |
|---|---|
| `hello` — alias of `start` | mcp/mcp.test.ts › "hello returns session + resume hint" |
| `next` — alias of `start {pick:true}` | mcp/mcp.test.ts › "next lists ready items with free targets only" |
| `brief` — item + deps + resolved targets, then the ranked context (TE-0405): decisions of the item/dep chain/parent plan tagged `[this item\|dependency\|same plan]`, ranked decisions of other items with their question, ranked lessons across all domains, top 3 similar done items with their rejected `## Thoughts` options — each line naming why it ranks; `domain_decisions`/`history` fold behind `more=`. Memory hygiene (TE-0406): a lesson with no confirm inside `lessons_stale_after` drops out, and a decision in a `conflicts_with` pair carries "(conflicts with …)". A pack document node (App, skill, guideline — indexed sections, no overlay source) prints its `document:` path, preamble and `## ` sections folded like a task body — managed sections stay out, a repeated heading gets a `~N` digest name, and every section plus the preamble pages via `more=<slug> page=N` (TE-0842) | mcp/mcp.test.ts › "brief shows summary, target resolution, dep status" · daemon/api/brief-context.test.ts › "brief: ranked context (TE-0405)" · "brief render (TE-0405): the reply contract" · core/index/context.test.ts › "rankContext — the signal order" · test/memory-hygiene.test.ts › "a stale lesson drops out of brief" · "a conflicting decision carries the mark in brief" · mcp/budget.test.ts › "document node briefs (TE-0842)" |
| `query` | mcp/mcp.test.ts › "query + graph + propose work" |
| `search` — finished items, decisions, lessons, discussions and unarchived pack document sections (TE-0843: a document hit names its `## ` heading as `§ <heading>`) | daemon/api/search.test.ts › "two words return the done items that hold both, with a snippet; open items excluded" · "TE-0843: an active document section matches by text and names its heading" · "TE-0843: a changed phrase replaces the old match after reload" · "TE-0843: an Arabic phrase returns its correct source" |
| `route {app}` — one App name to its owner (TE-0864): a qualified `<workspace>:<app>`, then an App of the bound workspace (id, repo, alias), then a declared link, then one visible App elsewhere. An exact spelling wins and another case resolves to the stored value; two owners answer with the qualified choices; a failed qualified name or a broken link never falls back to a same-name App. It needs a session, prints no document content and moves no focus | test/app-name-resolution.test.ts › "resolveAppName (TE-0864)" · "route {app} on the MCP surface (TE-0864)" |
| `brief <workspace>:<app>` and `search {workspaces}` — read and find Apps across workspaces (TE-0863): a brief names the source workspace, the stored App id and the revision; a foreign App prints its read projection, quoted as information — open by default (TE-0875), grant-filtered in a private workspace — and a local App adds its links with the source of each part. `more=<part> page=N` pages one part under its qualified name. A search runs only over the workspaces the call names (`*` = all), returns bounded rows with qualified names and one `gap:` line for each source it could not read; an App a private workspace closes to you gives no row and no gap. No call moves the bound workspace or the focus | test/federated-app-reads.test.ts › "federated App reads (TE-0863)" |
| Open federated App reads and `private: true` — a foreign App read is open by default (TE-0875): every stored field and section of the App document answers, except `links` and `publishes`, and a `publishes` grant no longer narrows the read — it marks the owner's stable parts, which a foreign brief prints with a `(published)` mark. `private: true` in the producer's workspace.yaml restores the grant gate: no matching grant is FORBIDDEN, a grant opens only its listed parts and a malformed grant opens nothing; a non-boolean private value fails closed and `te validate` reports it. `private: true` stops foreign App reads only — not sessions in that workspace, not disk access. Writes are unchanged: no foreign read moves the bound workspace, the focus, a claim or an owner file, foreign body lines keep their `> ` quote and source workspace name, and `te apps link` never reports unpublished content or suggests a publish command while the producer workspace is open | test/app-read-policy.test.ts › "the App read policy separates discovery, projection and denial (TE-0862)" · test/federated-app-reads.test.ts › "an open foreign brief shows every stored part and marks the published ones (TE-0875)" · test/app-link-command.test.ts › "an open producer workspace never prints the unpublished hint (TE-0875)" |
| Federated App consumers — `AppConsumers` joins every registered index's resolved `uses` edges into direct consumer edges at read time (TE-0866): `brief <ws>:<app>` prints `consumers of <ref>:` with each consumer's qualified identity once and folds a long list with the hidden-row count; `more=consumers` pages the full list. A link that is never used, a name collision, a shared `repo` and a transitive user never count. Only identities the session may discover are named; a hidden or unreadable source marks the list partial instead of reading as empty. `consumersOf`/`usesOf` apply the same visibility to both directions, nothing is persisted and the local `consumers` facet is unchanged | test/federated-consumers.test.ts › "federated App consumers (TE-0866)" · test/app-consumers.test.ts › "federated consumers over the local index (TE-0866)" |
| Federated App impact — `brief <ws>:<app> more=impact` compares the two newest visible producer revisions (`more=impact:<from>:<to>` selects either end by version number or sha256 prefix) and reports, per qualified consumer, the impact of the published change (TE-0867): the page names both compared revisions with provenance, the visible contract changes with their producer locators, then each consumer's current exposure and upgrade impact separately — confirmed, ruled out or unverified — with the evidence lines (the resolving `uses` edge, the pin or live selection, relevant link assumptions and tests, integration result proofs and counted deployments, each with its consumer-side locator) and every gap named. A pinned consumer reads its exact pinned bytes and never falls back to the latest revision; passing result proof rules an upgrade out only when proof at the target revision covers every interface surface between the consumer's selected revision and the target on each counted deployment, surface matching is a whole-word read of the proof text (a negative or unrelated sentence can count), and a consumer whose own link facts declare the changed surface without such proof reads upgrade impact confirmed; an uncounted or unreadable machine, sighting, build or result record leaves the upgrade unverified, and a sighting never moves from one machine to another; a live consumer already on the new revision carries the exposure as current, not as an upgrade. A foreign consumer is named, but its pins, notes, tests and deployments stay one explicit authorization gap; a same-workspace App with no resolving `uses` edge is ruled out, never a confirmed hit. An incomplete comparison — one end unreadable, a reversed or identical pair, an inaccessible diff — cannot produce a clean bill of health, revision scan rows leak no version number the open/private read rule does not publish, and the report is read-only: no task, pin, file or deployment changes | test/federated-app-impact.test.ts › "federated App impact report (TE-0867)" |
| Broken App link health — `te validate` reports one warning per declared App link whose qualified target cannot name a visible App (workspace not visible, unavailable, no Apps pack, App gone) and one `workspace_link` warning per `links:` root that does not resolve (TE-0868). Permission is a separate axis: an App a private workspace closes to the consumer is FORBIDDEN, not broken, and no finding carries producer fields or paths. A health pass probes every linked or registered source, reloads a returned source before it answers, and enters a restored root in the App directory; the finding clears without a consumer edit, the local overlay keeps its facts during the outage, and a renamed App never binds by name alone | test/federated-app-health.test.ts › "broken App link findings (TE-0868)" · "findings() surface and recovery (TE-0868)" · "real source outage and late recovery (TE-0868)" |
| Federated Apps Betaflight SITL pilot — two synthetic fixture workspaces exercise the real MCP read surface with no live repository, hardware or network service (TE-0869): a consumer session resolves the `sitl` link to `betaflight:be-sitl`, reads the local Studio/adapter specifications and the foreign published contract in one session, compares the stock-message interface, and keeps simulator truth, fault controls and `MSP2_POSITION_ESTIMATE (0x3013)` outside production feedback. A second pinned-producer revision feeds `more=impact`, which joins the pin, link assumptions, tests, result proof and deployment without moving them; an ambiguous alias, a private workspace and a renamed-away source answer as explicit ambiguity, FORBIDDEN and UNAVAILABLE outcomes. A foreign item write fails by workspace CONFLICT, and the local focus, write target, producer bytes and consumer task dependencies stay unchanged. `docs/FEDERATED-APPS.md` §9 carries the repeatable walkthrough and the source-qualified output contract | test/federated-app-pilot.test.ts › "federated Apps Betaflight SITL pilot (TE-0869)" |
| `history` | daemon/api/history.test.ts › "returns done items that touched the path, with the what line; open items excluded" |
| `why` — provenance of a stored value: `why <id>` the event that set the status + its basis, `why <id> <field|record>` the write or record with its supersede chain, `why #domain`/`why D-NNNN` for lessons/decisions — at most three lines, `basis unknown` for pre-contract records | test/why.test.ts › "why <id> — the status (TE-0407)" |
| `graph` | mcp/mcp.test.ts › "query + graph + propose work" |
| `overview` | agent/http.test.ts › "overview?role= gives the role's pool, counts and top ids — compact, filtered like next" |
| `rules` | agent/http.test.ts › "overview?role= gives the role's pool, counts and top ids — compact, filtered like next" (the /agent/rules call sits inside this test) |
| `batch_status` — with no id the live batch; the lines show the state, seeds, grown and held members, end rules and limits. The id converts to upper case | mcp/batch.test.ts › "batch_status accepts the id in any case and shows seeds, grown, held, state and end rules" · "batch_status prints grown members and held rows when the record carries them" |
| `batch_report` — the stored report object of a closed batch as JSON; an open batch is CONFLICT and a closed batch with no report says so plainly | mcp/batch.test.ts › "batch_report refuses an open batch, answers when none is stored, then returns the stored report" |
| `tools` — lists the tool profiles, the alias map and how to select one | mcp/mcp.test.ts › "the tools reply names every profile and the config that selects one" |

Write tools:

| tool | test |
|---|---|
| `batch_propose` — save the proposed night batch from a session with no claim: seeds carry their reasons, end rules and limits ride along, and the reply gives the B-NNNN id for the human's confirm. It moves no item and needs no existing claim | mcp/batch.test.ts › "batch_propose works from a session with no claim and returns the B-NNNN id" |
| `claim` — alias of `start {item:"<id>"}` | daemon/effects/effects.test.ts › "claim creates a worktree on te/<id>-<holder> and records the path" · daemon/api/claim-race.test.ts › "two concurrent claims on overlapping targets: exactly one wins" |
| `start` — hello + claim + brief in one reply; `pick` takes the first id next hands the role; reviewer sessions do not claim | mcp/mcp.test.ts › "with an item id returns the session line, the claim paths and the brief — the item is in progress and held" · "a refused claim returns the session line and the claim refusal — no brief" · "pick takes the first item next returns for the role" · "a reviewer session does not claim — pick returns the brief with the submission evidence" · "a takeover puts the Handoff section first" · "a fix pickup puts the Review section first" · core/dispatch/selector.test.ts › "promptFor names start as the one setup call (TE-0350)" |
| `release` — in_review pulls the submission back (the withdraw path) | mcp/mcp.test.ts › "release returns the item to ready" |
| `withdraw` — alias of `release` | core/state/machine.test.ts › "another session is refused, as is a withdraw outside in_review" |
| `log` | agent/http.test.ts › "full loop: hello → next → brief → claim → log → ask; errors map to HTTP codes" |
| `note` | daemon/api/overlay.test.ts › "a multi-line note lands in the task file's ## Notes; History gets a short line" |
| `think` — record an option the agent weighed ({option, verdict: rejected\|chosen, reason}, ≤40 words each, no claim) → a record in the managed `## Thoughts` section; brief shows the rejected ones newest-first | test/thought.test.ts › describe "think — the thought log" |
| `simple` | daemon/api/overlay.test.ts › "an agent writes the plain-English version: created, tagged, linked; replaced on a second call" |
| `supersede` — correct a record on any correctable stream (stream=evidence|log|review|handoff|decision|lesson; a decision takes D-NNNN, a lesson the #domain) · `te supersede` — the CLI form | mcp/mcp.test.ts › "supersede appends a correction under ## Evidence and logs it — no claim needed (TE-0266)" · test/supersede.test.ts › describe "supersede — the declared streams" |
| `conflict` — mark two decisions as opposing ({a, b} = D-NNNN ids; each one's stored `conflicts_with` names the other; `te validate` flags the pair until a supersede of either side clears it — TE-0406) | test/memory-hygiene.test.ts › "conflict writes conflicts_with on both sides and the finding shows in validate" |
| `attach` (`remove:true` drops the line) · `detach` — alias | daemon/api/api.test.ts › "attach copies the file, writes the line and logs; detach removes only the line" · daemon/api/overlay.test.ts › describe "attach in overlay mode" |
| `ask` | agent/http.test.ts › "full loop: hello → next → brief → claim → log → ask; errors map to HTTP codes" · daemon/api/api.test.ts › "ask with context stores it apart from the question" |
| `mail` — queued mail pickup; `action:"send"` relays the human's words (tell), `action:"ack"` answers · `tell`/`ack` — aliases | agent/http.test.ts › "a log call by a session with a queued message returns the block, marks it delivered via=reply, then stops" |
| `answer_peer` | agent/http.test.ts › "a peer answers before the human: question stays with the holder, answer lands in brief" · "with no answer after peer_answer_after the item goes to waiting (fake clock)" |
| `submit` — a retried task's submit must answer the harvest question via `lesson {text, domain?}` ('none' is legal; a real answer lands as a pending lesson with the item as source); `lessons_used` (['#dom:n'] refs or the lesson text) moves each named lesson's confirm date — an unmatched entry warns, never refuses (TE-0406) | mcp/mcp.test.ts › "submit → human accept via REST completes lifecycle" · daemon/api/verify-gate.test.ts › "a check with no result refuses the submit and names the check" · test/lesson-harvest.test.ts › describe "the harvest question on submit" · test/memory-hygiene.test.ts › "a stale lesson is flagged and a submit's lessons_used clears it" |
| `review` (`verdict:"issues"` is the send-back — it answers the same harvest question) | agent/http.test.ts › "AI peer review: a second session reviews a submission, issues sends broken work back, capped at 2 in a row" · daemon/api/api.test.ts › "a repeated identical verdict writes no second event; a differing verdict records as a correction" · test/lesson-harvest.test.ts › describe "the harvest question on review" |
| `bounce` — alias of `review {verdict:"issues"}` | daemon/api/api.test.ts › "a bounce without ask_human refuses like a review issues; with it the verdict records" |
| `handoff` | agent/http.test.ts › "tiers: hidden/refused below tier; a stuck holder hands off and a fresh session reads the note" |
| `rescope` | daemon/api/overlay.test.ts › "a draft's Touches is replaced and acceptance appended; anything but draft is refused" |
| `flag_drop` | daemon/api/api.test.ts › "flag → inbox → unflag keeps it; flag → drop drops it and clears the flag" |
| `dispatch_block` | agent/dispatch-block.test.ts › "holder blocks its own claim — meta records actor=agent, session and reason; non-holder and unclaimed are refused" |
| `edit` | daemon/api/api.test.ts › "fields + sections land on the item; drafts only, planner tier only" |
| `vet` | core/state/machine.test.ts › "vet needs a session above the draft's author tier" |
| `propose` — same normalized title refused (open item, same project, or same call; naming the match in relates/depends_on/found_by permits it) | daemon/api/overlay.test.ts › "renders TASK-NN / PHASE-NN files from the template, tagged and tracked" · "resolves #N to earlier items of the same call, in the file and the item" · "refuses a title an open item of the same project already has — the error names the id" · "refuses two items with the same normalized title in one call" · "an item that names the match in relates, depends_on or found_by is created" · "a done or dropped item with the same title does not cause a refusal" |
| `lesson` | agent/http.test.ts › "an agent lesson waits in the inbox; the human accepts it; brief shows it" · daemon/api/ops.test.ts › "a duplicate lesson merges into the existing line" |
| `repo_context` | daemon/api/repo-context.test.ts › "creates the card, then replaces one section and adds another" |
| `capture` | daemon/api/overlay.test.ts › "the agent capture tool runs the same pipeline over /agent/capture" · "capture refuses a secret and names the line; redact masks it" |
| `promote` | daemon/api/overlay.test.ts › "promote moves a guideline to an approved lesson and a decision line to a D-record (TE-0160" |
| `focus_digest` — one tool, two steps (TE-0698): with no `digest` it returns the conversation's participants, transcript and the workspace's model setting (`digest_model`/`digest_endpoint`/`digest_command` in workspace.yaml — the local teaboy endpoint by default); with `digest` it writes the `## Summary`, one `## Timeline` record line per person, draft ask items linked `source:` to the conversation, and `state` — a digested conversation skips whole | test/focus-digest.test.ts › "the default run calls only the local endpoint and writes the whole slice" · "a second digest adds nothing and never calls a model" |

Ops tools (registered on /agent only — not on the MCP server):

| tool | test |
|---|---|
| `ops_playbooks` · `ops_targets` · `ops_jobs` · `ops_job` | agent/ops-tools.test.ts › "the served protocol text lists the ops calls" · cli/commands/ops.test.ts › "list shows the playbooks" |
| `ops_start` | agent/ops-tools.test.ts › "an agent session gets a refusal on ops_start of a start:human playbook" · "a light-tier session is refused on a min_tier:standard playbook" |
| `ops_step` | agent/ops-tools.test.ts › "start → strict order → succeed; ops_step out of order is ERROR OPS_ORDER" |
| `ops_skip` | core/ops/job.test.ts › "skips an optional step only with a reason" |
| `ops_approve` | agent/ops-tools.test.ts › "an agent session gets a refusal on ops_approve" |
| `ops_abort` | core/ops/job.test.ts › "abort ends a live job and it takes no more results" |
| `ops_resume` | cli/commands/ops.test.ts › "resume resets the failed cursor step so exec can finish the job" |
| `verify_result` | cli/commands/verify.test.ts › "a result for a check name the item does not have is refused with INVALID" · "the stored output tail keeps only the last 50 lines" |

MCP server features:

| feature | test |
|---|---|
| tools/list + tools/call over `/mcp` | mcp/mcp.test.ts › "lists all tools" · "write tools require hello first (new binding" |
| resources — SKILL.md files per skill | mcp/mcp.test.ts › "resources/list serves SKILL.md plus supporting files per skills/<name" · "resources/read returns the SKILL.md text and supporting files" |
| skills extension — `skills/list` · `skills/get` | mcp/mcp.test.ts › "skills/list returns frontmatter and a sha256 manifest per skill" · "skills/get returns one skill's entry by uri" |
| initialize — instructions + capabilities | mcp/mcp.test.ts › "server instructions carry the protocol and authoring rules" · "initialize advertises the resources capability and the skills extension" |
| tool profiles — `core` default, `?profile=`, NOT_IN_PROFILE + config line, `mcp_default_profile` | mcp/mcp.test.ts › "a connection with no profile lists the core tools only" · "a tool outside the profile answers NOT_IN_PROFILE with the selecting config line" · "mcp_default_profile: full serves every tool to a connection with no profile" · mcp/budget.test.ts › "the default (no-profile) core tools/list stays under 6,000 chars (TE-0353)" |
| human profile mandate tools — `mandate_list`, `mandate_show`, the lifecycle levers and `mandate_amend`; amend accepts M-NNNN or light/full/custom in any case, follows the fixed-steward rules (exclusive filters, empty scope = off, powers only on custom, amend history), and an agent session token is refused | mcp/human.test.ts › "te mcp --human lists exactly the human-seat tools" · "a human-seat call carrying an agent session token is refused UNAUTHORIZED" · "mandate_amend takes a slot in any case, writes scope and prints the outcome" |
| human profile `batch_confirm` — confirm a proposed batch from the human seat. The words are required and land verbatim on the record; the id converts to upper case; an agent session token is refused, and agent profiles never list the tool | mcp/batch.test.ts › "batch_confirm is refused with an agent token on the human seat, then records the human words" · "an agent profile does not expose the human-seat confirm tool" · mcp/human.test.ts › "te mcp --human lists exactly the human-seat tools" |
| stdio shim (`te mcp`) — daemon auto-start, liveness | mcp/shim/shim.test.ts › "runningDaemon reports the live instance so two shims start only one daemon" · mcp/shim/shim-liveness.test.ts › "a second live window of the same agent cannot take the first window's claim" |

## web — UI views (web/*.js, hash routes)

Static parity coverage for every view below — daemon/api/ui.test.ts, describe
"web view wiring (TE-0266)": "every hash route maps to a defined component; an
item id falls back to ItemView" and "every /api path the web code calls matches
a registered daemon route". The views render client-side (app.js touches
`document`/`location` at module top, so no headless render); each row adds a
MANUAL check for the human to run once with `te ui`.

| view | test |
|---|---|
| `#/inbox` — each draft, question, review and drop flag renders as a decision card: plain line, recommendation with risk, one action button; the agent text and the other actions sit behind the details control (TE-0363); the Trust rules group carries the rule suggestions (turn on / not now) and the post-override keep-or-off cards (TE-0369) | test/decision-card.test.ts › "the plain line" · "the recommendation chain" · "trust cards (TE-0369)" · MANUAL: `te ui` → #/inbox — drafts, questions, reviews, conflicts and drop flags each render as a row |
| `#/board` | parity tests above · MANUAL: `te ui` → #/board — items render in their status lanes and a card opens #/item/<id> |
| `#/item/<id>` — item page: the plain block leads (## Simple text or 'no simple text yet', then the For-the-human lines and the review recommendation); agent detail sits behind one control whose open state is remembered (TE-0366); a `why` link beside the status prints the provenance lines (TE-0407); a pack document node (no overlay source file) shows its indexed preamble and `## ` sections in source order on the technical tab, minus the sections the page draws elsewhere (TE-0841) | parity tests above (#/item/<id> resolves through the `routes[name] ?? (itemId ? ItemView : Inbox)` fallback) · test/task-sheet.test.ts › "documentBodyText — the item page's technical tab for document nodes (TE-0841)" · MANUAL: `te ui` → open an item — title, body, Evidence and History render; open an app/guideline document — Purpose-style sections render in order |
| `#/team` — floor plan, dispatch desk, desks | test/ops-floor.test.ts › "seats a card for each item in a session's holding" · daemon/api/ui.test.ts › "the team page carries the dispatch levers and the pause reason on the dot (TE-0209)" · "the team page uses the in-app dialogs — no native browser prompts (TE-0226)" |
| `#/plans` | parity tests above · MANUAL: `te ui` → #/plans — each plan renders with its progress and children |
| `#/ideas` | parity tests above · MANUAL: `te ui` → #/ideas — the idea table renders with state and progress |
| `#/discussions` | parity tests above · MANUAL: `te ui` → #/discussions — the list renders and one discussion opens its transcript |
| `#/graph` — automatic canvas at 350 or more shown nodes, Mermaid below it, and a remembered manual Mermaid/canvas override; canvas reads `GET /api/graph/data`, draws the same nodes and directed edges with status colours, and keeps search highlight, drafts, Ctrl/middle-click focus, pan, wheel zoom and the minimap | parity tests above (the mermaid render it shows is covered: core/mermaid/mermaid.test.ts › "renders nodes, dep edges solid, parent edges dotted, classDefs") · test/graph-canvas.test.ts › layout, renderer-switch, automatic-renderer and minimap coverage · MANUAL: `te ui` → #/graph — a graph with 350 or more shown nodes opens on canvas |
| `#/diagrams` | parity tests above (same mermaid coverage note) · MANUAL: `te ui` → #/diagrams — a diagram from an item body renders |
| `#/activity` | parity tests above · MANUAL: `te ui` → #/activity — the event feed renders |
| `#/metrics` | parity tests above · MANUAL: `te ui` → #/metrics — the scorecards render and a count drills into its item ids |
| `#/sync` | parity tests above · MANUAL: `te ui` → #/sync — ahead/behind for plans and each repo renders |
| `#/ops` — matrix | daemon/api/ui.test.ts › "GET machines/<id> and envs/<id> return deployed — last job + stored probe, no probe runs" |
| `#/ops/jobs` · `#/ops/<job-id>` — job list + detail | daemon/api/ui.test.ts › "job list filters and job detail serve the ops page" |
| `#/ops/playbooks` · `#/ops/playbook/<name>` | daemon/api/ui.test.ts › "POST /api/ops/playbooks/:id/notes writes ops/<name>.notes.md and leaves the playbook sha256 as it was" |
| `#/ops/machines` · `#/ops/machines/<env>` | daemon/api/ui.test.ts › "/api/ops/machines and /api/ops/envs serve the fixture data" · "POST /api/ops/envs/:id/probe is human-only; the wrong wifi answers not_expected without ssh" |
| `#/domains` | parity tests above · MANUAL: `te ui` → #/domains — the domain list renders with item counts |
| `#/artifacts` | parity tests above · MANUAL: `te ui` → #/artifacts — the artifact list renders and a file link serves it |
| `#/glossary` — one sentence per tool word; see_also links land on #/glossary/<word> | parity tests above · MANUAL: `te ui` → #/glossary — the entries render grouped by pack and a chip tooltip shows the same sentence |
| `#/advice` — the daily advice: one group per advised action plus a no-advice group; lines check by risk, one 'apply N' batch button per group, last-run time and a `te advise --run` hint past 24h | test/advice.test.ts › "orders groups like te advise and labels approve_plan/unflag_drop" · "checks low-risk lines only — medium and high stay off by default" · "batchBody sends the checked ids, and {id, option} pairs for answer" · MANUAL: `te ui` → #/advice — the groups render and apply fires the batch |
| `#/archive` | parity tests above · MANUAL: `te ui` → #/archive — done/dropped items render and unarchive works |

## sync — plans and code sync (src/daemon/sync)

| feature | test |
|---|---|
| pull before a mutation (`pullBeforeMutation`) | daemon/sync/sync.test.ts › "refuses a claim that exists on the remote: 'pull first'" |
| auto-push after a mutation (`pushPlansAuto`) | daemon/sync/auto.test.ts › "publishes the claim commit after a successful claim" |
| remote claim check + conflict marking (`checkRemoteClaims`) | daemon/sync/sync.test.ts › "overlapping claims keep the earlier one; loser is marked conflicted" · "a conflicted claim tells the agent to stop on its next call" |
| remote id renumber on a diverged push (`remotePlanIds`) | daemon/sync/auto.test.ts › "renumbers the items whose ids the remote won, then pushes" · "a stale local counter cannot re-use an id the other machine took" |
| remote ops target-lock check (`checkRemoteTargetLock`) | daemon/sync/auto.test.ts › "a lock pushed on the other machine is pulled before the start" · core/ops/lock.test.ts › "a lock from another machine in the fetched plans refuses the start" |
| plans-git status / pull / commit / push | daemon/sync/plans-git.test.ts › "Commit & Push commits only the task folder; the other machine pulls it" · "refuses push and pull to a remote whose local path is missing (USB not mounted" |
| plans mirrors (`syncPlansMirrors`) | daemon/sync/plans-git.test.ts › "sync now pushes to the mirror and fast-forwards from it" |
| `syncNow` — pull + commit + push in one call | daemon/sync/plans-git.test.ts › "sync now pulls, commits and pushes in one run" |
| code sync (`syncCode`) — base + te/* branches, prune, remotes | daemon/sync/code.test.ts › "work machine pushes open work and accepted merges, prunes finished branches" · "never pushes a remote outside the allow-list (a public upstream stays untouched" · "holds a parent's push while a submodule commit exists only here" |
| code mirrors — bare-mirror receive + fast-forward | daemon/sync/code.test.ts › "a bare mirror receives the base branch and an open te/* branch" · "a mirror that is ahead fast-forwards the local base branch" · "a diverged mirror branch is reported and the local branch does not change" |
| `commitWip` — WIP commit for `sync --leave` | daemon/sync/code.test.ts › "commitWip saves a dirty worktree onto its branch" |
| `handoffStatus` — the --leave report | daemon/sync/handoff.test.ts › "reports a claim pushed from the laptop that the desktop has not pulled" · "offline: last-known state, flagged" |
| `syncStatus` — ahead/behind report | daemon/sync/sync.test.ts › "reports ahead/behind vs upstream" |
| mirror helpers (`repoMirrors`, `localRemotePath`, `mirrorNotMounted`) | daemon/sync/code.test.ts › "a mirror URL that points to a missing path is skipped as not mounted" |

## ops — playbooks, jobs, machines (src/core/ops)

| feature | test |
|---|---|
| playbook parse + validate (step kinds, secret_env, version_from, params) | core/ops/playbook.test.ts › "parses a valid playbook with all four step kinds and defaults" · "reports a gate step with run (agent too" |
| job state machine — cursor, OPS_ORDER, PLAYBOOK_CHANGED, abort/resume | core/ops/job.test.ts › "runs a two-step job to succeeded and records the version_from line" · "refuses a result for a step after the cursor with OPS_ORDER" · "refuses a result while the playbook file changed with OPS_PLAYBOOK_CHANGED" · "a failed job resumes at the same cursor — the failed step retries" |
| step kinds — cmd/check run, agent waits, gate is human-only | core/ops/job.test.ts › "parks the job as waiting while the cursor sits on an agent or gate step" · cli/commands/ops.test.ts › "a gate step makes exec exit 2 and print the instruction" |
| `te ops exec` — bash steps, exit codes, secret masking | cli/commands/ops.test.ts › "a step that exits 1 fails the job and exec exits 1" · "a secret_env value never reaches the posted output_tail" |
| job rollback | cli/commands/ops.test.ts › "rollback runs the passed steps in reverse; steps without rollback show skipped" |
| one live job per target — the target lock | core/ops/lock.test.ts › "a second start on the same target is refused while a job runs" · "a resume from another machine is refused" |
| machine registry — machines/*.yaml, .machine.local, secret rejection | core/ops/machine.test.ts › "loads a machine with apps, rules and edges; the body is free notes" · "a machines/<id>.machine.local override replaces the shared file's paths" · "reports an ssh field that holds a password" |
| envs + reach edges + wifi env pick | core/ops/env.test.ts › "one machine in two envs loads with no findings" · cli/commands/machines.test.ts › "with no manual choice a wifi name picks the env that lists it" |
| probes — version capture, timeout, DNS safety, history + stats | core/ops/probe.test.ts › "a probe over the timeout is killed and marked timeout" · "a host value with shell text cannot create a file — argv, no shell" · "probeStats gives the ok share, the last ok→fail time and the last version change" |
| machine/playbook notes — pending note → apply task | core/ops/notes.test.ts › "a playbook note creates the ops/<name>.notes.md sidecar, and the task scan skips it" · "the machine task touches only the machine file; the playbook task touches the playbook and its sidecar" |
| trans log — machine transaction history | core/ops/trans.test.ts › "a job on a target appends a line to the target machine's trans file" |
| machine rename — file move + reference rewrite | core/ops/rename.test.ts › "moves the file, rewrites every reference and migrates runner state" · "refuses unknown, duplicate and same-id renames" |
| deployed ledger — deployed / drift / unknown per target | core/ops/deployed.test.ts › "deployed: a succeeded job and an agreeing probe" · "drift: the probe version is not the job version" · "env work: a target on a machine with no reach edge from the runner is not_reachable" |
| deploy guard — only the runner named by the deploy edge may start | core/ops/deploy-guard.test.ts › "an edge to cloud/de_web_shadow allows the de_web_shadow target" · cli/commands/ops.test.ts › "deploy guard: a runner named by the deploy edge starts the job; the same guard runs on exec" |
| watch sweep — probe_every targets on a timer | core/ops/watch.test.ts › "posts a result per due probe on every probe_every; targets without it are never probed" · daemon/api/ui.test.ts › "POST /api/ops/probe/:target/result stores a watch result — the daemon runs nothing" |
| runner helpers (hostKey, jobRepoDirs) | core/ops/runner.test.ts › "keeps every label of an IPv4 literal — 203.0.113.10 is not '203'" · core/ops/deploy-guard.test.ts › "jobRepoDirs keeps local git work trees and skips remote server paths" |

## effects — claim work effects (src/daemon/effects)

| feature | test |
|---|---|
| claim → git worktree on `te/<id>-<holder>` | daemon/effects/effects.test.ts › "claim creates a worktree on te/<id>-<holder> and records the path" |
| accept → merge --no-ff, cleanup, delivery record | daemon/effects/effects.test.ts › "agent commits in the worktree; accept merges --no-ff, cleans up, records delivery" · "merge leaves the main checkout on its original branch" |
| merge conflict → bounce back to in_progress | daemon/effects/effects.test.ts › "conflicting merges bounce the item back to in_progress (agent rebases" · "multi-resource merge is all-or-nothing: a conflict anywhere merges nothing" |
| release → worktree removed, branch kept, WIP safety | daemon/effects/effects.test.ts › "release removes the worktree but keeps the branch" · "release preserves the worktree when the WIP safety commit fails" |
| snapshots + rollback over the claimed subtrees | daemon/effects/effects.test.ts › "snapshot and rollback cover only the claimed subtrees" · "single-file targets snapshot and restore the file" · "missing target paths are claimed, recorded, and deleted by rollback" |
| folder/url resources — snapshot locally / clone at claim | daemon/effects/effects.test.ts › "folder resources snapshot locally; url resources clone at claim (RS-0005/7" |
| ssh resources — remote snapshot + rollback over the wire | daemon/effects/ssh.test.ts › "claim snapshots the claimed remote subtree over ssh" · "live-vs-snapshot diff and rollback round-trip over the wire" · daemon/effects/effects.test.ts › "an unreachable ssh host fails the claim — never recorded as 'missing'" |
| notify rules — command/url POSTs on events | daemon/effects/notify.test.ts › "a command rule runs once with the JSON on stdin" · "a url rule gets one POST with the JSON body" · "ask → question; flag_drop → needs_human; review with needs_human → needs_human" |

## GAP summary

| area | gaps |
|---|---|
| cli | 0 |
| agent | 0 |
| api | 0 |
| mcp | 0 |
| web | 0 (14 views keep a MANUAL check — no headless render, see the web section) |
| sync | 0 |
| ops | 0 |
| effects | 0 |
| **total** | **0** |
