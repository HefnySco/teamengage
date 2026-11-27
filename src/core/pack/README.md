# core/pack — the pack loader (B1 / TE-0268)

Loads and validates a **pack** — the file that describes the kernel's
rules on the SE-0073 model: node types, the five-phase lifecycle
(draft, ready, in_progress, in_review, done, plus `closed` with
`closed_as`), stored statuses, the transition table with its actor
gates, flags (hold, waiting — flags on a phase, never phases) and the
typed node fields.

- `schema.ts` — the zod shape of a pack file plus the fixed kernel
  vocabulary (phases, gates, transition preconditions).
- `load.ts` — `loadPack()` reads the yaml, `validatePack()` runs the
  semantic checks (every status sits on a declared phase, every
  transition references declared statuses and types, the turn table
  covers every status once). Any failure throws `PackError` with the
  path and the reason — the daemon refuses to start on it.
- `pack.test.ts` — the pack-vs-code contract: the pack at
  `src/packs/teamengage/pack.yaml` is compared against the hard-coded
  tables in `src/core/state/machine.ts` and `src/core/model/item.ts`
  and fails on any drift.

Nothing reads the pack's rules yet — the daemon loads and validates it
at start and logs its name and version. Later B-tasks make the state
machine, the item model and the guard run from it.
