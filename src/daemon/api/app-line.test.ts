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
import { registerAgentRoutes, SESSION_HEADER } from "../../agent/http.js";

/**
 * TE-0414 — the App line on the claim render path: a claim on a task
 * whose Touches resolves to an App prints the same context line the
 * brief shows — the App's repo with the machine-local checkout dir its
 * repo_dir flag resolves (path=<dir>), the declared version, and the
 * installed_on edges. Fixture: `packs: [teamengage, ops, apps]`, one App
 * document (repo self, version 3), one machine document with the App on
 * its installed_on edge.
 */

let home: string;
let root: string;
let daemon: DaemonHandle;

const url = (p: string) => `${daemon.url}${p}`;

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(url(path), {
    method,
    headers: { ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-line-"));
  root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, ops, apps]\nresources:\n  self: { kind: git, path: . }\n",
  );
  // the App document WS-0300's Touches resolves — `repo: self` names the
  // workspace's self git resource, `version: 3` is the declared version
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "apps", "selfapp.app.md"),
    "---\nid: selfapp\ntitle: self app\nstatus: active\nkind: server\nrepo: self\nbuild: ./build.sh\nversion: 3\n---\n\nthe app\n",
  );
  // the machine the App is installed_on — the edge carries name + path,
  // the observed version has no sighting
  mkdirSync(join(root, "machines"), { recursive: true });
  writeFileSync(
    join(root, "machines", "m1.machine.md"),
    "---\nid: m1\nstatus: active\napps:\n  - {name: selfapp, path: /opt/app}\n---\n\nthe machine\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0300.md"),
    "---\nid: WS-0300\ntype: task\ntitle: app line task\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n\n**Touches:** self: src/**\n",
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
    register: (app) => registerAgentRoutes(app, ctx),
  });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("the App line on the claim render path (TE-0414)", () => {
  it("the claim reply prints the App line — repo dir, declared version, installed_on", async () => {
    const h = await call("POST", "/agent/hello", { body: { agent: "app-line" } });
    expect(h.status).toBe(200);
    const token = /^token (\S+)/.exec(h.text)?.[1];
    expect(token).toBeDefined();

    const c = await call("POST", "/agent/claim/WS-0300", { token });
    expect(c.status).toBe(200);
    expect(c.text).toMatch(/^claimed WS-0300/);
    // the declared version renders as its own entry, so the installed_on
    // edge still drops its `version=?` mark — the value is already on the
    // line; the other install-record sightings print `?` (TE-0441)
    expect(c.text).toContain(
      `touches selfapp repo="self" path="${root}" build="./build.sh" version=3 installed_on=m1(name="selfapp", path="/opt/app", artifact_hash=? unknown, libs=? unknown, config=? unknown, state=? unknown)`,
    );
  });
});
