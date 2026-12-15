import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0765 / TE-0759: the human fixes a refused approval in one step.
 * `ops.approve(id, …, {app}|{crossCutting})` writes the item's Touches line
 * through store.setTouchesAtApproval — '<key>: **' per App (the stored
 * key's own case) or the 'cross-cutting — <reason>' mark — logs
 * 'human set Touches at approval: …', then approves. Only an empty or TBD
 * Touches takes the write; an unknown App refuses naming the nearest one.
 * The API refuses app/cross_cutting from an agent session on both the
 * /approve and /approve_plan routes. Fixture workspace mirrors
 * app-link-approve.test.ts: packs [teamengage, apps], two Apps.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;
let app: FastifyInstance;

function item(id: string, status: string, extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

const touches = (entries: string) => `## Summary\nx\n\n**Touches:** ${entries}\n`;
const taskDoc = (id: string, entries: string) =>
  `---\nte: ${id}\n---\n# ${id} — work\n\n**Depends on:** nothing\n**Touches:** ${entries}\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`;

const itemText = (id: string) => {
  const prefix = id.split("-")[0];
  return readFileSync(join(plans, "items", prefix, `${id}.md`), "utf8");
};
const taskText = (rel: string) => readFileSync(join(root, rel), "utf8");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-approve-fix-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  doc(
    "apps/mavlink.app.md",
    "---\nid: app-mavlink\ntitle: mavlink module\nstatus: active\nkind: module\n" +
      "repo: droneengage_mavlink\naliases: [de_mavlink, sharedkey]\ndomains: [mavlink]\n---\n\nthe mavlink app\n",
  );
  doc(
    "apps/studio.app.md",
    "---\nid: app-studio\ntitle: studio sim\nstatus: active\nkind: module\n" +
      "repo: droneengage_studio\naliases: [sharedkey]\ndomains: [simulation]\n---\n\nthe studio app\n",
  );

  // WS-0001: TBD Touches — --app writes '<key>: **' and approves
  item("WS-0001", "draft", "domains: [mavlink]\nsource: tasks/WS-0001.md\n", touches("TBD"));
  doc("tasks/WS-0001.md", taskDoc("WS-0001", "TBD"));
  // WS-0002: case converts to the App key's own spelling
  item("WS-0002", "draft", "domains: [mavlink]\nsource: tasks/WS-0002.md\n", touches("TBD"));
  doc("tasks/WS-0002.md", taskDoc("WS-0002", "TBD"));
  // WS-0003: an unknown App name refuses with the nearest App
  item("WS-0003", "draft", "domains: [mavlink]\nsource: tasks/WS-0003.md\n", touches("TBD"));
  doc("tasks/WS-0003.md", taskDoc("WS-0003", "TBD"));
  // WS-0004: real Touches already — --app refuses, points at the line
  item("WS-0004", "draft", "domains: [mavlink]\nsource: tasks/WS-0004.md\n", touches("droneengage_mavlink: src/**"));
  doc("tasks/WS-0004.md", taskDoc("WS-0004", "droneengage_mavlink: src/**"));
  // WS-0005: --cross-cutting writes the mark and approves
  item("WS-0005", "draft", "domains: [mavlink]\nsource: tasks/WS-0005.md\n", touches("TBD"));
  doc("tasks/WS-0005.md", taskDoc("WS-0005", "TBD"));
  // WS-0006: --app and --cross-cutting together refuse
  item("WS-0006", "draft", "domains: [mavlink]\nsource: tasks/WS-0006.md\n", touches("TBD"));
  doc("tasks/WS-0006.md", taskDoc("WS-0006", "TBD"));
  // WS-0007: a bare --cross-cutting refuses — the mark needs a reason
  item("WS-0007", "draft", "domains: [mavlink]\nsource: tasks/WS-0007.md\n", touches("TBD"));
  doc("tasks/WS-0007.md", taskDoc("WS-0007", "TBD"));
  // WS-0008: the API route's agent-session refusal
  item("WS-0008", "draft", "domains: [mavlink]\nsource: tasks/WS-0008.md\n", touches("TBD"));
  doc("tasks/WS-0008.md", taskDoc("WS-0008", "TBD"));
  // WS-0009: two Apps at once
  item("WS-0009", "draft", "domains: [mavlink]\nsource: tasks/WS-0009.md\n", touches("TBD"));
  doc("tasks/WS-0009.md", taskDoc("WS-0009", "TBD"));

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);

  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions,
    bus: new EventBus(),
  };
  app = Fastify();
  registerApiRoutes(app, ctx);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  rmSync(home, { recursive: true, force: true });
});

describe("approve --app (TE-0765)", () => {
  it("writes '<key>: **' into Touches, logs it and approves", async () => {
    const r = await ops.approve("WS-0001", undefined, undefined, undefined, {
      app: ["droneengage_mavlink"],
    });
    expect(r.meta.status).toBe("ready");
    expect(taskText("tasks/WS-0001.md")).toContain("**Touches:** droneengage_mavlink: **");
    expect(itemText("WS-0001")).toContain("set Touches at approval: droneengage_mavlink: **");
    expect(ops.index.get("WS-0001")!.meta.status).toBe("ready");
  });

  it("converts the App id's case to the stored key's own case", async () => {
    const r = await ops.approve("WS-0002", undefined, undefined, undefined, {
      app: ["DroneEngage_Mavlink"],
    });
    expect(r.meta.status).toBe("ready");
    expect(taskText("tasks/WS-0002.md")).toContain("**Touches:** droneengage_mavlink: **");
  });

  it("accepts a comma string and several Apps", async () => {
    const r = await ops.approve("WS-0009", undefined, undefined, undefined, {
      app: "droneengage_mavlink, droneengage_studio",
    });
    expect(r.meta.status).toBe("ready");
    const t = taskText("tasks/WS-0009.md");
    expect(t).toContain("droneengage_mavlink: **");
    expect(t).toContain("droneengage_studio: **");
  });

  it("refuses an unknown App and names the nearest one", async () => {
    await expect(
      ops.approve("WS-0003", undefined, undefined, undefined, { app: ["nosuchapp"] }),
    ).rejects.toThrow(/no App 'nosuchapp'.*nearest App: app-mavlink/);
    expect(ops.index.get("WS-0003")!.meta.status).toBe("draft");
    expect(taskText("tasks/WS-0003.md")).toContain("**Touches:** TBD");
  });

  it("refuses --app when Touches already has entries", async () => {
    await expect(
      ops.approve("WS-0004", undefined, undefined, undefined, { app: ["droneengage_studio"] }),
    ).rejects.toThrow(/already names Touches.*edit the \*\*Touches:\*\* line/);
    expect(ops.index.get("WS-0004")!.meta.status).toBe("draft");
  });
});

describe("approve --cross-cutting (TE-0765)", () => {
  it("writes the mark with its reason and approves", async () => {
    const r = await ops.approve("WS-0005", undefined, undefined, undefined, {
      crossCutting: "release notes for all modules",
    });
    expect(r.meta.status).toBe("ready");
    expect(taskText("tasks/WS-0005.md")).toContain(
      "**Touches:** cross-cutting — release notes for all modules",
    );
    expect(itemText("WS-0005")).toContain(
      "set Touches at approval: cross-cutting — release notes for all modules",
    );
  });

  it("refuses --app and --cross-cutting together", async () => {
    await expect(
      ops.approve("WS-0006", undefined, undefined, undefined, {
        app: ["droneengage_mavlink"],
        crossCutting: "x",
      }),
    ).rejects.toThrow(/not both/);
    expect(ops.index.get("WS-0006")!.meta.status).toBe("draft");
  });

  it("refuses a cross-cutting mark with no reason", async () => {
    await expect(
      ops.approve("WS-0007", undefined, undefined, undefined, { crossCutting: "  " }),
    ).rejects.toThrow(/needs a reason/);
    expect(ops.index.get("WS-0007")!.meta.status).toBe("draft");
  });
});

describe("approve fix — human-only at the API (TE-0765)", () => {
  const post = (path: string, payload: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url: path, payload: payload as Record<string, unknown>, headers });

  it("refuses app/cross_cutting from an agent session on /approve", async () => {
    const res = await post(
      "/api/items/WS-0008/approve",
      { app: ["droneengage_mavlink"] },
      { "x-te-session": "agent-token" },
    );
    expect(res.statusCode).toBe(403);
    expect(ops.index.get("WS-0008")!.meta.status).toBe("draft");
  });

  it("refuses cross_cutting from an agent session on /approve_plan", async () => {
    const res = await post(
      "/api/items/WS-0008/approve_plan",
      { cross_cutting: "x" },
      { "x-te-session": "agent-token" },
    );
    expect(res.statusCode).toBe(403);
  });

  it("accepts the fix from the human seat on /approve", async () => {
    const res = await post("/api/items/WS-0008/approve", {
      app: ["droneengage_mavlink"],
    });
    expect(res.statusCode).toBe(200);
    expect(ops.index.get("WS-0008")!.meta.status).toBe("ready");
    expect(taskText("tasks/WS-0008.md")).toContain("**Touches:** droneengage_mavlink: **");
  });
});
