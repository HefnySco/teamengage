/**
 * One source of time for the daemon (TE-0310 / K3). Every task-bank rule
 * — claim auto-release, auto-accept, stale-claim findings, session idle,
 * auto-archive and the dispatch sweeps — and every timestamp written on a
 * record reads the same Clock, so the rules agree at a boundary and tests
 * move time instead of patching globals.
 */
export interface Clock {
  /** Current time as epoch milliseconds. */
  now(): number;
  /** Current time as an ISO-8601 timestamp — the ts written on records. */
  iso(): string;
}

/** Wall time. The daemon builds one per process and passes it in. */
export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
  iso(): string {
    return new Date().toISOString();
  }
}

/** Shared instance — SystemClock holds no state. */
export const SYSTEM_CLOCK: Clock = new SystemClock();

const toMs = (t: number | string | Date): number =>
  typeof t === "number" ? t : typeof t === "string" ? Date.parse(t) : t.getTime();

/**
 * Test clock. Follows wall time until `set` pins it — a suite can inject
 * one everywhere and only the tests that pin it see fake time. `advance`
 * moves a pinned clock (or pins at wall-now first, then moves); `resume`
 * returns it to wall-following.
 */
export class FakeClock implements Clock {
  private fixed?: number;

  constructor(start?: number | string | Date) {
    if (start !== undefined) this.fixed = toMs(start);
  }

  now(): number {
    return this.fixed ?? Date.now();
  }

  iso(): string {
    return new Date(this.now()).toISOString();
  }

  /** Pin the clock at `t`. */
  set(t: number | string | Date): void {
    this.fixed = toMs(t);
  }

  /** Move the clock forward by `ms` (pins at wall-now first if following). */
  advance(ms: number): void {
    this.fixed = this.now() + ms;
  }

  /** Back to wall-following. */
  resume(): void {
    this.fixed = undefined;
  }
}
