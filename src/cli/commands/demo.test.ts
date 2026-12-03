import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import { demoCmd, listDemos } from "./demo.js";

/**
 * `te demo` (TE-0490): copies a repo demo into ~/.teamengage/demos, makes the
 * workspace and its seed repo git repos, registers only the demo workspace,
 * restarts a live daemon when a reset replaces the files under it, and prints
 * the team-page link. The daemon here is real enough to answer /health; its
 * workspace list is the list a full teamengaged would have loaded at start.
 */

let home: string;
let sourceRoot: string;
let cleanups: Array<() => Promise<void>>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "te-demo-home-"));
  sourceRoot = mkdtempSync(join(tmpdir(), "te-demo-src-"));
  cleanups = [];
});

afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  rmSync(home, { recursive: true, force: true });
  rmSync(sourceRoot, { recursive: true, force: true });
});

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((c: unknown) => ((out += String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => ((err += String(c)), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

function writeDemo(name: string, workspaceName = `demo_${name}`, items = 2): void {
  const root = join(sourceRoot, name);
  mkdirSync(join(root, "items", "DT"), { recursive: true });
  mkdirSync(join(root, "repo"), { recursive: true });
  writeFileSync(
    join(root, "workspace.yaml"),
    YAML.stringify({
      name: workspaceName,
      prefix: "DT",
      autonomy: "solo",
      resources: { code: { kind: "git", path: "repo" } },
    }),
  );
  for (let n = 1; n <= items; n++) {
    const id = `DT-000${n}`;
    writeFileSync(
      join(root, "items", "DT", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${id}\n`,
    );
  }
  writeFileSync(join(root, "repo", "package.json"), '{"name":"seed","type":"module"}\n');
}

function registry(): Record<string, { root: string }> {
  const path = join(home, ".teamengage", "workspaces.yaml");
  if (!existsSync(path)) return {};
  return (YAML.parse(readFileSync(path, "utf8"))?.workspaces ?? {}) as Record<string, { root: string }>;
}

function writeRegistry(entries: Record<string, { root: string }>): void {
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(join(home, ".teamengage", "workspaces.yaml"), YAML.stringify({ workspaces: entries }));
}

function itemCount(dest: string): number {
  const root = join(dest, "items", "DT");
  return existsSync(root) ? readdirSync(root).filter((f) => f.endsWith(".md")).length : 0;
}

interface FakeDaemon {
  start: () => Promise<{ port: number; token: string }>;
  restart: () => Promise<{ port: number; token: string }>;
  info: () => { port: number; token: string } | undefined;
  restarts: () => number;
}

async function fakeDaemon(): Promise<FakeDaemon> {
  let handle: DaemonHandle | undefined;
  let current: { port: number; token: string } | undefined;
  let restartCount = 0;
  const registryNames = () => Object.keys(registry());
  let loaded: string[] = [];
  const start = async () => {
    loaded = registryNames();
    handle = await startDaemon({ home, health: () => ({ workspaces: loaded }) });
    current = { port: handle.port, token: handle.token };
    return current;
  };
  const close = async () => {
    await handle?.close();
  };
  cleanups.push(close);
  return {
    start,
    restart: async () => {
      restartCount++;
      await handle?.close();
      return start();
    },
    info: () => current,
    restarts: () => restartCount,
  };
}

describe("te demo --list", () => {
  it("prints every demo folder that has a workspace.yaml", async () => {
    writeDemo("alpha");
    writeDemo("tasks");
    mkdirSync(join(sourceRoot, "not-a-demo"), { recursive: true });
    const r = await capture(() => demoCmd(["--list"], home, { sourceRoot }));
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toEqual(["alpha", "tasks"]);
    expect(listDemos(sourceRoot)).toEqual(["alpha", "tasks"]);
  });
});

describe("te demo start", () => {
  it("copies Tasks as tasks, initialises the repos, registers only the demo and prints the team link", async () => {
    writeDemo("tasks");
    const realRoot = join(home, "real-tasks");
    writeRegistry({ real_tasks: { root: realRoot } });
    const daemon = await fakeDaemon();
    let restartCalls = 0;
    const restart = async () => {
      restartCalls++;
      return daemon.restart();
    };

    const r = await capture(() =>
      demoCmd(["Tasks"], home, {
        sourceRoot,
        ensureDaemon: daemon.start,
        restartDaemon: restart,
      }),
    );

    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const dest = join(home, ".teamengage", "demos", "tasks");
    expect(existsSync(join(dest, "workspace.yaml"))).toBe(true);
    expect(YAML.parse(readFileSync(join(dest, "workspace.yaml"), "utf8")).autonomy).toBe("strict");
    expect(existsSync(join(dest, ".git"))).toBe(true);
    expect(existsSync(join(dest, "repo", ".git"))).toBe(true);
    expect(execFileSync("git", ["log", "--oneline"], { cwd: dest, encoding: "utf8" })).toContain("te demo: start tasks");
    expect(registry().real_tasks.root).toBe(realRoot);
    expect(registry().demo_tasks.root).toBe(dest);
    expect(Object.keys(registry()).sort()).toEqual(["demo_tasks", "real_tasks"]);
    expect(restartCalls).toBe(0); // no daemon was running: the first start loaded the finished registry
    expect(r.out).toContain(`demo 'tasks' ready at ${dest}`);
    expect(r.out).toContain("workspace 'demo_tasks' registered — 2 items");
    expect(r.out).toContain(`team page: http://127.0.0.1:${daemon.info()!.port}/ui?token=${daemon.info()!.token}#/team`);
    const health = (await fetch(`http://127.0.0.1:${daemon.info()!.port}/health`).then((x) => x.json())) as { workspaces: string[] };
    expect(health.workspaces).toContain("demo_tasks");
  });

  it("keeps the existing registry text outside the added demo entry", async () => {
    writeDemo("tasks");
    const realRoot = join(home, "real-tasks");
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    const registryPath = join(home, ".teamengage", "workspaces.yaml");
    const realLine = `  real_tasks: { root: ${realRoot} } # keep`;
    writeFileSync(registryPath, `# machine workspaces\nworkspaces:\n${realLine}\nother: true\n`);
    const daemon = await fakeDaemon();

    const r = await capture(() =>
      demoCmd(["tasks"], home, { sourceRoot, ensureDaemon: daemon.start, restartDaemon: daemon.restart }),
    );

    expect(r.code).toBe(0);
    const text = readFileSync(registryPath, "utf8");
    expect(text).toContain("# machine workspaces");
    expect(text).toContain(realLine);
    expect(text).toContain("other: true");
    expect(registry().real_tasks.root).toBe(realRoot);
    expect(registry().demo_tasks.root).toBe(join(home, ".teamengage", "demos", "tasks"));
  });

  it("reset recreates the copy, keeps the item count and reloads the live daemon", async () => {
    writeDemo("tasks");
    const daemon = await fakeDaemon();
    const deps = { sourceRoot, ensureDaemon: daemon.start, restartDaemon: daemon.restart };
    const first = await capture(() => demoCmd(["tasks"], home, deps));
    expect(first.code).toBe(0);
    const dest = join(home, ".teamengage", "demos", "tasks");
    const firstCount = itemCount(dest);
    writeFileSync(join(dest, "extra.txt"), "changed\n");

    const second = await capture(() => demoCmd(["tasks", "--reset"], home, deps));

    expect(second.err).toBe("");
    expect(second.code).toBe(0);
    expect(existsSync(join(dest, "extra.txt"))).toBe(false);
    expect(itemCount(dest)).toBe(firstCount);
    expect(itemCount(dest)).toBe(2);
    expect(daemon.restarts()).toBe(1);
    expect(registry().demo_tasks.root).toBe(dest);
  });

  it("refuses to replace an existing copy without --reset", async () => {
    writeDemo("tasks");
    const daemon = await fakeDaemon();
    const deps = { sourceRoot, ensureDaemon: daemon.start, restartDaemon: daemon.restart };
    expect((await capture(() => demoCmd(["tasks"], home, deps))).code).toBe(0);
    const second = await capture(() => demoCmd(["tasks"], home, deps));
    expect(second.code).toBe(1);
    expect(second.err).toContain("use --reset");
  });
});

describe("te demo safety", () => {
  it("refuses a demo folder that is itself a link", async () => {
    const outside = mkdtempSync(join(tmpdir(), "te-demo-linked-root-"));
    cleanups.push(async () => rmSync(outside, { recursive: true, force: true }));
    const wsPath = join(outside, "workspace.yaml");
    writeFileSync(wsPath, YAML.stringify({ name: "demo_tasks", prefix: "DT", autonomy: "solo" }));
    symlinkSync(outside, join(sourceRoot, "tasks"), "dir");
    const before = readFileSync(wsPath, "utf8");

    const r = await capture(() => demoCmd(["tasks"], home, { sourceRoot }));

    expect(r.code).toBe(1);
    expect(r.err).toContain("is a link");
    expect(existsSync(join(home, ".teamengage", "demos", "tasks"))).toBe(false);
    expect(readFileSync(wsPath, "utf8")).toBe(before);
  });

  it("refuses a workspace.yaml link before the copy can write its target", async () => {
    const root = join(sourceRoot, "tasks");
    mkdirSync(root, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "te-demo-linked-ws-"));
    cleanups.push(async () => rmSync(outside, { recursive: true, force: true }));
    const wsPath = join(outside, "workspace.yaml");
    writeFileSync(wsPath, YAML.stringify({ name: "demo_tasks", prefix: "DT", autonomy: "solo" }));
    symlinkSync(wsPath, join(root, "workspace.yaml"));
    const before = readFileSync(wsPath, "utf8");

    const r = await capture(() => demoCmd(["tasks"], home, { sourceRoot }));

    expect(r.code).toBe(1);
    expect(r.err).toContain("is a link");
    expect(existsSync(join(home, ".teamengage", "demos", "tasks"))).toBe(false);
    expect(readFileSync(wsPath, "utf8")).toBe(before);
  });

  it("does not initialise a seed repo through a symlink that leaves the demo copy", async () => {
    const root = join(sourceRoot, "tasks");
    mkdirSync(join(root, "items", "DT"), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "te-demo-outside-"));
    cleanups.push(async () => rmSync(outside, { recursive: true, force: true }));
    mkdirSync(join(outside, "repo"), { recursive: true });
    writeFileSync(join(outside, "repo", "package.json"), "{}\n");
    symlinkSync(outside, join(root, "link"), "dir");
    writeFileSync(
      join(root, "workspace.yaml"),
      YAML.stringify({
        name: "demo_tasks",
        prefix: "DT",
        resources: { code: { kind: "git", path: "link/repo" } },
      }),
    );
    writeFileSync(
      join(root, "items", "DT", "DT-0001.md"),
      "---\nid: DT-0001\ntype: task\ntitle: DT-0001\nstatus: ready\nversion: 1\n---\n\n## Summary\nDT-0001\n",
    );
    const daemon = await fakeDaemon();

    const r = await capture(() =>
      demoCmd(["tasks"], home, { sourceRoot, ensureDaemon: daemon.start, restartDaemon: daemon.restart }),
    );

    expect(r.code).toBe(0);
    expect(existsSync(join(outside, "repo", ".git"))).toBe(false);
  });

  it("refuses ../x before any write under the demo base", async () => {
    const r = await capture(() => demoCmd(["../x"], home, { sourceRoot }));
    expect(r.code).toBe(2);
    expect(r.err).toContain("bad demo name");
    expect(existsSync(join(home, ".teamengage", "demos"))).toBe(false);
  });

  it("refuses to replace a real workspace that has the same workspace name", async () => {
    writeDemo("tasks", "real_tasks");
    const realRoot = join(home, "real-tasks");
    writeRegistry({ real_tasks: { root: realRoot } });
    const r = await capture(() => demoCmd(["tasks"], home, { sourceRoot }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("already registered");
    expect(existsSync(join(home, ".teamengage", "demos", "tasks"))).toBe(false);
    expect(registry().real_tasks.root).toBe(realRoot);
  });
});
