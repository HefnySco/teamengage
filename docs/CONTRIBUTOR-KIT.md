# Contributor Kit

This document is the design contract for the Contributor Kit. It starts with
the upstream flow study from TEO-0033. Later Contributor Kit tasks extend it
with the export, import and update formats. This document changes no runtime
path.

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
