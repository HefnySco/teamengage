# src/core/observed/ — observed state

`observed.ts` — the `ObservedValue` record (`value`, `observed_at`,
`source`), the derived `Freshness` (`fresh` | `stale` | `unknown`, read
off the Clock, never stored) and `ObservedStore`, the storage that keeps
a pack-declared `local` observation under `~/.teamengage/observed/` and
never under the plans dir (TE-0311 / K3, SC-13). Edge observations
(TE-0326 / K-a, SC-16) are values on a relation's instance field —
`putEdge`/`getEdge`/`listEdge`/`freshnessOfEdge` — stored beside the
edge under `observed/edges/<machine>/<relation>.<field>/` on the synced
side (one writer machine per path, so a plans merge never conflicts) or
under `~/.teamengage/observed/<ws>/edges/` when `local`.

A declaration may also keep a bounded sighting series (TE-0399 / G3,
SC-17): `history: {keep: N}` bounds by count, `history: {keep_for:
<duration>}` by window back from the latest sighting's time. The record's
top level stays the latest value; `history` lists the earlier sightings
newest-first inside the same file. A sighting of an unchanged value only
refreshes the latest entry's `observed_at` — it adds no entry.

The pack names the observed values and their `max_age` under `observed:`,
or on a relation's `instance_fields` (`observed: {max_age, local?,
history?}` — never combined with `pin`); the kernel owns the mechanics —
the task bank's two observed values today are the `te verify` check
result and the claim holder's heartbeat.
