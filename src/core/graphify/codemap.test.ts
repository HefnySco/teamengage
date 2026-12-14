import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCodeMap,
  codeMapLines,
  isTestFile,
  touchCoversFile,
  type CodeMap,
} from "./codemap.js";

/**
 * GF4 codemap tests — a fake graphify-out/graph.json in a tmp repo stands
 * in for a real graph: symbol nodes carry source_file/source_location,
 * `calls` links carry the caller's file and line.
 */

let home: string;
let repo: string;

const node = (id: string, file: string, line: number, label = id, extra: object = {}) => ({
  id,
  label,
  source_file: file,
  source_location: `L${line}`,
  _callable: true,
  ...extra,
});
const link = (source: string, target: string, file: string, line: number, relation = "calls") => ({
  source,
  target,
  relation,
  source_file: file,
  source_location: `L${line}`,
});

function writeGraph(nodes: object[], links: object[]) {
  mkdirSync(join(repo, "graphify-out"), { recursive: true });
  writeFileSync(join(repo, "graphify-out", "graph.json"), JSON.stringify({ nodes, links }));
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-codemap-"));
  repo = join(home, "repo");
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("touchCoversFile", () => {
  it("matches exact paths, directory prefixes and globs", () => {
    expect(touchCoversFile("src/foo.ts", "src/foo.ts")).toBe(true);
    expect(touchCoversFile("src", "src/foo.ts")).toBe(true);
    expect(touchCoversFile("src/**", "src/deep/x.ts")).toBe(true);
    expect(touchCoversFile("src/*.ts", "src/x.ts")).toBe(true);
    expect(touchCoversFile("src", "srcfile.ts")).toBe(false);
    expect(touchCoversFile("src", "other/x.ts")).toBe(false);
    expect(touchCoversFile("TBD", "src/x.ts")).toBe(false);
  });
});

describe("isTestFile", () => {
  it("names the common test shapes", () => {
    for (const f of [
      "src/foo.test.ts",
      "src/foo.spec.ts",
      "tests/foo.ts",
      "src/tests/foo.ts",
      "src/__tests__/foo.ts",
      "pkg/foo_test.go",
      "test_foo.py",
    ]) {
      expect(isTestFile(f), f).toBe(true);
    }
    for (const f of ["src/foo.ts", "src/contest/x.ts", "testsuite.ts"]) {
      expect(isTestFile(f), f).toBe(false);
    }
  });
});

describe("buildCodeMap", () => {
  it("returns undefined without a graph.json", async () => {
    expect(await buildCodeMap("repo", join(home, "empty"), ["src"])).toBeUndefined();
  });

  it("maps symbols, outside callers and test files of the touched paths", async () => {
    writeGraph(
      [
        node("f1", "src/core/foo.ts", 1, "foo.ts", { _callable: false, source_location: "L1" }),
        node("s1", "src/core/foo.ts", 10, "alpha"),
        node("s2", "src/core/foo.ts", 20, "beta"),
        node("s3", "src/core/util.ts", 5, "delta"),
        node("u1", "src/web/ui.ts", 7, "epsilon"),
        node("u2", "src/api/handler.ts", 3, "zeta"),
        node("u3", "src/core/internal.ts", 8, "iota"),
        node("u4", "src/core/foo.test.ts", 4, "testfoo"),
        node("u5", "tests/integration.test.ts", 6, "inttest"),
      ],
      [
        link("u1", "s1", "src/web/ui.ts", 30),
        link("u2", "s1", "src/api/handler.ts", 12),
        link("u3", "s1", "src/core/internal.ts", 44), // inside Touches — not an outside caller
        link("u4", "s2", "src/core/foo.test.ts", 8),
        link("u5", "s3", "tests/integration.test.ts", 20),
        link("s1", "s2", "src/core/foo.ts", 15), // in-file call — inside Touches
      ],
    );
    const map = await buildCodeMap("mapped", repo, ["src/core/**"]);
    expect(map).toBeDefined();
    expect(map!.repo).toBe("mapped");
    // main symbols first by in-degree; the test and internal files are
    // inside Touches, so their own symbols map too
    expect(map!.symbols.map((s) => s.name)).toEqual(["alpha", "beta", "delta", "testfoo", "iota"]);
    expect(map!.symbols[0]).toMatchObject({ file: "src/core/foo.ts", line: 10, callers: 3 });
    // callers outside Touches only — internal.ts, foo.ts and foo.test.ts stay out
    expect(map!.callers).toEqual([
      { file: "src/api/handler.ts", line: 12, symbol: "alpha" },
      { file: "src/web/ui.ts", line: 30, symbol: "alpha" },
      { file: "tests/integration.test.ts", line: 20, symbol: "delta" },
    ]);
    // test files calling a mapped symbol, wherever they live
    expect(map!.tests).toEqual(["src/core/foo.test.ts", "tests/integration.test.ts"]);
  });

  it("returns undefined when no touched file holds a symbol", async () => {
    expect(await buildCodeMap("mapped", repo, ["docs/**"])).toBeUndefined();
  });
});

describe("codeMapLines", () => {
  const map: CodeMap = {
    repo: "mapped",
    symbols: [
      { file: "src/a.ts", line: 1, name: "one", callers: 3 },
      { file: "src/a.ts", line: 2, name: "two", callers: 1 },
    ],
    callers: [
      { file: "src/x.ts", line: 9, symbol: "one" },
      { file: "src/y.ts", line: 4, symbol: "two" },
    ],
    tests: ["src/a.test.ts"],
  };

  it("the default block is a few capped lines with a more= hint", () => {
    const lines = codeMapLines(map, "WS-0001");
    expect(lines[0]).toBe("code map mapped (graphify):");
    expect(lines.join("\n")).toContain("src/a.ts:1 one");
    expect(lines.join("\n")).toContain("src/x.ts:9→one");
    expect(lines.join("\n")).toContain("src/a.test.ts");
    expect(lines.length).toBeLessThanOrEqual(15);
  });

  it("full mode prints every entry, one per line", () => {
    const lines = codeMapLines(map, "WS-0001", true);
    expect(lines).toContain("    src/a.ts:1 one");
    expect(lines).toContain("    src/x.ts:9 calls one");
    expect(lines).toContain("    src/a.test.ts");
    expect(lines.join("\n")).not.toContain("more=codemap");
  });

  it("over the per-section share the default counts the fold", () => {
    const big: CodeMap = {
      ...map,
      symbols: Array.from({ length: 9 }, (_, i) => ({
        file: "src/a.ts",
        line: i + 1,
        name: `s${i}`,
        callers: 0,
      })),
    };
    const lines = codeMapLines(big, "WS-0001");
    const text = lines.join("\n");
    expect(text).toContain("(+3)");
    expect(text).toContain("brief WS-0001 more=codemap");
    expect(codeMapLines(big, "WS-0001", true).filter((l) => l.startsWith("    src/a.ts")).length).toBe(9);
  });
});
