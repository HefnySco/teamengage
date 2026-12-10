# RESEARCH-PACK — product research as a pack (TE-0701)

`src/packs/research/pack.yaml` holds product research work: a feature
matrix against a reference product and ranked public user complaints.
The method comes from the MIT replica-skill pack (replica-recon):
public sources only, each source stamped with the date it was read.
It is a pack only — no kernel code, no pack-specific surface. The skills
that drive a study land with TE-0702.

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

## Gaps

- `gap-pack-skills` — a pack declares no skills construct. The skills a
  study runs under (the recon and complaints collectors) ship as
  workspace skills in TE-0702, not inside `pack.yaml`.
