import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { loadPack, validatePack, validateRegistry, recordStream } from "../src/core/pack/load.js";
import { ObservedStore, observedSeries } from "../src/core/observed/observed.js";

/**
 * TE-0441 — the install record on the `installed_on` edge, as the
 * TE-0439 design defines it: `role` is the stored deploy intent, and
 * `artifact_hash`, `libs`, `config` and `state` join `version` as
 * observed instance fields (K-a, G3 history); the ops pack declares the
 * machine `facts` observed map; the apps pack declares the `build` and
 * `result` record streams on the App node. Pack data only — no kernel
 * literal is added.
 */

const OPS_PATH = "src/packs/ops/pack.yaml";
const APPS_PATH = "src/packs/apps/pack.yaml";

const ops = loadPack(OPS_PATH, "ops");
const apps = loadPack(APPS_PATH, "apps");
const te = loadPack("src/packs/teamengage/pack.yaml", "teamengage");

const installedOn = ops.relations!.find((r) => r.id === "installed_on")!;

describe("the install record declarations (TE-0441)", () => {
  it("both packs load through validatePack, and the registry accepts [teamengage, ops, apps]", () => {
    expect(() => validatePack(YAML.parse(readFileSync(OPS_PATH, "utf8")), OPS_PATH)).not.toThrow();
    expect(() => validatePack(YAML.parse(readFileSync(APPS_PATH, "utf8")), APPS_PATH)).not.toThrow();
    expect(() => validateRegistry([te, ops, apps])).not.toThrow();
  });

  it("installed_on carries the stored role and the four new observed instance fields", () => {
    const f = installedOn.instance_fields!;
    expect(f.role).toEqual({ kind: "enum", values: ["build", "test", "run"] });
    expect(f.role!.observed).toBeUndefined();
    expect(f.artifact_hash).toEqual({
      kind: "string",
      observed: { max_age: "30d", history: { keep: 5 } },
    });
    expect(f.libs).toEqual({ kind: "object", observed: { max_age: "30d" } });
    expect(f.config).toEqual({
      kind: "object",
      observed: { max_age: "30d", history: { keep: 5 } },
    });
    expect(f.state).toEqual({
      kind: "enum",
      values: ["ok", "not_reachable"],
      observed: { max_age: "7d" },
    });
    // version keeps its declaration — already observed with a history
    expect(f.version!.observed).toEqual({ max_age: "30d", history: { keep: 5 } });
  });

  it("the ops pack declares the machine `facts` observed map — synced, 90d", () => {
    expect(ops.observed?.facts).toEqual({
      max_age: "90d",
      note: "the machine's system facts map — one synced map per machine",
    });
    expect(ops.observed!.facts.local).toBeUndefined();
  });

  it("the apps pack declares the build and result record streams on the App node", () => {
    const build = recordStream(apps, "build")!;
    expect(build.correctable).toBe(false);
    expect(build.storage).toEqual({ kind: "file", path: "builds/{node}.jsonl" });
    expect(build.fields).toEqual(["artifact_hash", "commit", "machine", "toolchain", "flags"]);

    const result = recordStream(apps, "result")!;
    expect(result.storage).toEqual({ kind: "file", path: "results/{node}.jsonl" });
    expect(result.fields).toEqual(["verdict", "machine", "artifact_hash", "proof"]);
  });
});

describe("the item API returns the install record (TE-0441)", () => {
  let home: string;
  let root: string;
  let plans: string;
  let daemon: DaemonHandle;
  let api: (path: string, init?: RequestInit) => Promise<Response>;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "te-install-record-"));
    root = join(home, "ws");
    plans = join(root, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    writeFileSync(
      join(plans, "workspace.yaml"),
      "name: ws\nprefix: WS\npacks: [teamengage, ops, apps]\nresources:\n  self: { kind: git, path: . }\n",
    );
    // the App the task's Touches resolves
    mkdirSync(join(root, "apps"), { recursive: true });
    writeFileSync(
      join(root, "apps", "selfapp.app.md"),
      "---\nid: selfapp\ntitle: self app\nstatus: active\nkind: server\nrepo: self\nbuild: ./build.sh\nversion: 3\n---\n\nthe app\n",
    );
    // the machine file states role, artifact_hash and config on the app
    // entry — the stored keys the item API returns verbatim
    mkdirSync(join(root, "machines"), { recursive: true });
    writeFileSync(
      join(root, "machines", "m1.machine.md"),
      `---
id: m1
status: active
apps:
  - {name: selfapp, path: /opt/app, role: run, artifact_hash: sha-file-1, config: {state: ok, entries: {"video.device": /dev/video0}}}
---

the machine
`,
    );
    writeFileSync(
      join(plans, "items", "WS", "WS-0300.md"),
      "---\nid: WS-0300\ntype: task\ntitle: install record task\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n\n**Touches:** self: src/**\n",
    );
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
  });

  afterAll(async () => {
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
  });

  const edgesStore = () =>
    new ObservedStore({ pack: ops, workspace: "ws", plansDir: plans, home, machine: "m1" });

  it("a machine file's stated role, artifact_hash and config come back on the item API", async () => {
    const res = await api("/api/items?status=active");
    expect(res.status).toBe(200);
    const items = (await res.json()) as Array<{ id: string; apps?: Record<string, unknown>[] }>;
    const m1 = items.find((i) => i.id === "m1")!;
    expect(m1).toBeDefined();
    expect(m1.apps![0]).toMatchObject({
      name: "selfapp",
      path: "/opt/app",
      role: "run",
      artifact_hash: "sha-file-1",
      config: { state: "ok", entries: { "video.device": "/dev/video0" } },
    });
  });

  it("the App's installed_on context line renders the stored role and the observed sightings", async () => {
    const store = edgesStore();
    store.putEdge("installed_on", "artifact_hash", "selfapp", "sha-2", "probe:installed");
    store.putEdge(
      "installed_on",
      "config",
      "selfapp",
      { state: "ok", entries: { "video.device": "/dev/video0" } },
      "probe:installed",
    );
    store.putEdge("installed_on", "state", "selfapp", "ok", "probe:installed");

    const res = await api("/api/items/WS-0300");
    expect(res.status).toBe(200);
    const b = (await res.json()) as { relation_context: string[] };
    const line = b.relation_context.find((l) => l.includes("installed_on="));
    expect(line).toBeDefined();
    expect(line).toContain(
      'installed_on=m1(name="selfapp", path="/opt/app", role="run"',
    );
    expect(line).toContain('artifact_hash="sha-2" fresh');
    expect(line).toContain('config={"state":"ok","entries":{"video.device":"/dev/video0"}} fresh');
    expect(line).toContain('state="ok" fresh');
    // version is a show entry the App stores — its `?` mark drops (TE-0414)
    expect(line).not.toContain("version=?");
  });

  it("the observed fields keep a bounded history of sightings", async () => {
    const store = edgesStore();
    // a second artifact_hash sighting moves the first into history
    store.putEdge("installed_on", "artifact_hash", "selfapp", "sha-3", "probe:installed");
    const series = observedSeries(store.getEdge("installed_on", "artifact_hash", "selfapp"));
    expect(series.map((s) => s.value)).toEqual(["sha-3", "sha-2"]);

    const res = await api("/api/items/WS-0300");
    const b = (await res.json()) as { relation_context: string[] };
    const line = b.relation_context.find((l) => l.includes("installed_on="))!;
    expect(line).toContain('artifact_hash="sha-3" fresh history=["sha-2"@');
  });
});
