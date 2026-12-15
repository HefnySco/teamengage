import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { MandateBook } from "../src/daemon/mandate/mandates.js";
import { sweepProposedMandates } from "../src/daemon/api/sweep-mandates.js";
import { sweepPendingLessons } from "../src/daemon/api/sweep-lessons.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import type { MandateActor } from "../src/core/mandate/mandate.js";

/**
 * TE-0779: a proposed mandate the human has not confirmed for
 * mandate_proposal_expire_days is ended by the daemon sweep — state ended,
 * ended_reason 'proposal expired', one mandate_expire event, and it leaves
 * the inbox. Active, paused and ended mandates are never touched.
 */

const T0 = "2026-12-01T00:00:00Z";
const DAY = 86_400_000;
const BY: MandateActor = { session: "agent@box#1", machine: "test" };

let home: string;
let root: string;
let plans: string;
let clock: FakeClock;
let wsr: WorkspaceRuntime;
let book: MandateBook;

const eventLines = () => {
  const dir = join(plans, "events", "test");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) =>
    readFileSync(join(plans, "events", "test", f), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { action: string; note?: string; data?: Record<string, unknown> }),
  );
};

const propose = (request: string) =>
  book.propose({ request, scope: "*", powers: ["approve"] }, BY);

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mandate-expiry-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmandate_proposal_expire_days: 2\ndomains:\n  build: {}\nresources: {}\n",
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
  book = new MandateBook(ws.plansDir, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("proposed mandate expiry (TE-0779)", () => {
  it("a proposal older than mandate_proposal_expire_days ends with 'proposal expired' and one event", async () => {
    clock.set(T0);
    const m = propose("approve the flux drafts");
    expect(m.state).toBe("proposed");
    expect(book.inboxMandates().map((x) => x.id)).toContain(m.id);

    clock.advance(2 * DAY); // exactly at the boundary — age == days expires
    const before = eventLines().filter((e) => e.action === "mandate_expire").length;
    expect(await sweepProposedMandates(wsr, clock)).toEqual([m.id]);

    const ended = book.get(m.id)!;
    expect(ended.state).toBe("ended");
    expect(ended.ended_reason).toBe("proposal expired");
    expect(ended.ended_at).toBe(clock.iso());
    expect(book.inboxMandates().map((x) => x.id)).not.toContain(m.id);

    // exactly one event for this expiry
    const events = eventLines().filter((e) => e.action === "mandate_expire");
    expect(events.length).toBe(before + 1);
    expect(events[events.length - 1].note).toContain(m.id);
    expect(events[events.length - 1].data).toMatchObject({
      mandate: m.id,
      reason: "proposal expired",
    });
  });

  it("the daemon's sweep entry (sweepPendingLessons) runs the mandate expiry too", async () => {
    clock.set(T0);
    const m = propose("hold the queue");
    clock.advance(3 * DAY);
    // no pending lessons exist — the mandate still expires through the one
    // periodic entry ops.peerAnswerSweep calls
    await sweepPendingLessons(wsr, clock);
    expect(book.get(m.id)!.state).toBe("ended");
    expect(book.get(m.id)!.ended_reason).toBe("proposal expired");
  });

  it("active, paused and ended mandates are never ended by the rule", async () => {
    clock.set(T0);
    const active = propose("active past the window");
    const paused = propose("paused past the window");
    const ended = propose("already ended");

    clock.advance(DAY); // inside the window — confirm and pause now
    book.confirm(active.id);
    book.confirm(paused.id);
    book.pause(paused.id);
    book.end(ended.id, "ended by the human");

    clock.advance(5 * DAY); // every record is now far past the window
    expect(await sweepProposedMandates(wsr, clock)).toEqual([]);

    expect(book.get(active.id)!.state).toBe("active");
    expect(book.get(paused.id)!.state).toBe("paused");
    const e = book.get(ended.id)!;
    expect(e.state).toBe("ended");
    expect(e.ended_reason).toBe("ended by the human");
  });

  it("a proposal inside the window survives, then expires once it ages out", async () => {
    clock.set(T0);
    const m = propose("wait a little");
    clock.advance(DAY); // one day in — younger than the 2-day window
    expect(await sweepProposedMandates(wsr, clock)).toEqual([]);
    expect(book.get(m.id)!.state).toBe("proposed");

    clock.advance(DAY + 1);
    expect(await sweepProposedMandates(wsr, clock)).toEqual([m.id]);
  });

  it("mandate_proposal_expire_days defaults to 7 when the workspace does not set it", async () => {
    const root2 = join(home, "ws2");
    const plans2 = join(root2, ".teamengage");
    mkdirSync(join(plans2, "claims"), { recursive: true });
    writeFileSync(join(plans2, "workspace.yaml"), "name: ws2\nprefix: W2\nresources: {}\n");
    const ws2 = resolveWorkspace(root2, { home });
    expect(ws2.config.mandate_proposal_expire_days).toBe(7);
  });
});
