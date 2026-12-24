import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Dispatcher } from "../dispatch/dispatch.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { PlansStore } from "../store/store.js";
import { SessionRegistry } from "../sessions/sessions.js";
import type { DaemonCtx, WorkspaceRuntime } from "../server/context.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import { EventBus } from "./events.js";
import { registerApiRoutes } from "./api.js";

/**
 * TE-0710 — a steward's answer records who really answered: the decision
 * file's decided_by names the run id, while a human's own answer still
 * writes 'human'. An answer on an item with no open question is refused
 * with the decision that closed it and who made it.
 */

let home: string;
let sessions: SessionRegistry;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;
const activeDispatchers: Dispatcher[] = [];

function item(id: string, status: string, extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

async function makeWs(): Promise<WorkspaceRuntime> {
  const root = join(home, `ws-${Math.random().toString(36).slice(2, 7)}`);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage]\nresources:\n  self: { kind: git, path: . }\n",
  );
  const question = (text: string) =>
    `question:\n  text: ${text}\n  asked_by: agent@test#1234\n  asked_at: "2026-12-10T00:00:00.000Z"\n`;
  // both items sit ready with an open question — the released-claim shape
  // the bug report describes (a steward answers while the holder is away)
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001", "ready", question("ship?")));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), item("WS-0002", "ready", question("color?")));
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  return { ws, store };
}

/** a live steward run without a spawned child — pidAlive(process.pid) holds */
function seatRun(d: Dispatcher, runId: string, mandate: string, items: string[]): void {
  type Runs = Map<
    string,
    { id: string; mandate: string; items: string[]; pid: number; started_at: string }
  >;
  (d as unknown as { stewardRuns: Runs }).stewardRuns.set(runId, {
    id: runId,
    mandate,
    items,
    pid: process.pid,
    started_at: new Date().toISOString(),
  });
}

function seedLegacyMandate(input: { request: string; scope: string; powers: string[] }): string {
  const wsr = ctx.workspaces.get("ws");
  if (!wsr) throw new Error("workspace ws missing");
  mkdirSync(join(wsr.ws.plansDir, "mandates"), { recursive: true });
  writeFileSync(
    join(wsr.ws.plansDir, "mandates", "M-0001.json"),
    `${JSON.stringify(
      {
        id: "M-0001",
        request: input.request,
        scope: input.scope,
        powers: input.powers,
        state: "active",
        created_by: { session: "test", machine: "test" },
        created_at: "2026-12-01T00:00:00.000Z",
        confirmed_at: "2026-12-01T00:00:00.000Z",
      },
      null,
      2,
    )}\n`,
  );
  return "M-0001";
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-steward-answer-"));
  sessions = new SessionRegistry("test");
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions,
    bus: new EventBus(),
    dispatchers: new Map(),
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

afterEach(() => {
  while (activeDispatchers.length) activeDispatchers.pop()?.stopAll();
  ctx.workspaces.clear();
  ctx.dispatchers?.clear();
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("steward answer provenance (TE-0710)", () => {
  it("a steward answer names its run in the decision file; a human answer still says human", async () => {
    const wsr = await makeWs();
    ctx.workspaces.set("ws", wsr);
    const d = new Dispatcher(wsr, sessions, home);
    activeDispatchers.push(d);
    ctx.dispatchers?.set("ws", d);
    const mandateId = seedLegacyMandate({
      request: "answer the waiting item",
      scope: "WS-0001",
      powers: ["answer"],
    });
    expect(mandateId).toBe("M-0001");
    const runId = "steward-M-0001-seat-1";
    seatRun(d, runId, mandateId, ["WS-0001"]);

    const res = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        run: runId,
        mandate: mandateId,
        item: "WS-0001",
        action: "answer",
        text: "ship it",
      }),
    });
    expect(res.status).toBe(200);
    const decision = readFileSync(join(wsr.ws.plansDir, "decisions", "D-0001.md"), "utf8");
    expect(decision).toContain(`decided_by: ${runId}`);

    // a human's own answer keeps decided_by: human
    const human = await api("/api/items/WS-0002/answer?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "blue" }),
    });
    expect(human.status).toBe(200);
    const own = readFileSync(join(wsr.ws.plansDir, "decisions", "D-0002.md"), "utf8");
    expect(own).toContain("decided_by: human");
  });

  it("an answer with no open question is refused naming the decision that closed it and who made it", async () => {
    const wsr = await makeWs();
    ctx.workspaces.set("ws", wsr);
    const d = new Dispatcher(wsr, sessions, home);
    activeDispatchers.push(d);
    ctx.dispatchers?.set("ws", d);
    const mandateId = seedLegacyMandate({
      request: "answer the waiting item",
      scope: "WS-0001",
      powers: ["answer"],
    });
    const runId = "steward-M-0001-seat-1";
    seatRun(d, runId, mandateId, ["WS-0001"]);

    const res = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        run: runId,
        mandate: mandateId,
        item: "WS-0001",
        action: "answer",
        text: "ship it",
      }),
    });
    expect(res.status).toBe(200);

    // the human's late answer is refused with the real story — which
    // decision closed the question and who made it
    const late = await api("/api/items/WS-0001/answer?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "hold on" }),
    });
    expect(late.status).toBe(400);
    const { message } = (await late.json()) as { message: string };
    expect(message).toContain("no open question on WS-0001");
    expect(message).toContain("D-0001");
    expect(message).toContain(runId);
    expect(message).toContain("change_answer");
  });

  it("a pre-change decision file still parses — decided_by stays a plain string", async () => {
    const { parseMarkdown } = await import("../../core/files/markdown.js");
    const { DecisionMeta } = await import("../../core/model/decision.js");
    const old = [
      "---",
      "id: D-0001",
      "title: ship it",
      "item: WS-0001",
      "decided_by: human",
      "machine: laptop",
      "created: 2026-12-10",
      "version: 1",
      "---",
      "",
      "## Question",
      "ship?",
      "",
      "## Answer",
      "ship it",
      "",
    ].join("\n");
    const doc = parseMarkdown(old, DecisionMeta, "D-0001.md");
    expect(doc.meta.decided_by).toBe("human");
    expect(doc.meta.id).toBe("D-0001");
  });
});
