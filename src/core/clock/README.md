# src/core/clock/ — one source of time

`clock.ts` — the `Clock` interface (`now()` epoch ms, `iso()` timestamp),
the wall-time `SystemClock` (shared as `SYSTEM_CLOCK`) and the test
`FakeClock` (`set`, `advance`, `resume`).

The daemon builds one clock per process and wires it through the store,
the session registry, the watcher, the ops sweeps and dispatch, so every
task-bank rule and every record timestamp reads the same `now` (TE-0310).
