import { describe, it, expect } from "vitest";
import { FakeClock, SYSTEM_CLOCK, SystemClock } from "./clock.js";

describe("Clock (TE-0310)", () => {
  it("SystemClock reads the wall clock as epoch ms and ISO", () => {
    const c = new SystemClock();
    const before = Date.now();
    const now = c.now();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
    const isoMs = Date.parse(c.iso());
    expect(isoMs).toBeGreaterThanOrEqual(before);
    expect(isoMs).toBeLessThanOrEqual(Date.now());
    expect(SYSTEM_CLOCK).toBeInstanceOf(SystemClock);
  });

  it("FakeClock follows wall time until set pins it", () => {
    const c = new FakeClock();
    expect(c.now()).toBeCloseTo(Date.now(), -2);
    c.set("2026-11-29T00:00:00Z");
    expect(c.now()).toBe(Date.parse("2026-11-29T00:00:00Z"));
    expect(c.iso()).toBe("2026-11-29T00:00:00.000Z");
  });

  it("advance moves a pinned clock; set accepts epoch ms, ISO and Date", () => {
    const c = new FakeClock(1_000_000);
    c.advance(500);
    expect(c.now()).toBe(1_000_500);
    c.set(new Date("2026-01-01T00:00:00Z"));
    expect(c.now()).toBe(Date.parse("2026-01-01T00:00:00Z"));
    c.advance(-60_000);
    expect(c.now()).toBe(Date.parse("2026-01-01T00:00:00Z") - 60_000);
  });

  it("resume returns a pinned clock to wall-following", () => {
    const c = new FakeClock("2026-11-29T00:00:00Z");
    expect(c.now()).toBe(Date.parse("2026-11-29T00:00:00Z"));
    c.resume();
    expect(c.now()).toBeCloseTo(Date.now(), -2);
  });
});
