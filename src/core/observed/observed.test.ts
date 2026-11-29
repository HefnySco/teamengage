import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeClock } from "../clock/clock.js";
import type { Pack } from "../pack/load.js";
import { teHome } from "../config/config.js";
import {
  edgeObservedMaxAgeMs,
  freshness,
  observe,
  observedAgeMs,
  observedMaxAgeMs,
  observedSeries,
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

/**
 * A minimal pack declaring observed instance fields (TE-0326 / K-a):
 * a synced `version` on the machine → App `installed_on` edge and a
 * machine-local `state` on the same relation.
 */
const EDGE_PACK = {
  name: "ops",
  relations: [
    {
      id: "installed_on",
      field: "apps",
      instance_fields: {
        version: { kind: "string", observed: { max_age: "24h" } },
        state: { kind: "enum", values: ["up", "down"], observed: { max_age: "30d", local: true } },
      },
    },
  ],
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

describe("edge observations (TE-0326 / K-a)", () => {
  let dir: string;
  let plansDir: string;
  let home: string;
  let clock: FakeClock;
  let store: ObservedStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "te-edge-obs-"));
    plansDir = join(dir, "plans");
    home = join(dir, "home");
    clock = new FakeClock(T0);
    store = new ObservedStore({
      pack: EDGE_PACK,
      workspace: "ws",
      plansDir,
      home,
      clock,
      machine: "desk",
    });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("edgeObservedMaxAgeMs parses the instance field's declaration — undefined elsewhere", () => {
    expect(edgeObservedMaxAgeMs(EDGE_PACK, "installed_on", "version")).toBe(24 * 60 * 60_000);
    expect(edgeObservedMaxAgeMs(EDGE_PACK, "installed_on", "state")).toBe(30 * 24 * 60 * 60_000);
    expect(edgeObservedMaxAgeMs(EDGE_PACK, "installed_on", "nope")).toBeUndefined();
    expect(edgeObservedMaxAgeMs(EDGE_PACK, "nope", "version")).toBeUndefined();
  });

  it("refuses an edge field the pack does not declare observed", () => {
    expect(() => store.edgeDirFor("installed_on", "nope")).toThrow(/not declared observed/);
    expect(() => store.putEdge("installed_on", "nope", "app1", "1.0")).toThrow(
      /not declared observed/,
    );
    expect(() => store.putEdge("nope", "version", "app1", "1.0")).toThrow(/not declared observed/);
  });

  it("a synced edge observation persists under the writer machine's path — never the node file", () => {
    store.putEdge("installed_on", "version", "de_comm", "2.7.10", "probe");
    expect(store.edgeDirFor("installed_on", "version")).toBe(
      join(plansDir, "observed", "edges", "desk", "installed_on.version"),
    );
    const obs = store.getEdge("installed_on", "version", "de_comm");
    expect(obs?.value).toBe("2.7.10");
    expect(obs?.observed_at).toBe(clock.iso());
    expect(obs?.source).toBe("probe");
    // the record carries no stored freshness (SC-15)
    const raw = JSON.parse(
      readFileSync(
        join(plansDir, "observed", "edges", "desk", "installed_on.version", "de_comm.json"),
        "utf8",
      ),
    );
    expect("fresh" in raw || "freshness" in raw || "expires_at" in raw).toBe(false);
  });

  it("a synced edge observation with no store machine is refused — the path is single-writer", () => {
    const anon = new ObservedStore({ pack: EDGE_PACK, workspace: "ws", plansDir, home, clock });
    expect(() => anon.putEdge("installed_on", "version", "de_comm", "1.0")).toThrow(
      /needs a machine/,
    );
    expect(() => anon.edgeDirFor("installed_on", "version")).toThrow(/needs a machine/);
  });

  it("a local edge observation persists under ~/.teamengage/observed — never the plans dir", () => {
    store.putEdge("installed_on", "state", "de_comm", "up", "probe");
    const d = store.edgeDirFor("installed_on", "state");
    expect(d).toBe(join(teHome(home), "observed", "ws", "edges", "installed_on.state"));
    expect(d.startsWith(plansDir)).toBe(false);
    expect(store.getEdge("installed_on", "state", "de_comm")?.value).toBe("up");
    expect(existsSync(join(plansDir, "observed"))).toBe(false);
  });

  it("two machines' observations on the same field land on their own paths", () => {
    store.putEdge("installed_on", "version", "de_comm", "2.7.10");
    const lap = new ObservedStore({
      pack: EDGE_PACK,
      workspace: "ws",
      plansDir,
      home,
      clock,
      machine: "lap",
    });
    lap.putEdge("installed_on", "version", "de_ai", "1.2.3", "scan");
    expect(store.edgeDirFor("installed_on", "version")).not.toBe(
      lap.edgeDirFor("installed_on", "version"),
    );
    expect(lap.getEdge("installed_on", "version", "de_comm", "desk")?.value).toBe("2.7.10");
    expect(store.getEdge("installed_on", "version", "de_ai", "lap")?.value).toBe("1.2.3");
    // listEdge scans every writer machine — keys are <machine>/<edgeKey>
    expect([...store.listEdge("installed_on", "version").keys()].sort()).toEqual([
      "desk/de_comm",
      "lap/de_ai",
    ]);
  });

  it("an edge observation is fresh at exactly max_age, stale past it, unknown when absent", () => {
    const maxAge = edgeObservedMaxAgeMs(EDGE_PACK, "installed_on", "version")!;
    store.putEdge("installed_on", "version", "de_comm", "2.7.10");
    clock.advance(maxAge);
    // exactly at the boundary the observation still counts fresh
    expect(store.freshnessOfEdge("installed_on", "version", "de_comm").freshness).toBe("fresh");
    clock.advance(1);
    const stale = store.freshnessOfEdge("installed_on", "version", "de_comm");
    expect(stale.freshness).toBe("stale");
    expect(stale.age_ms).toBe(maxAge + 1);
    expect(store.freshnessOfEdge("installed_on", "version", "missing").freshness).toBe("unknown");
  });
});

/**
 * A pack declaring bounded series (TE-0399 / G3): `keep` bounds by
 * count on `series` and the `installed_on.version` edge field,
 * `keep_for` bounds by window on `window`, `plain` keeps latest only.
 */
const HIST_PACK = {
  name: "hist",
  observed: {
    series: { max_age: "24h", history: { keep: 3 } },
    window: { max_age: "24h", history: { keep_for: "2h" } },
    plain: { max_age: "24h" },
  },
} as unknown as Pack;

const HIST_EDGE_PACK = {
  name: "ops",
  relations: [
    {
      id: "installed_on",
      field: "apps",
      instance_fields: {
        version: { kind: "string", observed: { max_age: "24h", history: { keep: 3 } } },
      },
    },
  ],
} as unknown as Pack;

describe("bounded history (TE-0399 / G3, SC-17)", () => {
  let dir: string;
  let plansDir: string;
  let home: string;
  let clock: FakeClock;
  let store: ObservedStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "te-hist-"));
    plansDir = join(dir, "plans");
    home = join(dir, "home");
    clock = new FakeClock(T0);
    store = new ObservedStore({ pack: HIST_PACK, workspace: "ws", plansDir, home, clock });
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps at most N entries — the N+1th sighting drops the oldest", () => {
    store.put("series", "k", "v1");
    clock.advance(1000);
    const t2 = clock.iso();
    store.put("series", "k", "v2", "probe");
    clock.advance(1000);
    store.put("series", "k", "v3");
    clock.advance(1000);
    const obs = store.put("series", "k", "v4");
    // keep: 3 — the latest plus the two newest earlier sightings
    expect(obs.value).toBe("v4");
    expect(obs.history?.map((h) => h.value)).toEqual(["v3", "v2"]);
    // the history entries carry their own times and sources
    expect(obs.history?.[1]).toEqual({ value: "v2", observed_at: t2, source: "probe" });
    // the store reads the same series back
    expect(store.get("series", "k")).toEqual(obs);
    expect(observedSeries(store.get("series", "k")).map((o) => o.value)).toEqual([
      "v4",
      "v3",
      "v2",
    ]);
    // the oldest sighting is gone — the record file holds nothing of v1
    const raw = readFileSync(join(store.dirFor("series"), "k.json"), "utf8");
    expect(raw).not.toContain("v1");
  });

  it("a repeated equal value adds no entry and moves observed_at of the last entry", () => {
    store.put("series", "k", "v1");
    clock.advance(5000);
    store.put("series", "k", "v2");
    clock.advance(5000);
    const obs = store.put("series", "k", "v2", "probe2");
    // same value — the latest entry refreshes its stamp and source, no new entry
    expect(obs.value).toBe("v2");
    expect(obs.observed_at).toBe(clock.iso());
    expect(obs.source).toBe("probe2");
    expect(obs.history?.map((h) => h.value)).toEqual(["v1"]);
    expect(store.get("series", "k")).toEqual(obs);
    // a deep-equal object value also refreshes rather than appends
    store.put("series", "o", { a: 1, b: [2] });
    clock.advance(1000);
    const again = store.put("series", "o", { a: 1, b: [2] });
    expect(again.observed_at).toBe(clock.iso());
    expect(again.history).toBeUndefined();
  });

  it("a keep_for window drops the sightings older than the bound", () => {
    store.put("window", "k", "v1");
    clock.advance(90 * 60_000); // +90m
    store.put("window", "k", "v2");
    clock.advance(60 * 60_000); // +2h30m total — v1 is 2h30m back, past the 2h window
    const obs = store.put("window", "k", "v3");
    expect(obs.history?.map((h) => h.value)).toEqual(["v2"]);
    clock.advance(30 * 60_000); // +3h total — now v2 is 1h30m back, still inside 2h
    const obs2 = store.put("window", "k", "v4");
    expect(obs2.history?.map((h) => h.value)).toEqual(["v3", "v2"]);
  });

  it("an observed declaration with no history block stores the same file as before", () => {
    store.put("plain", "k", "v1");
    clock.advance(1000);
    store.put("plain", "k", "v2");
    const raw = JSON.parse(readFileSync(join(store.dirFor("plain"), "k.json"), "utf8"));
    // the SC-15 record exactly — value + observed_at, no history key
    expect(raw).toEqual({ value: "v2", observed_at: clock.iso() });
    expect(store.get("plain", "k")).toEqual(raw);
  });

  it("the bound applies to edge observations too — the version series on installed_on", () => {
    const edge = new ObservedStore({
      pack: HIST_EDGE_PACK,
      workspace: "ws",
      plansDir,
      home,
      clock,
      machine: "desk",
    });
    for (const v of ["2.7.45", "2.7.46", "2.7.47", "2.7.48"]) {
      edge.putEdge("installed_on", "version", "de_comm", v, "probe:t1");
      clock.advance(60_000);
    }
    const obs = edge.getEdge("installed_on", "version", "de_comm")!;
    expect(obs.value).toBe("2.7.48");
    expect(obs.history?.map((h) => h.value)).toEqual(["2.7.47", "2.7.46"]);
    // an unchanged version sighting refreshes the stamp — no new entry
    const same = edge.putEdge("installed_on", "version", "de_comm", "2.7.48", "probe:t2");
    expect(same.observed_at).toBe(clock.iso());
    expect(same.source).toBe("probe:t2");
    expect(same.history?.map((h) => h.value)).toEqual(["2.7.47", "2.7.46"]);
  });
});
