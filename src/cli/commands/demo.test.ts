import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { fileURLToPath } from "node:url";
import { runningDaemon, startDaemon, type DaemonHandle, type DaemonInfo } from "../../daemon/server/server.js";
import { demoCmd, demoDaemonHome, demoPort, listDemos } from "./demo.js";

/**
 * `te demo` (TE-0499): copies a repo demo into ~/.teamengage/demos, makes the
 * workspace and its seed repo git repos, then serves only that workspace from
 * a demo-only teamengaged home and port. The real home's workspaces.yaml is
 * byte-for-byte untouched and no restart or stop ever targets the real daemon.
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
  writeFileSync(join(root, "machine.example.yaml"), "name: demo-machine\nrun:\n  concurrency: 3\n");
  for (let n = 1; n <= items; n++) {
    const id = `DT-000${n}`;
    writeFileSync(
      join(root, "items", "DT", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${id}\n`,
    );
  }
  writeFileSync(join(root, "repo", "package.json"), '{"name":"seed","type":"module"}\n');
}


function addStrategyPack(name: string): void {
  const root = join(sourceRoot, name);
  const packDir = join(root, "packs", "strategy");
  const skillDir = join(packDir, "skills", "strategy-ingest");
  mkdirSync(skillDir, { recursive: true });
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  writeFileSync(
    join(packDir, "pack.yaml"),
    readFileSync(join(repoRoot, "demos", "strategy", "packs", "strategy", "pack.yaml"), "utf8"),
  );
  writeFileSync(
    join(skillDir, "SKILL.md"),
    readFileSync(join(repoRoot, "demos", "strategy", "packs", "strategy", "skills", "strategy-ingest", "SKILL.md"), "utf8"),
  );
  const wsPath = join(root, "workspace.yaml");
  const raw = YAML.parse(readFileSync(wsPath, "utf8")) as Record<string, unknown>;
  raw.packs = ["teamengage", "strategy"];
  writeFileSync(wsPath, YAML.stringify(raw));
}

function realRegistryPath(): string {
  return join(home, ".teamengage", "workspaces.yaml");
}

function registry(): Record<string, { root: string }> {
  const path = realRegistryPath();
  if (!existsSync(path)) return {};
  return (YAML.parse(readFileSync(path, "utf8"))?.workspaces ?? {}) as Record<string, { root: string }>;
}

function writeRegistry(entries: Record<string, { root: string }>): void {
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(realRegistryPath(), YAML.stringify({ workspaces: entries }));
}

function demoRegistry(demoHome: string): Record<string, { root: string }> {
  const path = join(demoHome, ".teamengage", "workspaces.yaml");
  if (!existsSync(path)) return {};
  return (YAML.parse(readFileSync(path, "utf8"))?.workspaces ?? {}) as Record<string, { root: string }>;
}

function itemCount(dest: string): number {
  const root = join(dest, "items", "DT");
  return existsSync(root) ? readdirSync(root).filter((f) => f.endsWith(".md")).length : 0;
}

interface FakeDaemons {
  spawn: (daemonHome: string, port: number) => Promise<void>;
  stop: (daemonHome: string, info: DaemonInfo) => Promise<void>;
  starts: Array<{ home: string; port: number }>;
  stops: Array<{ home: string; pid: number }>;
  handle: (daemonHome: string) => DaemonHandle | undefined;
}

/** In-process stand-in for the spawned teamengaged: same home, port and daemon.json contract. */
async function fakeDemoDaemons(): Promise<FakeDaemons> {
  const handles = new Map<string, DaemonHandle>();
  const starts: Array<{ home: string; port: number }> = [];
  const stops: Array<{ home: string; pid: number }> = [];
  const namesFor = (daemonHome: string): string[] => {
    const path = join(daemonHome, ".teamengage", "workspaces.yaml");
    return Object.keys((YAML.parse(readFileSync(path, "utf8"))?.workspaces ?? {}) as Record<string, unknown>);
  };
  const closeAll = async () => {
    for (const handle of handles.values()) await handle.close();
    handles.clear();
  };
  cleanups.push(closeAll);
  return {
    starts,
    stops,
    spawn: async (daemonHome, port) => {
      starts.push({ home: daemonHome, port });
      const loaded = namesFor(daemonHome);
      const handle = await startDaemon({
        home: daemonHome,
        port,
        health: () => ({ workspaces: loaded, pid: process.pid }),
      });
      handles.set(daemonHome, handle);
    },
    stop: async (daemonHome, info) => {
      stops.push({ home: daemonHome, pid: info.pid });
      const handle = handles.get(daemonHome);
      if (!handle) throw new Error("test fake has no daemon for " + daemonHome);
      await handle.close();
      handles.delete(daemonHome);
    },
    handle: (daemonHome) => handles.get(daemonHome),
  };
}

async function startRealDaemon(workspaces = ["real_tasks"]): Promise<DaemonHandle> {
  const handle = await startDaemon({
    home,
    port: 0,
    health: () => ({ workspaces, pid: process.pid }),
  });
  cleanups.push(() => handle.close());
  return handle;
}

function probeDaemon(calls: Array<string | undefined>): (probeHome?: string) => Promise<DaemonInfo | null> {
  return async (probeHome?: string) => {
    calls.push(probeHome);
    return runningDaemon(probeHome);
  };
}

function demoDeps(daemons: FakeDaemons, probes: Array<string | undefined>) {
  return {
    sourceRoot,
    spawnDaemon: daemons.spawn,
    stopDaemon: daemons.stop,
    runningDaemon: probeDaemon(probes),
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

  it("points a running demo at its own instance URL", async () => {
    writeDemo("tasks");
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];
    const deps = demoDeps(daemons, probes);
    const started = await capture(() => demoCmd(["tasks"], home, deps));
    expect(started.code).toBe(0);
    const handle = daemons.handle(demoDaemonHome("tasks", home))!;

    const r = await capture(() => demoCmd(["--list"], home, deps));

    expect(r.code).toBe(0);
    expect(r.out).toContain(`tasks — http://127.0.0.1:${handle.port}/ui?token=${handle.token}#/team`);
  });
});

describe("te demo start", () => {
  it("uses a demo-only home and port and leaves the real registry and daemon untouched", async () => {
    writeDemo("tasks");
    const realRoot = join(home, "real-tasks");
    writeRegistry({ real_tasks: { root: realRoot } });
    const realRegistryBefore = readFileSync(realRegistryPath(), "utf8");
    const real = await startRealDaemon();
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];

    const r = await capture(() => demoCmd(["Tasks"], home, demoDeps(daemons, probes)));

    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const dest = join(home, ".teamengage", "demos", "tasks");
    const daemonHome = demoDaemonHome("tasks", home);
    expect(daemonHome).toBe(join(home, ".teamengage", "demo-homes", "tasks"));
    expect(existsSync(join(dest, "workspace.yaml"))).toBe(true);
    expect(YAML.parse(readFileSync(join(dest, "workspace.yaml"), "utf8")).autonomy).toBe("strict");
    expect(existsSync(join(dest, ".git"))).toBe(true);
    expect(existsSync(join(dest, "repo", ".git"))).toBe(true);
    expect(execFileSync("git", ["log", "--oneline"], { cwd: dest, encoding: "utf8" })).toContain("te demo: start tasks");
    expect(readFileSync(realRegistryPath(), "utf8")).toBe(realRegistryBefore);
    expect(registry().demo_tasks).toBeUndefined();
    expect(registry().real_tasks.root).toBe(realRoot);
    expect(demoRegistry(daemonHome)).toEqual({ demo_tasks: { root: dest } });
    expect(readFileSync(join(daemonHome, ".teamengage", "machine.yaml"), "utf8")).toContain("name: demo-machine");

    expect(daemons.starts).toEqual([{ home: daemonHome, port: demoPort("tasks") }]);
    expect(daemons.stops).toEqual([]);
    expect(demoPort("tasks")).not.toBe(4747);
    const handle = daemons.handle(daemonHome)!;
    expect(handle.port).not.toBe(4747);
    const health = (await fetch(`http://127.0.0.1:${handle.port}/health`).then((x) => x.json())) as {
      workspaces: string[];
    };
    expect(health.workspaces).toEqual(["demo_tasks"]);
    expect(probes.length).toBeGreaterThan(0);
    expect(new Set(probes)).toEqual(new Set([daemonHome]));

    expect(r.out).toContain(`demo 'tasks' ready at ${dest}`);
    expect(r.out).toContain("workspace 'demo_tasks' registered in the demo instance — 2 items");
    expect(r.out).toContain(`demo home: ${daemonHome}`);
    expect(r.out).toContain(`demo shell: export TEAMENGAGE_HOME='${daemonHome}' TE_PORT=${handle.port}`);
    expect(r.out).toContain(`team page: http://127.0.0.1:${handle.port}/ui?token=${handle.token}#/team`);

    const realHealth = (await fetch(`http://127.0.0.1:${real.port}/health`).then((x) => x.json())) as {
      workspaces: string[];
    };
    expect(real.app.server.listening).toBe(true);
    expect(realHealth.workspaces).toEqual(["real_tasks"]);
  });

  it("starts the demo instance on the --port the caller gave", async () => {
    writeDemo("tasks");
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];

    const r = await capture(() => demoCmd(["tasks", "--port", "5610"], home, demoDeps(daemons, probes)));

    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(daemons.starts).toEqual([{ home: demoDaemonHome("tasks", home), port: 5610 }]);
    const handle = daemons.handle(demoDaemonHome("tasks", home))!;
    expect(r.out).toContain(`demo shell: export TEAMENGAGE_HOME='${demoDaemonHome("tasks", home)}' TE_PORT=${handle.port}`);
  });

  it("accepts --port=n and keeps different demos on their own homes in parallel", async () => {
    writeDemo("tasks");
    writeDemo("strategy");
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];
    const deps = demoDeps(daemons, probes);

    const first = await capture(() => demoCmd(["tasks", "--port=5610"], home, deps));
    const second = await capture(() => demoCmd(["strategy", "--port=5710"], home, deps));

    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(daemons.starts).toEqual([
      { home: demoDaemonHome("tasks", home), port: 5610 },
      { home: demoDaemonHome("strategy", home), port: 5710 },
    ]);
    expect(daemons.handle(demoDaemonHome("tasks", home))).toBeDefined();
    expect(daemons.handle(demoDaemonHome("strategy", home))).toBeDefined();
  });

  it.each(["abc", "0", "70000", "-1"])("refuses --port %s without touching the demo area", async (bad) => {
    writeDemo("tasks");
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];

    const r = await capture(() => demoCmd(["tasks", "--port", bad], home, demoDeps(daemons, probes)));

    expect(r.code).toBe(2);
    expect(r.err).toContain("--port needs a port number");
    expect(daemons.starts).toEqual([]);
    expect(existsSync(join(home, ".teamengage", "demos", "tasks"))).toBe(false);
  });

  it("refuses a bare --port with no value", async () => {
    writeDemo("tasks");
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];

    const r = await capture(() => demoCmd(["tasks", "--port"], home, demoDeps(daemons, probes)));

    expect(r.code).toBe(2);
    expect(r.err).toContain("--port needs a port number");
    expect(daemons.starts).toEqual([]);
  });


  it("installs the demo pack's skills into the demo workspace only", async () => {
    writeDemo("strategy");
    addStrategyPack("strategy");
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];

    const r = await capture(() => demoCmd(["strategy"], home, demoDeps(daemons, probes)));

    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const dest = join(home, ".teamengage", "demos", "strategy");
    const source = join(dest, "packs", "strategy", "skills", "strategy-ingest");
    for (const dir of [".claude", ".devin", ".windsurf"]) {
      const link = join(dest, dir, "skills", "strategy-ingest");
      expect(existsSync(link), link).toBe(true);
      expect(realpathSync(link)).toBe(realpathSync(source));
    }
    expect(existsSync(join(home, ".claude", "skills", "strategy-ingest"))).toBe(false);
  });

  it("reuses the existing copy and demo instance without --reset", async () => {
    writeDemo("tasks");
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];
    const deps = demoDeps(daemons, probes);
    const first = await capture(() => demoCmd(["tasks"], home, deps));
    expect(first.code).toBe(0);
    const dest = join(home, ".teamengage", "demos", "tasks");
    writeFileSync(join(dest, "extra.txt"), "keep\n");

    const second = await capture(() => demoCmd(["tasks"], home, deps));

    expect(second.err).toBe("");
    expect(second.code).toBe(0);
    expect(existsSync(join(dest, "extra.txt"))).toBe(true);
    expect(daemons.starts).toHaveLength(1);
    expect(daemons.stops).toEqual([]);
  });

  it("reset recreates the copy and restarts only the demo instance", async () => {
    writeDemo("tasks");
    await startRealDaemon();
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];
    const deps = demoDeps(daemons, probes);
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
    const daemonHome = demoDaemonHome("tasks", home);
    expect(daemons.stops).toHaveLength(1);
    expect(daemons.stops[0].home).toBe(daemonHome);
    expect(daemons.starts).toHaveLength(2);
    expect(daemons.starts.every((s) => s.home === daemonHome)).toBe(true);
    expect(registry().demo_tasks).toBeUndefined();
    expect(demoRegistry(daemonHome)).toEqual({ demo_tasks: { root: dest } });
  });

  it("refuses a real workspace name collision but still writes nothing to the real registry", async () => {
    writeDemo("tasks", "real_tasks");
    const realRoot = join(home, "real-tasks");
    writeRegistry({ real_tasks: { root: realRoot } });
    const before = readFileSync(realRegistryPath(), "utf8");
    const r = await capture(() => demoCmd(["tasks"], home, { sourceRoot }));
    expect(r.code).toBe(1);
    expect(r.err).toContain("already registered");
    expect(existsSync(join(home, ".teamengage", "demos", "tasks"))).toBe(false);
    expect(readFileSync(realRegistryPath(), "utf8")).toBe(before);
    expect(registry().real_tasks.root).toBe(realRoot);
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
    const daemons = await fakeDemoDaemons();
    const probes: Array<string | undefined> = [];

    const r = await capture(() => demoCmd(["tasks"], home, demoDeps(daemons, probes)));

    expect(r.code).toBe(0);
    expect(existsSync(join(outside, "repo", ".git"))).toBe(false);
  });

  it("refuses ../x before any write under the demo base", async () => {
    const r = await capture(() => demoCmd(["../x"], home, { sourceRoot }));
    expect(r.code).toBe(2);
    expect(r.err).toContain("bad demo name");
    expect(existsSync(join(home, ".teamengage", "demos"))).toBe(false);
    expect(existsSync(join(home, ".teamengage", "demo-homes"))).toBe(false);
  });
});
