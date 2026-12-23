# Federated Apps — identity, ownership and access (TE-0858 / E6-01)

This is the E6-01 design contract. It defines which project owns each
fact about an App, which facts another workspace may read, and how a
qualified reference resolves. It changes no runtime path: the directory,
the link declaration, the read policy and the qualified read tools land
in E6-02 through E6-12. Where this document and the code disagree, the
code is what runs today and this document is the proposal.

## 1. What exists today

Four mechanisms already cross a workspace boundary. E6 reuses them and
does not duplicate them.

- **Linked workspaces** (`links:` in workspace.yaml,
  `src/daemon/links/links.ts`) load each named root read-only at boot so
  `ws:ID` item references resolve in the index, brief, graph and
  validator. A missing link is a finding, not a crash. Link indexes are
  loaded once; they are not a live directory.
- **Linked memory** (`memory_from:`, TE-0586) delivers the approved
  memories of a named link in the `memory:` block, marked with the
  source workspace. Local text wins on a duplicate. Writes back are not
  possible. This is the one existing cross-workspace *content* read, and
  it is deliberately narrow: approved memories only.
- **Machine overlay** (`machine_merge: true` + the registered
  superglobal workspace, TE-0670) merges `machines/<id>.machine.md`
  across two sides. The superglobal side owns host, ssh, listeners,
  hardware; the project overlay owns apps, folders, databases, rules,
  tier and deploy edges. Overlay-only fields drop with a finding. This
  is a two-party, field-whitelisted merge for one document type — not a
  general federation mechanism, and E6 must not reuse it as an
  unrestricted field merge (E6-04 says the same).
- **routeChat** (`src/core/route/route.ts`, TE-0791) scores every
  registered workspace on a chat text or cwd: folder, item id, App
  name/alias/repo, domain keywords. It picks one workspace and ranked
  Apps. It is a routing hint for a new chat; it grants nothing and it
  binds nothing.

The **MCP workspace binding** is the third boundary: one MCP connection
binds to one workspace at `hello`, and the bound workspace decides
which pack skills, workspace skills, Apps and item space the session
sees. `focus` (TE-0793) then pins workspace + Apps for search, query
and claim; `locked` refuses later agent changes. Today a session cannot
see another workspace's Apps at all — the bound index is the whole
world.

## 2. The App reference

An App needs a name that is not a task id and not a Touches path.

- **Qualified identity:** `<workspace>:<app>` — the workspace's
  registry name, a colon, and the App's canonical id. Examples:
  `betaflight:be-sitl`, `de_tasks:database`. This is a *reference*, not
  a stored field everywhere: a consumer stores it only where a decision
  or a pin needs it (a link declaration, a pinned revision, a claim
  record).
- **Canonical id:** the App node's `id` after the pack's `id_case`
  rule, compared case-insensitively (`sameApp` precedent). Workspace
  names compare case-insensitively for resolution and keep their stored
  spelling in output.
- **Not a task id:** item ids resolve through `parseItemRef` and the
  prefix registry (`TE-…`, `BE-…`); an App reference resolves through
  the App directory. The two namespaces never merge, and the id shapes
  differ: an item id is `PREFIX-NNNN` (`BE-0002`, `TE-0858`), an App id
  is the pack's kebab id (`be-sitl`). So `betaflight:be-sitl` can only
  be an App reference and `betaflight:BE-0002` can only be an item
  reference — the parser picks the namespace from the id shape, not
  from context. E6-03 parses the two parts separately on purpose.
- **Not a path:** `repo` and `cwd` stay producer-owned facts that help
  routing and validation; they never name the App across workspaces.
  A path is local to the machine that owns the checkout.

### Resolution order

A bare App name resolves in this order; the first match wins.

1. **Explicit qualified reference** — `ws:app` already names owner and
   id; it skips discovery.
2. **Local App** — the bound workspace's own `apps/*.app.md` keys
   (`id`, `repo`, `aliases`, the K-b `keys:` set). A local match always
   beats a foreign one: the active workspace stays authoritative.
3. **Declared link** — the consumer's own link records (E6-03) name a
   foreign App the workspace chose to depend on.
4. **Unique visible global match** — exactly one App in the visible
   directory answers the name. Zero or several go to step 5.
5. **Ambiguity** — several owners match: the resolver returns the
   candidates qualified and asks. It never picks one by score alone
   when owners differ. (routeChat may order the candidates as a hint;
   the human or the agent chooses.)

**Alias priority inside one App:** exact `id` match, then `repo`, then
`aliases` in declared order. `route.ts` `appNameMatchers` is only a
routing hint — it collects alias, id and repo patterns to score chat
text and defines no precedence; the resolver keeps the order above.
Aliases never create identity; they only resolve to it.

## 3. Ownership table

Every fact has exactly one owner. Other workspaces see a *projection*
or a *derived* value, never the stored record.

| Fact | Owner | Kind | Who else sees it |
|---|---|---|---|
| App document bytes, frontmatter, sections | the producer workspace's `apps/<id>.app.md` | producer record | consumers read them in an open workspace; in a private one they see the granted projection only |
| `id`, `title`, `kind`, `aliases`, `domains`, `design_profiles` | producer | producer record | discovery set (names) + foreign read (values) |
| `repo`, `build`, `run`, `cwd`, `args`, `skill`, installed_on state | producer | producer record | foreign read in an open workspace; grant-gated in a private one; never writable by a consumer |
| `uses` edges to local Apps | producer | producer record | derived consumer view (E6-09) |
| contract / design file content (`design_files` locators) | producer repo checkout | producer record | foreign read as locator + content in an open workspace, grant-gated in a private one; a locator is not a copy |
| releases, contract revisions | producer | producer record | published revision list; a pin stores the selected revision |
| verify results, App result records, evidence | producer record streams | producer record | foreign read in an open workspace, grant-gated in a private one; evidence stays bound to its revision |
| consumer link declaration (`ws:app` + purpose + selected revision mode) | consumer workspace | consumer overlay | the producer may see "consumed by" as a derived fact (E6-09), never the overlay's private notes |
| consumer aliases, integration notes, tests, deployment choices, compatibility notes | consumer | consumer overlay | stays local; never published back |
| "which Apps consume this App", "is this link broken", freshness of a foreign read | — | derived fact | kernel computes at read time from links + directory + indexes |
| directory of visible Apps | — | derived fact | kernel/daemon aggregate, rebuilt on index change; never stored |

**Examples.**

- *Local App:* `de_tasks` owns `database`. Its document, sections and
  record streams are producer records. Other workspaces read them
  unless `de_tasks` marks itself private.
- *Linked App:* `teamengage` declares `uses: [betaflight:be-sitl]`. The
  link record is teamengage's overlay; the SITL App's contract,
  revision and evidence are betaflight's producer records, readable in
  an open betaflight workspace and grant-gated in a private one.
- *Duplicate names:* `betaflight` and `droneengage` both own an App
  named `sim`. Both are legitimate producer records. `sim` alone is
  ambiguous; `betaflight:sim` and `droneengage:sim` each resolve one
  owner. Records never merge because names or repos match.

### 3.1 The `owner` line and the Touches rule (TE-0888)

A copy of an App document in a workspace that does not own the App
declares `owner: <workspace>`. No owner line, or an owner equal to the
reading workspace in any letter case, means the workspace owns the App.
The line is how two workspaces can hold the same App id — the
integration copies — without losing which one the App belongs to.

The write rule the line feeds: a task that touches an App of another
workspace must also touch an App its own workspace owns. Propose, edit
and rescope refuse a Touches set that resolves only to foreign Apps,
and approval refuses it too — the message names the App and the owner
workspace and the two correct actions: create the task in the owner
workspace, or add the own App that the integration changes. The human's
cross-cutting mark keeps its effect. Mentions stay free: `relates`,
`found_by`, the summary and the `apps` field of ideas and discussions
may name a foreign App. `te validate` reports an App id active in two
registered workspaces with no owner on any copy, an owner that is not a
registered workspace, and an open item that breaks the rule.

## 4. Publication and access

### 4.1 The three rights

Access is three separate rights, checked separately. Holding one never
implies another.

- **Discovery** — the App's qualified name, local id, aliases, `kind`
  and workspace appear in the visible directory so a consumer can
  resolve it. Discovery reveals existence and names only. It is not a
  per-App grant: every App registered in a workspace the consumer can
  see is listed by name, with no per-App opt-out or revocation short of
  removing the App or the link (decision 5).
- **Foreign read** — the consumer reads the producer's document
  projection. In an open workspace (the default) the projection holds
  every stored field and section except `links` and `publishes`. In a
  private workspace it holds only the parts a publication grant names
  for the consumer. The projection is composed at read time; it is
  never a copied file in the consumer's tree, and it never carries
  write authority.
- **Write** — always local. A foreign App is never writable through a
  link: no file edit, no section write, no record append, no task
  dependency, no Touches grant, no hook. The active write context —
  `pickWorkspace`, the bound MCP connection, `applySessionFocus` — is
  unchanged and authoritative for every existing operation.

### 4.2 Publication and privacy

Foreign reads are **open by default** (TE-0875). A workspace that
declares nothing exposes its Apps' stored fields and sections to every
consumer — only `links` (the producer's own consumer notes) and
`publishes` (the policy itself) stay out of the projection. This is
not a security boundary: an agent can always start a session in the
producer workspace or open the file on disk. It is the convenient
default for trusted fleets.

A producer publishes by declaring it on the App document (a pack field,
E6-03 territory): which sections/fields form the stable surface and to
whom. In an open workspace the grant does not narrow the read — it
*marks* the parts the owner calls stable for that consumer, and a
foreign brief shows those parts with a `(published)` mark.

A workspace closes its Apps to foreign reads with `private: true` in
its workspace.yaml. In a private workspace the TE-0862 rule holds
without change: the grants are the gate, a consumer with no grant reads
nothing beyond the directory entry, a malformed grant fails closed, and
absence of a policy is deny, not allow. A `private` value that is not
a boolean fails closed as well, and `te validate` reports it. The limit
of `private: true`, stated plainly: it stops foreign App reads only —
not sessions in that workspace, not disk access.

### 4.3 Edge cases

- **Revocation:** the producer removes or narrows the grant, or marks
  the workspace private. The next read re-checks policy; cached
  projections of that App are dropped. Already-delivered text cannot be
  recalled — the same limit `memory_from` has today, stated plainly.
- **Partial access:** in a private workspace the grant names a
  section/field subset. The projection contains only granted parts; a
  denied section is absent, not redacted-in-place. In an open workspace
  every part is present and the grant only marks the stable subset.
- **Absent policy:** no `publishes` declaration → in an open workspace
  the App is fully readable; in a private one nothing beyond the
  directory entry is readable.
- **Locked focus:** `focus locked` pins the session's workspace and
  Apps against agent changes. It does not block qualified reads — a
  read never moves focus. It does not grant anything either: the read
  resolver checks rights independently of focus.
- **Workspace without the Apps pack:** it contributes no App nodes. A
  link or `ws:app` reference to it resolves to "no Apps pack" — a state
  the directory reports, not an error.
- **Workspace rename:** the registry name is part of the qualified id.
  A rename breaks stored `ws:` references; E6-11 reports them as broken
  links with the old name, and re-resolution never guesses a new owner
  from a same-name App.
- **Unavailable source:** the link's root is missing or unreadable.
  Same rule as `LinkedWorkspaces.missing`: one finding, reads answer
  "unavailable", nothing crashes.
- **Cycles:** consumer A links producer B, and B links A. The directory
  walk is bounded and records visited workspaces; a foreign projection
  never expands the target's own links — federation is one hop. A
  consumer sees the producer's own facts, not the producer's
  view of the consumer.

## 5. Live and pinned reads

Two read modes, per link or per reference:

- **Live** — each read resolves the producer's current published
  revision. Use when the consumer tracks the producer.
- **Pinned** — the consumer records `(workspace, app, revision)` at
  declaration or claim time. The pin stores the producer's revision
  identity: `(workspace, app, version, sha256)` — the App document's
  declared `version` plus the content `sha256` the document contract
  derives for `apps/<id>.app.md` (TE-0840). One contract revision means
  one revision of that file's published projection, and the file itself
  is the authoritative source. A pin is a deliberate pointer, not a
  copy of content.

**Revision provenance.** Every published fact names its revision. A
contract revision is one entry in the producer's published revision
list for `apps/<id>.app.md`: the declared `version`, the content
`sha256`, and — when the file is git-tracked — the commit sha of that
file. This follows the E2 study (TE-0854, docs/MULTI-PACK.md): proof
binds `version` and commit sha, and a branch name alone is never
immutable proof. The pin stores `version` + `sha256` — the two values
that name the revision's content exactly, and that resolve without
git. The commit sha stays producer-side provenance: the revision list
keeps it so the producer can fetch the old bytes and so proof binds,
but a consumer pin does not need it.

**Where a pinned read gets old content.** A pin is not a copy, so the
old bytes come from the producer, never from the consumer's tree. The
producer's revision list maps each `(version, sha256)` to the commit
that holds it; a pinned read resolves `apps/<id>.app.md` at that
commit — a git object read on the producer side — and composes the
projection from that revision's bytes. The pinned read follows the
same open/private rule as the live read: an open producer workspace
exposes every stored part of the pinned bytes except `links` and
`publishes`; a private workspace filters them through the producer's
CURRENT publication grant, so a narrowed or revoked grant applies to
old revisions too, and the revision version number crosses only where
the same rule publishes it. If the producer can no longer produce
that revision — the file was rewritten outside the recorded commits,
history was rewritten, or the publication dropped the revision — the
read returns an explicit "pinned revision unavailable" gap naming the
pin. It never silently substitutes the
latest revision, and the gap does not block reads of the App's other
facts; E6-10 counts it in the impact report.

**Evidence validity.** Verify results, App result records and evidence
lines are append-only and stay bound to the revision and build they
tested — the E2 rule "prior proof is never rewritten". "Does current
proof cover the current revision" is derived at read time, never
stored. A pinned consumer keeps seeing the evidence of its pinned
revision even after the producer publishes a newer one; the gap is
reported, not silently filled.

**Consumer impact.** When the producer publishes a new revision, a
live consumer sees it on next read; a pinned consumer sees "a newer
revision exists" plus which of its own evidence no longer covers the
latest. E6-10 turns that into the impact report. This needs **no
release service**: a revision is whatever the producer's publication
lists — for the E4 world (TE-0856, docs/APP-PACK-FIT.md) that may be a
generation/release record the producer already owns. TeamEngage stores
the pin and the read; it does not run releases.

## 6. E6 deliverables → layers

| Task | Deliverable | Layer |
|---|---|---|
| E6-02 | derived directory of visible Apps | kernel index + daemon `links` — read-only aggregate of registered workspace indexes, reusing the `LinkedWorkspaces.load` live-index reuse; internal until E6-06 gates it |
| E6-03 | logical App link declaration in the consumer | apps pack (`pack.yaml` field on `app`) + kernel ref parsing — owner workspace and App id parsed separately from `parseItemRef`; canonical id after case conversion |
| E6-04 | local integration notes separate from producer projection | kernel read composition — local overlay (purpose, aliases, domains, tests, deployment, compatibility notes) + authorized producer projection at read time; not the machine merge |
| E6-05 | qualified App briefs and scoped search | MCP read surface (`src/mcp/tools/read.ts`) — new read tools behind E6-06; bounded sections reuse the document read contract |
| E6-06 | read access separate from write context | kernel policy + daemon enforcement — the read resolver sits beside `pickWorkspace`/binding/`applySessionFocus`, which stay authoritative for writes |
| E6-07 | App name/alias resolver | MCP read tool — reuses `routeChat` name matching as a hint; returns a qualified reference for E6-05; never switches focus |
| E6-08 | live and pinned contract revisions | pack fields + kernel pin record — `(workspace, app, version, sha256)` of the App document revision; pin written by declaration/claim, never by the agent mid-read |
| E6-09 | derived direct consumers | kernel reverse facets — join the `uses` reverse across qualified links; visibility applied both directions; nothing persisted |
| E6-10 | impact report of a published contract | daemon/MCP read — compares two accessible revisions, joins consumers, pins and E3 evidence categories; deployments counted only from authorized records |
| E6-11 | broken-link report and recovery | `te validate` + the `LinkedWorkspaces.missing` pattern — permission filtering separate from availability; revalidate on source change |
| E6-12 | Betaflight SITL demonstration | test fixtures + the real MCP read surface — two synthetic workspaces; no live repos, hardware or network |

## 7. Test matrix

| Area | Cases |
|---|---|
| Identity | qualified ref round-trip; case variants resolve to one owner; bare name → local wins over foreign; duplicate names → ambiguity returns candidates; `ws:` item ref vs App ref never collide |
| Directory | two workspaces, same App name; workspace without Apps pack; missing link root; workspace rename leaves a broken-link finding |
| Policy | open workspace reads every stored part except links and publishes; grant marks stable parts in an open brief; private workspace: discovery without read grant, read grant exposes only granted sections, absent policy denies; non-boolean private fails closed and validates; revocation drops cached projection; locked focus does not block or grant reads; write attempt through a link refused |
| Cycles | A↔B links terminate; one-hop rule — B's view of A never reaches the reader |
| Revisions | live read follows new publication; pin keeps old revision and reports the gap; evidence stays bound to tested revision; branch name alone insufficient |
| Consumers | reverse `uses` across a link names the consumer; a link holder that does not `use` the App is not a consumer; denied direction hides the edge |
| Surface | MCP qualified brief returns published sections only; search scopes to visible Apps; resolver returns qualified ref; local workflow unchanged with zero links configured |

## 8. What does not change

- A workspace with no `links:`/`publishes:` declarations keeps its
  local behavior: local Apps, local `ws:ID` refs, `memory_from`,
  routeChat scoring and the bound-session write context are untouched.
  Its foreign-read surface is the TE-0875 open default above.
- `parseItemRef`, prefixes, Touches resolution and task dependencies
  keep their local meaning. A link never grants source-repo access.
- The machine overlay stays what it is — a two-party merge for machine
  documents — and is not generalized into the App federation path.

## 9. E6-12 pilot walkthrough

`test/federated-app-pilot.test.ts` is the repeatable E6-12 walkthrough.
Its input lives in `test/fixtures/federated-apps/`. The fixture models
`betaflight:BE-0002` and `betaflight:BE-0013`, but it is synthetic. It
uses no live Betaflight or DroneEngage checkout, no aircraft hardware,
no paid agent and no network service.

The test copies the fixture into a temporary home. It moves each
fixture `workspace.yaml` into `.teamengage/workspace.yaml`, writes the
pin hash into the consumer App, and registers four workspaces in one
real daemon:

- `betaflight` — the open producer. It owns `be-sitl`, the standalone
  SITL App. The test creates two git revisions of `apps/be-sitl.app.md`.
- `droneengage` — the consumer. It owns `studio` and
  `betaflight-adapter`. The adapter declares `uses: [sitl]`, and its
  `sitl` link points at `betaflight:be-sitl` with a pin on revision 1.
- `other` — a second open workspace with another `flight sim` alias.
- `closed` — a private workspace with no grant to the consumer.

The MCP session then runs the walkthrough through the real read tools:

1. `hello` binds the session to `droneengage`. `focus` locks the local
   `betaflight-adapter` and `studio` Apps.
2. `route {app:"sitl"}` resolves the consumer's declared link. The JSON
   answer is `status: resolved`, `ref: betaflight:be-sitl`,
   `via: link`. No manual workspace switch occurs.
3. `brief droneengage:betaflight-adapter` and `brief droneengage:studio`
   read the two local specifications. The adapter brief prints
   `link sitl → betaflight:be-sitl — pinned to revision 1`, the pinned
   producer selection, and `latest visible revision 2 — newer than the
   pinned revision`. The same line says that the pin, the local
   selection and every deployment are unchanged.
4. `brief betaflight:be-sitl` reads the foreign live revision. The head
   names `source workspace betaflight, revision 2` and
   `foreign App: open read, information only`. The stable parts print
   as `## Contract [betaflight:be-sitl] (published)` and
   `## Simulation diagnostics [betaflight:be-sitl] (published)`.
5. The test compares the two sides by content. `MSP_SET_RAW_RC`,
   `GLOBAL_POSITION_INT` and `ATTITUDE` appear in the adapter contract
   and in the published owner contract. Both sides state that one stock
   message contract applies to stock hardware and SITL.
6. The diagnostic boundary is explicit. The owner says that
   `MSP2_POSITION_ESTIMATE (0x3013)` is a private diagnostic command,
   not a stock firmware capability and not ground truth. The consumer
   says that truth pose, fault controls and 0x3013 are diagnostics only.
   The production adapter must not consume them as feedback.
7. `search {text:"MSP_SET_RAW_RC", workspaces:["betaflight","droneengage"]}`
   returns source-qualified rows for `betaflight:be-sitl` and
   `droneengage:betaflight-adapter`.
8. `brief betaflight:be-sitl more=impact` compares revision 1 with
   revision 2. The report names the changed `run` field and the changed
   `Contract` section. It names `droneengage:betaflight-adapter` as a
   pinned consumer, reads the exact pinned bytes, and joins the link
   assumptions, tests, integration result proof and counted deployment.
   In the fixture the proof covers both changed surfaces at revision 2,
   so the upgrade impact is ruled out. The read moves no pin, file,
   dependency or deployment.
9. `route {app:"flight sim"}` returns `status: ambiguous` with the
   qualified choices `betaflight:be-sitl` and `other:flight-sim`.
10. `brief closed:firmware-internals` fails with `FORBIDDEN` and prints
    none of the closed document.
11. The test renames the `betaflight` root away. The next qualified
    brief fails with `UNAVAILABLE` and prints none of the producer
    contract. The test then restores the root.
12. A `note` write to `BE-0002` from the consumer session fails with
    `CONFLICT`: the item routes to `betaflight`, while the session is
    bound to `droneengage`. After every read and the failed write, the
    producer file, the consumer file, the local `DE-0001`/`DE-0002`
    dependency snapshot, the session workspace and the locked local
    focus are unchanged.

Run the walkthrough and the gate:

```bash
npx vitest run test/federated-app-pilot.test.ts
npm run parity:fast
```

Expected source-qualified output rules:

- Local consumer text belongs to `[droneengage:<app>]` and is not
  quoted.
- Foreign producer body lines start with `> `. Section headings carry
  `[betaflight:be-sitl]`; stable published parts carry `(published)`.
- Consumer-side evidence locates `apps/betaflight-adapter.app.md` and
  `machines/testbench.machine.md` in `droneengage`.
- Producer-side revision evidence locates `apps/be-sitl.app.md` in
  `betaflight`.
- An ambiguity names qualified choices. A denial is `FORBIDDEN`. A
  missing source is `UNAVAILABLE`. None of them prints hidden content.

## 10. Decisions for the human

1. **Publication granularity** — per-section grants vs per-field grants
   vs whole-document publish. This document assumes per-section as the
   default unit; confirm before E6-03 fixes the pack field.
2. **Who may publish cross-workspace** — any workspace that declares a
   grant, or only workspaces the human marks trusted. Default proposed:
   any workspace may publish; consumers still need their own link.
3. **Pin write authority** — pin at link declaration only, or also at
   task claim (the E2 `writes:` precedent). Proposed: both, kernel-
   written at claim entry, never agent-chosen mid-read.
4. **Registry-name stability** — whether a workspace rename should
   carry an alias so stored `ws:` refs survive. Proposed: no silent
   alias; E6-11 reports the break and the human re-points the link.
5. **Discovery opt-out** — the directory lists every App of every
   visible workspace by name; there is no per-App hide today. If a
   producer must be able to publish nothing at all — no name, no
   aliases — that is a new pack field and a policy decision. Confirm
   whether E6 needs it before E6-02 fixes the directory shape.
