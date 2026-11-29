# STORAGE-CONTRACT — how each machine stores and merges plan state (TE-0282 / C3)

**Owner** (decision D-0146, recorded by the human on the TE-0281 spike):
**split** — the kernel owns the mechanics (layout, merge, conflict and
sync rules, all fixed in this document); a pack declares only which
record streams and fields a node carries, never how they merge. Every
rule below is kernel code today; a pack cannot implement one.

Each rule carries an id (`SC-NN`). `test/storage-contract/` holds one
conformance test per id. A rule the store breaks today is an `it.todo`
that names the id and the gap, and the gap list at the end matches those
todos one to one. The same files give the same merged state on every
machine — a rule that depended on read order would not converge.

`at` means the record's own timestamp field: `ts` on an event, a lease or
a job record, `claimed_at` on a claim, `sent_at`/`delivered_at`/
`acked_at`/`flagged_at` on a message line.

## Layout

Synced side — everything under the plans repo (the task folder and its
`.teamengage/`). One git commit per mutation (`store.commitPaths`), the
human's remotes carry it (`te sync`, or pull-before/push-after in
`sync: auto`).

| Record                  | Path                                                           | Writer                                                | Merge rule                                                                                                  | Rule                |
| ----------------------- | -------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------- |
| item record             | `.teamengage/items/<PREFIX>/<ID>.md` (+ its overlay task file) | `PlansStore` — one write queue per machine            | CAS on `meta.version`; merge=union as a safety net; a real conflict is the human's                          | SC-04, SC-05, SC-11 |
| event                   | `.teamengage/events/<machine>/<YYYY-MM>.jsonl`                 | `EventLog.append`, fsync                              | merge=union; merged read sorts by ts, machine, seq                                                          | SC-01, SC-02        |
| message                 | `.teamengage/messages/<machine>.jsonl`                         | `MailStore`, fsync                                    | merge=union; fold by id — further state rank, then newer timestamp                                          | SC-01, SC-03        |
| claim                   | `.teamengage/claims/<ID>.yaml`                                 | transition effects `write_claim`/`delete_claim`       | file-per-key; earlier `claimed_at` wins, loser marked `conflicted`                                          | SC-04, SC-06        |
| decision                | `.teamengage/decisions/<ID>.md`                                | transition effects                                    | file-per-key; remote-aware id allocation                                                                    | SC-04               |
| ops job                 | `.teamengage/ops/jobs/<machine>/<id>.yaml`                     | `JobStore` — `checkOwn` makes a foreign job read-only | per-machine folder, no merge; the job id carries the machine name                                           | SC-01               |
| ops target lock (lease) | `.teamengage/ops/locks/<target>/<job>.yaml`                    | job start; terminal states release                    | file-per-(target, job); a live exclusive lease refuses a second write; fetch-before-lock refuses a synced remote lock; a post-pull double take resolves to the earlier `ts` | SC-01, SC-04, SC-09, SC-10 |
| verify result           | `.teamengage/verify/<ID>.yaml`                                 | `recordVerify`                                        | file-per-key; latest result per `(check, actor)` wins                                                       | SC-04               |
| advice                  | `.teamengage/advice/<machine>/<ID>.json`                       | `advise` agent call (HTTP only)                        | file-per-(machine, item); the fold keeps the newest `at` per item; a status/version change makes a record stale — skipped, never deleted | SC-01, SC-04, SC-08 |
| lesson                  | `.teamengage/lessons/<domain>.md`                              | `lesson` call                                         | appended lines, `lessons_max` cap                                                                           | SC-02               |
| machine ledger          | `machines/<id>.machine.trans.md`                               | `appendTrans`                                         | merge=union                                                                                                 | SC-02               |
| artifact                | `.artifacts/<project>/<id>-<name>`                             | `attach`                                              | file-per-artifact, no merge                                                                                 | SC-04               |
| observed value          | `.teamengage/observed/<name>/<key>.json`; edge fields under `.teamengage/observed/edges/<machine>/<relation>.<field>/<edge>.json` | `ObservedStore` | file-per-key; the synced edge path carries the writer machine — one writer per path; a `history:` declaration keeps the bounded series in the same record | SC-15, SC-16, SC-17 |
| workspace config        | `.teamengage/workspace.yaml`                                   | human + `init`/`import`                               | normal git merge                                                                                            | —                   |
| task file (overlay)     | `<project>/TASK-*.md`                                          | human edits + `propose`                               | plain markdown; a git conflict is the human's                                                               | —                   |

Machine-local side — never in the plans repo, so a pull never carries it:

| Record                          | Path                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------ |
| machine name + run config       | `~/.teamengage/machine.yaml`                                                               |
| workspace registry              | `~/.teamengage/workspaces.yaml`                                                            |
| daemon pid/port/token/log       | `~/.teamengage/daemon.json`, `token`, `daemon.log`                                         |
| sessions                        | daemon memory only (a `Map`)                                                               |
| dispatch state + agent run logs | `~/.teamengage/dispatch/`, `runs/`                                                         |
| full job step logs              | `~/.teamengage/ops-logs/<job>/<step>.log` — the synced job record keeps tail + sha256 only |
| verify full logs                | `~/.teamengage/verify-logs/`                                                               |
| probe results + history         | `~/.teamengage/ops-probes/` — a local observation, never synced                            |
| raw transcripts                 | `~/.teamengage/transcripts/<ws>/<id>.jsonl.gz`                                             |
| observed values marked `local`  | `~/.teamengage/observed/<workspace>/<name>/`, `…/edges/<relation>.<field>/`                |
| worktrees, clones, snapshots    | `.teamengage/worktrees/` (gitignored), `~/.teamengage/clones`, `snapshots`                 |

## The rules

- **SC-01 — one writer per machine path.** Every stream a machine appends
  to lives under a path no other machine writes: `events/<machine>/`,
  `messages/<machine>.jsonl`, `ops/jobs/<machine>/`,
  `ops/locks/<target>/<job>.yaml` — the job id carries the machine name.
  A record file another machine owns is read-only here —
  `JobStore.checkOwn` refuses its mutation. Single-writer paths are why
  the streams below merge cleanly.
- **SC-02 — append-only records merge by `at`.** The merged read of the
  per-machine event streams orders by `ts`, ties by `machine` then `seq`
  — identical on every machine, whatever order the lines were written or
  pulled in. Append-only files carry merge=union so a rebase never
  conflicts on two tails (SC-11).
- **SC-03 — a record updated by appended lines folds by id.** A state
  change is a new line naming the same id (the message stream); the fold
  keeps the further state (`queued` < `delivered` < `acked`), then the
  newer of that state's own timestamp. Line or file order never decides.
- **SC-04 — mutable keyed state is file-per-key.** One file per key —
  `claims/<ID>.yaml`, `decisions/<ID>.md`, `verify/<ID>.yaml`,
  `ops/locks/<target>/<job>.yaml`, one artifact per name — so a git
  merge never merges two records into one file.
- **SC-05 — keyed writes are compare-and-swap.** A write to a versioned
  record names the version it read (`meta.version`); a stale expected
  version is refused, never silently merged. The store's single
  per-machine write queue serializes the check and the write.
- **SC-06 — a claim conflict goes to the earlier claim.** Two claims whose
  targets overlap resolve deterministically: earlier `claimed_at` wins,
  ties by machine id then holder. Post-pull `reconcile()` marks the loser's
  claim file `conflicted: true` — never deletes it; the loser's worktree
  stays. `fetch`/`pull`-before-claim (SC-14) shrinks the window but the
  resolution rule is what makes the race safe.
- **SC-07 — the synced/local split is by path.** Synced records live
  inside the plans dir; machine-local records live under `~/.teamengage`
  or in daemon memory (the layout tables above). A pull can never carry
  sessions, tokens, full logs or probe results into another machine's
  tree.
- **SC-08 — a synced copy is evidence, not authority.** A synced claim or
  lock file on this machine may be stale — the owning machine may already
  have released it. Local code never deletes or rewrites a record another
  machine owns: `reconcile()` marks the loser `conflicted`, and a review
  verdict on a foreign-machine claim leaves the claim untouched
  (TE-0175). Deletion and release happen on the owning machine — or by
  the human.
- **SC-09 — a live exclusive lease refuses a second taker.** A lease is a
  stored record (`{target, job, machine, session?, ts, unsynced?,
  conflicted?}`) at its own path, live while the record exists, the job
  that holds it is in a live status (`running`, `waiting`, `failed`), and
  `conflicted` is not set. A second lease write on a live target is
  refused (`OPS_TARGET_BUSY`-style); a synced earlier lease is
  authoritative through fetch-before-lock (SC-14). Records written in
  the older layouts — `ops/locks/<target>.yaml` and
  `ops/locks/<target>/<machine>.yaml` — still load; a `conflicted`
  record is dead state and a live take never blocks on it.
- **SC-10 — a double lease across a sync gap goes to the earlier `ts`.**
  Two machines that take the same target lock while offline write
  different paths (`ops/locks/<target>/<job>.yaml` — one record per job
  take), so the pull merges clean. `reconcile()` then resolves the pair
  like claims: the earlier `ts` wins, ties break on `machine` then `job`;
  every own-machine loser is marked `conflicted: true` in place — never
  deleted, never a foreign machine's file (SC-08). The loser's job stops
  at a human gate: its next step and its resume are refused while a live
  rival record holds the target. The mark is durable — a later take on
  the losing machine writes its own file and cannot overwrite it — and
  it clears when no live rival remains: the human aborts the loser, or
  releases the winning lock and the loser holds the target again on its
  next step. A terminal transition releases the dead record.
- **SC-11 — synced append-only and store-regenerated files merge by
  union.** The plans repo's `.gitattributes` carries merge=union for
  `.teamengage/**/*.jsonl`, `.teamengage/items/**/*.md` and
  `machines/*.trans.md`. `te init` writes the missing lines at the git
  repo root — existing lines and comments stay, a present line is never
  duplicated — and `te validate` reports one finding per missing line.
- **SC-12 — a pack declares its record streams, never the mechanics.**
  `records:` in `pack.yaml` lists `{id, storage, fields, note}` entries —
  the append-only fact streams a node carries, each with its declared
  storage (`section` under a `## ` heading, or `file` at a templated
  path) and the extras `readRecords` lifts into `record.fields`, plus an
  optional `local` mark (SC-13). Merge rules stay kernel-side (D-0146);
  the declaration answers "what does a node store and where", never
  "how does it merge".
- **SC-13 — a pack may mark a record or field `local`.** `local: true` on
  a `records:` entry declares the stream machine-local — it lives on the
  machine-local side of SC-07 and stays out of the plans repo. The loader
  refuses the mark on a record the kernel stores synced (event, log,
  review, handoff, decision, message, verify — and the ops pack's
  step_output, job_trans, note, all written under the plans dir). A
  field may carry the same mark — **declaration only today:** the store
  does not split field storage on it yet. Observed values carry the
  mark too — SC-15 makes them the first local-storage writers.
- **SC-14 — fetch/pull before a shared-state mutation; `unsynced` marks
  the residue.** A mutation that takes shared state (claim, propose,
  target lock) fetches the plans repo first in `sync: manual`, pulls it
  in `sync: auto`. A reachable remote makes the conflict checks above run
  on fresh data; an unreachable one never blocks the write — the record
  is marked `unsynced` so the human sees what a pull will surface.
- **SC-15 — an observed value carries its time; freshness is derived,
  never stored.** A pack declares each observed value under `observed:`
  with a `max_age`. The record holds `{value, observed_at, source}` and
  nothing more — no `fresh` flag, no `expires_at`. Freshness is computed
  from the Clock at read time: `fresh` while `now − observed_at ≤
  max_age`, `stale` past it, `unknown` when there is no observation or
  its timestamp does not parse. A stored timestamp is never rewritten to
  keep a value looking fresh. An entry marked `local` (holder liveness)
  persists under `~/.teamengage/observed/<workspace>/<name>/` — the
  machine-local side of SC-07 — and never enters the plans repo; an
  unmarked entry persists under `<plans>/.teamengage/observed/<name>/`.
  The submit gate refuses a check result older than its declared
  `verify` max_age, and a holder counts as away when its liveness
  observation reports not-live or has itself gone stale.
- **SC-16 — an observation on an edge is file-per-(machine, edge).** An
  instance field may declare `observed: {max_age, local?}` (K-a): the
  value is not stored on the node — a write lands in the observed store
  and needs no edit to the node file. A synced entry persists under
  `observed/edges/<machine>/<relation>.<field>/<edge>.json` — the writer
  machine sits in the path, so two machines' observations on their own
  edges merge file-by-file (SC-01). A `local` entry stays under
  `~/.teamengage/observed/<workspace>/edges/<relation>.<field>/`
  (SC-07). The record and its freshness follow SC-15; `pin` and
  `observed` never combine on one field — a pin is fixed at edge write,
  an observation is rewritten by sightings.
- **SC-17 — an observed value may keep a bounded series.** `history:
  {keep: N}` or `history: {keep_for: <duration>}` on an observed
  declaration — a pack `observed:` entry or an edge instance field —
  keeps the earlier sightings inside the same record file: the top
  level stays the latest `{value, observed_at, source}`, `history`
  lists the earlier entries newest-first, bounded by count (`keep` —
  the N latest sightings, the current one included) or by window
  (`keep_for` — the sightings inside the duration back from the latest
  sighting's own time). A sighting of an unchanged value refreshes the
  latest entry's `observed_at` and adds no entry. A declaration with no
  `history` block stores the SC-15 record exactly as before — nothing
  already on disk changes. The series lives inside the same
  file-per-key record, so the single-writer paths of SC-15 and SC-16
  are unchanged and a merge still never meets two writers on one file.
- **SC-18 — a record loads without provenance, never a refusal.** A
  record written before the contract carries no provenance mark. The
  read path parses what the stored text still shows — the `- <at>
  <actor>` prefix on a log or review line, a lesson's `- <date>
  <session>` — and answers `unknown` for the fields the text does not
  carry (basis, machine when the session id does not embed one). A
  bare line with no readable prefix loads fully `unknown`. Old data
  needs no migration.
- **SC-19 — one append path per stream kind.** A record lands in its
  declared storage only through the kernel append — `appendRecord` for
  a section stream (log, review, evidence, handoff), `appendRecordFile`
  for a line-file stream (lesson), the record's frontmatter keys via
  `provenanceFields` for a file-per-key record (decision). The stored
  text keeps the stream's layout; provenance rides a `<!-- te:rec <at>
  <session> <machine> <kind>:<ref> -->` trailer on the record's first
  line — every `^- ` parser keeps working. No second writer may put a
  line in a declared stream without the mark.
- **SC-20 — one typed read path.** `readRecords` (one stream),
  `sectionRecords` (a node's sections), `recordOfDecision` (a file
  record) and `recordView` (the readable form) decode stored text into
  the kernel `Record` — `{id, stream, node, at, actor{session,
  machine}, basis{kind, ref}, body, fields}`. Brief, search and
  history read through it: the trailer never reaches a row or a
  snippet, and provenance the line does not already show renders as
  ` (by <session>@<machine>, of <ref>)`. One record per top-level
  `- ` or `### ` line; indented continuations belong to the record
  above.
- **SC-21 — a record carries its provenance.** Every new record stores
  `at`, `actor{session, machine}` and `basis{kind, ref}` — a line
  record on its trailer, a file record on its frontmatter keys
  (`created`, `decided_by`, `machine`, `item`). A section-stream
  record's basis defaults to its node; a write may name a narrower one
  (`record:verify:<ID>`). `unknown` is the stored value of last
  resort, never an omitted field.
- **SC-22 — a record is corrected by appending a `supersedes` record,
  never by rewriting.** `supersede` on any stream the pack does not
  mark `correctable: false` stores one correction record —
  `supersedes "<old>" → <correct> — <reason> (<who>, <when>)` — in the
  stream's own storage: a `- ` line in the section, a `- <date>
  <session> — ` lesson line, a `- ` line under a `## Corrections`
  section appended at the end of a file-per-key record (a decision).
  The named record stays stored; the read path marks it
  `fields.superseded` with `fields.live` (the corrected value after
  the whole chain) and `fields.corrections` (the chain length), and
  the live view shows the corrected value with a ` (N corrections)`
  mark while a matched correction record folds into its target. A
  correction that names no stored record stays visible on its own —
  the quote never has to hit. (TE-0388 / K4)

## Compatibility with the current `.teamengage` layout

The layout tables are the contract: the paths above are the ones the code
writes today (C2's stored-things inventory, re-verified against the
sources on 2026-11-28). A conformant store keeps these paths or versions
the layout — a reader on any machine resolves the same record at the same
path. Overlay workspaces keep task files beside `.teamengage/` at the
repo root; the standard layout keeps plans-only content under
`.teamengage/`.

## Gap list

One row per `it.todo` in `test/storage-contract/` — the rule the store
breaks today, and why. None today.
