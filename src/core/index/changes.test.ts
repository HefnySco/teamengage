import { describe, expect, it } from "vitest";
import { ChangeLog } from "./changes.js";

describe("ChangeLog (TE-0566 / LC1)", () => {
  it("empty deltas do not burn a version", () => {
    const log = new ChangeLog();
    expect(log.commit({ changed: [], removed: [] })).toBe(0);
    expect(log.current).toBe(0);
    expect(log.since(0)).toEqual({ full: false, version: 0, changed: [], removed: [] });
  });

  it("since(v) returns the merged delta after v, last operation wins", () => {
    const log = new ChangeLog();
    log.commit({ changed: ["B-1", "B-2"], removed: [] });
    log.commit({ changed: ["B-2"], removed: ["B-3"] });
    log.commit({ changed: [], removed: ["B-2"] });
    // B-2 changed then removed → removed; B-1 changed; B-3 removed
    expect(log.since(0)).toEqual({
      full: false,
      version: 3,
      changed: ["B-1"],
      removed: ["B-2", "B-3"],
    });
    // a client at v2 only needs what came after it
    expect(log.since(2)).toEqual({ full: false, version: 3, changed: [], removed: ["B-2"] });
    expect(log.since(3)).toEqual({ full: false, version: 3, changed: [], removed: [] });
  });

  it("a version ahead of the log or below zero answers full", () => {
    const log = new ChangeLog();
    log.commit({ changed: ["B-1"], removed: [] });
    expect(log.since(99)).toEqual({ full: true, version: 1 });
    expect(log.since(-1)).toEqual({ full: true, version: 1 });
    expect(log.since(1.5)).toEqual({ full: true, version: 1 });
  });

  it("the bounded window answers full for a since it no longer reaches", () => {
    const log = new ChangeLog(3);
    for (let i = 0; i < 5; i++) log.commit({ changed: [`B-${i}`], removed: [] });
    expect(log.current).toBe(5);
    // window keeps versions 3,4,5 — a client at v1 must reload
    expect(log.since(1)).toEqual({ full: true, version: 5 });
    // v2 is still reachable: v3..v5 cover it
    const d = log.since(2);
    expect(d.full).toBe(false);
    if (!d.full) expect(d.changed).toEqual(["B-2", "B-3", "B-4"]);
  });
});
