import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedFileSymbols,
  expandTouchSeeds,
  impactedOutsideScope,
  normGraphPath,
} from "./impact.js";

describe("normGraphPath", () => {
  it("strips repo dir, ./ and backslashes", () => {
    expect(normGraphPath("./src/a.ts")).toBe("src/a.ts");
    expect(normGraphPath("/repo/src/a.ts", "/repo")).toBe("src/a.ts");
    expect(normGraphPath("src\\a.ts")).toBe("src/a.ts");
  });
});

describe("expandTouchSeeds", () => {
  it("expands a glob under its literal prefix and skips heavy dirs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "te-gf-seeds-"));
    try {
      mkdirSync(join(dir, "src", "lib"), { recursive: true });
      mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
      writeFileSync(join(dir, "src", "a.ts"), "");
      writeFileSync(join(dir, "src", "lib", "b.ts"), "");
      writeFileSync(join(dir, "src", "lib", "c.md"), "");
      writeFileSync(join(dir, "node_modules", "x", "d.ts"), "");
      expect(await expandTouchSeeds(dir, "src/**")).toEqual([
        "src/a.ts",
        "src/lib/b.ts",
        "src/lib/c.md",
      ]);
      expect(await expandTouchSeeds(dir, "src/lib/*.ts")).toEqual(["src/lib/b.ts"]);
      expect(await expandTouchSeeds(dir, "src/a.ts")).toEqual(["src/a.ts"]);
      expect(await expandTouchSeeds(dir, "missing/**")).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("changedFileSymbols", () => {
  const patch = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,3 +1,5 @@",
    " export function keep() {",
    "+export function added() {",
    "+  return 1;",
    "+}",
    "+",
    "+export class Thing {",
    "+  async run(x: number): void {",
    "+  }",
    "+}",
    "diff --git a/src/gone.ts b/src/gone.ts",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-export const gone = 1;",
    "",
  ].join("\n");

  it("collects keyword defs and method defs per changed file", () => {
    const m = changedFileSymbols(patch);
    expect(m.get("src/a.ts")).toEqual(
      expect.arrayContaining(["added", "Thing", "run"]),
    );
    // 'keep' is context, not a change — only added/removed lines count
    expect(m.get("src/a.ts")).not.toContain("keep");
    expect(m.get("src/gone.ts")).toEqual(["gone"]);
  });

  it("a file with no symbol lines maps to an empty list", () => {
    const m = changedFileSymbols(
      ["--- a/src/x.ts", "+++ b/src/x.ts", "@@ -1 +1 @@", "-old", "+new", ""].join("\n"),
    );
    expect(m.get("src/x.ts")).toEqual([]);
  });
});

describe("impactedOutsideScope", () => {
  it("keeps only files no same-repo Touch covers", () => {
    const allowed = [
      { repo: "app", path: "src/lib/**" },
      { repo: "app", path: "src/top.ts" },
      { repo: "other", path: "src/caller.ts" },
    ];
    const out = impactedOutsideScope(
      ["src/caller.ts", "src/lib/inner.ts", "src/top.ts", "./src/misc.ts"],
      "app",
      allowed,
      "/repo",
    );
    expect(out).toEqual(["app:src/caller.ts", "app:src/misc.ts"]);
  });
});
