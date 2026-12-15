import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { sweepPendingLessons } from "../src/daemon/api/sweep-lessons.js";
import { FakeClock } from "../src/core/clock/clock.js";
import {
  allPendingLessons,
  pendingLessons,
  revivePendingLesson,
} from "../src/core/files/lessons.js";
import { runMemoryRevive } from "../src/cli/commands/memory.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0775: a pending lesson proposal nobody repeats for
 * lesson_pending_expire_days is marked expired by the daemon sweep — it
 * leaves the pending list and the inbox, keeps its reason and time in the
 * store, and revives through te memory revive. A repeat refreshes `at`
 * and resets the clock.
 */

const T0 = "2026-12-01T00:00:00Z";
const DAY = 86_400_000;

let home: string;
let root: string;
let plans: string;
let clock: FakeClock;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;
let sessions: SessionRegistry;

const eventLines = () =>
  readdirSync(join(plans, "events", "test")).flatMap((f) =>
    readFileSync(join(plans, "events", "test", f), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { action: string; note?: string; data?: Record<string, unknown> }),
  );

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-lesson-expiry-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nlesson_pending_expire_days: 2\ndomains:\n  build: {}\nresources: {}\n",
  );

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock(T0);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("pending lesson expiry (TE-0775)", () => {
  it("a proposal older than lesson_pending_expire_days expires and leaves the pending views", async () => {
    clock.set(T0);
    const s = sessions.hello("exp-a");
    const r = await ops.lesson(s, "build", "expiry probe lesson alpha");
    const n = r.pending!;
    expect(n).toBeTypeOf("number");

    clock.advance(2 * DAY); // exactly at the boundary — age == days expires
    const before = eventLines().filter((e) => e.action === "lesson_expire").length;
    const expired = await sweepPendingLessons(wsr, clock);
    expect(expired).toContainEqual({ n, domain: "build" });

    // it left every open view — pending list and the /api/memory pending source
    expect((await pendingLessons(plans)).map((p) => p.n)).not.toContain(n);
    expect((await ops.pendingLessons()).map((p) => p.n)).not.toContain(n);
    expect((await ops.pendingLessonViews()).map((v) => v.n)).not.toContain(n);

    // it stays in the store with state, reason and time
    const p = (await allPendingLessons(plans)).find((x) => x.n === n)!;
    expect(p.state).toBe("expired");
    expect(p.expire_reason).toBe("no repeat for 2 days");
    expect(p.expired_at).toBe(clock.iso());

    // exactly one event for this expiry
    const events = eventLines().filter((e) => e.action === "lesson_expire");
    expect(events.length).toBe(before + 1);
    expect(events[events.length - 1].note).toContain(`#build lesson candidate #${n} expired`);
  });

  it("a repeat inside the window refreshes at and resets the clock", async () => {
    clock.set(T0);
    const s = sessions.hello("exp-b");
    const first = await ops.lesson(s, "build", "expiry probe lesson beta");
    const n = first.pending!;

    clock.advance(DAY); // one day in — still inside the 2-day window
    const second = await ops.lesson(s, "build", "  EXPIRY   probe lesson   BETA ");
    expect(second.pending).toBe(n);

    // 1.5 days after the repeat the proposal is younger than the window —
    // without the refresh it would already be past 2 days from T0
    clock.advance(1.5 * DAY);
    expect(await sweepPendingLessons(wsr, clock)).not.toContainEqual({ n, domain: "build" });
    expect((await allPendingLessons(plans)).find((x) => x.n === n)!.state).toBe("open");

    // past the refreshed clock it expires like any other
    clock.advance(0.5 * DAY + 1);
    expect(await sweepPendingLessons(wsr, clock)).toContainEqual({ n, domain: "build" });
  });

  it("revivePendingLesson puts an expired proposal back to pending with a fresh clock", async () => {
    const expired = (await allPendingLessons(plans)).find((p) => p.state === "expired")!;
    const revived = await revivePendingLesson(plans, `#${expired.domain}:${expired.n}`, clock.iso());
    expect(revived.state).toBe("open");
    expect(revived.at).toBe(clock.iso());
    expect(revived.expired_at).toBeUndefined();
    expect(revived.expire_reason).toBeUndefined();
    expect((await pendingLessons(plans)).map((p) => p.n)).toContain(expired.n);

    // an open proposal does not revive, and an unknown ref finds nothing
    await expect(revivePendingLesson(plans, String(expired.n), clock.iso())).rejects.toThrow(
      /only an expired one revives/,
    );
    await expect(revivePendingLesson(plans, "999", clock.iso())).rejects.toThrow(/no pending lesson/);
  });

  it("runMemoryRevive refuses an agent session and revives for the human", async () => {
    const expired = (await allPendingLessons(plans)).find((p) => p.state === "expired");
    let apiCalls = 0;
    const api = async () => {
      apiCalls += 1;
      return { root };
    };
    const [code, text] = await runMemoryRevive(
      ["1"],
      api,
      { TE_SESSION: "tok-agent" },
      home,
    );
    expect(code).toBe(1);
    expect(text).toContain("FORBIDDEN");
    expect(apiCalls).toBe(0); // refused before any daemon call

    if (expired) {
      const [ok, out] = await runMemoryRevive(
        [`#${expired.domain}:${expired.n}`],
        api,
        {},
        home,
      );
      expect(ok).toBe(0);
      expect(out).toContain(`pending #${expired.domain}:${expired.n} revived`);
      expect((await allPendingLessons(plans)).find((p) => p.n === expired.n)!.state).toBe("open");
    }
  });
});
