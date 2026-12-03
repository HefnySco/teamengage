import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { ObservedStore } from "../src/core/observed/observed.js";
import { loadPack } from "../src/core/pack/index.js";
import { appsCmd } from "../src/cli/commands/apps.js";
import { shortMachineMatrix } from "../src/core/index/context.js";
import type { AppDiff, AppMatrix } from "../src/daemon/api/opsapi.js";

/** TE-0444 — matrix and diff reads over stored install facts, build lines and result lines. */

let home: string;
let root: string;
let plans: string;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();
const day = 24 * 60 * 60 * 1000;

/** Time-derived fields move between two reads; the data parity check compares the stable facts. */
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k]) => !["generated_at", "age_ms", "facts_age_ms"].includes(k))
        .map(([k, x]) => [k, stable(x)]),
    );
  }
  return v;
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  try {
    return { code: await fn(), text: lines.join("\n") };
  } finally {
    console.log = orig;
  }
}

function writeObserved(): void {
  const store = new ObservedStore({
    pack: loadPack("src/packs/ops/pack.yaml", "ops"),
    workspace: "ws",
    plansDir: plans,
    home,
  });
  const edge = (machine: string, field: string, value: unknown, at = isoAgo(60_000)) =>
    store.putEdge("installed_on", field, "de_capture", value, "probe:test", { at, machine });
  const facts = (kernel: string) => ({
    os: "Linux",
    kernel,
    arch: "arm64",
    model: "Pi",
    cpu: "ARM",
    cores: 4,
    mem: "8.0 GiB",
  });
  const libs = (libcam: string) => ({ libcamera: libcam, libc: "2.36" });
  const config = (device: string) => ({
    state: "ok",
    path: "/etc/de/config.json",
    format: "json",
    entries: { "video.device": device, "net.port": "7070" },
    removed: 0,
  });

  for (const [m, hash, version, kernel, libcam, device, at] of [
    ["pi4", "hash-a", "1.0.0", "6.1", "0.3", "/dev/video0", isoAgo(60_000)],
    ["pi5", "hash-b", "1.1.0", "6.8", "0.4", "/dev/video1", isoAgo(40 * day)],
    ["pi6", "hash-a", "1.0.0", "6.1", "0.3", "/dev/video0", isoAgo(120_000)],
  ] as const) {
    edge(m, "artifact_hash", hash, at);
    edge(m, "version", version, at);
    edge(m, "libs", libs(libcam), at);
    edge(m, "config", config(device), at);
    edge(m, "state", "ok", at);
    store.put("facts", m, facts(kernel), "probe:test");
  }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-apps-matrix-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  mkdirSync(join(root, "machines"), { recursive: true });
  mkdirSync(join(plans, "results"), { recursive: true });
  mkdirSync(join(plans, "builds"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, ops, apps]\nresources:\n  capture_repo: { kind: folder, path: capture_repo }\n",
  );
  writeFileSync(
    join(root, "apps", "capture.app.md"),
    "---\nid: capture\ntitle: capture\nstatus: active\nkind: module\nrepo: capture_repo\naliases: [de_capture]\n---\n\nthe app\n",
  );
  const machine = (id: string, role: string) =>
    `---\nid: ${id}\nstatus: active\napps:\n  - {name: de_capture, role: ${role}, path: /opt/capture}\n---\n\nmachine\n`;
  writeFileSync(join(root, "machines", "pi4.machine.md"), machine("pi4", "test"));
  writeFileSync(join(root, "machines", "pi5.machine.md"), machine("pi5", "run"));
  writeFileSync(join(root, "machines", "pi6.machine.md"), machine("pi6", "test"));
  mkdirSync(join(root, "capture_repo"), { recursive: true });
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    "---\nid: WS-0001\ntype: task\ntitle: matrix brief fixture\nstatus: ready\nversion: 1\n---\n\n## Summary\nwork on the capture app\n\n**Touches:** capture_repo: src/**\n\n## Acceptance\n- [ ] the matrix shows\n",
  );
  const result = (at: string, verdict: string, machine: string, hash: string) => ({
    at,
    actor: { session: "a@test#1", machine: "test" },
    basis: { kind: "item", ref: "WS-0001" },
    verdict,
    machine,
    artifact_hash: hash,
    proof: "verify:WS-0001",
  });
  writeFileSync(
    join(plans, "results", "capture.jsonl"),
    [
      result("2026-01-01T10:00:00Z", "works", "pi4", "hash-a"),
      result("2026-01-01T10:00:00Z", "works", "pi6", "hash-a"),
      result("2026-01-01T09:00:00Z", "works", "pi5", "hash-c"),
      result("2026-01-01T11:00:00Z", "fails", "pi5", "hash-b"),
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  const build = (hash: string, commit: string, machine = "builder") => ({
    at: "2026-01-01T08:00:00Z",
    artifact_hash: hash,
    commit,
    machine,
    toolchain: "gcc 12",
    flags: "Release",
  });
  writeFileSync(
    join(plans, "builds", "capture.jsonl"),
    [
      build("hash-a", "abc123456789"),
      build("hash-b", "def456789abc"),
      build("hash-c", "fedcba987654"),
    ]
      .map((r) => JSON.stringify(r))
      .join("\n") + "\n",
  );
  writeObserved();
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
    },
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te apps matrix (TE-0444)", () => {
  it("prints one row per machine that installs the app and marks stale facts", async () => {
    const run = await capture(() => appsCmd(["matrix", "de_capture"], home));
    expect(run.code).toBe(0);
    expect(run.text).toContain("pi4");
    expect(run.text).toContain("pi5");
    expect(run.text).toContain("pi6");
    expect(run.text).toContain("test");
    expect(run.text).toContain("run");
    expect(run.text).toContain("abc1234@builder");
    expect(run.text).toContain("works");
    expect(run.text).toContain("fails");
    expect(run.text).toMatch(/pi5[^\n]*artifact_hash,version,libs,config,state/);
  });

  it("the API, --json and the agent read call return the same matrix data", async () => {
    const res = await api("/api/ops/apps/de_capture/matrix");
    expect(res.status).toBe(200);
    const apiData = (await res.json()) as AppMatrix;
    expect(apiData.app).toBe("capture");
    expect(apiData.machines.map((m) => m.machine)).toEqual(["pi4", "pi5", "pi6"]);

    const cli = await capture(() => appsCmd(["matrix", "de_capture", "--json"], home));
    expect(cli.code).toBe(0);
    expect(stable(JSON.parse(cli.text))).toEqual(stable(apiData));

    const hello = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: "apps-test" }),
    });
    const token = (await hello.text()).split("\n")[0].replace(/^token /, "");
    const agent = await fetch(`${daemon.url}/agent/apps/de_capture`, {
      headers: { "x-te-session": token },
    });
    expect(agent.status).toBe(200);
    expect(stable(JSON.parse(await agent.text()))).toEqual(stable(apiData));
  });
});

describe("the short matrix in brief and claim (TE-0445)", () => {
  it("one machine has no difference mark", () => {
    const line = shortMachineMatrix(
      plans,
      loadPack("src/packs/apps/pack.yaml", "apps"),
      "capture",
      [{ machine: "pi4", role: "test", version: "1.0.0", artifact_hash: "hash-a" }],
    );
    expect(line).toBe("matrix=pi4:test/1.0.0/works");
    expect(line).not.toContain("≠");
  });

  const helloToken = async () => {
    const hello = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: "matrix-brief-test" }),
    });
    return (await hello.text()).split("\n")[0].replace(/^token /, "");
  };

  it("brief and claim on a task that touches the App carry one terse token per machine", async () => {
    const token = await helloToken();
    const brief = await fetch(`${daemon.url}/agent/brief/WS-0001`, {
      headers: { "x-te-session": token },
    });
    expect(brief.status).toBe(200);
    const briefText = await brief.text();
    expect(briefText).toContain(
      "matrix=pi4:test/1.0.0/works≠ pi5:run/1.1.0/fails≠ pi6:test/1.0.0/works≠",
    );

    const claim = await fetch(`${daemon.url}/agent/claim/WS-0001`, {
      method: "POST",
      headers: { "x-te-session": token },
    });
    expect(claim.status).toBe(200);
    const claimText = await claim.text();
    expect(claimText).toContain(
      "matrix=pi4:test/1.0.0/works≠ pi5:run/1.1.0/fails≠ pi6:test/1.0.0/works≠",
    );
  });
});

describe("te apps diff (TE-0444)", () => {
  it("prints only differing facts in the system, libs, config, binary and result groups", async () => {
    const run = await capture(() => appsCmd(["diff", "de_capture", "pi4", "pi5"], home));
    expect(run.code).toBe(0);
    for (const group of ["system:", "libs:", "config:", "binary:", "result:"])
      expect(run.text).toContain(group);
    expect(run.text).toContain("kernel: 6.1 != 6.8");
    expect(run.text).toContain("libcamera: 0.3 != 0.4");
    expect(run.text).toContain("video.device: /dev/video0 != /dev/video1");
    expect(run.text).toContain("artifact_hash: hash-a != hash-b");
    expect(run.text).toContain("verdict: works != fails");
    expect(run.text).not.toContain("libc:");
    expect(run.text).not.toContain("net.port");
  });

  it("two machines with equal facts print exactly no difference", async () => {
    const run = await capture(() => appsCmd(["diff", "de_capture", "pi4", "pi6"], home));
    expect(run.code).toBe(0);
    expect(run.text.trim()).toBe("no difference");
  });

  it("the API, --json and the agent read call return the same diff data", async () => {
    const res = await api("/api/ops/apps/de_capture/diff?a=pi4&b=pi5");
    expect(res.status).toBe(200);
    const apiData = (await res.json()) as AppDiff;
    expect(apiData.equal).toBe(false);
    const cli = await capture(() => appsCmd(["diff", "de_capture", "pi4", "pi5", "--json"], home));
    expect(stable(JSON.parse(cli.text))).toEqual(stable(apiData));
    const hello = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: "apps-test" }),
    });
    const token = (await hello.text()).split("\n")[0].replace(/^token /, "");
    const agent = await fetch(`${daemon.url}/agent/apps/de_capture?mode=diff&a=pi4&b=pi5`, {
      headers: { "x-te-session": token },
    });
    expect(agent.status).toBe(200);
    expect(stable(JSON.parse(await agent.text()))).toEqual(stable(apiData));
  });
});
