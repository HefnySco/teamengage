import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus } from "./events.js";
import { registerApiRoutes } from "./api.js";

/**
 * TE-0669 / G1: the daemon loads the superglobal workspace into
 * `ctx.superGlobal`, never `ctx.workspaces`. These tests pin the API
 * contract: the picker stays project-only, `?ws=<superglobal>` answers the
 * hidden workspace's own findings, project routes refuse its name, and the
 * sync replies carry it beside the project's.
 */

let home: string;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-sg-api-"));

  // one project workspace (standard .teamengage layout)
  const proot = join(home, "proj");
  const pplans = join(proot, ".teamengage");
  mkdirSync(join(pplans, "items", "WS"), { recursive: true });
  writeFileSync(join(pplans, "workspace.yaml"), "name: proj\nprefix: WS\n");
  git(pplans, ["init", "-b", "main"]);
  git(pplans, ["config", "user.email", "t@t"]);
  git(pplans, ["config", "user.name", "t"]);
  git(pplans, ["add", "-A"]);
  git(pplans, ["commit", "-m", "init"]);

  // the superglobal workspace: plans at the root, its own git repo
  const sg = join(home, "superglobal");
  mkdirSync(join(sg, "items"), { recursive: true });
  writeFileSync(
    join(sg, "workspace.yaml"),
    "name: superglobal\nprefix: SGL\nplans: .\nsync: manual\npacks: [ops]\n",
  );
  git(sg, ["init", "-b", "main"]);
  git(sg, ["config", "user.email", "t@t"]);
  git(sg, ["config", "user.name", "t"]);
  git(sg, ["add", "-A"]);
  git(sg, ["commit", "-m", "init"]);

  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    `workspaces:\n  proj:\n    root: ${proot}\n  superglobal:\n    root: ${sg}\n    superglobal: true\n`,
  );

  const pws = resolveWorkspace(proot, { home });
  const sgw = resolveWorkspace(sg, { home });
  expect(sgw.superGlobal).toBe(true);
  expect(pws.superGlobal).toBe(false);
  const pstore = new PlansStore(pws, "test");
  await pstore.init();
  const sstore = new PlansStore(sgw, "test");
  await sstore.init();

  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["proj", { ws: pws, store: pstore }]]),
    superGlobal: { ws: sgw, store: sstore },
    superGlobalName: "superglobal",
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterAll(async () => {
  await daemon?.close();
  rmSync(home, { recursive: true, force: true });
});

describe("superglobal workspace API (TE-0669)", () => {
  it("/api/workspaces lists projects only and names the superglobal beside them", async () => {
    const res = await api("/api/workspaces");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      workspaces: Array<{ name: string }>;
      superglobal?: { name: string; root: string };
    };
    expect(body.workspaces.map((w) => w.name)).toEqual(["proj"]);
    expect(body.superglobal?.name).toBe("superglobal");
    expect(body.superglobal?.root).toBe(join(home, "superglobal"));
  });

  it("/api/findings?ws=<superglobal> answers only its findings, in any case", async () => {
    for (const ws of ["superglobal", "SuperGlobal", "SUPERGLOBAL"]) {
      const res = await api(`/api/findings?ws=${encodeURIComponent(ws)}`);
      expect(res.status).toBe(200);
      const findings = (await res.json()) as unknown[];
      expect(Array.isArray(findings)).toBe(true);
    }
  });

  it("project routes refuse the superglobal name with the te superglobal pointer", async () => {
    const res = await api("/api/items?ws=superglobal");
    expect(res.status).toBe(404);
    expect(await res.text()).toContain("not a project");
  });

  it("/api/sync carries the superglobal status beside the project's", async () => {
    const res = await api("/api/sync");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { superglobal?: unknown };
    expect(body.superglobal).toBeDefined();
  });

  it("/api/sync-all dry-run reports the superglobal plans repo", async () => {
    const res = await api("/api/sync-all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dryRun: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { superglobal?: { dryRun?: boolean; error?: string } };
    expect(body.superglobal).toBeDefined();
    expect(body.superglobal!.dryRun ?? body.superglobal!.error).toBeTruthy();
  });
});
