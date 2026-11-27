# src/core/index/ — in-memory index

- `index.ts` — `Index`: loads every item, claim and decision file in the
  plans dir into memory and derives the graph around them (DESIGN §5):
  the pack's declared relations (the blocking, child, pausing and
  reference edges — picked by property, never by id), derived statuses
  (`ready`, `blocked`, `turn`), `planState`/`planProgress` (a container's
  derived plan lifecycle: draft → ready → in_progress → done
  (plus `dropped` for a dropped plan) from its `children` tree alone —
  a stored `done` is honored unless a part is in flight),
  `depSatisfied`
  (does a blocking edge's target status —
  including the pack's early-release rule — let dependents start?), query
  filters and `matchesSearch`. Backs `ls`, `brief`, `graph`, the validator and
  the web UI.
