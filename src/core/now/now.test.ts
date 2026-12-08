import { describe, it, expect } from "vitest";
import {
  DEFAULT_NOW_RULES,
  pickNow,
  rankNow,
  type NowCandidate,
  type NowOptions,
} from "./now.js";
import type { Pack } from "../pack/load.js";
import type { NowRule } from "../pack/schema.js";

/**
 * A minimal pack: the statuses the ranking reads (flags, phases, the
 * terminal set). Everything else on Pack is irrelevant to the pick.
 */
const PACK = {
  name: "test",
  version: "0",
  phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
  statuses: [
    { id: "inbox", phase: "ready" },
    { id: "todo", phase: "ready" },
    { id: "doing", phase: "in_progress" },
    { id: "waiting", phase: "in_progress", flag: "awaiting" },
    { id: "hold", phase: "ready", flag: "pauses" },
    { id: "done", phase: "done", terminal: true },
    { id: "dropped", phase: "closed", terminal: true, closed_as: "dropped" },
  ],
  turn: { human: [], agent: [] },
  actors: ["human"],
  types: [],
  transitions: [],
  fields: {},
  statusIds: ["inbox", "todo", "doing", "waiting", "hold", "done", "dropped"],
  terminal: new Set(["done", "dropped"]),
} as unknown as Pack;

/** 2026-12-05T12:00Z — "today" is 2026-12-05 in UTC. */
const NOW = Date.parse("2026-12-05T12:00:00Z");

function item(
  id: string,
  status = "todo",
  meta: Record<string, unknown> = {},
  pack: Pack = PACK,
): NowCandidate {
  return {
    id,
    title: `title ${id}`,
    status,
    meta: { id, title: `title ${id}`, status, created: "2026-12-01T00:00:00Z", ...meta },
    pack,
  };
}

const ids = (items: NowCandidate[], opts: NowOptions = {}) =>
  rankNow(items, { now: NOW, ...opts }).map((p) => p.id);

describe("now: rank rules (TE-0628)", () => {
  it("overdue ranks first, then due_today, by due date", () => {
    const ranked = ids([
      item("C-plain"),
      item("B-today", "todo", { due: "2026-12-05" }),
      item("A-overdue", "todo", { due: "2026-12-04" }),
    ]);
    expect(ranked).toEqual(["A-overdue", "B-today", "C-plain"]);
    const pick = pickNow(
      [item("C-plain"), item("A-overdue", "todo", { due: "2026-12-04" })],
      { now: NOW },
    );
    expect(pick).toMatchObject({ id: "A-overdue" });
    expect(pick!.reason).toMatch(/Overdue by \d+ days?\./);
  });

  it("overdue and due_today also read the pack's date flags", () => {
    const overdue = item("A-flag", "todo", {});
    overdue.date_flags = ["overdue"];
    const today = item("B-flag", "todo", {});
    today.date_flags = ["due_today"];
    expect(ids([today, overdue])).toEqual(["A-flag", "B-flag"]);
  });

  it("due_today alone answers 'Due today.'", () => {
    const pick = pickNow([item("A", "todo", { due: "2026-12-05" })], { now: NOW });
    expect(pick).toMatchObject({ id: "A", reason: "Due today." });
  });

  it("waiting_on_me_oldest ranks the longest wait first and names the wait", () => {
    const newer = item("W-new", "waiting", { updated: "2026-12-04T00:00:00Z" });
    const older = item("W-old", "waiting", { updated: "2026-12-02T00:00:00Z" });
    // a plain item is older by created date but carries no wait signal
    const plain = item("P-plain", "todo", { created: "2026-11-01T00:00:00Z" });
    expect(ids([plain, newer, older])).toEqual(["W-old", "W-new", "P-plain"]);
    const pick = pickNow([older, newer], { now: NOW });
    expect(pick!.reason).toMatch(/Waiting on you for 3 days?\./);
  });

  it("an awaiting item naming another person in `for` is not a candidate", () => {
    const other = item("W-sara", "waiting", { for: "Sara" });
    const plain = item("P-plain", "todo");
    expect(ids([other, plain])).toEqual(["P-plain"]);
    expect(pickNow([other], { now: NOW })).toBeUndefined();
    // `for: me` still waits on the human
    const me = item("W-me", "waiting", { for: "me" });
    expect(ids([me, plain])).toEqual(["W-me", "P-plain"]);
  });

  it("terminal and archived items never rank", () => {
    const done = item("D-done", "done");
    const archived = item("A-arch", "todo", { archived: true });
    const plain = item("P-plain", "todo");
    expect(ids([done, archived, plain])).toEqual(["P-plain"]);
    expect(pickNow([done, archived], { now: NOW })).toBeUndefined();
  });

  it("fits_minutes keeps only fitting sizes, then no-size; oversized drops out", () => {
    const rules: NowRule[] = ["fits_minutes", "age"];
    const big = item("S-big", "todo", { size: "2h", created: "2026-11-01T00:00:00Z" });
    const none = item("S-none", "todo", { created: "2026-11-02T00:00:00Z" });
    const fit = item("S-fit", "todo", { size: "10m", created: "2026-11-03T00:00:00Z" });
    expect(ids([big, none, fit], { rules, minutes: 30 })).toEqual(["S-fit", "S-none"]);
    expect(pickNow([big, none, fit], { now: NOW, rules, minutes: 30 })).toMatchObject({
      id: "S-fit",
    });
    // when every item is oversized the pick is empty
    expect(pickNow([big], { now: NOW, rules, minutes: 30 })).toBeUndefined();
    // no minutes given — the rule has no effect and age decides
    expect(ids([fit, none, big], { rules })).toEqual(["S-big", "S-none", "S-fit"]);
    // minutes given but fits_minutes not in the rules — no filter
    expect(ids([fit, none, big], { rules: ["age"], minutes: 30 })).toEqual([
      "S-big",
      "S-none",
      "S-fit",
    ]);
  });

  it("energy low promotes size up to 30 minutes ahead of every rule", () => {
    const rules: NowRule[] = ["overdue", "age"];
    const bigOverdue = item("B-big", "todo", {
      size: "2h",
      due: "2026-12-04",
      created: "2026-12-01T00:00:00Z",
    });
    const smallNew = item("S-small", "todo", {
      size: "30m",
      created: "2026-12-05T00:00:00Z",
    });
    expect(ids([bigOverdue, smallNew], { rules, energy: "low" })).toEqual([
      "S-small",
      "B-big",
    ]);
    // no energy word — the overdue item still leads
    expect(ids([bigOverdue, smallNew], { rules })).toEqual(["B-big", "S-small"]);
  });

  it("parked_started lifts a started item parked back to a pre-work status", () => {
    const parked = item("K-parked", "todo", {
      started: true,
      created: "2026-12-05T00:00:00Z",
    });
    const plain = item("P-old", "todo", { created: "2026-11-01T00:00:00Z" });
    expect(ids([plain, parked])).toEqual(["K-parked", "P-old"]);
    const pick = pickNow([parked], { now: NOW });
    expect(pick!.reason).toMatch(/Parked half done\./);
    // started but actively in progress is not "parked"
    const doing = item("K-doing", "doing", { started: true });
    expect(ids([doing, plain])).toEqual(["P-old", "K-doing"]);
    // a plain hold with no started mark does not match either
    const hold = item("K-hold", "hold");
    expect(ids([hold, plain])).toEqual(["P-old", "K-hold"]);
  });

  it("age breaks the tie — the oldest open item wins", () => {
    const older = item("A-old", "todo", { created: "2026-11-01T00:00:00Z" });
    const newer = item("B-new", "todo", { created: "2026-12-04T00:00:00Z" });
    expect(ids([newer, older])).toEqual(["A-old", "B-new"]);
    const pick = pickNow([newer, older], { now: NOW });
    expect(pick).toMatchObject({ id: "A-old", reason: "Oldest open item." });
  });

  it("a pack's own now: list overrides the default order", () => {
    const ageFirst = { ...PACK, now: ["age", "overdue"] as NowRule[] } as Pack;
    const overdueNew = item(
      "O-new",
      "todo",
      { due: "2026-12-04", created: "2026-12-04T00:00:00Z" },
      ageFirst,
    );
    const plainOld = item("P-old", "todo", { created: "2026-11-01T00:00:00Z" }, ageFirst);
    // age leads: the older plain item beats the newer overdue one
    expect(ids([overdueNew, plainOld], { pack: ageFirst })).toEqual(["P-old", "O-new"]);
    // the default order would have picked the overdue item
    expect(ids([overdueNew, plainOld], { rules: DEFAULT_NOW_RULES })).toEqual([
      "O-new",
      "P-old",
    ]);
  });

  it("an empty bank answers undefined", () => {
    expect(pickNow([], { now: NOW })).toBeUndefined();
    expect(rankNow([], { now: NOW })).toEqual([]);
  });
});

describe("now: priority, start_on and depends_on (TE-0648)", () => {
  /** the test pack plus a string-enum priority field (the Focus shape) */
  const PACK_PRIO = {
    ...PACK,
    fields: {
      priority: { kind: "enum", values: ["now", "soon", "later"], optional: true, default: "soon" },
    },
  } as unknown as Pack;

  const rules: NowRule[] = ["priority", "start_on", "overdue", "due_today", "age"];

  it("priority ranks by the pack's enum order — now before soon before later", () => {
    const later = item("L-later", "todo", { priority: "later" }, PACK_PRIO);
    const soon = item("S-soon", "todo", { priority: "soon" }, PACK_PRIO);
    const now = item("N-now", "todo", { priority: "now" }, PACK_PRIO);
    expect(ids([later, soon, now], { rules })).toEqual(["N-now", "S-soon", "L-later"]);
    const pick = pickNow([now], { now: NOW, rules });
    expect(pick!.reason).toBe("Priority now.");
  });

  it("an absent priority reads the field's declared default — soon", () => {
    const later = item("L-later", "todo", { priority: "later" }, PACK_PRIO);
    const plain = item("P-plain", "todo", {}, PACK_PRIO);
    const now = item("N-now", "todo", { priority: "now" }, PACK_PRIO);
    expect(ids([later, plain, now], { rules })).toEqual(["N-now", "P-plain", "L-later"]);
  });

  it("a number priority ranks by value — the Forge shape", () => {
    const high = item("H-1", "todo", { priority: 1 });
    const low = item("L-4", "todo", { priority: 4 });
    expect(ids([low, high], { rules })).toEqual(["H-1", "L-4"]);
  });

  it("a start_on still ahead keeps the item out of the pick", () => {
    const future = item("F-future", "todo", { start_on: "2026-12-10", priority: "now" }, PACK_PRIO);
    const plain = item("P-plain", "todo", { priority: "later" }, PACK_PRIO);
    expect(ids([future, plain], { rules })).toEqual(["P-plain"]);
    // an arrived or today's start stays in
    const started = item("S-started", "todo", { start_on: "2026-12-05" }, PACK_PRIO);
    expect(ids([started, plain], { rules })).toEqual(["S-started", "P-plain"]);
    // start_on not in the rules — no filter at all
    expect(ids([future, plain], { rules: ["priority", "age"] })).toEqual([
      "F-future",
      "P-plain",
    ]);
  });

  it("an open depends_on keeps the item out of the pick", () => {
    const blocked = item("B-blocked", "todo", { priority: "now" }, PACK_PRIO);
    blocked.deps_open = true;
    const free = item("F-free", "todo", { priority: "later" }, PACK_PRIO);
    free.deps_open = false;
    expect(ids([blocked, free], { rules })).toEqual(["F-free"]);
    expect(pickNow([blocked], { now: NOW, rules })).toBeUndefined();
    // absent means not checked — the item stays
    const unchecked = item("U-un", "todo", {}, PACK_PRIO);
    expect(ids([unchecked, free], { rules })).toEqual(["U-un", "F-free"]);
  });

  it("the pick carries the candidate's meta for the caller to show", () => {
    const pick = pickNow([item("A", "todo", { priority: "now" }, PACK_PRIO)], {
      now: NOW,
      rules,
    });
    expect(pick!.meta.priority).toBe("now");
  });
});
