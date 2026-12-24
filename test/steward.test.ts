import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Dispatcher } from "../src/daemon/dispatch/dispatch.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock, type Clock } from "../src/core/clock/clock.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";

/**
 * TE-0594 / TE-0677 — the steward seat session end to end: dispatch wakes
 * run.steward once per active mandate and the session covers every in-scope
 * item that waits on the human. Its many decisions go through
 * /api/steward/decision under the one run id — powered acts under the
 * mandate's check, strict autonomy and a same-model steward refused to
 * accept — every decision lands in the inbox's steward list and the
 * digest, and pause/end kills the session.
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
let stewardScriptSeq = 0;

async function makeWs(
  config: string,
  seedItems: SeedItem[],
  clock?: Clock,
): Promise<WorkspaceRuntime> {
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
  const store = new PlansStore(ws, "test", clock);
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

/** a fake steward CLI — stays alive so its run id validates decisions;
 *  promptOut, when given, captures the TE_PROMPT the daemon built */
function fakeSteward(model?: string, opts: { quick?: boolean; promptOut?: string } = {}): string {
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const tag = `${model ? `-${model}` : ""}${opts.quick ? "-quick" : ""}${opts.promptOut ? "-prompt" : ""}`;
  // one file per fake — a quick script can still execute when the next test
  // writes, and Linux refuses a write to a running executable (ETXTBSY)
  const script = join(dir, `fake-steward${tag}-${++stewardScriptSeq}`);
  const body = opts.quick
    ? [`echo "seat done under $TE_MANDATE ($TE_STEWARD_RUN)"`]
    : [`echo "seat alive under $TE_MANDATE ($TE_STEWARD_RUN)"`, "exec sleep 120"];
  if (opts.promptOut) body.unshift(`printf '%s' "$TE_PROMPT" > ${JSON.stringify(opts.promptOut)}`);
  writeFileSync(script, `#!/bin/sh\n${body.join("\n")}\n`);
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

const stewardDecisions = async () =>
  ((await (await api("/api/steward/decisions?ws=ws")).json()) as {
    decisions?: Array<Record<string, unknown>>;
  }).decisions ?? [];

const inboxPayload = async () =>
  (await (await api("/api/inbox?ws=ws")).json()) as Record<string, unknown>;

const decide = (body: Record<string, unknown>) =>
  api("/api/steward/decision?ws=ws", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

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

describe("steward seat sessions (TE-0677)", () => {
  it("one seat session covers every waiting item in scope — two accepts share one run id, pause kills, resume restarts with the earlier decisions", async () => {
    const promptFile = join(home, "seat-prompt.txt");
    writeMachineRunSteward(fakeSteward(undefined, { promptOut: promptFile }));
    const wsr = await makeWs(`autonomy: solo\ndispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "in_review", aiReview: { verdict: "ok", summary: "first" } },
      { id: "WS-0002", status: "in_review", aiReview: { verdict: "ok", summary: "second" } },
      { id: "WS-0003", status: "waiting", question: { text: "still open" } },
      { id: "WS-0004", status: "waiting", question: { text: "out of scope" } },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    const mandateId = seedLegacyMandate({
      request: "clear the review queue and answer what waits",
      scope: "WS-0001 WS-0002 WS-0003",
      powers: ["accept", "answer"],
    });
    expect(mandateId).toBe("M-0001");

    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.mandate).toBe("M-0001");
    // ONE session for the whole mandate — not one per waiting item
    expect([...(start.items as string[])].sort()).toEqual(["WS-0001", "WS-0002", "WS-0003"]);
    const runId = String(start.run);
    expect(runId).toContain("steward-M-0001-seat-");

    // still running — the next sweep wakes nothing new
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(1);

    // the prompt carries the resolved scope ids and the waiting list —
    // never the out-of-scope item
    await untilEvent("steward_start", 1);
    await sleep(200);
    const prompt1 = readFileSync(promptFile, "utf8");
    expect(prompt1).toContain("WS-0001");
    expect(prompt1).toContain("WS-0002");
    expect(prompt1).toContain("WS-0003");
    expect(prompt1).not.toContain("WS-0004");
    expect(prompt1).toContain("EARLIER DECISIONS");
    expect(prompt1).toContain("(none)");

    // a decision on an item outside the resolved scope is refused
    const outside = await decide({
      run: runId,
      mandate: "M-0001",
      item: "WS-0004",
      action: "advice",
      recommendation: "x",
    });
    expect(outside.status).toBe(403);

    // two powered decisions under the ONE run id — both apply
    for (const item of ["WS-0001", "WS-0002"]) {
      const res = await decide({
        run: runId,
        mandate: "M-0001",
        item,
        event: "verdict",
        action: "accept",
      });
      expect(res.status).toBe(200);
    }
    for (const item of ["WS-0001", "WS-0002"]) {
      expect(wsr.store.idx.get(item)?.meta.status).toBe("done");
    }

    const decisions = await stewardDecisions();
    expect(decisions.filter((d) => d.decision === "accept")).toHaveLength(2);

    // pause kills the seat session
    const pause = await api("/api/mandates/M-0001/pause?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(pause.status).toBe(200);
    d.tick();
    await untilEvent("steward_exit", 1);
    const exit = events.find((e) => e.kind === "steward_exit")!.data;
    expect(exit.mandate).toBe("M-0001");
    expect(exit.reason).toBe("mandate no longer active");

    // resume restarts the seat session — WS-0003 still waits — and its
    // prompt carries the mandate's earlier decisions
    const resume = await api("/api/mandates/M-0001/resume?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(resume.status).toBe(200);
    d.tick();
    await untilEvent("steward_start", 2);
    await sleep(200);
    const prompt2 = readFileSync(promptFile, "utf8");
    expect(prompt2).toContain("accept WS-0001");
    expect(prompt2).toContain("accept WS-0002");
    expect(prompt2).toContain("WS-0003");
  }, 30_000);

  it("strict autonomy refuses accept; an escalate decision lands in the inbox with its recommendation", async () => {
    // TE-0778: the inbox keeps only unanswered escalations — the full log
    // moved to /api/steward/decisions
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
    seedLegacyMandate({
      request: "watch the review",
      scope: "WS-0001",
      powers: ["accept"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    const runId = String(events.find((e) => e.kind === "steward_start")!.data.run);

    const accept = await decide({ run: runId, mandate: "M-0001", item: "WS-0001", action: "accept" });
    expect(accept.status).toBe(403);
    expect(((await accept.json()) as { message?: string }).message).toContain("strict autonomy");

    const escalate = await decide({
      run: runId,
      mandate: "M-0001",
      item: "WS-0001",
      event: "verdict",
      action: "escalate",
      recommendation: "accept looks right but strict autonomy keeps it yours",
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

    // TE-0778: the inbox carries no decision log — only this unanswered
    // escalation, while WS-0001 still waits on the human
    const inbox = await inboxPayload();
    expect(inbox.steward_decisions).toBeUndefined();
    const escalations = (inbox.steward_escalations ?? []) as Array<Record<string, unknown>>;
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ item: "WS-0001", decision: "escalate" });
    expect(String(escalations[0].recommendation)).toContain("strict autonomy");

    // the human accepts — the item leaves the waiting set and the
    // escalation clears itself; the log keeps the record
    const humanAccept = await api("/api/items/WS-0001/accept?ws=ws", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(humanAccept.status).toBe(200);
    const inboxAfter = await inboxPayload();
    expect(inboxAfter.steward_escalations ?? []).toHaveLength(0);
    expect((await stewardDecisions()).some((d) => d.decision === "escalate")).toBe(true);

    // the endpoint honors its limit param
    const limited = (await (await api("/api/steward/decisions?ws=ws&limit=1")).json()) as {
      decisions?: unknown[];
    };
    expect(limited.decisions).toHaveLength(1);
  }, 30_000);

  it("TE-0809: an escalate on a stuck item reaches the inbox and clears when the child is gone", async () => {
    const clock = new FakeClock(Date.now());
    writeMachineRunSteward(fakeSteward());
    const wsr = await makeWs(
      `dispatch:\n  enabled: true\n  filter: "*"\n  agents:\n    - { role: coder, command: "sleep 300" }\n`,
      [{ id: "WS-0001", status: "ready" }],
      clock,
    );
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    seedLegacyMandate({
      request: "watch the stuck run",
      scope: "WS-0001",
      powers: ["accept"],
    });

    d.tick();
    await untilEvent("dispatch_start", 1);
    // the child is silent but under the stuck threshold — no wait kind yet
    d.tick();
    await sleep(300);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(0);

    // one heartbeat first — it baselines the child's /proc counters; a
    // never-seen pid counts as life, so without it the post-advance
    // heartbeat would read the first sighting as activity
    clock.advance(61_000);
    d.tick();
    // past the threshold the child's silence is the 'stuck' wait kind —
    // the seat wakes and its escalate must reach the inbox even though
    // the in-progress item sits in no human section
    clock.advance(21 * 60_000);
    d.tick();
    await untilEvent("steward_start", 1);
    const runId = String(events.find((e) => e.kind === "steward_start")!.data.run);

    const escalate = await decide({
      run: runId,
      mandate: "M-0001",
      item: "WS-0001",
      event: "stuck",
      action: "escalate",
      recommendation: "the agent has been silent for 20 minutes — restart or reassign it",
    });
    expect(escalate.status).toBe(200);

    const inbox = await inboxPayload();
    const escalations = (inbox.steward_escalations ?? []) as Array<Record<string, unknown>>;
    expect(escalations).toHaveLength(1);
    expect(escalations[0]).toMatchObject({ item: "WS-0001", decision: "escalate" });
    expect(String(escalations[0].recommendation)).toContain("silent for 20 minutes");

    // the child is gone — the item leaves the stuck state and the
    // escalation clears itself
    d.stopAll();
    const inboxAfter = await inboxPayload();
    expect(inboxAfter.steward_escalations ?? []).toHaveLength(0);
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
    seedLegacyMandate({
      request: "watch the review",
      scope: "WS-0001",
      powers: ["accept"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.model).toBe("same-model");
    const runId = String(start.run);

    const accept = await decide({ run: runId, mandate: "M-0001", item: "WS-0001", action: "accept" });
    expect(accept.status).toBe(403);
    expect(((await accept.json()) as { message?: string }).message).toContain("advice-only");

    const advice = await decide({
      run: runId,
      mandate: "M-0001",
      item: "WS-0001",
      event: "verdict",
      action: "advice",
      recommendation: "same model wrote it — a second pair of eyes should accept",
    });
    expect(advice.status).toBe(200);

    const decisions = await stewardDecisions();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ decision: "advice", mandate: "M-0001" });
  }, 30_000);

  it("scope holds on its own — an out-of-scope question never wakes a session and an unchanged board does not respawn one", async () => {
    // the steward exits at once: only the scope filter keeps WS-0002 quiet
    // and only the seat debounce keeps WS-0001 from waking a second run
    writeMachineRunSteward(fakeSteward(undefined, { quick: true }));
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "waiting", question: { text: "in scope" } },
      { id: "WS-0002", status: "waiting", question: { text: "out of scope" } },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    seedLegacyMandate({
      request: "answer the in-scope question",
      scope: "WS-0001",
      powers: ["answer"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.items).toEqual(["WS-0001"]);

    // the board did not change — further sweeps spawn nothing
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
        aiReview: { verdict: "ok", summary: "looks fine", reviewerModel: "rev-y" },
      },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    seedLegacyMandate({
      request: "watch the review",
      scope: "WS-0001",
      powers: ["accept"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.model).toBeUndefined();
    const runId = String(start.run);

    const accept = await decide({ run: runId, mandate: "M-0001", item: "WS-0001", action: "accept" });
    expect(accept.status).toBe(403);
    expect(((await accept.json()) as { message?: string }).message).toContain("advice-only");

    const advice = await decide({
      run: runId,
      mandate: "M-0001",
      item: "WS-0001",
      event: "verdict",
      action: "advice",
      recommendation: "no model declared — a named-model steward should accept",
    });
    expect(advice.status).toBe(200);
  }, 30_000);

  it("TE-0820: a draft source node never lists as an approval wait — a real task draft still does", async () => {
    // the steward exits at once; the waiting list on steward_start is the answer
    writeMachineRunSteward(fakeSteward(undefined, { quick: true }));
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      // a skill document — source: true, claimable: false, draft forever by design
      { id: "WS-0001", type: "skill", status: "draft" },
      { id: "WS-0002", status: "draft" },
    ]);
    ctx.workspaces.set("ws", wsr);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    seedLegacyMandate({
      request: "approve the drafts",
      scope: "*",
      powers: ["approve"],
    });

    d.tick();
    await untilEvent("steward_start", 1);
    await untilEvent("steward_exit", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    // the source node has no approval transition — only the task draft waits
    expect(start.items).toEqual(["WS-0002"]);
  }, 30_000);

  it("TEO-0010: a fixed steward with an empty scope starts no run and reads off in dispatch status", async () => {
    writeMachineRunSteward(fakeSteward(undefined, { quick: true }));
    const wsr = await makeWs(`dispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "waiting", question: { text: "waits in every fixed scope" } },
    ]);
    ctx.workspaces.set("ws", wsr);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const fixed = ops.ensureFixedStewards({ session: "test", machine: "test" });
    expect(fixed.map((m) => m.fixed).sort()).toEqual(["custom", "full", "light"]);
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);

    d.tick();
    await sleep(400);
    d.tick();
    await sleep(400);
    expect(events.filter((e) => e.kind === "steward_start")).toHaveLength(0);

    const res = await api("/api/dispatch?ws=ws");
    expect(res.status).toBe(200);
    const status = (await res.json()) as {
      fixed_stewards?: Array<{ slot?: string; state?: string; scope?: string; off?: boolean }>;
    };
    expect(status.fixed_stewards?.map((row) => row.slot).sort()).toEqual(["custom", "full", "light"]);
    for (const row of status.fixed_stewards ?? []) {
      expect(row.state).toBe("active");
      expect(row.scope).toBe("");
      expect(row.off).toBe(true);
    }
  }, 30_000);

  it("TEO-0010: an amend waits for the next fixed run, and pause plus resume keeps the scope", async () => {
    writeMachineRunSteward(fakeSteward());
    const wsr = await makeWs(`autonomy: solo\ndispatch:\n  enabled: true\n  filter: "*"\n`, [
      { id: "WS-0001", status: "waiting", question: { text: "first scope" } },
      { id: "WS-0002", status: "waiting", question: { text: "second scope" } },
    ]);
    ctx.workspaces.set("ws", wsr);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const fixed = ops.ensureFixedStewards({ session: "test", machine: "test" });
    const light = fixed.find((m) => m.fixed === "light");
    expect(light).toBeDefined();
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    const amend = (scope: string) =>
      api(`/api/mandates/${light!.id}/amend?ws=ws`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope }),
      });

    let res = await amend("WS-0001");
    expect(res.status, await res.clone().text()).toBe(200);
    d.tick();
    await untilEvent("steward_start", 1);
    const first = events.filter((e) => e.kind === "steward_start")[0].data;
    expect(first.mandate).toBe(light!.id);
    expect(first.items).toEqual(["WS-0001"]);
    const runId = String(first.run);

    res = await amend("WS-0002");
    expect(res.status, await res.clone().text()).toBe(200);
    const notInLiveRun = await decide({
      run: runId,
      mandate: light!.id,
      item: "WS-0002",
      action: "advice",
      recommendation: "the amended scope has not reached this run yet",
    });
    expect(notInLiveRun.status).toBe(403);
    expect(((await notInLiveRun.json()) as { message?: string }).message).toContain(
      `steward run '${runId}' does not cover item WS-0002`,
    );

    const pause = await api(`/api/mandates/${light!.id}/pause?ws=ws`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(pause.status, await pause.clone().text()).toBe(200);
    const paused = (await pause.json()) as { mandate: { state: string; scope: string } };
    expect(paused.mandate.state).toBe("paused");
    expect(paused.mandate.scope).toBe("WS-0002");
    d.tick();
    await untilEvent("steward_exit", 1);

    const resume = await api(`/api/mandates/${light!.id}/resume?ws=ws`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(resume.status, await resume.clone().text()).toBe(200);
    const resumed = (await resume.json()) as { mandate: { state: string; scope: string } };
    expect(resumed.mandate.state).toBe("active");
    expect(resumed.mandate.scope).toBe("WS-0002");
    d.tick();
    await untilEvent("steward_start", 2);
    const second = events.filter((e) => e.kind === "steward_start")[1].data;
    expect(second.mandate).toBe(light!.id);
    expect(second.items).toEqual(["WS-0002"]);
  }, 30_000);

  it("TEO-0010: a live fixed run cannot act on a moved item, and the refusal names the new owner", async () => {
    writeMachineRunSteward(fakeSteward());
    const wsr = await makeWs(`autonomy: solo\ndispatch:\n  enabled: true\n  filter: "*"\n`, [
      {
        id: "WS-0001",
        status: "in_review",
        aiReview: { verdict: "ok", summary: "ready to accept" },
      },
    ]);
    ctx.workspaces.set("ws", wsr);
    const ops = new WorkspaceOps(wsr, sessions, undefined, home);
    const fixed = ops.ensureFixedStewards({ session: "test", machine: "test" });
    const light = fixed.find((m) => m.fixed === "light");
    const full = fixed.find((m) => m.fixed === "full");
    expect(light).toBeDefined();
    expect(full).toBeDefined();
    const d = dispatcher(wsr);
    ctx.dispatchers?.set("ws", d);
    const amend = (id: string, scope: string) =>
      api(`/api/mandates/${id}/amend?ws=ws`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope }),
      });

    let res = await amend(light!.id, "WS-0001");
    expect(res.status, await res.clone().text()).toBe(200);
    d.tick();
    await untilEvent("steward_start", 1);
    const start = events.find((e) => e.kind === "steward_start")!.data;
    expect(start.mandate).toBe(light!.id);
    const runId = String(start.run);

    res = await amend(light!.id, "");
    expect(res.status, await res.clone().text()).toBe(200);
    res = await amend(full!.id, "WS-0001");
    expect(res.status, await res.clone().text()).toBe(200);

    const moved = await decide({
      run: runId,
      mandate: light!.id,
      item: "WS-0001",
      event: "verdict",
      action: "answer",
      text: "the old run still tries its item",
    });
    expect(moved.status).toBe(403);
    const message = ((await moved.json()) as { message?: string }).message ?? "";
    expect(message).toContain(light!.id);
    expect(message).toContain(full!.id);
    expect(message).toMatch(/owner|owns/);
  }, 30_000);
});
