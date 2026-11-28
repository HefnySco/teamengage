import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { generate } from "../../scripts/fake-workspace.js";
import { resolveWorkspace } from "../core/config/config.js";
import { PlansStore } from "../daemon/store/store.js";
import { startDaemon, type DaemonHandle } from "../daemon/server/server.js";
import type { DaemonCtx } from "../daemon/server/context.js";
import { SessionRegistry } from "../daemon/sessions/sessions.js";
import { EventBus } from "../daemon/api/events.js";
import { registerMcpRoutes } from "./server/mcp.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";

/**
 * Budget test (TE-0313, epic TE-0312): fails when the MCP context cost grows.
 *
 * Baseline from the epic summary — live daemon, 2026-11-28, chars and
 * approximate tokens (chars / 4):
 *   tools/list: 38 tools, 33,627 chars (~8,400 tok); descriptions alone 15,556.
 *     Largest: propose 2,666, submit 2,578, review 2,477, edit 2,093, capture 1,784.
 *   server instructions: 3,385 chars (~850 tok).
 *   serverInfo: 14,795 chars — mostly the icon data URIs; not a target.
 *   hello reply: 2,018 chars (~500 tok); brief TE-0301: 17,396 chars (~4,350 tok).
 *
 * TE-0314 lowered the budgets to the post-shortening fixture values + 5%,
 * measured on 2026-11-29 (fixture: scripts/fake-workspace.ts, seed 1, small —
 * same one `npm run mcp:meter` prints), and capped each description at 400
 * chars. Later tasks of the epic lower them further.
 */
const BUDGET = {
  tools_list: 25056, // fixture tools/list payload, chars — measured 23,863
  tool_descriptions: 8020, // descriptions total, chars — measured 7,639
  instructions: 1065, // MCP_INSTRUCTIONS, chars — measured 1,015
  brief: 1992, // fixture brief of FA-0003 (in_review task), chars — measured 1,897
} as const;

/** Per-description cap (TE-0314) — procedure lives in the skills, not here. */
const MAX_DESCRIPTION = 400;

interface Measured {
  name: keyof typeof BUDGET;
  chars: number;
}

/** One failure line per measurement over its budget; empty means within budget. */
function budgetViolations(measured: Measured[]): string[] {
  return measured
    .filter((m) => m.chars > BUDGET[m.name])
    .map(
      (m) =>
        `${m.name}: ${m.chars} chars over budget ${BUDGET[m.name]} — measure with npm run mcp:meter`,
    );
}

let home: string;
let daemon: DaemonHandle;
let client: Client;

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mcp-budget-"));
  const root = join(home, "ws");
  for (const [rel, content] of generate({ seed: 1, size: "small" })) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([[ws.name, { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      });
    },
  });
  client = new Client({ name: "budget-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    }),
  );
  await client.callTool({ name: "hello", arguments: { agent: "budget" } });
});

afterAll(async () => {
  await client.close().catch(() => {});
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("MCP context budget (TE-0313)", () => {
  it("tools/list payload and its descriptions stay under budget", async () => {
    const { tools } = await client.listTools();
    const descChars = tools.reduce((s, t) => s + (t.description ?? "").length, 0);
    expect(
      budgetViolations([
        { name: "tools_list", chars: JSON.stringify(tools).length },
        { name: "tool_descriptions", chars: descChars },
      ]),
    ).toEqual([]);
    // TE-0314: no single description over the cap
    const oversized = tools
      .filter((t) => (t.description ?? "").length > MAX_DESCRIPTION)
      .map((t) => `${t.name} (${(t.description ?? "").length})`);
    expect(oversized).toEqual([]);
  });

  it("server instructions stay under budget", () => {
    const chars = (client.getInstructions() ?? "").length;
    expect(budgetViolations([{ name: "instructions", chars }])).toEqual([]);
  });

  it("the fixture brief of FA-0003 stays under budget", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "FA-0003" } });
    const chars = text(r as never).length;
    expect(budgetViolations([{ name: "brief", chars }])).toEqual([]);
  });

  it("the coder profile's tools/list is at least 60% smaller than full (TE-0315)", async () => {
    const coder = new Client({ name: "budget-coder", version: "0.0.1" });
    await coder.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=coder`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    try {
      const { tools: full } = await client.listTools();
      const { tools: slim } = await coder.listTools();
      const fullChars = JSON.stringify(full).length;
      const slimChars = JSON.stringify(slim).length;
      expect(
        slimChars,
        `coder ${slimChars} chars vs full ${fullChars} chars`,
      ).toBeLessThanOrEqual(fullChars * 0.4);
    } finally {
      await coder.close();
    }
  });

  it("a measurement over its budget fails — a description pushed past the limit trips the check", () => {
    const violations = budgetViolations([
      { name: "tool_descriptions", chars: BUDGET.tool_descriptions + 1 },
    ]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("tool_descriptions");
  });
});
