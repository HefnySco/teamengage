# src/core/observed/ — observed state

`observed.ts` — the `ObservedValue` record (`value`, `observed_at`,
`source`), the derived `Freshness` (`fresh` | `stale` | `unknown`, read
off the Clock, never stored) and `ObservedStore`, the storage that keeps
a pack-declared `local` observation under `~/.teamengage/observed/` and
never under the plans dir (TE-0311 / K3, SC-13).

The pack names the observed values and their `max_age` under `observed:`;
the kernel owns the mechanics — the task bank's two observed values today
are the `te verify` check result and the claim holder's heartbeat.
