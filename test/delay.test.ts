import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { delayCmd } from "../src/cli/commands/actions.js";
import { daemonApi } from "../src/cli/client.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { admit, type AdmissionContext } from "../src/core/dispatch/selector.js";
import type { Actor } from "../src/core/model/actor.js";
import { readAllEvents } from "../src/core/events/log.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { startDaemon } from "../src/daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { PlansStore } from "../src/daemon/store/store.js";

const T0 = "2026-11-29T00:00:00.000Z";
const DUE = "2026-11-29T02:00:00.000Z";
const AFTER = "2026-11-29T02:00:00.001Z";
const here = dirname(fileURLToPath(import.meta.url));

const item = (id: string) => `---\nid: ${id}\ntype: task\ntitle: ${id} delay test\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n`;

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const orig = process.stdout.write;
  let text = "";
  process.stdout.write = ((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await fn(), text };
  } finally {
    process.stdout.write = orig;
  }
}

async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "te-delay-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\nresources: {}\n");
  for (const id of ["WS-0001", "WS-0002", "WS-0003"]) {
    writeFileSync(join(plans, "items", "WS", `${id}.md`), item(id));
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock(T0);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const sessions = new SessionRegistry("test", undefined, clock);
  const wsr: WorkspaceRuntime = { ws, store };
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", wsr]]),
    sessions,
    bus: new EventBus(),
  };
  const daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
  const ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
  return { home, plans, clock, ops, daemon };
}

describe("te delay (TE-0458)", () => {
  let fx: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => {
    fx = await fixture();
  }, 20_000);
  afterAll(async () => {
    await fx.daemon.close();
    rmSync(fx.home, { recursive: true, force: true });
  });

  it("the CLI writes ready_at and holds for an ISO datetime or +2h; --clear removes the field and unholds", async () => {
    const iso = await capture(() => delayCmd(["WS-0001", DUE], fx.home));
    expect(iso.code).toBe(0);
    expect(iso.text).toContain(`until ${DUE}`);
    expect(fx.ops.item("WS-0001").meta.status).toBe("hold");
    expect((fx.ops.item("WS-0001").meta as Record<string, unknown>).ready_at).toBe(DUE);

    let cleared = await capture(() => delayCmd(["WS-0001", "--clear"], fx.home));
    expect(cleared.code).toBe(0);
    expect(cleared.text).toContain("delay cleared");
    expect(fx.ops.item("WS-0001").meta.status).toBe("ready");
    expect((fx.ops.item("WS-0001").meta as Record<string, unknown>).ready_at).toBeUndefined();

    const before = Date.now();
    const plus = await capture(() => delayCmd(["WS-0001", "+2h"], fx.home));
    expect(plus.code).toBe(0);
    const readyAt = Date.parse(String((fx.ops.item("WS-0001").meta as Record<string, unknown>).ready_at));
    expect(readyAt).toBeGreaterThanOrEqual(before + 2 * 3_600_000 - 1_000);
    expect(readyAt).toBeLessThanOrEqual(Date.now() + 2 * 3_600_000 + 1_000);
    expect(fx.ops.item("WS-0001").meta.status).toBe("hold");

    cleared = await capture(() => delayCmd(["WS-0001", "--clear"], fx.home));
    expect(cleared.code).toBe(0);
    expect(fx.ops.item("WS-0001").meta.status).toBe("ready");
    expect((fx.ops.item("WS-0001").meta as Record<string, unknown>).ready_at).toBeUndefined();
  });

  it("the CLI refuses natural-language dates instead of parsing them", async () => {
    const orig = process.stderr.write;
    let text = "";
    process.stderr.write = ((chunk: unknown) => {
      text += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await delayCmd(["WS-0001", "March 3 2026"], fx.home)).toBe(2);
    } finally {
      process.stderr.write = orig;
    }
    expect(text).toContain("use an ISO datetime or +<period>");
    await expect(
      daemonApi("POST", "/api/items/WS-0001/delay", { ready_at: "March 3 2026" }, fx.home),
    ).rejects.toThrow();
  });

  it("the daemon sweep unholds only after ready_at, keeps the field, and a plain hold never auto-releases", async () => {
    await daemonApi("POST", "/api/items/WS-0002/delay", { ready_at: DUE }, fx.home);
    await fx.ops.hold("WS-0003", "plain hold");
    expect(fx.ops.item("WS-0002").meta.status).toBe("hold");
    expect(fx.ops.item("WS-0003").meta.status).toBe("hold");

    const actor: Actor = { kind: "agent", session: "devin", machine: "test", role: "coder" };
    const admission: AdmissionContext = {
      machine: "test",
      actors: [actor],
      clock: fx.clock,
      maxAttempts: 5,
      fixRounds: 3,
      fixes: new Map(),
      mintedSessions: new Set(),
      isLive: () => true,
      takeoverGraceMs: 15 * 60_000,
    };
    const asRunItem = (id: string) => {
      const meta = fx.ops.item(id).meta;
      return { id, status: meta.status, title: meta.title, type: meta.type };
    };
    expect(admit(asRunItem("WS-0002"), actor, "work", admission).ok).toBe(false);
    expect(fx.ops.autoTransitionsDue()).toEqual([]);
    expect(await fx.ops.autoTransitions()).toEqual([]);

    fx.clock.set(AFTER);
    // the date alone does not admit it — the sweep's status move does
    expect(admit(asRunItem("WS-0002"), actor, "work", admission).ok).toBe(false);
    expect(fx.ops.autoTransitionsDue().map((d) => d.id)).toEqual(["WS-0002"]);
    expect(await fx.ops.autoTransitions()).toEqual(["WS-0002"]);
    expect(fx.ops.item("WS-0002").meta.status).toBe("ready");
    expect((fx.ops.item("WS-0002").meta as Record<string, unknown>).ready_at).toBe(DUE);
    expect(fx.ops.item("WS-0003").meta.status).toBe("hold");

    expect(admit(asRunItem("WS-0002"), actor, "work", admission).ok).toBe(true);
    expect(admit(asRunItem("WS-0003"), actor, "work", admission).ok).toBe(false);

    const events = await readAllEvents(join(fx.plans, "events"));
    const holdEv = events.events.find((e) => e.item === "WS-0002" && e.action === "hold");
    expect(holdEv?.actor).toBe("human");
    const ev = events.events.find((e) => e.item === "WS-0002" && e.action === "unhold");
    expect(ev?.actor).toBe("daemon");
  });

  it("the board card renders a held item's ready_at as an until date", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(app).toContain("i.status === S.hold && i.ready_at");
    expect(app).toContain(">until ${new Date(i.ready_at).toLocaleString()}<");
  });
});
