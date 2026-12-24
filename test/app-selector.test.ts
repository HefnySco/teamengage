import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseDispatchFilter,
  matchesDispatchFilter,
  type RunItem,
} from "../src/core/dispatch/selector.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";

/**
 * TE-0800 — app:<name> and group:<name> dispatch-selector targets. The
 * pure half proves the grammar (case converts, never refuses; a status
 * suffix still works; negation holds). The daemon half runs a workspace
 * with the apps pack: mandate preview lists only the App's items, an
 * active app-scoped mandate refuses a powered action on another App
 * with the scope reason, and te validate flags an app: entry that names
 * no App.
 */

const item = (id: string, extra: Partial<RunItem> = {}): RunItem => ({
  id,
  status: "ready",
  title: id,
  ...extra,
});

describe("app:/group: selector grammar (TE-0800)", () => {
  const byId = new Map<string, RunItem>();

  it("app:<name> parses to an app target, case converted", () => {
    const f = parseDispatchFilter("app:de_mavlink");
    expect(f.clauses).toHaveLength(1);
    expect(f.clauses[0].target).toEqual({ kind: "app", name: "de_mavlink" });
    const upper = parseDispatchFilter("APP:DroneEngage_Studio");
    expect(upper.clauses[0].target).toEqual({ kind: "app", name: "droneengage_studio" });
  });

  it("group:<name> parses to a group target, case converted", () => {
    const f = parseDispatchFilter("group:Studio-Team");
    expect(f.clauses[0].target).toEqual({ kind: "group", name: "studio-team" });
  });

  it("app: matches the names the item resolved; group: its app_groups", () => {
    const mavlink = item("WS-0001", { apps: ["de_mavlink", "droneengage_mavlink"] });
    const studio = item("WS-0002", { apps: ["droneengage_studio"] });
    const grouped = item("WS-0003", {
      apps: ["droneengage_studio"],
      app_groups: ["sim-team"],
    });
    expect(matchesDispatchFilter(parseDispatchFilter("app:de_mavlink"), mavlink, "work", byId)).toBe(true);
    expect(matchesDispatchFilter(parseDispatchFilter("app:de_mavlink"), studio, "work", byId)).toBe(false);
    expect(matchesDispatchFilter(parseDispatchFilter("APP:DroneEngage_Studio"), studio, "work", byId)).toBe(true);
    expect(matchesDispatchFilter(parseDispatchFilter("group:sim-team"), grouped, "work", byId)).toBe(true);
    expect(matchesDispatchFilter(parseDispatchFilter("group:sim-team"), studio, "work", byId)).toBe(false);
    // an item with no resolved Apps matches neither target
    expect(matchesDispatchFilter(parseDispatchFilter("app:de_mavlink"), item("WS-0004"), "work", byId)).toBe(false);
  });

  it("a container matches through its derived Apps and -app: still excludes", () => {
    const epic = item("EP-0001", { type: "epic", apps: ["de_comm"] });
    const f = parseDispatchFilter("app:de_comm");
    expect(matchesDispatchFilter(f, epic, "work", byId)).toBe(true);
    const neg = parseDispatchFilter("-app:de_comm WS-0001");
    expect(matchesDispatchFilter(neg, epic, "work", byId)).toBe(false);
    expect(
      matchesDispatchFilter(neg, item("WS-0001", { apps: ["otherapp"] }), "work", byId),
    ).toBe(true);
  });

  it("a status suffix still narrows the modes an app: clause admits", () => {
    const mavlink = item("WS-0001", { apps: ["de_mavlink"] });
    const f = parseDispatchFilter("app:de_mavlink:ready");
    expect(matchesDispatchFilter(f, mavlink, "work", byId)).toBe(true);
    expect(matchesDispatchFilter(f, mavlink, "fix", byId)).toBe(false);
  });
});

// ---- daemon half: mandate scope, preview, steward refusal, te validate --

let home: string;
let plans: string;
let daemon: DaemonHandle;

const taskText = (id: string, touches: string) => `---
id: ${id}
type: task
title: ${id} title
status: ready
version: 1
---

## Summary
${id} summary.

## Acceptance
- [ ] it works

**Touches:** ${touches}
`;

const appText = (id: string, repo: string, aliases: string[] = []) => `---
id: ${id}
title: ${id}
status: active
kind: module
repo: ${repo}
${aliases.length ? `aliases:\n${aliases.map((a) => `  - ${a}`).join("\n")}\n` : ""}---

the app
`;

const post = (path: string, body: unknown) =>
  fetch(`${daemon.url}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
const get = (path: string) =>
  fetch(`${daemon.url}${path}`, { headers: { authorization: `Bearer ${daemon.token}` } });

function seedLegacyMandate(id: string, scope: string, powers: string[]): void {
  mkdirSync(join(plans, "mandates"), { recursive: true });
  writeFileSync(
    join(plans, "mandates", `${id}.json`),
    `${JSON.stringify(
      {
        id,
        request: "legacy mandate",
        scope,
        powers,
        state: "active",
        created_by: { session: "test", machine: "test" },
        created_at: "2026-12-01T00:00:00.000Z",
        confirmed_at: "2026-12-01T00:00:00.000Z",
      },
      null,
      2,
    )}\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-selector-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, apps]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  writeFileSync(join(root, "apps", "droneengage_mavlink.app.md"), appText("droneengage_mavlink", "droneengage_mavlink", ["de_mavlink"]));
  writeFileSync(join(root, "apps", "droneengage_studio.app.md"), appText("droneengage_studio", "droneengage_studio"));
  writeFileSync(join(root, "apps", "de_comm.app.md"), appText("de_comm", "de_comm"));
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), taskText("WS-0001", "droneengage_mavlink: src/**"));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), taskText("WS-0002", "droneengage_studio: src/**"));
  writeFileSync(join(plans, "items", "WS", "WS-0003.md"), taskText("WS-0003", "de_comm: src/**"));
  writeFileSync(join(plans, "items", "WS", "WS-0004.md"), taskText("WS-0004", "TBD"));

  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
  ] as const)
    execFileSync("git", [...args], { cwd: plans });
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
    register: (app) => registerApiRoutes(app, ctx),
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("app: mandate scope end to end (TE-0800)", () => {
  it("mandate preview for app:de_mavlink lists only the mavlink item — alias resolved", async () => {
    const res = await get(`/api/mandates/preview?scope=${encodeURIComponent("app:de_mavlink")}`);
    expect(res.status).toBe(200);
    const pv = (await res.json()) as { count: number; ids: string[] };
    expect(pv.count).toBe(1);
    expect(pv.ids).toEqual(["WS-0001"]);
  });

  it("APP:DroneEngage_Studio selects the same items as the lowercase form", async () => {
    const upper = (await (
      await get(`/api/mandates/preview?scope=${encodeURIComponent("APP:DroneEngage_Studio")}`)
    ).json()) as { count: number; ids: string[] };
    const lower = (await (
      await get(`/api/mandates/preview?scope=${encodeURIComponent("app:droneengage_studio")}`)
    ).json()) as { count: number; ids: string[] };
    expect(upper.count).toBe(1);
    expect(upper.ids).toEqual(["WS-0002"]);
    expect(upper.ids).toEqual(lower.ids);
    expect(upper.count).toBe(lower.count);
  });

  it("a steward mandate scoped app:droneengage_studio refuses another App's item with the scope reason", async () => {
    seedLegacyMandate("M-0004", "app:droneengage_studio", ["hold"]);
    const m = { id: "M-0004" };

    // an item on another App is out of scope — the refusal names the mandate and its scope
    const out = await post("/api/items/WS-0001/hold", { mandate: m.id });
    expect(out.status).toBe(403);
    const outBody = (await out.json()) as { message: string };
    expect(outBody.message).toContain(`mandate ${m.id} scope 'app:droneengage_studio'`);
    expect(outBody.message).toContain("does not cover WS-0001");

    // an item on the App is in scope — the powered action lands
    const inScope = await post("/api/items/WS-0002/hold", { mandate: m.id });
    expect(inScope.status).toBe(200);
  });

  it("te validate flags an app: entry that names no App", async () => {
    seedLegacyMandate("M-0005", "app:nosuchapp", ["accept"]);
    const res = await get("/api/findings?ws=ws");
    expect(res.status).toBe(200);
    const findings = (await res.json()) as Array<{
      severity: string;
      kind: string;
      message: string;
      path?: string;
    }>;
    const hit = findings.find(
      (f) => f.kind === "unresolved_ref" && f.message.includes("app:nosuchapp"),
    );
    expect(hit).toBeDefined();
    expect(hit!.severity).toBe("warning");
    expect(hit!.message).toContain("names no App");
  });
});
