import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findGraphify,
  graphJsonPath,
  hasGraph,
  parseGraphifyRows,
  graphifyLookup,
  graphifyUpdate,
} from "./graphify.js";

/**
 * GF2 adapter tests — a fake `graphify` shell script on PATH stands in for
 * the real CLI; it records its argv and answers canned output.
 */

let home: string;
let binDir: string;
let repo: string;
let logFile: string;

const FAKE = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${GF_LOG:?}"
if [ "$1" = "update" ]; then
  exit "\${GF_UPDATE_RC:-0}"
fi
cat <<'OUT'
src/foo.ts:12  function foo() {
  src/bar.ts:40  function bar() {
affected note: see docs/guide.md:7 for details
- Seed [calls] src/baz.ts:L9
not found: nothing matched
OUT
exit "\${GF_LOOKUP_RC:-0}"
`;

function env(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { PATH: `${binDir}:${process.env.PATH ?? ""}`, GF_LOG: logFile, ...extra };
}

function logged(): string[] {
  try {
    return readFileSync(logFile, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-gf-"));
  binDir = join(home, "bin");
  repo = join(home, "repo");
  logFile = join(home, "calls.log");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(repo, "graphify-out"), { recursive: true });
  writeFileSync(join(repo, "graphify-out", "graph.json"), "{}");
  writeFileSync(join(binDir, "graphify"), FAKE);
  chmodSync(join(binDir, "graphify"), 0o755);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

beforeEach(() => rmSync(logFile, { force: true }));

describe("findGraphify", () => {
  it("finds an executable graphify on PATH", async () => {
    expect(await findGraphify(env())).toBe(join(binDir, "graphify"));
  });
  it("returns undefined when PATH has no graphify", async () => {
    expect(await findGraphify({ PATH: join(home, "empty") })).toBeUndefined();
    expect(await findGraphify({ PATH: "" })).toBeUndefined();
  });
  it("skips a non-executable file named graphify", async () => {
    const d = join(home, "noexec");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "graphify"), "#!/bin/sh\n");
    chmodSync(join(d, "graphify"), 0o644);
    expect(await findGraphify({ PATH: d })).toBeUndefined();
  });
});

describe("hasGraph / graphJsonPath", () => {
  it("is true only when graphify-out/graph.json exists", () => {
    expect(graphJsonPath(repo)).toBe(join(repo, "graphify-out", "graph.json"));
    expect(hasGraph(repo)).toBe(true);
    expect(hasGraph(home)).toBe(false);
    const partial = join(home, "partial");
    mkdirSync(join(partial, "graphify-out"), { recursive: true }); // dir but no graph.json
    expect(hasGraph(partial)).toBe(false);
  });
});

describe("parseGraphifyRows", () => {
  it("parses file:line rows and skips prose", () => {
    const rows = parseGraphifyRows(
      [
        "src/foo.ts:12  function foo() {",
        "  src/bar.ts:40  function bar() {",
        "affected note: see docs/guide.md:7 for details",
        "- Seed [calls] src/baz.ts:L9",
        "not found: no symbol matching 'x'",
        "rg agrees",
        "src/foo.ts:12  function foo() {", // exact duplicate dropped
      ].join("\n"),
    );
    expect(rows).toEqual([
      { file: "src/foo.ts", line: 12, text: "src/foo.ts:12  function foo() {" },
      { file: "src/bar.ts", line: 40, text: "src/bar.ts:40  function bar() {" },
      {
        file: "docs/guide.md",
        line: 7,
        text: "affected note: see docs/guide.md:7 for details",
      },
      { file: "src/baz.ts", line: 9, text: "- Seed [calls] src/baz.ts:L9" },
    ]);
  });
});

describe("graphifyLookup", () => {
  it("runs the lookup with --graph and returns parsed rows", async () => {
    const r = await graphifyLookup(repo, ["def", "foo"], { env: env() });
    expect(r.available).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.rows.map((x) => `${x.file}:${x.line}`)).toEqual([
      "src/foo.ts:12",
      "src/bar.ts:40",
      "docs/guide.md:7",
      "src/baz.ts:9",
    ]);
    expect(logged()).toEqual([`def foo --graph ${graphJsonPath(repo)}`]);
  });
  it("returns an empty result with no binary on PATH", async () => {
    const r = await graphifyLookup(repo, ["def", "foo"], { env: { PATH: join(home, "empty") } });
    expect(r).toEqual({ available: false, rows: [] });
  });
  it("returns an empty result when the repo has no graph.json", async () => {
    const r = await graphifyLookup(home, ["def", "foo"], { env: env() });
    expect(r).toEqual({ available: false, rows: [] });
  });
  it("keeps parsed rows and reports the error on a non-zero exit", async () => {
    const r = await graphifyLookup(repo, ["callers", "foo"], { env: env({ GF_LOOKUP_RC: "1" }) });
    expect(r.available).toBe(true);
    expect(r.code).toBe(1);
    expect(r.error).toBeTruthy();
    expect(r.rows.length).toBeGreaterThan(0);
  });
});

describe("graphifyUpdate", () => {
  it("runs graphify update <repo>", async () => {
    const r = await graphifyUpdate(repo, { env: env() });
    expect(r).toEqual({ ran: true, ok: true });
    expect(logged()).toEqual([`update ${repo}`]);
  });
  it("reports a failed update without throwing", async () => {
    const r = await graphifyUpdate(repo, { env: env({ GF_UPDATE_RC: "1" }) });
    expect(r.ran).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });
  it("does not run without a binary or a graph.json", async () => {
    expect(await graphifyUpdate(repo, { env: { PATH: join(home, "empty") } })).toEqual({ ran: false });
    expect(await graphifyUpdate(home, { env: env() })).toEqual({ ran: false });
    expect(logged()).toEqual([]); // nothing ran
  });
});
