import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/item-actions.js is a plain ES module (no types) — vitest imports it as-is
import { dispatchLever } from "../web/item-actions.js";

const here = dirname(fileURLToPath(import.meta.url));

const item = (status: string, over: Record<string, unknown> = {}) => ({
  meta: { id: "GL-0001", status, ...over },
});

describe("item-actions module", () => {
  it("imports nothing from preact or the DOM", () => {
    const source = readFileSync(join(here, "../web/item-actions.js"), "utf8");
    expect(source).not.toMatch(/from\s+["']preact/);
    expect(source).not.toMatch(/require\(["']preact/);
    for (const dom of ["document", "window", "HTMLElement"]) {
      expect(source).not.toMatch(new RegExp(`\\b${dom}\\b`));
    }
  });
});

describe("dispatchLever — the Dispatch review button (TE-0277)", () => {
  it("an unreviewed in_review item shows the Dispatch review button", () => {
    expect(dispatchLever(item("in_review"))).toBe("review");
    // a submitter's claim on the item does not hide it
    expect(dispatchLever({ ...item("in_review"), claim: { holder: "a@b#1" } })).toBe("review");
  });

  it("the button is hidden once a review session runs for the item", () => {
    expect(dispatchLever(item("in_review"), true)).toBe(null);
  });

  it("the button is hidden once an ai_review exists", () => {
    const reviewed = item("in_review", {
      ai_review: { verdict: "issues", reviewed_by: "r@b#1", reviewed_at: "x" },
    });
    expect(dispatchLever(reviewed)).toBe(null);
    expect(dispatchLever(reviewed, false)).toBe(null);
  });

  it("a pushed in_review item shows the same unpush toggle as a pushed ready one", () => {
    const pushed = { dispatch_push: { at: "x" } };
    expect(dispatchLever(item("in_review", pushed))).toBe("unpush");
    expect(dispatchLever(item("ready", pushed))).toBe("unpush");
    // pushed still wins over a running review session
    expect(dispatchLever(item("in_review", pushed), true)).toBe("unpush");
  });

  it("a ready item keeps its old behaviour: push when unclaimed, hidden when claimed", () => {
    expect(dispatchLever(item("ready"))).toBe("push");
    expect(dispatchLever({ ...item("ready"), claim: { holder: "a@b#1" } })).toBe(null);
  });

  it("other statuses show no lever", () => {
    for (const st of ["draft", "in_progress", "waiting", "hold", "done", "dropped"]) {
      expect(dispatchLever(item(st)), st).toBe(null);
    }
  });
});
