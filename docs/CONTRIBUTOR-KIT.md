# Contributor Kit

This document is the design contract for the Contributor Kit. It starts with
the export format from TEO-0030. The import format from TEO-0031 and the
upstream flow study from TEO-0033 follow. Later Contributor Kit tasks extend
this document with the update format. This document changes no runtime path.

## Export

`te kit export --ws <workspace> --out <dir>` writes the public copy of a
registered workspace. The command is local. It does not start the daemon, call
the network, run git or change the source workspace. The output path must not
exist, or it must be an empty folder. The command writes only inside that
folder.

The output is an allowlist. Everything not named here stays out.

| Output path | Content |
|---|---|
| `README.md` | The kit title, the author line, the license line when set, the import command and the badge when `badge` is true. |
| `kit.json` | The machine-readable manifest. See the field table below. |
| `AGENTS.md` | The generated TeamEngage agent protocol. |
| `domains.yaml` | A YAML mapping with one top-level `domains:` key. Its value is the workspace domain vocabulary. |
| `apps/<id>.app.md` | One card for each App with `public: true`. |
| `skills/<name>/` | One folder for each workspace skill with `public: true` in `SKILL.md` frontmatter. |
| `seeds/<title-slug>.md` | One seed item for each item with the `good-first` domain. |
| `lessons/<domain>.md` | Live lessons, only when `include_lessons` is true. |
| `INCOMPLETE` | A marker written only when the export stops before a clean leak-gate result. |

### App cards in the export

An exported App card keeps only these frontmatter fields: `id`, `title`,
`kind`, `status`, `domains`, `build`, `run`, `aliases`, `skill` and `repo`.
The `repo` value is `public_repo` when present, otherwise `repo`. The export
does not copy `public`, `public_repo`, `owner`, `cwd`, `links`, `uses`,
`machines`, deploy-target fields or other private fields. It also removes the
managed `<!-- apps-from-repos:begin -->` to `<!-- apps-from-repos:end -->`
block and the `<!-- apps-from-repos-state: ... -->` line. Other markdown
sections stay.

### Skills in the export

The export copies the public skill folder. When `SKILL.public.md` exists, its
text becomes the exported `SKILL.md`. The private `SKILL.md` and the
`SKILL.public.md` name do not appear in the output. Other files in the skill
folder are copied. Text files pass through the URL map. Binary files are
copied as bytes.

### Seed items in the export

An item with the `good-first` domain becomes one markdown file under `seeds/`,
unless the item sits on a status its pack marks terminal — finished work is
never a seed, because a contributor cannot pick it up. The file has this
shape:

```markdown
# <title>

**Touches:** <touches>

## Summary
<summary>

## Acceptance
<acceptance>
```

The export copies no `te:` line, item id, status, dependency, claim, event,
log, note, thought, artifact, check or review field. When a part is absent in
the source item, its exported section is empty. The export does not invent a
replacement.

### Lessons in the export

`include_lessons: true` copies live lesson text only. A correction is folded
into its target. A retired lesson stays out. The export removes the date,
session, machine, item reference, record trailer and memory selector. The
lesson text stays as one bullet per lesson. `include_lessons: false` writes no
`lessons/` folder.

### URL mapping

Every exported text passes through `url_map`. Each entry replaces the
`private` prefix with the `public` prefix. Longer private prefixes apply first.
This rule covers repo URLs and every other text occurrence, including App
bodies, skill files, seed items, domains, lessons and the `kit.json` manifest
strings.

### Leak gate result

After the export writes the folder, it scans the folder with the same leak
gate as `te kit check`. The source workspace supplies `private_markers` and
the machine names. The scan treats a copied `kit.yaml` or `machines/` file as
content, not as a reference input.

A hit changes nothing in the source workspace. The command prints each hit as
`<file>:<line>:<rule>`, writes `INCOMPLETE`, writes `"complete": false` in
`kit.json` and exits 1. The output stays on disk for inspection. A clean scan
writes no `INCOMPLETE` file, keeps `"complete": true` and exits 0. A usage or
export error exits 2.

### `kit.yaml` fields

`kit.yaml` stays in the private workspace. It is not copied into the export.

| Field | Type | Default | Use |
|---|---|---|---|
| `title` | string | workspace name | Public kit title in `README.md` and `kit.json`. |
| `author` | string | none | Author name in `README.md` and `kit.json`. |
| `author_url` | string | none | Link target for the author line; copied to `kit.json`. |
| `license` | string | none | License line in `README.md`; copied to `kit.json`. |
| `badge` | boolean | `false` | When true, `README.md` carries the `Built with TeamEngage` badge. |
| `kit_version` | positive integer | `1` | Owner-controlled kit revision. Increase it when the public kit changes. |
| `url_map` | list of mappings | `[]` | Private URL prefix to public URL prefix replacements. Each entry has `private` and `public` strings. |
| `include_lessons` | boolean | `false` | When true, live lesson text is exported. |
| `private_markers` | list of strings | `[]` | Private-name prefixes the leak gate must find. |

Unknown keys pass through the workspace validator, but the export uses only
the fields in this table.

### `kit.json` fields

| Field | Type | Use |
|---|---|---|
| `format_version` | integer | The export format version. The current value is `1`. |
| `kit_version` | positive integer | The owner-controlled kit revision from `kit.yaml`, or `1`. |
| `title` | string | The public kit title. |
| `author` | string, optional | The author name. Absent when `kit.yaml` does not set it. |
| `author_url` | string, optional | The author link. Absent when `kit.yaml` does not set it. |
| `license` | string, optional | The license name. Absent when `kit.yaml` does not set it. |
| `complete` | boolean | `false` when the leak gate reported hits or no clean scan completed. |
| `apps` | list of strings | Exported App card paths. |
| `skills` | list of strings | Exported skill folder paths. |
| `seed_items` | list of strings | Exported seed item paths. |
| `domains` | string | The domain vocabulary file path. The current value is `domains.yaml`. |
| `lessons` | list of strings | Exported lesson file paths. Empty when lessons are off or absent. |

## Import

`te init --from <git-url|dir> [--name <workspace>] [--root <dir>] [--prefix <P>] [--repos <globs>]`
materializes a Contributor Kit as a new local workspace. A plain folder is
copied. A folder with git metadata is cloned instead, so untracked private
files never cross into the import. Every other source is passed to
`git clone` as a URL. The command validates `kit.json` and every file the
manifest names before it writes the target folder.

The supported `format_version` is `1`. Any other version is refused with a
message that names the supported version. A kit whose `complete` field is
false, or one that still carries the `INCOMPLETE` marker, is refused because
its leak gate did not pass.

The target folder must be absent or empty. The workspace name comes from
`--name`, or from the kit title when `--name` is absent. Case converts to
lowercase. Whitespace and punctuation collapse to underscores so the result
is a valid workspace name. A second import with the same name, in any case,
is refused before it writes anything.

The import creates an overlay workspace over the copied kit. Its
`workspace.yaml` loads the `teamengage` and `apps` packs, carries the kit
domain vocabulary, ignores the kit documents that are not tasks, and records
the kit source, title, `kit_version` and `format_version` under `kit:`.
Exported lesson files are copied into `.teamengage/lessons/` as the live
domain lessons.

Each seed item becomes one ordinary overlay task file and one draft item.
The contributor approves the draft through the normal TeamEngage flow. The
seed files themselves stay unchanged under `seeds/` as the public source
copies. The kit skills are linked with the same workspace skill installer
that `te skills --install --ws <workspace>` uses. A bare `te skills` report
lists them. The import activates each kit skill: it writes `status: done`
into the skill frontmatter and no other byte, because the workspace skill
lifecycle links only active skills and an imported status line reads as the
type's initial draft. The import is the owner's activation act; the owner
can hold a skill afterwards through the normal lifecycle. When the import
succeeds it prints the next steps: `te ui` and `te run --ws <workspace>`.

A failure after the copy starts removes the partial target folder and the
new registration. An empty folder that existed before the import is restored
empty.

## Update

`te kit update --ws <workspace>` pulls a newer kit version into an imported
workspace. The workspace remembers its kit source, title, `kit_version` and
`format_version` under `kit:` in workspace.yaml. The command materializes
the source again with the same clone-or-copy rules the import uses, validates
the manifest, and compares versions. An equal `kit_version` prints
`up to date` and changes nothing. An older one is refused and changes
nothing.

A newer version merges into the workspace files:

- An App card the kit carries and the workspace does not arrives whole.
- A card that came from the kit updates only the frontmatter fields the kit
  owns — the export field set. The contributor's other frontmatter fields,
  the key order and the whole body stay as they are.
- A kit skill refreshes its files. The contributor's lifecycle status line
  survives the refresh: a skill the contributor holds stays held. A skill
  that is new to the workspace arrives active, same as on import.
- Exported lesson files refresh in `.teamengage/lessons/`.
- A seed item no workspace item carries by title becomes one draft, through
  the same propose write the import uses. Seeds already proposed are not
  proposed again.

The update never changes or removes the contributor's own tasks, notes, App
card bodies or frontmatter fields outside the kit field set. The
workspace.yaml `kit_version` moves last, so a failure midway leaves the
record at the version the files actually reached.

`te status` shows one line when the kit is behind: `kit behind: workspace
'<name>' ...`. The check reads the source kit.json from disk when the source
is a local folder. It never makes a network call, so a remote git source
reports nothing during `te status`.

## Contributions back to the owner

A contributor works in an imported public kit. The owner works in a private
workspace. A task proposal must cross from the contributor to the owner
without copying the owner's private state into a public place.

The proposal object is only the task draft. It carries the type, title,
summary, acceptance, Touches, domains, kit name and kit version. It does not
carry a `te:` line, status, claims, events, notes, sessions, machine names or
repo URLs that the kit does not already publish.

The leak risk has two directions:

- **contributor → owner/public** — the contributor can publish a local path,
  a token, a private host name or private project data by mistake.
- **owner → contributor/public** — the owner can reveal private plans,
  private item ids, private machine data or private workspace state through
  comments, replies or automation.

Code size is a rough estimate of new tool code and tests. It does not count
this document.

| Option | Work for the contributor | Work for the owner | Leak risk: contributor → owner/public | Leak risk: owner → contributor/public | Code size |
|---|---|---|---|---|---|
| **(a) A PR that adds the task file to the public kit repo** | High. Write the task file in the kit format, fork or clone the kit repo, add the file under a proposals folder, push a branch and open a PR. | Medium. Review the public PR, merge or close it, copy an accepted file into a private scratch folder, run `te import --apply`, review the imported draft and approve it. | Medium. The PR is public at creation. A CI leak gate can find a leak only after publication. A local scan can lower the risk, but the plain PR flow does not require one. | Low. The kit repo is already public. The main risk is a public PR comment or merge edit that mentions private plans. | None for the basic path. `te import` already exists. An optional owner-side copy helper and CI checks are small, about 100–250 lines plus tests. |
| **(b) `te kit propose-upstream` writes a GitHub issue in a fixed format** | Low. Create the local draft, then run one command. The command validates the draft, strips local state, runs the leak gate and creates the issue. | Low to medium. Review the issue, run `te kit import-proposal <issue>`, inspect the private draft, edit it when needed, approve it and close the issue. | Medium-low. The issue is public, but validation, field stripping and the leak gate run before publication. A false negative can still publish a secret. | Low. Import only reads public data. The owner must not paste private status or ids into the issue. Automation must never post them back. | Medium. Schema validation, render and parse code, GitHub authentication or `gh` integration, two CLI commands, tests and documentation. Roughly 600–1000 lines including tests. No service or daemon route is needed. |
| **(c) Mail through a TeamEngage relay** | Low after setup, but setup is heavy. The contributor needs an identity, keys and a relay account or address before one command can send the proposal. | High. Run or select a relay, receive or poll messages, authenticate senders, inspect the queue, import the draft, manage abuse, secrets, uptime and upgrades. | Medium. Transport can stay private, but the relay sees metadata and may see content unless end-to-end encryption is correct. A bad payload can still carry local secrets. | High. Routing reveals owner identity and availability. A receive path increases the attack surface. A boundary bug in reply automation can send private workspace data back. | Large. Relay service, identity, encryption, signatures, queueing, retry, spam control, daemon client, inbox integration, deployment and tests. Several thousand lines plus an always-on service. |

### Reading of the options

Option (a) uses a flow every open-source contributor already knows. It needs
almost no new code. It also puts inbound proposals into the kit content,
even when the owner only wants to triage them. The owner then does manual
copy work and must keep the proposals folder curated by hand.

Option (b) keeps inbound proposals in GitHub issues, where triage belongs.
The fixed format makes the payload small and explicit. The local leak gate
runs before anything becomes public. The owner can automate the import
without giving contributors access to the private workspace. The GitHub
dependency is acceptable for the first target because the public kit already
lives in a public git host.

Option (c) gives the smoothest end state, but it buys that smoothness with a
new network service and a new security boundary. TeamEngage is local-first
today: its daemon listens on loopback, and its mail is local mail from the
human to an item holder. A relay adds identity, abuse control, encryption,
retention and operations work that a task proposal does not need.

### Recommendation

Choose **option (b): `te kit propose-upstream` writes a GitHub issue in a
fixed format**.

Keep option (a) as the documented manual fallback because it needs no code.
Do not build option (c) for this feature. Reconsider it only if several kit
owners later need relayed collaboration outside a public git host.

The fixed issue payload must have a format version. It must separate machine
fields from the human-readable body. The writer must refuse a draft that has
no title, summary, acceptance, Touches or domain. The writer must strip every
field that is local state. The first implementation may use the `gh` CLI for
authentication; a later implementation may use a token through the GitHub
API.

### Follow-up tasks

Do not create these items yet. When the human approves this direction, plan
them in this order.

1. **Kit proposal envelope: render and parse the fixed upstream proposal**
   - **Depends on:** TEO-0030
   - **Touches:** `teamengage: src/core/kit/proposal.ts`; `teamengage: src/core/kit/proposal.test.ts`; `teamengage: docs/CONTRIBUTOR-KIT.md`
   - Define `format_version`, the allowed fields, the forbidden local fields,
     the markdown body shape and round-trip tests.

2. **`te kit propose-upstream <id>` creates the public issue**
   - **Depends on:** task 1, TEO-0029, TEO-0031
   - **Touches:** `teamengage: src/core/kit/propose-upstream.ts`; `teamengage: src/cli/commands/kit.ts`; `teamengage: src/cli/main.ts`; `teamengage: test/kit-propose-upstream.test.ts`; `teamengage: docs/CONTRIBUTOR-KIT.md`; `teamengage: docs/FEATURES.md`
   - Read the contributor's draft, validate it, strip local state, run the
     leak gate, create the GitHub issue and print its URL. Network use stays
     explicit. A failure before issue creation writes nothing upstream.

3. **`te kit import-proposal <issue>` creates a private owner draft**
   - **Depends on:** task 1
   - **Touches:** `teamengage: src/core/kit/import-proposal.ts`; `teamengage: src/cli/commands/kit.ts`; `teamengage: test/kit-import-proposal.test.ts`; `teamengage: docs/CONTRIBUTOR-KIT.md`; `teamengage: docs/FEATURES.md`
   - Fetch the public issue, parse the fixed payload, show a dry-run preview,
     and with `--apply` create a draft in the owner's private workspace. The
     owner edits and approves it through the normal TeamEngage flow.

4. **Export the upstream instructions and issue template with the kit**
   - **Depends on:** TEO-0030, task 2
   - **Touches:** `teamengage: src/core/kit/export.ts`; `teamengage: test/kit-export.test.ts`; `teamengage: docs/CONTRIBUTOR-KIT.md`
   - Add the fixed issue template, the manual PR fallback instructions and a
     short `proposals/` README to the exported kit. The template tells the
     contributor not to paste secrets, local paths or private host names.

5. **Dogfood the return flow on one public kit**
   - **Depends on:** tasks 2, 3 and 4
   - **Touches:** `teamengage: docs/CONTRIBUTOR-KIT.md`; `teamengage: test/kit-upstream-flow.test.ts`
   - Run one end-to-end fixture or recorded test: contributor draft → public
     issue → owner private draft. Record the manual steps that still remain.
