import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
  readFileSync,
  accessSync,
  constants as fsConstants,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import type { WorkspaceRuntime } from "../server/context.js";
import { syncCode } from "./code.js";

/**
 * GF2: `te sync` refreshes graphify graphs. A fake `graphify` on PATH records
 * its calls; repos under test get graphify-out/graph.json where wanted.
 */

let home: string;
let binDir: string;
let logFile: string;
let origPath: string;

const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const ident = (cwd: string) => {
  g(cwd, "config", "user.email", "t@t");
  g(cwd, "config", "user.name", "t");
};

const FAKE = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${GF_LOG:?}"
exit "\${GF_UPDATE_RC:-0}"
`;

/** PATH entries that hold no graphify — git and friends still resolve. */
function pathWithoutGraphify(): string {
  return (origPath ?? "")
    .split(delimiter)
    .filter((d) => {
      try {
        accessSync(join(d, "graphify"), fsConstants.X_OK);
        return false;
      } catch {
        return true;
      }
    })
    .join(delimiter);
}

function logged(): string[] {
  try {
    return readFileSync(logFile, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** a synced repo: git init + one commit + origin bare remote */ function makeRepo(dir: string, withGraph: boolean): string {
  mkdirSync(dir, { recursive: true });
  g(dir, "init", "-q", "-b", "main");
  ident(dir);
  writeFileSync(join(dir, "a.txt"), "1\n");
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", "init");
  if (withGraph) {
    mkdirSync(join(dir, "graphify-out"), { recursive: true });
    writeFileSync(join(dir, "graphify-out", "graph.json"), "{}");
  }
  return dir;
}

async function workspace(top: string, yaml: string): Promise<WorkspaceRuntime> {
  const tasks = join(top, "Tasks");
  mkdirSync(join(tasks, ".teamengage", "items"), { recursive: true });
  writeFileSync(join(tasks, ".teamengage", "workspace.yaml"), yaml);
  const ws = resolveWorkspace(tasks, { home });
  const store = new PlansStore(ws, "w");
  await store.init();
  return { ws, store };
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-gfsync-"));
  binDir = join(home, "bin");
  logFile = join(home, "calls.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "graphify"), FAKE);
  chmodSync(join(binDir, "graphify"), 0o755);
  origPath = process.env.PATH ?? "";
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

beforeEach(() => {
  process.env.PATH = `${binDir}:${origPath}`;
  process.env.GF_LOG = logFile;
  process.env.GF_UPDATE_RC = "0";
  rmSync(logFile, { force: true });
});

afterEach(() => {
  process.env.PATH = origPath;
  delete process.env.GF_LOG;
  delete process.env.GF_UPDATE_RC;
});

describe("syncCode graphify refresh", () => {
  it("runs graphify update only for repos that have graphify-out/graph.json", async () => {
    const top = join(home, "basic");
    for (const name of ["graphed", "plain", "partial"]) {
      const repo = makeRepo(join(top, name), name === "graphed");
      if (name === "partial") {
        mkdirSync(join(repo, "graphify-out"), { recursive: true }); // dir, no graph.json
      }
      g(home, "init", "-q", "--bare", join(top, `${name}.git`));
      g(repo, "remote", "add", "origin", join(top, `${name}.git`));
    }
    const wsr = await workspace(top, 'name: g\nprefix: G\nrepos: ["../*"]\n');
    const reps = await syncCode(wsr, { home });
    const by = Object.fromEntries(reps.map((r) => [r.resource, r]));
    expect(by.graphed.graphify).toEqual(["graphify updated"]);
    expect(by.plain.graphify).toBeUndefined();
    expect(by.partial.graphify).toBeUndefined(); // never builds a first graph
    expect(logged()).toEqual([`update ${join(top, "graphed")}`]);
  });

  it("a failing graphify update is one report line and no problem", async () => {
    const top = join(home, "fails");
    const repo = makeRepo(join(top, "app"), true);
    g(home, "init", "-q", "--bare", join(top, "app.git"));
    g(repo, "remote", "add", "origin", join(top, "app.git"));
    const wsr = await workspace(top, 'name: f\nprefix: F\nrepos: ["../app"]\n');
    process.env.GF_UPDATE_RC = "1";
    const [r] = await syncCode(wsr, { home });
    expect(r.problems).toEqual([]);
    expect(r.graphify?.[0]).toMatch(/^graphify update failed: /);
  });

  it("dry run lists the repo it would update and runs nothing", async () => {
    const top = join(home, "dry");
    const repo = makeRepo(join(top, "app"), true);
    g(home, "init", "-q", "--bare", join(top, "app.git"));
    g(repo, "remote", "add", "origin", join(top, "app.git"));
    const wsr = await workspace(top, 'name: d\nprefix: D\nrepos: ["../app"]\n');
    const [r] = await syncCode(wsr, { home, dryRun: true });
    expect(r.graphify).toEqual(["[dry run] graphify update"]);
    expect(logged()).toEqual([]);
  });

  it("with graphify absent from PATH the report is unchanged", async () => {
    const top = join(home, "nobin");
    const repo = makeRepo(join(top, "app"), true);
    g(home, "init", "-q", "--bare", join(top, "app.git"));
    g(repo, "remote", "add", "origin", join(top, "app.git"));
    const wsr = await workspace(top, 'name: n\nprefix: N\nrepos: ["../app"]\n');
    process.env.PATH = pathWithoutGraphify();
    const [r] = await syncCode(wsr, { home });
    expect(r.graphify).toBeUndefined();
    expect(logged()).toEqual([]);
  });
});
