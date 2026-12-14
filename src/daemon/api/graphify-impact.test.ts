import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { WorkspaceOps } from "./ops.js";
import { FakeClock } from "../../core/clock/clock.js";
import type { WorkspaceRuntime } from "../server/context.js";

/**
 * GF3 (TE-0750): Touches vs graphify impact. A fake `graphify` on PATH
 * answers every `affected` seed with the same two file:line rows — one
 * inside the fixture Touches, one outside. The graph itself is a stub
 * graphify-out/graph.json; only its presence matters.
 */

let home: string;
let plans: string;
let appDir: string;
let binDir: string;
let logFile: string;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let savedPath: string | undefined;
let savedLog: string | undefined;

const FAKE = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${GF_LOG:?}"
cat <<'OUT'
- caller [calls] src/caller.ts:10
- inner [calls] src/lib/inner.ts:5
OUT
exit 0
`;

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function item(id: string, status: string, body: string) {
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "items", "WS", `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n---\n\n${body}`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-gf3-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  appDir = join(root, "code", "app");
  const plainDir = join(root, "code", "plain");
  binDir = join(home, "bin");
  logFile = join(home, "gf-calls.log");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(appDir, "src", "lib"), { recursive: true });
  mkdirSync(join(appDir, "graphify-out"), { recursive: true });
  mkdirSync(join(plainDir, "src"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  writeFileSync(join(appDir, "graphify-out", "graph.json"), "{}");
  writeFileSync(join(appDir, "src", "lib.ts"), 'export function greet() {\n  return "hi";\n}\n');
  writeFileSync(join(appDir, "src", "lib", "inner.ts"), "export const inner = 1;\n");
  writeFileSync(join(plainDir, "src", "x.ts"), "export const x = 1;\n");
  writeFileSync(join(binDir, "graphify"), FAKE);
  chmodSync(join(binDir, "graphify"), 0o755);

  for (const dir of [appDir, plainDir]) {
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "t@t"]);
    git(dir, ["config", "user.name", "t"]);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-m", "init"]);
  }
  // the submit fixture's diff: a second commit adds a symbol to src/lib.ts
  writeFileSync(
    join(appDir, "src", "lib.ts"),
    'export function greet() {\n  return "hello";\n}\n\nexport function wave() {\n  return 1;\n}\n',
  );
  git(appDir, ["add", "-A"]);
  git(appDir, ["commit", "-m", "change lib"]);
  const head = git(appDir, ["rev-parse", "HEAD"]).trim();

  writeFileSync(
    join(plans, "workspace.yaml"),
    [
      "name: ws",
      "prefix: WS",
      "domains:",
      "  teamengage: { keywords: [teamengage] }",
      "  build: {}",
      "resources:",
      "  app: { kind: git, path: code/app, worktree: false }",
      "  plain: { kind: git, path: code/plain, worktree: false }",
      "",
    ].join("\n"),
  );

  item(
    "WS-0100",
    "ready",
    "## Summary\nx\n\n**Touches:** app: src/lib.ts; app: src/lib/**\n",
  );

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test", new FakeClock());
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, new FakeClock());
  ops = new WorkspaceOps(wsr, sessions, undefined, home, new FakeClock());

  savedPath = process.env.PATH;
  savedLog = process.env.GF_LOG;
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  process.env.GF_LOG = logFile;
  // expose the fixture head sha to the tests through a file — the sha is
  // only known after the repo commits above
  writeFileSync(join(home, "head.sha"), head);
});

afterAll(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedLog === undefined) delete process.env.GF_LOG;
  else process.env.GF_LOG = savedLog;
  rmSync(home, { recursive: true, force: true });
});

describe("propose impact hint (GF3)", () => {
  it("names an impacted file outside Touches; the propose still succeeds", async () => {
    const r = await ops.propose(
      [
        {
          title: "gf3 propose fixture",
          touches: ["app: src/lib/**"],
          domains: ["teamengage"],
        },
      ],
      "human",
    );
    expect(r.ids).toHaveLength(1);
    expect(r.impact).toHaveLength(1);
    expect(r.impact![0]).toContain(r.ids[0]);
    expect(r.impact![0]).toContain("app:src/caller.ts");
    // the covered file is not named
    expect(r.impact![0]).not.toContain("src/lib/inner.ts");
  });

  it("a repo with no graph.json gives no hint", async () => {
    const r = await ops.propose(
      [
        {
          title: "gf3 plain repo fixture",
          touches: ["plain: src/**"],
          domains: ["teamengage"],
        },
      ],
      "human",
    );
    expect(r.ids).toHaveLength(1);
    expect(r.impact ?? []).toHaveLength(0);
  });
});

describe("submit impact warning (GF3)", () => {
  it("warns once, names the outside caller, records it, and still submits", async () => {
    const head = readFileSync(join(home, "head.sha"), "utf8").trim();
    const s = sessions.hello("gf3submit");
    await ops.claim("WS-0100", s);
    const r = await ops.submit("WS-0100", s, {
      summary: "changed lib.ts",
      commits: [`app@${head}`],
    });
    const impactWarns = (r.warnings ?? []).filter((w) => w.startsWith("graphify impact:"));
    expect(impactWarns).toHaveLength(1);
    expect(impactWarns[0]).toContain("app:src/caller.ts");
    expect(impactWarns[0]).not.toContain("src/lib/inner.ts");
    expect(ops.index.get("WS-0100")!.meta.status).toBe("in_review");

    const file = readFileSync(join(plans, "items", "WS", "WS-0100.md"), "utf8");
    expect(file).toContain("graphify impact:");
    expect(file).toContain("app:src/caller.ts");

    // the diff's changed symbol was the seed: src/lib.ts::wave
    const calls = readFileSync(logFile, "utf8");
    expect(calls).toContain("affected src/lib.ts::wave");
  });
});
