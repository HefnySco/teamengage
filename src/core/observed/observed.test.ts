import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeClock } from "../clock/clock.js";
import type { Pack } from "../pack/load.js";
import { teHome } from "../config/config.js";
import {
  freshness,
  observe,
  observedAgeMs,
  observedMaxAgeMs,
  ObservedStore,
} from "./observed.js";

/** A minimal pack — only the `observed:` section matters here. */
const PACK = {
  name: "test",
  observed: {
    verify: { max_age: "24h" },
    holder_liveness: { max_age: "2h", local: true },
  },
} as unknown as Pack;

const T0 = "2026-11-29T00:00:00Z";

describe("freshness (TE-0311 / K3)", () => {
  it("reads fresh at exactly max_age and stale past it", () => {
    const clock = new FakeClock(T0);
    const obs = observe("ok", T0);
    const maxAge = 60_000;
    clock.advance(maxAge);
    expect(freshness(obs, maxAge, clock)).toBe("fresh");
    clock.advance(1);
    expect(freshness(obs, maxAge, clock)).toBe("stale");
  });

  it("reads unknown with no observation, no timestamp, or a bad one", () => {
    const clock = new FakeClock(T0);
    expect(freshness(undefined, 1000, clock)).toBe("unknown");
    expect(freshness({}, 1000, clock)).toBe("unknown");
    expect(freshness({ observed_at: "not-a-date" }, 1000, clock)).toBe("unknown");
  });

  it("an observation in the future counts fresh", () => {
    const clock = new FakeClock(T0);
    const obs = observe("ok", "2026-12-29T00:00:00Z");
    expect(freshness(obs, 1000, clock)).toBe("fresh");
  });
});

describe("observedAgeMs", () => {
  it("returns the age read off the clock — undefined without a readable time", () => {
    const clock = new FakeClock(T0);
    const obs = observe("ok", T0);
    clock.advance(1500);
    expect(observedAgeMs(obs, clock)).toBe(1500);
    expect(observedAgeMs(undefined, clock)).toBeUndefined();
    expect(observedAgeMs({ observed_at: "garbage" }, clock)).toBeUndefined();
  });

  it("a future observation has age 0, not negative", () => {
    const clock = new FakeClock(T0);
    expect(observedAgeMs({ observed_at: "2026-12-01T00:00:00Z" }, clock)).toBe(0);
  });
});

describe("observedMaxAgeMs", () => {
  it("parses the pack declaration — undefined for an undeclared name", () => {
    expect(observedMaxAgeMs(PACK, "verify")).toBe(24 * 60 * 60_000);
    expect(observedMaxAgeMs(PACK, "holder_liveness")).toBe(2 * 60 * 60_000);
    expect(observedMaxAgeMs(PACK, "nope")).toBeUndefined();
  });
});

describe("ObservedStore", () => {
  let dir: string;
  let plansDir: string;
  let home: string;
  let store: ObservedStore;
  let clock: FakeClock;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "te-observed-"));
    plansDir = join(dir, "plans");
    home = join(dir, "home");
    clock = new FakeClock(T0);
    store = new ObservedStore({ pack: PACK, workspace: "ws", plansDir, home, clock });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("refuses a name the pack does not declare", () => {
    expect(() => store.dirFor("nope")).toThrow(/not declared/);
    expect(() => store.put("nope", "k", 1)).toThrow(/not declared/);
  });

  it("persists a local observation under ~/.teamengage/observed — never the plans dir", () => {
    store.put("holder_liveness", "devin@host", true, "heartbeat");
    expect(store.dirFor("holder_liveness")).toBe(
      join(teHome(home), "observed", "ws", "holder_liveness"),
    );
    expect(store.dirFor("holder_liveness").startsWith(plansDir)).toBe(false);
    const obs = store.get("holder_liveness", "devin@host");
    expect(obs?.value).toBe(true);
    expect(obs?.observed_at).toBe(clock.iso());
    expect(obs?.source).toBe("heartbeat");
  });

  it("persists a synced observation under the plans dir", () => {
    store.put("verify", "TASK-1", { passed: true });
    expect(store.dirFor("verify")).toBe(join(plansDir, "observed", "verify"));
  });

  it("get returns undefined for absent and corrupt files; list skips them", () => {
    expect(store.get("verify", "absent")).toBeUndefined();
    store.put("verify", "good", 1);
    writeFileSync(join(store.dirFor("verify"), "bad.json"), "{not json");
    expect(store.get("verify", "bad")).toBeUndefined();
    expect([...store.list("verify").keys()]).toEqual(["good"]);
  });

  it("freshnessOf reads age and staleness off the store clock", () => {
    store.put("holder_liveness", "s1", true);
    const fresh = store.freshnessOf("holder_liveness", "s1");
    expect(fresh.freshness).toBe("fresh");
    expect(fresh.age_ms).toBe(0);
    clock.advance(2 * 60 * 60_000 + 1);
    expect(store.freshnessOf("holder_liveness", "s1").freshness).toBe("stale");
    expect(store.freshnessOf("holder_liveness", "missing").freshness).toBe("unknown");
  });
});
