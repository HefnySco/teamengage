import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/advice.js is a plain ES module (no types) — vitest imports it as-is
import {
  adviceGroups,
  batchBody,
  defaultChecked,
  lastRunAt,
  staleRun,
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
    for (const f of [adviceGroups, batchBody, defaultChecked, lastRunAt, staleRun]) {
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

  it("the app wires the advice route and page", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toMatch(/advice:\s*Advice/);
    expect(app).toMatch(/const Advice\s*=/);
    expect(app).toContain('"/api/advice"');
    expect(app).toContain('"/api/batch"');
  });
});
