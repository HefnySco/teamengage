import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/advice.js is a plain ES module (no types) — vitest imports it as-is
import {
  adviceGroups,
  batchBody,
  batchRecs,
  defaultChecked,
  lastRunAt,
  rowApply,
  rowLabel,
  staleRun,
  LESSON_OPS,
} from "../web/advice.js";

const here = dirname(fileURLToPath(import.meta.url));

const rec = (item: string, action: string, risk: string, extra: Record<string, unknown> = {}) => ({
  item,
  action,
  plain: `do ${item}`,
  reason: "because",
  risk,
  by: "adv@test#1",
  machine: "test",
  at: "2026-11-29T10:00:00Z",
  status: "ready",
  version: 1,
  ...extra,
});

describe("advice module", () => {
  it("exports pure functions and imports nothing from preact or the DOM", () => {
    for (const f of [adviceGroups, batchBody, batchRecs, defaultChecked, lastRunAt, rowApply, rowLabel, staleRun]) {
      expect(typeof f).toBe("function");
    }
    const source = readFileSync(join(here, "../web/advice.js"), "utf8");
    expect(source).not.toMatch(/from\s+["']preact/);
    expect(source).not.toMatch(/require\(["']preact/);
    for (const dom of ["document", "window", "HTMLElement"]) {
      expect(source).not.toMatch(new RegExp(`\\b${dom}\\b`));
    }
  });

  it("orders groups like te advise and labels approve_plan/unflag_drop", () => {
    const groups = adviceGroups({
      unflag_drop: [rec("A-1", "unflag_drop", "low")],
      answer: [rec("A-2", "answer", "medium", { option: "yes" })],
      accept: [rec("A-3", "accept", "low")],
      drop: [rec("A-4", "drop", "high")],
      approve_plan: [rec("A-5", "approve_plan", "low")],
      hold: [rec("A-6", "hold", "low")],
    });
    expect(groups.map((g) => g.action)).toEqual([
      "accept",
      "approve_plan",
      "drop",
      "answer",
      "unflag_drop",
      "hold",
    ]);
    expect(groups.map((g) => g.label)).toEqual([
      "accept",
      "approve",
      "drop",
      "answer",
      "keep",
      "hold",
    ]);
    expect(groups.map((g) => g.op)).toEqual([
      "accept",
      "approve",
      "drop",
      "answer",
      null,
      null,
    ]);
  });

  it("checks low-risk lines only — medium and high stay off by default", () => {
    expect(defaultChecked(rec("A-1", "accept", "low"))).toBe(true);
    expect(defaultChecked(rec("A-2", "accept", "medium"))).toBe(false);
    expect(defaultChecked(rec("A-3", "accept", "high"))).toBe(false);
  });

  it("batchBody sends the checked ids, and {id, option} pairs for answer", () => {
    const checked = (r: { risk: string }) => r.risk === "low";
    const accept = {
      action: "accept",
      label: "accept",
      op: "accept",
      records: [rec("A-1", "accept", "low"), rec("A-2", "accept", "high")],
    };
    expect(batchBody(accept, checked)).toEqual({ op: "accept", ids: ["A-1"] });
    const answer = {
      action: "answer",
      label: "answer",
      op: "answer",
      records: [
        rec("A-3", "answer", "low", { option: "yes" }),
        rec("A-4", "answer", "high", { option: "no" }),
      ],
    };
    expect(batchBody(answer, checked)).toEqual({
      op: "answer",
      pairs: [{ id: "A-3", option: "yes" }],
    });
  });

  it("the lessons group carries one batch op per action (TE-0427)", () => {
    const groups = adviceGroups({
      accept: [rec("A-1", "accept", "low")],
      lessons: [
        rec("lesson:1", "merge", "low", { option: "#test:1", n: 1, domain: "test", text: "t1" }),
        rec("lesson:2", "accept", "low", { n: 2, domain: "test", text: "t2" }),
        rec("lesson:3", "drop", "medium", { n: 3, domain: "test", text: "t3" }),
      ],
    });
    const lessons = groups.find((g) => g.action === "lessons")!;
    expect(lessons.label).toBe("lessons");
    expect(lessons.op).toBeNull();
    expect(lessons.ops).toEqual(LESSON_OPS);
    expect(lessons.ops.map((o) => o.op)).toEqual(["lesson_accept", "lesson_merge", "lesson_drop"]);
    // the group orders after the known item actions
    expect(groups.map((g) => g.action)).toEqual(["accept", "lessons"]);
  });

  it("a lessons batch button sends only the checked lines advised its action", () => {
    const checked = (r: { risk: string }) => r.risk === "low";
    const lessons = {
      action: "lessons",
      label: "lessons",
      op: null,
      ops: LESSON_OPS,
      records: [
        rec("lesson:1", "merge", "low", { option: "#test:1" }),
        rec("lesson:2", "accept", "low"),
        rec("lesson:3", "drop", "low"),
      ],
    };
    // an action button applies its op to the checked lines it was advised
    // for — 'accept' never touches a line advised merge or drop
    expect(batchBody(lessons, checked, "lesson_accept")).toEqual({
      op: "lesson_accept",
      ids: ["lesson:2"],
    });
    expect(batchBody(lessons, checked, "lesson_drop")).toEqual({
      op: "lesson_drop",
      ids: ["lesson:3"],
    });
    // merge sends pairs — the advised target line rides as the option
    expect(batchBody(lessons, checked, "lesson_merge")).toEqual({
      op: "lesson_merge",
      pairs: [{ id: "lesson:1", option: "#test:1" }],
    });
    // the same filter feeds the button count
    expect(batchRecs(lessons, checked, "lesson_accept").map((r) => r.item)).toEqual(["lesson:2"]);
    // a group without ops keeps the single-op shape
    expect(batchBody({ ...lessons, op: "lesson_accept" }, checked)).toEqual({
      op: "lesson_accept",
      ids: ["lesson:2"],
    });
  });

  it("lastRunAt is the newest record time; staleRun trips past 24h", () => {
    const api = {
      accept: [
        rec("A-1", "accept", "low", { at: "2026-11-28T10:00:00Z" }),
        rec("A-2", "accept", "low", { at: "2026-11-29T10:00:00Z" }),
      ],
      drop: [rec("A-3", "drop", "low", { at: "2026-11-27T10:00:00Z" })],
    };
    expect(lastRunAt(api)).toBe("2026-11-29T10:00:00Z");
    expect(lastRunAt({})).toBeUndefined();
    const now = Date.parse("2026-11-30T11:00:00Z");
    expect(staleRun("2026-11-29T10:00:00Z", now)).toBe(true);
    expect(staleRun("2026-11-30T10:30:00Z", now)).toBe(false);
    expect(staleRun(undefined, now)).toBe(false);
  });


  it("rowApply narrows the batch body to the one row (TE-0463)", () => {
    const accept = { action: "accept", label: "accept", op: "accept", records: [] };
    // a row accept is the human's one deliberate decision — the item
    // endpoint like the item page, not the gated batch auto-accept
    expect(rowApply(accept, rec("A-1", "accept", "low"))).toEqual({
      path: "/api/items/A-1/accept",
      body: {},
    });
    const approve = { action: "approve_plan", label: "approve", op: "approve", records: [] };
    expect(rowApply(approve, rec("A-2", "approve_plan", "low"))).toEqual({
      path: "/api/batch",
      body: { op: "approve", ids: ["A-2"] },
    });
    // a group with no batch op and no item endpoint gives no row apply
    const hold = { action: "hold", label: "hold", op: null, records: [] };
    expect(rowApply(hold, rec("A-3", "hold", "low"))).toBeNull();
    // a record with no item gives nothing either
    expect(rowApply(accept, { ...rec("A-1", "accept", "low"), item: undefined })).toBeNull();
  });

  it("rowApply sends the advised option as the answer text (TE-0463)", () => {
    const answer = { action: "answer", label: "answer", op: "answer", records: [] };
    expect(rowApply(answer, rec("A-4", "answer", "medium", { option: "yes" }))).toEqual({
      path: "/api/batch",
      body: { op: "answer", pairs: [{ id: "A-4", option: "yes" }] },
    });
    // no advised option — no button, the server would refuse the pair
    expect(rowApply(answer, rec("A-5", "answer", "medium"))).toBeNull();
  });

  it("rowApply maps a lesson row's action onto its lesson op (TE-0463)", () => {
    const lessons = { action: "lessons", label: "lessons", op: null, ops: LESSON_OPS, records: [] };
    expect(rowApply(lessons, rec("lesson:1", "accept", "low"))).toEqual({
      path: "/api/batch",
      body: { op: "lesson_accept", ids: ["lesson:1"] },
    });
    expect(rowApply(lessons, rec("lesson:2", "drop", "low"))).toEqual({
      path: "/api/batch",
      body: { op: "lesson_drop", ids: ["lesson:2"] },
    });
    // merge carries the row's option as the target line
    expect(rowApply(lessons, rec("lesson:3", "merge", "low", { option: "#test:4" }))).toEqual({
      path: "/api/batch",
      body: { op: "lesson_merge", pairs: [{ id: "lesson:3", option: "#test:4" }] },
    });
    // an action the lessons group does not admit gives no apply
    expect(rowApply(lessons, rec("lesson:4", "hold", "low"))).toBeNull();
  });

  it("rowApply posts the item unflag endpoint for a keep row (TE-0463)", () => {
    const keep = { action: "unflag_drop", label: "keep", op: null, records: [] };
    expect(rowApply(keep, rec("A-6", "unflag_drop", "low"))).toEqual({
      path: "/api/items/A-6/unflag",
      body: {},
    });
  });

  it("rowLabel names the lesson row's own action, other rows the group label (TE-0463)", () => {
    const accept = { action: "accept", label: "accept", op: "accept", records: [] };
    expect(rowLabel(accept, rec("A-1", "accept", "low"))).toBe("accept");
    const approve = { action: "approve_plan", label: "approve", op: "approve", records: [] };
    expect(rowLabel(approve, rec("A-2", "approve_plan", "low"))).toBe("approve");
    const keep = { action: "unflag_drop", label: "keep", op: null, records: [] };
    expect(rowLabel(keep, rec("A-3", "unflag_drop", "low"))).toBe("keep");
    const lessons = { action: "lessons", label: "lessons", op: null, records: [] };
    expect(rowLabel(lessons, rec("lesson:1", "merge", "low"))).toBe("merge");
  });

  it("the app wires the row apply button (TE-0463)", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toContain("rowApply");
    expect(app).toContain("rowLabel");
    expect(app).toContain("applyOne");
  });

  it("the app counts each lessons button on its own action's checked lines", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toContain("batchRecs(g, checked, o.op)");
  });

  it("the app wires the advice route and page", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toMatch(/advice:\s*Advice/);
    expect(app).toMatch(/const Advice\s*=/);
    expect(app).toContain('"/api/advice"');
    expect(app).toContain('"/api/batch"');
  });
});
