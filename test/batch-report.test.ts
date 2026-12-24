import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";

type ReportEntry = {
  id: string;
  title: string;
  final_state: string;
  reason: string;
  source?: string;
  depth?: number;
  commits: string[];
  cost?: { model?: string; tokens_in?: number; tokens_out?: number; usd?: number };
};

type BatchReport = {
  version: number;
  generated_at: string;
  done: ReportEntry[];
  in_review: ReportEntry[];
  waiting: ReportEntry[];
  failed: ReportEntry[];
  skipped: ReportEntry[];
  grown: ReportEntry[];
  held: ReportEntry[];
  close_reason: string;
};

let home: string;
let root: string;
let plans: string;
let clock: FakeClock;
let store: PlansStore;
let ops: WorkspaceOps;
let daemon: DaemonHandle;
let closedReport: BatchReport;

const itemText = (
  id: string,
  type: string,
  status: string,
  extra: { title?: string; evidence?: string; question?: boolean; blocked?: boolean; created?: boolean } = {},
) => `---
id: ${id}
type: ${type}
title: ${extra.title ?? `${id} title`}
status: ${status}
version: 1
${extra.created ? "created: 2026-12-20T00:00:00.000Z\n" : ""}${extra.question ? `question:\n  text: "Does the human choose the next step?"\n  asked_by: "agent@test#0001"\n  asked_at: "2026-12-24T00:00:00.000Z"\n` : ""}${extra.blocked ? `dispatch_blocked:\n  reason: "two runs failed"\n  at: "2026-12-24T00:00:00.000Z"\n  by: "daemon"\n` : ""}---

## Summary
${id} summary.

## Acceptance
- [ ] it works
${extra.evidence ? `\n## Evidence\n${extra.evidence}\n` : ""}`;

function itemPath(id: string): string {
  return join(plans, "items", id.split("-")[0], `${id}.md`);
}

function writeItem(id: string, type: string, status: string, extra: Parameters<typeof itemText>[3] = {}) {
  mkdirSync(join(plans, "items", id.split("-")[0]), { recursive: true });
  writeFileSync(itemPath(id), itemText(id, type, status, extra));
}

async function upsertItem(id: string, type: string, status: string, extra: Parameters<typeof itemText>[3] = {}) {
  writeItem(id, type, status, extra);
  await store.idx.upsertFile(itemPath(id));
}

const trailer = (id: string) =>
  ` <!-- te:rec 2026-12-24T00:00:00.000Z agent@test#0001 test item:${id} -->`;

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${daemon.url}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
const get = (path: string) =>
  fetch(`${daemon.url}${path}`, { headers: { authorization: `Bearer ${daemon.token}` } });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-batch-report-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage]\n");
  for (const id of ["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005"]) {
    writeItem(id, "task", "ready", { title: `${id} seed title`, created: true });
  }

  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
  ] as const) {
    execFileSync("git", [...args], { cwd: plans });
  }
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock("2026-12-24T00:00:00.000Z");
  store = new PlansStore(ws, "test", clock);
  await store.init();
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps({ ws, store }, sessions, undefined, home, clock);
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions,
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

describe("TEO-0019 — the close-time morning report", () => {
  it("an open batch has no report yet", async () => {
    const proposed = await post("/api/batches?ws=ws", {
      seeds: ["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005"].map((id) => ({
        id,
        reason: `${id} runs for its seed reason`,
      })),
      end_rules: { on_empty: true },
      limits: { max_grown: 1, max_depth: 2 },
    });
    expect(proposed.status).toBe(200);
    const confirmed = await post("/api/batches/B-0001/confirm?ws=ws", {});
    expect(confirmed.status).toBe(200);
    clock.advance(1_000);

    const report = await get("/api/batches/B-0001/report?ws=ws");
    expect(report.status).toBe(409);
  });

  it("growth joins one item and holds the next above max_grown", async () => {
    const first = await ops.propose(
      [{ type: "bug", title: "grown bug title", domains: ["teamengage"], found_by: ["WS-0001"] }],
      "human",
    );
    const second = await ops.propose(
      [{ type: "bug", title: "held bug title", domains: ["teamengage"], found_by: ["WS-0001"] }],
      "human",
    );
    expect(first.ids).toEqual(["WS-0006"]);
    expect(second.ids).toEqual(["WS-0007"]);
    const batch = ops.batches.require("B-0001");
    expect(batch.members.find((member) => member.id === "WS-0006")).toMatchObject({
      kind: "grown",
      source: "WS-0001",
      depth: 1,
      reason: "found by WS-0001",
    });
    expect(batch.held).toHaveLength(1);
    expect(batch.held[0]).toMatchObject({ id: "WS-0007", source: "WS-0001", depth: 1 });
  });

  it("close writes every report section with item state, reason, commits and cost", async () => {
    await upsertItem("WS-0001", "task", "done", {
      title: "done seed title",
      evidence: `- commit teamengage@1111111${trailer("WS-0001")}\n- cost: alpha in=100 out=20 usd=0.25${trailer("WS-0001")}`,
    });
    await upsertItem("WS-0002", "task", "in_review", {
      title: "review seed title",
      evidence: `- commit teamengage@2222222 + 3333333 — the review commit${trailer("WS-0002")}`,
    });
    await upsertItem("WS-0003", "task", "waiting", { title: "waiting seed title", question: true });
    await upsertItem("WS-0004", "task", "ready", {
      title: "blocked seed title",
      blocked: true,
      evidence: `- commit teamengage@4444444${trailer("WS-0004")}`,
    });
    await upsertItem("WS-0005", "task", "ready", { title: "unfinished seed title" });
    await upsertItem("WS-0006", "bug", "done", {
      title: "grown bug title",
      evidence: `- commit teamengage@6666666${trailer("WS-0006")}\n- cost: beta in=100 out=10 usd=0.10${trailer("WS-0006")}\u2028- cost: beta in=50 out=5 usd=0.05${trailer("WS-0006")}`,
    });
    await upsertItem("WS-0007", "bug", "draft", { title: "held bug title" });

    clock.advance(1_000);
    const closeResponse = await post("/api/batches/B-0001/close?ws=ws", { reason: "empty" });
    expect(closeResponse.status).toBe(200);
    const closed = ((await closeResponse.json()) as { batch: { state: string; closed_at?: string; report?: unknown; notice?: string } }).batch;
    expect(closed.state).toBe("closed");
    expect(closed.report).toBeDefined();
    expect(typeof closed.notice).toBe("string");

    const stored = JSON.parse(readFileSync(join(plans, "batches", "B-0001.json"), "utf8")) as {
      report?: unknown;
      notice?: string;
    };
    expect(stored.report).toBeDefined();
    expect(stored.notice).toContain("B-0001");

    const response = await get("/api/batches/B-0001/report?ws=ws");
    expect(response.status).toBe(200);
    closedReport = (await response.json()) as BatchReport;
    expect(closedReport.version).toBe(1);
    expect(closedReport.generated_at).toBe(closed.closed_at);
    expect(closedReport.close_reason).toBe("empty");

    expect(closedReport.done.map((entry) => entry.id)).toEqual(["WS-0001", "WS-0006"]);
    expect(closedReport.in_review.map((entry) => entry.id)).toEqual(["WS-0002"]);
    expect(closedReport.waiting.map((entry) => entry.id)).toEqual(["WS-0003"]);
    expect(closedReport.failed.map((entry) => entry.id)).toEqual(["WS-0004"]);
    expect(closedReport.skipped.map((entry) => entry.id)).toEqual(["WS-0005"]);
    expect(closedReport.grown.map((entry) => entry.id)).toEqual(["WS-0006"]);
    expect(closedReport.held.map((entry) => entry.id)).toEqual(["WS-0007"]);

    expect(closedReport.done[0]).toMatchObject({
      id: "WS-0001",
      title: "done seed title",
      final_state: "done",
      reason: "WS-0001 runs for its seed reason",
      commits: ["teamengage@1111111"],
      cost: { model: "alpha", tokens_in: 100, tokens_out: 20, usd: 0.25 },
    });
    expect(closedReport.in_review[0]).toMatchObject({
      id: "WS-0002",
      final_state: "in_review",
      commits: ["teamengage@2222222 + 3333333"],
    });
    expect(closedReport.in_review[0]).not.toHaveProperty("cost");
    expect(closedReport.failed[0]).toMatchObject({
      id: "WS-0004",
      final_state: "ready",
      commits: ["teamengage@4444444"],
    });
    expect(closedReport.grown[0]).toMatchObject({
      id: "WS-0006",
      title: "grown bug title",
      final_state: "done",
      reason: "found by WS-0001",
      source: "WS-0001",
      depth: 1,
      commits: ["teamengage@6666666"],
      cost: { model: "beta", tokens_in: 150, tokens_out: 15, usd: 0.15 },
    });
    expect(closedReport.held[0]).toMatchObject({
      id: "WS-0007",
      title: "held bug title",
      final_state: "draft",
      source: "WS-0001",
      depth: 1,
    });
    expect(closedReport.held[0].reason).toContain("max_grown 1");
  });

  it("the stored report is frozen when items change after close", async () => {
    await upsertItem("WS-0001", "task", "ready", {
      title: "changed after close",
      evidence: "- commit teamengage@9999999",
    });
    const response = await get("/api/batches/B-0001/report?ws=ws");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(closedReport);
  });

  it("the inbox carries one linked card and acknowledgement clears only the card", async () => {
    const before = await get("/api/inbox?ws=ws");
    expect(before.status).toBe(200);
    const inbox = (await before.json()) as {
      batches: Array<{ id: string; notice: string; report_link: string; close_reason: string }>;
    };
    expect(inbox.batches).toHaveLength(1);
    expect(inbox.batches[0]).toMatchObject({
      id: "B-0001",
      report_link: "/api/batches/B-0001/report",
      close_reason: "empty",
    });
    expect(inbox.batches[0].notice).toContain("morning report");

    const countsBefore = await get("/api/inbox/counts?ws=ws");
    expect(((await countsBefore.json()) as { batches: number }).batches).toBe(1);

    const agentAck = await post("/api/batches/B-0001/ack?ws=ws", {}, { "x-te-session": "agent-session-1" });
    expect(agentAck.status).toBe(403);
    const ack = await post("/api/batches/B-0001/ack?ws=ws", {});
    expect(ack.status).toBe(200);
    const acked = ((await ack.json()) as { batch: { report?: unknown; notice?: unknown } }).batch;
    expect(acked.report).toBeDefined();
    expect(acked.notice).toBeUndefined();

    const countsAfter = await get("/api/inbox/counts?ws=ws");
    expect(((await countsAfter.json()) as { batches: number }).batches).toBe(0);
    const reportAfter = await get("/api/batches/B-0001/report?ws=ws");
    expect(reportAfter.status).toBe(200);
    expect(await reportAfter.json()).toEqual(closedReport);
  });
});
