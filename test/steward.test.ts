import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Dispatcher } from "../src/daemon/dispatch/dispatch.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";

/**
 * TE-0594 (DC5) — the steward end to end: dispatch wakes run.steward at a
 * decision point inside an active mandate's scope (debounced, one run per
 * mandate), the run's one decision goes through /api/steward/decision —
 * powered acts under the mandate's check, strict autonomy and a
 * same-model steward refused to accept — and every decision lands in the
 * inbox's steward list and the digest.
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface SeedItem {
  id: string;
  type?: string;
  status?: string;
  submittedModel?: string;
  aiReview?: { verdict: "ok" | "issues"; summary: string; reviewerModel?: string };
  question?: { text: string; to?: "peer" };
}

let home: string;
let sessions: SessionRegistry;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;
const events: Array<{ kind: string; data: Record<string, unknown> }> = [];
const activeDispatchers: Dispatcher[] = [];

async function makeWs(config: string, seedItems: SeedItem[]): Promise<WorkspaceRuntime> {
  const root = join(home, `ws-${Math.random().toString(36).slice(2, 7)}`);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\npacks: [teamengage]\nresources:\n  self: { kind: git, path: ., worktree: false }\n${config}`,
  );
  for (const item of seedItems) {
    const lines = [
      `id: ${item.id}`,
      `type: ${item.type ?? "task"}`,
      `title: ${item.id} title`,
      `status: ${item.status ?? "ready"}`,
    ];
    if (item.submittedModel) lines.push(`submitted_model: ${item.submittedModel}`);
    if (item.aiReview) {
      lines.push(
        "ai_review:",
        `  verdict: ${item.aiReview.verdict}`,
        `  summary: "${item.aiReview.summary}"`,
        ...(item.aiReview.reviewerModel ? [`  reviewer_model: ${item.aiReview.reviewerModel}`] : []),
        "  reviewed_by: rev@test#1111",
        '  reviewed_at: "2026-11-23T00:00:00.000Z"',
      );
    }
    if (item.question) {
      lines.push(
        "question:",
        `  text: ${item.question.text}`,
        ...(item.question.to ? [`  to: ${item.question.to}`] : []),
        "  asked_by: agent@test#1234",
        '  asked_at: "2026-11-23T00:00:00.000Z"',
      );
    }
    lines.push("version: 1");
    writeFileSync(
      join(plans, "items", "WS", `${item.id}.md`),
      `---\n${lines.join("\n")}\n---\n\n## Summary\nx\n`,
    );
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws: LoadedWorkspace = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  return { ws, store };
}

function dispatcher(wsr: WorkspaceRuntime): Dispatcher {
  const instance = new Dispatcher(
    wsr,
    sessions,
    home,
    (kind, data) => events.push({ kind, data }),
  );
  activeDispatchers.push(instance);
  return instance;
}

/** a fake steward CLI that stays alive so its run id validates decisions */
function fakeSteward(model?: string, quick = false): string {
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, `fake-steward${model ? `-${model}` : ""}${quick ? "-quick" : ""}`);
  writeFileSync(
    script,
    quick
      ? '#!/bin/sh\necho "steward done on $TE_ITEM under $TE_MANDATE ($TE_EVENT)"\nexit 0\n'
      : '#!/bin/sh\necho "steward alive on $TE_ITEM under $TE_MANDATE ($TE_EVENT)"\nexec sleep 120\n',
  );
  chmodSync(script, 0o755);
  return script;
}

function writeMachineRunSteward(command: string): void {
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "machine.yaml"),
    `name: test\nrun:\n  steward: "${command}"\n  nice: 0\n`,
  );
}

async function untilEvent(kind: string, count: number, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (events.filter((entry) => entry.kind === kind).length < count && Date.now() < deadline) {
    await sleep(40);
  }
}

async function proposeMandate(body: Record<string, unknown>): Promise<string> {
  const res = await api("/api/mandates?ws=ws", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  const { mandate } = (await res.json()) as { mandate: { id: string } };
  const confirm = await api(`/api/mandates/${mandate.id}/confirm?ws=ws`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(confirm.status).toBe(200);
  return mandate.id;
}

const stewardDecisions = async () =>
  ((await (await api("/api/inbox?ws=ws")).json()) as {
    steward_decisions?: Array<Record<string, unknown>>;
  }).steward_decisions ?? [];

beforeAll(async () => {
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-steward-"));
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
  for (const session of sessions.list()) sessions.disconnect(session.id);
  ctx.workspaces.clear();
  ctx.dispatchers?.clear();
  events.length = 0;
  rmSync(join(home, ".teamengage", "machine.yaml"), { force: true });
  rmSync(join(home, "dispatch"), { recursive: true, force: true });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("steward (TE-0594)", () => {
  it("wakes run.steward inside the mandate's scope only, debounces, and the decision lands in inbox and digest", async () => {
    writeMachineRunSteward(fakeSteward());
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "waiting", question: { text: "which port?" } },
      { id: "WS-0002", status: "waiting", question: { text: "out of scope" } },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    const mandateId = await proposeMandate({
      request: "answer the port question",
      scope: "WS-0001",
      powers: ["answer"],
    });
    expect(mandateId).toBe("M-0001");

    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.mandate).toBe("M-0001");
    expect(start.item).toBe("WS-0001");
    expect(start.kind).toBe("question");
    const runId = String(start.run);
    expect(runId).toContain("steward-M-0001-WS-0001-question");

    // debounce + one-run-per-mandate: the next tick wakes nothing new
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);

    // the run id is the credential — a wrong item or a dead run is refused
    const wrongItem = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run: runId, mandate: "M-0001", item: "WS-0002", action: "advice", recommendation: "x" }),
    });
    expect(wrongItem.status).toBe(403);
    const deadRun = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run: "steward-nope", mandate: "M-0001", item: "WS-0001", action: "advice", recommendation: "x" }),
    });
    expect(deadRun.status).toBe(403);

    // the powered decision — answer under the mandate
    const decision = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        run: runId,
        mandate: "M-0001",
        item: "WS-0001",
        event: "question",
        action: "answer",
        text: "use port 8080",
      }),
    });
    expect(decision.status).toBe(200);
    const decided = (await decision.json()) as { decision: Record<string, unknown> };
    expect(decided.decision.action).toBe("answer");

    const item = await (await api("/api/items/WS-0001?ws=ws")).json() as { meta?: { status?: string } };
    expect(item.meta?.status).not.toBe("waiting");

    // the record: inbox steward list and the digest both carry it with the mandate id
    const decisions = await stewardDecisions();
    expect(decisions.length).toBe(1);
    expect(decisions[0]).toMatchObject({
      item: "WS-0001",
      mandate: "M-0001",
      event: "question",
      decision: "answer",
    });

    const digest = (await (await api("/api/digest?ws=ws")).json()) as {
      steward?: Array<Record<string, unknown>>;
    };
    expect(digest.steward?.length).toBe(1);
    expect(digest.steward?.[0]).toMatchObject({ item: "WS-0001", mandate: "M-0001", decision: "answer" });
  }, 30_000);

  it("strict autonomy refuses accept; an escalate decision lands in the inbox with its recommendation", async () => {
    writeMachineRunSteward(fakeSteward());
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      {
        id: "WS-0001",
        status: "in_review",
        aiReview: { verdict: "ok", summary: "looks fine" },
      },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    // autonomy stays strict (the default)
    await proposeMandate({
      request: "watch the review",
      scope: "WS-0001",
      powers: ["accept"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    const runId = String(events.find((e) => e.kind === "steward_start")!.data.run);

    const accept = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run: runId, mandate: "M-0001", item: "WS-0001", action: "accept" }),
    });
    expect(accept.status).toBe(403);
    expect(((await accept.json()) as { message?: string }).message).toContain("strict autonomy");

    const escalate = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        run: runId,
        mandate: "M-0001",
        item: "WS-0001",
        event: "verdict",
        action: "escalate",
        recommendation: "accept looks right but strict autonomy keeps it yours",
      }),
    });
    expect(escalate.status).toBe(200);

    const decisions = await stewardDecisions();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      item: "WS-0001",
      mandate: "M-0001",
      decision: "escalate",
    });
    expect(String(decisions[0].recommendation)).toContain("strict autonomy");
  }, 30_000);

  it("a steward on the coder's model is advice-only — accept is refused, advice is recorded", async () => {
    writeMachineRunSteward(`${fakeSteward()} --model same-model`);
    const wsr = await makeWs(`autonomy: solo\ndispatch:\n  enabled: true\n  filter: "*"\n`, [
      {
        id: "WS-0001",
        status: "in_review",
        submittedModel: "same-model",
        aiReview: { verdict: "ok", summary: "looks fine" },
      },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    await proposeMandate({
      request: "watch the review",
      scope: "WS-0001",
      powers: ["accept"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.model).toBe("same-model");
    const runId = String(start.run);

    const accept = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run: runId, mandate: "M-0001", item: "WS-0001", action: "accept" }),
    });
    expect(accept.status).toBe(403);
    expect(((await accept.json()) as { message?: string }).message).toContain("advice-only");

    const advice = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        run: runId,
        mandate: "M-0001",
        item: "WS-0001",
        event: "review",
        action: "advice",
        recommendation: "same model wrote it — a second pair of eyes should accept",
      }),
    });
    expect(advice.status).toBe(200);

    const decisions = await stewardDecisions();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ decision: "advice", mandate: "M-0001" });
  }, 30_000);

  it("scope and debounce hold on their own — an exiting steward leaves no mask for a second run", async () => {
    // the steward exits at once, so the one-run-per-mandate guard is free
    // on the next tick: only the scope filter keeps WS-0002 quiet and only
    // the debounce keeps WS-0001 from waking again
    writeMachineRunSteward(fakeSteward(undefined, true));
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "waiting", question: { text: "in scope" } },
      { id: "WS-0002", status: "waiting", question: { text: "out of scope" } },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    await proposeMandate({
      request: "answer the in-scope question",
      scope: "WS-0001",
      powers: ["answer"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.item).toBe("WS-0001");

    // two more sweeps with the mandate idle: WS-0001 is inside the debounce
    // window, WS-0002 is outside the mandate scope — neither may start
    d.tick();
    await sleep(400);
    d.tick();
    await sleep(400);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);
  }, 30_000);

  it("a steward that declares no model is advice-only when the item names a coder or reviewer model", async () => {
    writeMachineRunSteward(fakeSteward());
    const wsr = await makeWs(`autonomy: solo\ndispatch:\n  enabled: true\n  filter: "*"\n`, [
      {
        id: "WS-0001",
        status: "in_review",
        submittedModel: "coder-x",
        aiReview: { verdict: "ok", summary: "looks fine" },
      },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    await proposeMandate({
      request: "watch the review",
      scope: "WS-0001",
      powers: ["accept"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.model).toBeUndefined();
    const runId = String(start.run);

    const accept = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ run: runId, mandate: "M-0001", item: "WS-0001", action: "accept" }),
    });
    expect(accept.status).toBe(403);
    expect(((await accept.json()) as { message?: string }).message).toContain("advice-only");

    const advice = await api("/api/steward/decision?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        run: runId,
        mandate: "M-0001",
        item: "WS-0001",
        event: "verdict",
        action: "advice",
        recommendation: "no model declared — a named-model steward should accept",
      }),
    });
    expect(advice.status).toBe(200);
  }, 30_000);
});
