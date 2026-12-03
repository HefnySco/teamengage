import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";

const here = dirname(fileURLToPath(import.meta.url));
const appJs = readFileSync(join(here, "../web/app.js"), "utf8");
const css = readFileSync(join(here, "../web/teamengage.css"), "utf8");

type OpsAppsBody = {
  name: string;
  declared: boolean;
  doc?: { file: string; id: string; title?: string };
  machines: { id: string; port?: number; env?: string; path?: string; paths?: Record<string, string>; state?: string }[];
  targets: { id: string; machine?: string; env?: string; service?: string; title?: string }[];
  edges: { from: string; to: string; kind: string }[];
  jobs: { id: string; target?: string; status: string; version?: string; started: { ts: string; by: string } }[];
}[];

describe("ops apps union API (TE-0465)", () => {
  let home: string;
  let daemon: DaemonHandle;
  let api: (path: string, init?: RequestInit) => Promise<Response>;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "te-ops-apps-"));
    const root = join(home, "ws");
    const plans = join(root, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    writeFileSync(
      join(plans, "workspace.yaml"),
      `name: ws\nprefix: WS\ntargets:\n  web-prod: {machine: cloud, app: De_Web_Server, env: prod, service: web, title: prod web}\n  ghost-prod: {machine: cloud, app: ghost_app, env: prod, service: ghost}\n`,
    );
    mkdirSync(join(root, "machines"), { recursive: true });
    const doc = (fm: Record<string, unknown>, body = "") => `---\n${YAML.stringify(fm)}---\n${body}`;
    writeFileSync(
      join(root, "machines", "cloud.machine.md"),
      doc({
        id: "cloud",
        host: "cloud.local",
        apps: [
          { name: "de_web_server", port: 8001, env: "prod", path: "/opt/de/web" },
          { name: "de_tool", port: 9001 },
        ],
        edges: [{ kind: "talks_to", to: "cloud/edge_app" }],
      }),
    );
    mkdirSync(join(root, "apps"), { recursive: true });
    writeFileSync(
      join(root, "apps", "de_web_server.app.md"),
      "---\nid: de_web_server\ntitle: DE web server\nstatus: active\nkind: server\n---\n\nthe web app\n",
    );
    mkdirSync(join(plans, "ops", "jobs", "test"), { recursive: true });
    const job = (id: string, ts: string, version: string) => ({
      id,
      machine: "test",
      playbook: "deploy-web",
      playbook_sha256: "x",
      target: "web-prod",
      status: "succeeded",
      params: {},
      started: { ts, by: "human" },
      cursor: 1,
      version,
      steps: [{ id: "deploy", status: "passed", ended: ts }],
    });
    writeFileSync(join(plans, "ops", "jobs", "test", "test-0001.yaml"), YAML.stringify(job("test-0001", "2026-01-01T00:00:00Z", "v1")));
    writeFileSync(join(plans, "ops", "jobs", "test", "test-0002.yaml"), YAML.stringify(job("test-0002", "2026-01-02T00:00:00Z", "v2")));
    for (const a of [
      ["init", "-b", "main"],
      ["config", "user.email", "t@t"],
      ["config", "user.name", "t"],
      ["add", "-A"],
      ["commit", "-m", "init"],
    ]) execFileSync("git", a, { cwd: plans });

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
    daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
    api = (path, init = {}) => fetch(`${daemon.url}${path}`, { ...init, headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) } });
  }, 30_000);

  afterAll(async () => {
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("lists each known app once with machines, targets, doc and last jobs", async () => {
    const res = await api("/api/ops/apps");
    expect(res.status).toBe(200);
    const apps = (await res.json()) as OpsAppsBody;
    expect(apps.map((a) => a.name).sort()).toEqual(["de_tool", "de_web_server", "edge_app", "ghost_app"].sort());

    const web = apps.find((a) => a.name === "de_web_server")!;
    expect(web.declared).toBe(true);
    expect(web.machines).toHaveLength(1);
    expect(web.machines[0]).toMatchObject({ id: "cloud", port: 8001, env: "prod", path: "/opt/de/web", state: "deployed" });
    expect(web.targets.map((t) => t.id)).toEqual(["web-prod"]);
    expect(web.doc).toMatchObject({ file: "apps/de_web_server.app.md", id: "de_web_server", title: "DE web server" });
    expect(web.jobs.map((j) => j.id)).toEqual(["test-0002", "test-0001"]);
    expect(web.jobs[0]).toMatchObject({ target: "web-prod", status: "succeeded", version: "v2" });

    const tool = apps.find((a) => a.name === "de_tool")!;
    expect(tool.declared).toBe(true);
    expect(tool.machines[0]).toMatchObject({ id: "cloud", port: 9001, state: "no_target" });
    expect(tool.jobs).toEqual([]);
  });

  it("keeps apps named only by a target or edge, marked undeclared", async () => {
    const apps = (await (await api("/api/ops/apps")).json()) as OpsAppsBody;
    const ghost = apps.find((a) => a.name === "ghost_app")!;
    expect(ghost.declared).toBe(false);
    expect(ghost.machines).toEqual([]);
    expect(ghost.targets).toEqual([{ id: "ghost-prod", machine: "cloud", env: "prod", service: "ghost" }]);
    const edge = apps.find((a) => a.name === "edge_app")!;
    expect(edge.declared).toBe(false);
    expect(edge.edges).toEqual([{ from: "cloud", to: "cloud/edge_app", kind: "talks_to" }]);
  });
});

describe("ops apps UI wiring (TE-0465)", () => {
  it("adds the fifth ops tab routed at #/ops/apps and a detail route", () => {
    expect(appJs).toContain('["apps", "#/ops/apps", "apps"]');
    expect(appJs).toContain('if (sub === "apps") return seg[2] ? html`<${OpsApp} name=${decodeURIComponent(seg[2])} />` : html`<${OpsApps} />`;');
    expect(appJs).toContain('href=${`#/ops/apps/${encodeURIComponent(a.name)}`}');
    expect(css).toContain(".ops-tab-apps");
  });

  it("the apps list has toolbar search, cards and undeclared marking", () => {
    const start = appJs.indexOf("const OpsApps = ");
    const end = appJs.indexOf("const OpsApp = ", start);
    const block = appJs.slice(start, end);
    expect(block).toContain("<${OpsTabs}");
    expect(block).toContain("onQuery=${setQ}");
    expect(block).toContain("matchQuery(");
    expect(block).toContain("undeclared");
    expect(block).toContain("ops-app-card");
  });

  it("the detail page shows machines/targets/jobs/doc and app-scoped lessons", () => {
    const start = appJs.indexOf("const OpsApp = ");
    const block = appJs.slice(start);
    for (const marker of ["ops-envgrp env-other\">machines", "ops-envgrp env-other\">targets", "ops-envgrp env-other\">last jobs", "ops-envgrp env-other\">lessons", "ScopedLessons} kind=\"apps\"", "#/item/${encodeURIComponent(a.doc.id)}", "undeclared"]) {
      expect(block, marker).toContain(marker);
    }
  });

  it("the detail page wires the full matrix and a two-machine diff (TE-0445)", () => {
    const matrixStart = appJs.indexOf("const OpsAppMatrix = ");
    const diffStart = appJs.indexOf("const OpsAppDiff = ");
    const detailStart = appJs.indexOf("const OpsApp = ");
    expect(matrixStart).toBeGreaterThan(-1);
    expect(diffStart).toBeGreaterThan(matrixStart);
    const matrixBlock = appJs.slice(matrixStart, diffStart);
    const diffBlock = appJs.slice(diffStart, detailStart);
    const detailBlock = appJs.slice(detailStart);
    expect(detailBlock).toContain("<${OpsAppMatrix} name=${a.name} />");
    for (const marker of [
      "/matrix",
      "ops-app-matrix",
      "row(\"role\"",
      "row(\"version\"",
      "row(\"result\"",
      "row(\"libs\"",
      "row(\"config\"",
      "row(\"system\"",
      "select two machines to diff",
    ]) {
      expect(matrixBlock, marker).toContain(marker);
    }
    for (const marker of ["/diff?${q}", "new URLSearchParams({ a, b })", "ops-app-diff", "system", "libs", "config", "binary", "result", "no difference"]) {
      expect(diffBlock, marker).toContain(marker);
    }
    expect(css).toContain(".ops-app-matrix");
    expect(css).toContain(".ops-app-diff-group");
  });
});
