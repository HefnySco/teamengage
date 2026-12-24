import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { resolveWorkspace } from "../core/config/config.js";
import { PlansStore } from "../daemon/store/store.js";
import { startDaemon, type DaemonHandle } from "../daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../daemon/server/context.js";
import { SessionRegistry } from "../daemon/sessions/sessions.js";
import { EventBus } from "../daemon/api/events.js";
import { registerMcpRoutes } from "./server/mcp.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";
import { registerApiRoutes } from "../daemon/api/api.js";
import { registerAgentRoutes, SESSION_HEADER } from "../agent/http.js";
import { batchCmd } from "../cli/commands/batch.js";

/**
 * TEO-0020 (DISC-26) — the agent and human surfaces of the batch record:
 * MCP propose/status/report, the human-seat MCP confirm, the same read tools
 * over plain HTTP, and the human's `te batch` command against the daemon.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let wsr: WorkspaceRuntime;
let daemon: DaemonHandle;

const text = (reply: { content: Array<{ type: string; text?: string }> }) =>
  reply.content.map((part) => part.text ?? "").join("");

const itemText = (id: string, status = "ready") => `---
id: ${id}
type: task
title: ${id} title
status: ${status}
version: 1
---

## Summary
${id} summary.

## Acceptance
- [ ] it works
`;

function itemFile(id: string, status = "ready") {
  writeFileSync(join(plans, "items", "WS", `${id}.md`), itemText(id, status));
}

async function connect(profile: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({
    name: `batch-test-${Math.random().toString(36).slice(2, 8)}`,
    version: "0.0.1",
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=${profile}`), {
      requestInit: {
        headers: { authorization: `Bearer ${daemon.token}`, ...headers },
      },
    }),
  );
  return client;
}

async function agentToken(agent: string): Promise<string> {
  const response = await fetch(`${daemon.url}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent }),
  });
  const body = await response.text();
  const token = /^token (\S+)/m.exec(body)?.[1];
  expect(token, body).toBeTruthy();
  return token!;
}

const apiPost = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${daemon.url}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });

function batchRecord(id: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(plans, "batches", `${id}.json`), "utf8")) as Record<string, unknown>;
}

function writeReport(id: string, report: Record<string, unknown>): void {
  const file = join(plans, "batches", `${id}.json`);
  const record = batchRecord(id);
  record.report = report;
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
}

function deleteReport(id: string): void {
  const file = join(plans, "batches", `${id}.json`);
  const record = batchRecord(id);
  delete record.report;
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const originalOut = process.stdout.write.bind(process.stdout);
  const originalErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const sessionToken = process.env.TE_SESSION;
  delete process.env.TE_SESSION;
  try {
    return { code: await fn(), text: lines.join("") };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
    if (sessionToken === undefined) delete process.env.TE_SESSION;
    else process.env.TE_SESSION = sessionToken;
  }
}

const batchCli = (args: string[]) => capture(() => batchCmd(args, home));

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mcp-batch-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage]\n");
  for (const id of ["WS-0001", "WS-0002", "WS-0003", "WS-0004"]) itemFile(id);

  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ] as const) {
    execFileSync("git", [...args], { cwd: plans });
  }

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  wsr = { ws, store };
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", wsr]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, daemonContext) => {
          registerReadTools(server, binding, daemonContext);
          registerWriteTools(server, binding, daemonContext);
        },
      });
      registerApiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("TEO-0020 — MCP batch tools", () => {
  it("the planner and ops profiles list the batch read tools, and the working profiles list propose", async () => {
    const planner = await connect("planner");
    const coder = await connect("coder");
    const ops = await connect("ops");
    try {
      const plannerTools = new Set((await planner.listTools()).tools.map((tool) => tool.name));
      for (const name of ["batch_propose", "batch_status", "batch_report"]) {
        expect(plannerTools.has(name), `planner misses ${name}`).toBe(true);
      }
      const coderTools = new Set((await coder.listTools()).tools.map((tool) => tool.name));
      expect(coderTools.has("batch_propose")).toBe(true);
      const opsTools = new Set((await ops.listTools()).tools.map((tool) => tool.name));
      expect(opsTools.has("batch_status")).toBe(true);
      expect(opsTools.has("batch_report")).toBe(true);
    } finally {
      await planner.close();
      await coder.close();
      await ops.close();
    }
  });

  it("batch_propose works from a session with no claim and returns the B-NNNN id", async () => {
    const client = await connect("coder");
    try {
      await client.callTool({ name: "hello", arguments: { agent: "batch-scan" } });
      const reply = await client.callTool({
        name: "batch_propose",
        arguments: {
          seeds: [
            { id: "ws-0001", reason: "small enough for tonight" },
            { id: "WS-0002", reason: "its dependency is quiet" },
          ],
          end_rules: {
            until: "2026-12-20T06:00:00Z",
            on_empty: true,
            max_failures: 2,
            max_questions: 3,
          },
          limits: { max_grown: 4, max_depth: 1 },
          powers: ["approve", "answer"],
        },
      });
      const replyText = text(reply as never);
      expect(replyText).toContain("B-0001");
      const record = batchRecord("B-0001") as {
        state: string;
        seeds: Array<{ id: string; reason: string }>;
        members: Array<{ id: string; kind: string; depth: number }>;
        end_rules: Record<string, unknown>;
        limits: Record<string, unknown>;
        created_by: { session: string };
      };
      expect(record.state).toBe("proposed");
      expect(record.seeds.map((seed) => seed.id)).toEqual(["WS-0001", "WS-0002"]);
      expect(record.seeds[0].reason).toBe("small enough for tonight");
      expect(record.members).toHaveLength(2);
      expect(record.members[0].kind).toBe("seed");
      expect(record.end_rules.max_failures).toBe(2);
      expect(record.end_rules.max_questions).toBe(3);
      expect(record.limits).toEqual({ max_grown: 4, max_depth: 1 });
      expect(record.created_by.session).not.toBe("human");
      expect(wsr.store.idx.get("WS-0001")!.meta.status).toBe("ready");
      expect(wsr.store.idx.get("WS-0001")!.meta.claim).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it("batch_status accepts the id in any case and shows seeds, grown, held, state and end rules", async () => {
    const client = await connect("full");
    try {
      const byId = await client.callTool({ name: "batch_status", arguments: { id: "b-0001" } });
      const statusText = text(byId as never);
      expect(statusText).toContain("B-0001 proposed");
      expect(statusText).toContain("seeds: WS-0001, WS-0002");
      expect(statusText).toContain("members: WS-0001 seed d0, WS-0002 seed d0");
      expect(statusText).toContain("held: -");
      expect(statusText).toContain("until 2026-12-20T06:00:00Z");
      expect(statusText).toContain("on_empty yes");
      expect(statusText).toContain("max_failures 2");
      expect(statusText).toContain("max_questions 3");
      expect(statusText).toContain("max_grown 4");
      expect(statusText).toContain("max_depth 1");

      const live = await client.callTool({ name: "batch_status", arguments: {} });
      expect(text(live as never)).toContain("B-0001 proposed");
    } finally {
      await client.close();
    }
  });

  it("batch_confirm is refused with an agent token on the human seat, then records the human words", async () => {
    const token = await agentToken("seat-poison");
    const poisoned = await connect("human", { [SESSION_HEADER]: token });
    try {
      const refused = await poisoned.callTool({
        name: "batch_confirm",
        arguments: { id: "B-0001", words: "run them tonight" },
      });
      expect(text(refused as never)).toContain("ERROR UNAUTHORIZED");
    } finally {
      await poisoned.close();
    }
    expect((batchRecord("B-0001") as { state: string }).state).toBe("proposed");

    const human = await connect("human");
    try {
      const blank = await human.callTool({
        name: "batch_confirm",
        arguments: { id: "B-0001", words: "   " },
      });
      expect(text(blank as never)).toContain("ERROR USAGE");
      const confirmed = await human.callTool({
        name: "batch_confirm",
        arguments: { id: "b-0001", words: "run these two tonight; the phone tasks wait" },
      });
      expect(text(confirmed as never)).toContain("B-0001 → open");
      const record = batchRecord("B-0001") as {
        state: string;
        human_words?: string;
        confirmed_by?: { session: string };
      };
      expect(record.state).toBe("open");
      expect(record.human_words).toBe("run these two tonight; the phone tasks wait");
      expect(record.confirmed_by?.session).toBe("human");
    } finally {
      await human.close();
    }
  });

  it("batch_status prints grown members and held rows when the record carries them", async () => {
    const file = join(plans, "batches", "B-0001.json");
    const record = batchRecord("B-0001") as {
      members: Array<Record<string, unknown>>;
      held: Array<Record<string, unknown>>;
      created_by: Record<string, unknown>;
      created_at: string;
    };
    record.members.push({
      id: "WS-0003",
      kind: "grown",
      reason: "the seed found this bug",
      source: "WS-0001",
      depth: 1,
      added_by: record.created_by,
      added_at: record.created_at,
    });
    record.held.push({
      id: "WS-0004",
      reason: "max_depth 1",
      source: "WS-0003",
      depth: 2,
      actor: record.created_by,
      at: record.created_at,
    });
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);

    const client = await connect("full");
    try {
      const reply = await client.callTool({ name: "batch_status", arguments: { id: "B-0001" } });
      const statusText = text(reply as never);
      expect(statusText).toContain("members 3 (2 seeds, 1 grown), held 1");
      expect(statusText).toContain("WS-0003 grown d1 from WS-0001");
      expect(statusText).toContain("WS-0004 (max_depth 1)");
    } finally {
      await client.close();
    }
  });

  it("an agent profile does not expose the human-seat confirm tool", async () => {
    const client = await connect("full");
    try {
      const names = new Set((await client.listTools()).tools.map((tool) => tool.name));
      expect(names.has("batch_propose")).toBe(true);
      expect(names.has("batch_status")).toBe(true);
      expect(names.has("batch_report")).toBe(true);
      expect(names.has("batch_confirm")).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("batch_report refuses an open batch, answers when none is stored, then returns the stored report", async () => {
    const client = await connect("full");
    try {
      const openReply = await client.callTool({ name: "batch_report", arguments: { id: "B-0001" } });
      expect(text(openReply as never)).toContain("ERROR CONFLICT");

      const closed = await apiPost("/api/batches/B-0001/close?ws=ws", { reason: "manual" });
      expect(closed.status).toBe(200);

      const generatedReply = await client.callTool({ name: "batch_report", arguments: { id: "b-0001" } });
      const generated = JSON.parse(text(generatedReply as never)) as {
        close_reason: string;
        skipped: Array<{ id: string }>;
        held: Array<{ id: string }>;
      };
      expect(generated.close_reason).toBe("manual");
      expect(generated.skipped.map((entry) => entry.id)).toEqual(["WS-0001", "WS-0002", "WS-0003"]);
      expect(generated.held.map((entry) => entry.id)).toEqual(["WS-0004"]);

      deleteReport("B-0001");
      const emptyReply = await client.callTool({ name: "batch_report", arguments: { id: "b-0001" } });
      expect(text(emptyReply as never)).toContain("B-0001 closed — no report stored");

      const report = {
        done: [
          {
            id: "WS-0001",
            title: "WS-0001 title",
            final_state: "done",
            reason: "small enough for tonight",
            commits: ["abc123"],
            cost: { usd: 0.2 },
          },
        ],
        in_review: [],
        waiting: [],
        failed: [],
        skipped: [],
        grown: [],
        held: [],
        close_reason: "manual",
      };
      writeReport("B-0001", report);
      const reportReply = await client.callTool({ name: "batch_report", arguments: { id: "b-0001" } });
      expect(JSON.parse(text(reportReply as never))).toEqual(report);
    } finally {
      await client.close();
    }
  });

  it("the plain HTTP agent surface serves the same batch read tools", async () => {
    const token = await agentToken("batch-http");
    const status = await fetch(`${daemon.url}/agent/batch_status/b-0001`, {
      headers: { [SESSION_HEADER]: token },
    });
    expect(status.status).toBe(200);
    expect(await status.text()).toContain("B-0001 closed");

    const report = await fetch(`${daemon.url}/agent/batch_report`, {
      method: "POST",
      headers: { [SESSION_HEADER]: token, "content-type": "application/json" },
      body: JSON.stringify({ id: "B-0001" }),
    });
    expect(report.status).toBe(200);
    expect(JSON.parse(await report.text())).toMatchObject({ close_reason: "manual" });
  });
});

describe("TEO-0020 — te batch command", () => {
  it("list, show, confirm, add, remove, close and report work against the daemon with any id case", async () => {
    const proposed = await apiPost("/api/batches?ws=ws", {
      seeds: [
        { id: "WS-0001", reason: "finish the small fix" },
        { id: "WS-0002", reason: "run the quiet task" },
      ],
      end_rules: { on_empty: true },
    });
    expect(proposed.status).toBe(200);
    expect(((await proposed.json()) as { batch: { id: string } }).batch.id).toBe("B-0002");

    const listed = await batchCli(["list", "--ws", "ws"]);
    expect(listed.code).toBe(0);
    expect(listed.text).toContain("B-0002 [proposed]");
    expect(listed.text).toContain("on_empty yes");

    const shown = await batchCli(["show", "b-0002", "--ws", "ws"]);
    expect(shown.code).toBe(0);
    expect(shown.text).toContain("B-0002 [proposed]");
    expect(shown.text).toContain("WS-0001 — finish the small fix");
    expect(shown.text).toContain("members:");

    const confirmed = await batchCli(["confirm", "b-0002", "run", "these", "tonight", "--ws", "ws"]);
    expect(confirmed.code).toBe(0);
    expect(confirmed.text).toContain("B-0002 → open");
    expect((batchRecord("B-0002") as { human_words?: string }).human_words).toBe("run these tonight");

    const added = await batchCli(["add", "B-0002", "ws-0004", "joins", "the", "night", "--ws", "ws"]);
    expect(added.code).toBe(0);
    expect(added.text).toContain("added WS-0004");
    let record = batchRecord("B-0002") as {
      members: Array<{ id: string }>;
      history: Array<{ action: string; member: string; reason?: string }>;
    };
    expect(record.members.map((member) => member.id)).toContain("WS-0004");
    expect(record.history.at(-1)).toMatchObject({ action: "add", member: "WS-0004", reason: "joins the night" });

    const removed = await batchCli(["remove", "b-0002", "ws-0002", "not", "tonight", "--ws", "ws"]);
    expect(removed.code).toBe(0);
    expect(removed.text).toContain("removed WS-0002");
    record = batchRecord("B-0002") as typeof record;
    expect(record.members.map((member) => member.id)).not.toContain("WS-0002");
    expect(record.history.at(-1)).toMatchObject({ action: "remove", member: "WS-0002", reason: "not tonight" });

    const closed = await batchCli(["close", "b-0002", "MANUAL", "--ws", "ws"]);
    expect(closed.code).toBe(0);
    expect(closed.text).toContain("B-0002 → closed (manual)");

    const generatedReport = await batchCli(["report", "b-0002", "--ws", "ws"]);
    expect(generatedReport.code).toBe(0);
    expect(generatedReport.text).toContain("B-0002 report");
    expect(generatedReport.text).toContain("skipped:");
    expect(generatedReport.text).toContain("WS-0001 ready WS-0001 title");
    expect(generatedReport.text).toContain("WS-0004 ready WS-0004 title");

    deleteReport("B-0002");
    const noReport = await batchCli(["report", "b-0002", "--ws", "ws"]);
    expect(noReport.code).toBe(0);
    expect(noReport.text).toContain("B-0002 closed — no report stored");

    writeReport("B-0002", {
      done: [
        {
          id: "WS-0001",
          title: "WS-0001 title",
          final_state: "done",
          reason: "finish the small fix",
          commits: ["def456"],
          cost: { usd: 0.1 },
        },
      ],
      waiting: [],
      close_reason: "manual",
    });
    const report = await batchCli(["report", "B-0002", "--ws", "ws"]);
    expect(report.code).toBe(0);
    expect(report.text).toContain("B-0002 report");
    expect(report.text).toContain("done:");
    expect(report.text).toContain("WS-0001 done WS-0001 title");
    expect(report.text).toContain("finish the small fix");
    expect(report.text).toContain("commits def456");
    expect(report.text).toContain("close_reason: manual");

    const reportJson = await batchCli(["report", "b-0002", "--json", "--ws", "ws"]);
    expect(reportJson.code).toBe(0);
    expect(JSON.parse(reportJson.text)).toMatchObject({ close_reason: "manual" });
  });

  it("usage errors stay local and add requires a reason", async () => {
    const noArgs = await batchCli([]);
    expect(noArgs.code).toBe(2);
    expect(noArgs.text).toContain("usage: te batch");

    const addWithoutReason = await batchCli(["add", "B-0002", "WS-0003", "--ws", "ws"]);
    expect(addWithoutReason.code).toBe(2);
    expect(addWithoutReason.text).toContain("a reason is required");
  });

  it("the plain HTTP agent surface also exposes batch_propose", async () => {
    const token = await agentToken("batch-http-proposer");
    const proposed = await fetch(`${daemon.url}/agent/batch_propose`, {
      method: "POST",
      headers: { [SESSION_HEADER]: token, "content-type": "application/json" },
      body: JSON.stringify({
        seeds: [{ id: "ws-0003", reason: "the remaining small task" }],
        end_rules: { on_empty: true },
      }),
    });
    expect(proposed.status).toBe(200);
    expect(await proposed.text()).toContain("B-0003");
    expect((batchRecord("B-0003") as { state: string }).state).toBe("proposed");
    const closed = await apiPost("/api/batches/B-0003/close?ws=ws", {});
    expect(closed.status).toBe(200);
  });
});
