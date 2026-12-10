# RESEARCH-PACK — product research as a pack (TE-0701, TE-0702)

`src/packs/research/pack.yaml` holds product research work: a feature
matrix against a reference product and ranked public user complaints.
The method comes from the MIT replica-skill pack (replica-recon):
public sources only, each source stamped with the date it was read.
It is a pack only — no kernel code, no pack-specific surface. The four
skills that drive a study ship under `src/packs/research/skills/` and
their tests under `src/packs/research/tests/` (TE-0702).

## Types

| Type | Shape | Lifecycle |
|---|---|---|
| `reference` | document node — one file per product under `references/*.reference.md` | none. It carries the stamp status `active` — the document is in force — the same shape `apps:app` has. |
| `study` | claimable work item | the full lifecycle: draft → ready → in_progress → in_review → done (or dropped) |

### reference

A `reference` node is one product a study measures against —
QGroundControl, Mission Planner. Its frontmatter holds `product`, `url`,
`aliases` and `sources` (`{url, read_on, note}` per entry — the source
and the date it was read). `keys: [id, product, aliases]` makes every
one of those strings resolve to the node. `claimable: false`,
`statuses: [active]`, `initial: active` — the node never moves; every
status-moving transition row is scoped `types: [study]`.

### study

A `study` is the work item. Its `subject` is a plain string the
`studies` relation resolves against the reference keys (K-b); brief and
claim print the resolved product and url (K-c). The node document's
declared sections hold the result a review checks — `## Sources`,
`## Feature Matrix`, `## Complaints` — and its submission evidence is
the study result itself. `depends_on` gates on `done`/`dropped` with the
`unblocks_on: review` early-out, and `relates`/`found_by` keep their
Forge meaning.

## Skills (TE-0702)

Four pack skills ship under `src/packs/research/skills/` (TE-0520 —
`packSkills` lists every directory beside `pack.yaml`; each name starts
with `research-` so `loadPack` admits them):

| Skill | Source | What it does |
|---|---|---|
| `research-recon` | replica-recon | maps a product from public sources: screens, flows, components, a feature matrix (`features.csv`, must/should/could) |
| `research-parity` | replica-diff | scores the matrix with `parity.py` and lists the missing must-haves in order |
| `research-voices` | replica-entrepreneur | collects public complaints (a link on every row) and ranks them with `reviews.py` + `themes.json` |
| `research-uicheck` | replica-diff + replica-design | compares screen layouts with `imgdiff.py` and checks colour contrast with `contrast.py` |

The clone pipeline is not ported: no Next.js, Stripe, rebrand, launch or
deploy steps, and no `replica/` output folder — the study item names the
output folder. Each missing must-have, finding or bug a skill surfaces
becomes a `propose` call on the study's task bank, not a markdown list.
The clean-room and never-fabricate rules carry over verbatim: every
quote is exact and has a URL, every count states its sample size. The
MIT notice and the credit line live in
`src/packs/research/LICENSE-replica`.

The Python tools are covered by `src/packs/research/tests/`:

```bash
python3 -m unittest discover -s src/packs/research/tests
```

## Turning it on

A workspace opts in by naming the pack in `.teamengage/workspace.yaml`:

```yaml
packs: [teamengage, ops, apps, research]
```

The first name stays the workspace's primary pack — `teamengage` for a
task folder. `loadWorkspacePacks` resolves each name under the task
folder's `packs/` dir first, then the tool's `src/packs`, and
`validateRegistry` type-checks the whole set once at load. A workspace
that does not name `research` sees nothing of it; the `studies` edge and
its brief/claim context stay dormant.

Once the pack is named, install its skills into the workspace's
project-level agent dirs (never the per-agent home dirs — pack skills
stay workspace-scoped):

```bash
te skills --install --ws <workspace>
```

This links `research-*` under `<root>/.claude/skills` (and the `.devin`
/ `.windsurf` equivalents) so an agent working in that task folder sees
them.
