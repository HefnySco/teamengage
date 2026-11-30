import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/page-tools.js is a plain ES module (no types) — vitest imports it as-is
import { matchQuery } from "../web/page-tools.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("matchQuery (TE-0449): the plain page-search matcher", () => {
  it("every word of the query must hit the text", () => {
    expect(matchQuery("move the refresh button", "move button")).toBe(true);
    expect(matchQuery("move the refresh button", "move missing")).toBe(false);
    expect(matchQuery("one two", "two one")).toBe(true); // word order does not matter
  });

  it("case is ignored on both sides", () => {
    expect(matchQuery("Move the REFRESH Button", "move refresh")).toBe(true);
    expect(matchQuery("lower text only", "LOWER")).toBe(true);
  });

  it("an empty query matches all", () => {
    expect(matchQuery("anything", "")).toBe(true);
    expect(matchQuery("anything", "   ")).toBe(true);
    expect(matchQuery("anything")).toBe(true);
    expect(matchQuery("anything", null)).toBe(true);
  });

  it("a word is a substring hit, not a whole-token match", () => {
    expect(matchQuery("the toolbar", "tool")).toBe(true);
    expect(matchQuery("the toolbar", "tools")).toBe(false);
  });

  it("app.js imports the shared parts — no second copy stays", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toMatch(/import\s*\{[^}]*\bRefreshBtn\b[^}]*\bSearchBox\b[^}]*\bPageToolbar\b[^}]*\bmatchQuery\b[^}]*\}\s*from\s*"\.\/page-tools\.js"/);
    for (const name of ["RefreshBtn", "SearchBox", "RefreshIcon", "PageToolbar"]) {
      expect(app, `${name} must live in web/page-tools.js only`).not.toMatch(new RegExp(`const ${name}\\s*=`));
    }
  });
});
