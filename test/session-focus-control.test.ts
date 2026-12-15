import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus, registerEventRoutes } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { readAllEvents } from "../src/core/events/log.js";

/**
 * TE-0795 — the human controls a session's focus: POST
 * /api/sessions/:id/focus sets, locks, unlocks and clears it (human-only —
 * an agent session header is refused), /api/sessions carries the focus on
 * each live row, and every change logs one session_focus event naming the
 * actor. The agent side keeps TE-0793's rules: an unlocked focus can be
 * set or cleared through /agent/focus, a locked one refuses both.
 *
 * Fixture: two workspaces — `side` (hello/bind) and `main` (the focus
 * target). Events assert against `main`'s stream.
 */

let home: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let mainEventsDir: string;

function taskFile(plans: string, id: string, status: string) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n---\n\n## Summary\nx\n`,
  );
}

async function addWorkspace(key: string, prefix: string): Promise<WorkspaceRuntime> {
  const root = join(home, key);
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), `name: ${key}\nprefix: ${prefix}\npacks: [teamengage]\n`);
  taskFile(plans, `${prefix}-0001`, "ready");
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const wsr = { ws, store };
  ctx.workspaces.set(key, wsr);
  store.onEvent = (ev) => ctx.bus.publish(ev);
  return wsr;
}

/** Human API call — bearer token, never an agent session header. */
function humanCall(method: "GET" | "POST", path: string, body?: unknown) {
  return fetch(`${daemon.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${daemon.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** The same route carrying an agent session header — must be refused. */
function agentHeaderCall(method: "POST", path: string, token: string, body?: unknown) {
  return fetch(`${daemon.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${daemon.token}`,
      [SESSION_HEADER]: token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body ?? {}),
  });
}

async function hello(agent: string, workspace: string): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent, workspace }),
  });
  const text = await res.text();
  expect(res.status).toBe(200);
  const token = /^token (\S+)/.exec(text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

function sessionOf(agent: string) {
  const s = ctx.sessions.list().find((x) => x.agent === agent);
  expect(s, `live session for ${agent}`).toBeDefined();
  return s!;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-session-focus-control-"));
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  await addWorkspace("side", "SD");
  const main = await addWorkspace("main", "WS");
  mainEventsDir = join(main.ws.plansDir, "events");

  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
      registerAgentRoutes(app, ctx);
    },
  });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("POST /api/sessions/:id/focus — the human controls focus (TE-0795)", () => {
  it("sets and locks a focus; /api/sessions carries it; the agent is refused", async () => {
    const token = await hello("ctl-set", "side");
    const sid = sessionOf("ctl-set").id;

    const set = await humanCall("POST", `/api/sessions/${encodeURIComponent(sid)}/focus`, {
      workspace: "main",
      apps: ["de_comm"],
      locked: true,
    });
    expect(set.status).toBe(200);
    const body = (await set.json()) as { focus: { workspace: string; apps: string[]; locked?: boolean; set_by?: string } };
    expect(body.focus.workspace).toBe("main");
    expect(body.focus.apps).toEqual(["de_comm"]);
    expect(body.focus.locked).toBe(true);
    expect(body.focus.set_by).toBe("human");

    // the sessions list shows it
    const list = (await (await humanCall("GET", "/api/sessions")).json()) as Array<{ id: string; focus?: unknown }>;
    expect(list.find((s) => s.id === sid)?.focus).toMatchObject({ workspace: "main", locked: true });

    // a locked focus refuses every agent change — set and clear alike
    const agentSet = await fetch(`${daemon.url}/agent/focus`, {
      method: "POST",
      headers: { [SESSION_HEADER]: token, "content-type": "application/json" },
      body: JSON.stringify({ workspace: "side" }),
    });
    expect(agentSet.status).toBe(403);
    const agentClear = await fetch(`${daemon.url}/agent/focus`, {
      method: "POST",
      headers: { [SESSION_HEADER]: token, "content-type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    expect(agentClear.status).toBe(403);
    expect(sessionOf("ctl-set").focus?.workspace).toBe("main");
  });

  it("is human-only — an agent session header is refused", async () => {
    const token = await hello("ctl-human-only", "side");
    const sid = sessionOf("ctl-human-only").id;
    const res = await agentHeaderCall("POST", `/api/sessions/${encodeURIComponent(sid)}/focus`, token, {
      workspace: "main",
    });
    expect(res.status).toBe(403);
    expect(sessionOf("ctl-human-only").focus).toBeUndefined();
  });

  it("unlocks, re-sets and clears; each change logs one session_focus event", async () => {
    await hello("ctl-cycle", "side");
    const sid = sessionOf("ctl-cycle").id;
    const url = `/api/sessions/${encodeURIComponent(sid)}/focus`;

    // lock-only on a session with no focus refuses
    const lockNone = await humanCall("POST", url, { locked: true });
    expect(lockNone.status).toBe(400);

    await humanCall("POST", url, { workspace: "main", apps: ["de_comm"] });
    expect(sessionOf("ctl-cycle").focus?.locked).toBeUndefined();

    // --unlock semantics: locked:true then locked:false keeps workspace+apps
    await humanCall("POST", url, { locked: true });
    expect(sessionOf("ctl-cycle").focus?.locked).toBe(true);
    await humanCall("POST", url, { locked: false });
    const unlocked = sessionOf("ctl-cycle").focus;
    expect(unlocked?.workspace).toBe("main");
    expect(unlocked?.apps).toEqual(["de_comm"]);
    expect(unlocked?.locked).toBeUndefined();

    // a re-set without a flag keeps the existing lock — never dropped silently
    await humanCall("POST", url, { locked: true });
    await humanCall("POST", url, { workspace: "side" });
    expect(sessionOf("ctl-cycle").focus).toMatchObject({ workspace: "side", locked: true });

    const cleared = await humanCall("POST", url, { clear: true });
    expect(cleared.status).toBe(200);
    expect(sessionOf("ctl-cycle").focus).toBeUndefined();

    // the events: one session_focus per change, actor human, on main's stream
    // (the lock-only refusal and the clear of an absent focus log nothing —
    //  the last set targeted 'side', so its event sits on side's stream)
    const events = (await readAllEvents(mainEventsDir)).events.filter((e) => e.action === "session_focus");
    const ours = events.filter((e) => e.session === sid || (e.data as { session?: string })?.session === sid);
    expect(ours.length).toBeGreaterThanOrEqual(3); // set, lock, unlock (+re-set went to side)
    for (const e of ours) expect(e.actor).toBe("human");
  });

  it("an agent sets and clears only an unlocked focus on its own session", async () => {
    const token = await hello("ctl-agent", "side");
    const call = (body: unknown) =>
      fetch(`${daemon.url}/agent/focus`, {
        method: "POST",
        headers: { [SESSION_HEADER]: token, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const set = await call({ workspace: "main", apps: ["de_comm"] });
    expect(set.status).toBe(200);
    expect((await set.text())).toContain("focus main / de_comm");

    const clear = await call({ clear: true });
    expect(clear.status).toBe(200);
    expect(await clear.text()).toContain("focus cleared");
    expect(sessionOf("ctl-agent").focus).toBeUndefined();

    // clear with no focus is a no-op, not an error
    const again = await call({ clear: true });
    expect(again.status).toBe(200);
    expect(await again.text()).toContain("no focus to clear");
  });
});
