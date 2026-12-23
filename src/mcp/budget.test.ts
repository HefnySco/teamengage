import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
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
import { registerAgentRoutes } from "../agent/http.js";
import { registerReadTools } from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";
import { BRIEF_BUDGET } from "./format.js";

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
 * chars. TE-0359 re-measured every entry on 2026-11-29 after the epic's last
 * shrink and locked each at the measured value + 5% (the comments hold the
 * measured sizes).
 */
const BUDGET = {
  // TE-0352: 31 visible tools (9 names kept as hidden one-version aliases) —
  // measured 2026-11-29: 16,069 chars (TE-0356's repeat-read words included)
  tools_list: 25881, // TEO-0020: batch_propose/status/report join full — measured 24,648 on 2026-12-23 (TE-0793: focus — measured 22,575 on 2026-12-15)
  tools_list_core: 6214, // TE-0793: focus joins core — measured 5,918 on 2026-12-15 (TE-0719: overview joins core — measured 5,120)
  tool_descriptions: 7116, // TEO-0020: the three batch descriptions — measured 6,777 on 2026-12-23 (TE-0793: focus — measured 6,074 on 2026-12-15)
  instructions: 1086, // MCP_INSTRUCTIONS, chars — measured 1,034
  hello: 826, // TE-0351: fixture hello reply for role coder, chars — measured 787 at clean HEAD; TE-0346's in-flight held-count line drops it to ~511
  brief: 2370, // fixture brief of FA-0003 (in_review task), chars — measured 2,257 (TE-0405: ranked context blocks in, domain/history folds out)
  // TE-0356: the repeat-brief one-liner 'ID unchanged since v<N> — brief
  // full:true resends all' — measured 56
  brief_repeat: 59,
  // TE-0317: write-tool replies, chars each — this test's probe sequence on
  // this fixture, measured 2026-11-29 (the comments hold the measured size).
  // DE-0337: claim and start carry the fixture's worktree paths, which embed
  // the TMPDIR-dependent home — the probe folds home to a fixed token before
  // measuring, so the budgets do not move with the machine's TMPDIR length
  write_start: 1247, // TE-0350: session + claim + the inlined brief in one reply — measured 1,187 with home folded (TE-0801: the inlined brief's `policy:` line; TE-0405: the inlined brief carries the ranked context blocks; TE-0788: its `knowledge <used>/<budget>` header line)
  write_claim: 311, // measured 296 with home folded (TE-0801: the claim trailer's `policy:` line; alias note + worktree paths + the K-c `touches <app>` context line TE-0396's Touches lift activates)
  write_log: 15, // measured 14
  write_note: 53, // measured 50
  write_submit: 18, // measured 17
  write_withdraw: 145, // measured 138
  write_handoff: 74, // measured 70
  write_ask: 31, // measured 29
  write_release: 26, // measured 24
  write_review: 21, // measured 20
  write_bounce: 164, // measured 156
  write_propose: 221, // measured 210 — TE-0766: a no-Touches draft's warning line joins the reply
  write_edit: 84, // measured 80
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
let wsRoot: string;
let store: PlansStore;
let daemon: DaemonHandle;
let client: Client;

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mcp-budget-"));
  const root = join(home, "ws");
  wsRoot = root;
  const generated = generate({ seed: 1, size: "small" });
  // TE-0316: an item with a body over the budgets — a 65-line ## Summary,
  // a 250-line ## Notes (two 200-line pages), a 15-item ## Acceptance that
  // never folds, and an open question on the record
  const summaryLines = Array.from({ length: 65 }, (_, i) => `summary line ${i + 1}`);
  const noteLines = Array.from({ length: 250 }, (_, i) => `note line ${i + 1}`);
  const accLines = Array.from({ length: 15 }, (_, i) => `- [ ] acceptance check ${i + 1}`);
  generated.set(
    "alpha/TASK-90-long-body.md",
    `---\nte: FA-0090\n---\n# fold fixture — a task with a long body\n\n**Depends on:** FA-0002\n**Touches:** fake_repo: src/**\n\n## Summary\n${summaryLines.join("\n")}\n\n## Simple\nThe fake task keeps the long body in one place.\n\n## Acceptance\n${accLines.join("\n")}\n\n## Artifacts\n\n## Notes\n${noteLines.join("\n")}\n`,
  );
  generated.set(
    join(".teamengage", "items", "FA", "FA-0090.md"),
    `---\nid: FA-0090\ntype: task\ntitle: fold fixture — a task with a long body\nstatus: waiting\nproject: alpha\ndomains: [flux]\ndepends_on: [FA-0002]\npriority: 2\nversion: 1\ncreated: 2026-01-05T08:00:00.000Z\nupdated: 2026-01-05T08:00:00.000Z\nlegacy_id: TASK-90-long-body\nsource: alpha/TASK-90-long-body.md\nquestion:\n  text: Does the fold keep the question visible?\n  asked_by: fake-coder@fakebox#0a1b\n  asked_at: 2026-01-05T08:00:00.000Z\n  options: [yes, no]\n---\n## Log\n- 2026-01-05T08:00:00.000Z daemon approved plan\n- 2026-01-05T08:10:00.000Z fake-coder@fakebox#0a1b claimed\n- 2026-01-05T08:20:00.000Z fake-coder@fakebox#0a1b asked the human\n`,
  );
  // TE-0317: a ready item whose targets no fixture claim holds — the
  // write-reply probe claims it to see the worktree paths line
  generated.set(
    "alpha/TASK-91-claim-paths-probe.md",
    `---\nte: FA-0091\n---\n# claim paths probe\n\n**Depends on:** nothing\n**Touches:** fake_repo: probe/**\n\n## Summary\nA ready fixture item with free targets — the write-reply budget claims it.\n\n## Acceptance\n- [ ] claim returns paths\n`,
  );
  generated.set(
    join(".teamengage", "items", "FA", "FA-0091.md"),
    `---\nid: FA-0091\ntype: task\ntitle: claim paths probe\nstatus: ready\nproject: alpha\ndomains: [flux]\ntargets: ["@fake_repo:probe/**"]\npriority: 2\nversion: 1\ncreated: 2026-01-05T08:00:00.000Z\nupdated: 2026-01-05T08:00:00.000Z\nlegacy_id: TASK-91-claim-paths-probe\nsource: alpha/TASK-91-claim-paths-probe.md\n---\n## Log\n- 2026-01-05T08:00:00.000Z daemon approved plan\n`,
  );
  // TE-0328 / K-c: the workspace's own teamengage pack — the shipped one
  // plus a fixture relation whose context prints one line per linked node;
  // FA-0092 carries 110 of them so the context block folds under the budget
  const wsYaml = YAML.parse(generated.get(join(".teamengage", "workspace.yaml"))!);
  wsYaml.packs = ["teamengage", "ops", "apps"];
  generated.set(join(".teamengage", "workspace.yaml"), YAML.stringify(wsYaml));
  const packYaml = YAML.parse(
    readFileSync(
      fileURLToPath(new URL("../packs/teamengage/pack.yaml", import.meta.url)),
      "utf8",
    ),
  );
  packYaml.fields = {
    ...packYaml.fields,
    path: { kind: "string", optional: true },
    ctx_links: { kind: "array", items: "ref", optional: true },
  };
  packYaml.relations = [
    ...(packYaml.relations ?? []),
    {
      id: "ctx_link",
      field: "ctx_links",
      effect: "none",
      context: { show: ["title", "path"], on: ["brief"] },
    },
  ];
  generated.set(join("packs", "teamengage", "pack.yaml"), YAML.stringify(packYaml));
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  generated.set(
    join("packs", "teamengage", "screens", "plans.js"),
    readFileSync(
      fileURLToPath(new URL("../packs/teamengage/screens/plans.js", import.meta.url)),
      "utf8",
    ),
  );
  const ctxLinks = Array.from(
    { length: 110 },
    (_, i) => `FA-${String((i % 4) + 1).padStart(4, "0")}`,
  ).join(", ");
  generated.set(
    "alpha/TASK-92-context-fold.md",
    `---\nte: FA-0092\n---\n# context fold fixture\n\n**Depends on:** nothing\n**Touches:** fake_repo: probe/**\n\n## Summary\nA fixture item whose ctx_link relation lands on 110 nodes — the context block folds.\n\n## Acceptance\n- [ ] the context block folds under BRIEF_BUDGET\n`,
  );
  generated.set(
    join(".teamengage", "items", "FA", "FA-0092.md"),
    `---\nid: FA-0092\ntype: task\ntitle: context fold fixture\nstatus: ready\nproject: alpha\ndomains: [flux]\nctx_links: [${ctxLinks}]\npriority: 2\nversion: 1\ncreated: 2026-01-05T08:00:00.000Z\nupdated: 2026-01-05T08:00:00.000Z\nlegacy_id: TASK-92-context-fold\nsource: alpha/TASK-92-context-fold.md\n---\n## Log\n- 2026-01-05T08:00:00.000Z daemon approved plan\n`,
  );
  // TE-0842: pack document nodes — a title-only App with design sections
  // (no Summary), one whose Design section runs two transcript pages and
  // whose Knowledge heading collides with the knowledge block name, and a
  // name-only SKILL.md for the title fallback
  const designLines = Array.from({ length: 250 }, (_, i) => `design line ${i + 1}`);
  generated.set(
    "apps/web.app.md",
    "---\nid: web\ntitle: Web app\nstatus: active\nkind: module\nversion: 1\n---\n\n## Purpose\nCustomer-facing ticket UI.\n\n## Technology\nPreact and Node.js.\n\n## Open decisions\n- Which schema owns ticket state?\n",
  );
  generated.set(
    "apps/long.app.md",
    `---\nid: long\ntitle: Long doc\nstatus: active\nkind: module\nversion: 1\n---\n\n## Design\n${designLines.join("\n")}\n\n## Knowledge\nThe knowledge section text an agent must still reach.\n`,
  );
  generated.set(
    join("skills", "demo-skill", "SKILL.md"),
    "---\nname: demo-skill\ndescription: The demo skill.\n---\n# demo-skill\n\nBody.\n",
  );
  for (const [rel, content] of generated) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content);
  }
  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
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
      registerAgentRoutes(app, ctx);
    },
  });
  client = new Client({ name: "budget-test", version: "0.0.1" });
  // TE-0353: a bare connect serves `core` — this client measures the full
  // payload and drives write tools, so it asks for `full` explicitly.
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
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

  it("the fixture hello reply for role coder stays under budget (TE-0351)", async () => {
    const coder = new Client({ name: "budget-hello-coder", version: "0.0.1" });
    await coder.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    try {
      const r = await coder.callTool({
        name: "hello",
        arguments: { agent: "budget-coder", role: "coder" },
      });
      expect(budgetViolations([{ name: "hello", chars: text(r as never).length }])).toEqual([]);
    } finally {
      await coder.close();
    }
  });

  it("the fixture brief of FA-0003 stays under budget", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "FA-0003" } });
    const chars = text(r as never).length;
    expect(budgetViolations([{ name: "brief", chars }])).toEqual([]);
  });

  it("the default (no-profile) core tools/list stays under 6,000 chars (TE-0353)", async () => {
    const bare = new Client({ name: "budget-bare", version: "0.0.1" });
    await bare.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    try {
      const { tools } = await bare.listTools();
      expect(
        budgetViolations([{ name: "tools_list_core", chars: JSON.stringify(tools).length }]),
        `core tools/list: ${JSON.stringify(tools).length} chars`,
      ).toEqual([]);
    } finally {
      await bare.close();
    }
  });

  it("the coder profile's tools/list is at least 55% smaller than full (TE-0315)", async () => {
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
      // 0.45: TE-0319 added `rules` (description + topic enum) to coder —
      // the profile still serves under half of full (was 0.4 at TE-0315)
      expect(
        slimChars,
        `coder ${slimChars} chars vs full ${fullChars} chars`,
      ).toBeLessThanOrEqual(fullChars * 0.45);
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

describe("brief body budget (TE-0316)", () => {
  it("a long body folds under the budget and names the call for each folded section", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "FA-0090" } });
    const t = text(r as never);
    expect(t.split("\n").length).toBeLessThanOrEqual(BRIEF_BUDGET);
    // ## Summary keeps its head and names the call for the rest
    expect(t).toContain("summary line 60");
    expect(t).not.toContain("summary line 61");
    expect(t).toContain("more=summary");
    // ## Notes folds to its tail and names the call
    expect(t).toContain("more=notes");
    expect(t).toContain("note line 250");
    expect(t).not.toContain("note line 245\n");
    // never folded: ## Acceptance in full, touches, depends, the open question
    expect(t).toContain("acceptance check 15");
    expect(t).toContain("**Touches:**");
    expect(t).toContain("dep FA-0002");
    expect(t).toContain("open question for the human");
  });

  it("brief <id> more=notes page=N returns the folded section in pages", async () => {
    const p1 = await client.callTool({
      name: "brief",
      arguments: { id: "FA-0090", more: "notes", page: 1 },
    });
    const t1 = text(p1 as never);
    expect(t1).toContain("section notes — page 1/2");
    expect(t1).toContain("note line 1\n");
    expect(t1).toContain("note line 200");
    expect(t1).not.toContain("note line 201");
    const p2 = await client.callTool({
      name: "brief",
      arguments: { id: "FA-0090", more: "notes", page: 2 },
    });
    const t2 = text(p2 as never);
    expect(t2).toContain("page 2/2 (lines 201–250 of 250)");
    expect(t2).toContain("note line 250");
  });

  it("an epic brief lists its children by id, status and title", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "FA-0001" } });
    const t = text(r as never);
    expect(t).toContain("children:");
    expect(t).toMatch(/FA-0002 done "/);
    expect(t).toMatch(/FA-0003 in_review "/);
    expect(t).toMatch(/FA-0004 ready "/);
  });

  it("/agent/brief and the MCP brief give the same text", async () => {
    const hello = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: "budget-http" }),
    });
    const token = /^token (\S+)/m.exec(await hello.text())?.[1];
    expect(token).toBeTruthy();
    const res = await fetch(`${daemon.url}/agent/brief/FA-0090`, {
      headers: { "x-te-session": token! },
    });
    const httpText = (await res.text()).trimEnd();
    // TE-0356: `client` already briefed FA-0090 above — full:true resends all
    const mcp = await client.callTool({
      name: "brief",
      arguments: { id: "FA-0090", full: true },
    });
    expect(httpText).toBe(text(mcp as never));
  });

  it("a repeat brief of an unchanged item is the one-liner (TE-0356)", async () => {
    // a fresh session — its first send is the full brief, the second the
    // 'unchanged since v<N>' line the brief_repeat budget covers
    const c = new Client({ name: "budget-repeat", version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    try {
      await c.callTool({ name: "hello", arguments: { agent: "budget-repeat" } });
      await c.callTool({ name: "brief", arguments: { id: "FA-0004" } });
      const r = await c.callTool({ name: "brief", arguments: { id: "FA-0004" } });
      const t = text(r as never);
      expect(t).toContain("FA-0004 unchanged since v");
      expect(budgetViolations([{ name: "brief_repeat", chars: t.length }])).toEqual([]);
    } finally {
      await c.close();
    }
  });

  it("a relation context block folds under the budget — 110 linked nodes (TE-0328 / K-c)", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "FA-0092" } });
    const t = text(r as never);
    expect(t.split("\n").length).toBeLessThanOrEqual(BRIEF_BUDGET);
    // the block folds to one line naming its count and the call for the rest
    expect(t).toContain("context — brief FA-0092 more=context");
    expect(t).not.toContain("ctx_link FA-0001");
    // more=context prints the block in full — one line per linked node
    const full = await client.callTool({
      name: "brief",
      arguments: { id: "FA-0092", more: "context" },
    });
    const ft = text(full as never);
    expect(ft.split("\n").filter((l) => l.startsWith("ctx_link ")).length).toBe(110);
    expect(ft).toContain('ctx_link FA-0001 title="');
  });

  it("/agent/brief and the MCP brief print the same context lines (TE-0328 / K-c)", async () => {
    const hello = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: "budget-http-ctx" }),
    });
    const token = /^token (\S+)/m.exec(await hello.text())?.[1];
    expect(token).toBeTruthy();
    const res = await fetch(`${daemon.url}/agent/brief/FA-0092`, {
      headers: { "x-te-session": token! },
    });
    const httpText = (await res.text()).trimEnd();
    // TE-0356: `client` already briefed FA-0092 above — full:true resends all
    const mcp = await client.callTool({
      name: "brief",
      arguments: { id: "FA-0092", full: true },
    });
    expect(httpText).toBe(text(mcp as never));
    expect(httpText).toContain("context — brief FA-0092 more=context");
  });
});

describe("document node briefs (TE-0842)", () => {
  it("a title-only document prints its sections and selectors — no empty summary", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "web" } });
    const t = text(r as never);
    expect(t).not.toContain("summary:");
    expect(t).toContain("document: apps/web.app.md — 3 sections");
    expect(t).toContain("## Purpose");
    expect(t).toContain("Customer-facing ticket UI.");
    expect(t).toContain("## Open decisions");
    // the detail selectors the fold names answer the section bodies
    const p = await client.callTool({
      name: "brief",
      arguments: { id: "web", more: "purpose" },
    });
    const pt = text(p as never);
    expect(pt).toContain("section purpose — page 1/1");
    expect(pt).toContain("Customer-facing ticket UI.");
    const td = await client.callTool({
      name: "brief",
      arguments: { id: "web", more: "technology" },
    });
    expect(text(td as never)).toContain("Preact and Node.js.");
  });

  it("a long section folds to its tail and pages first and last correctly; a managed block name cannot hide user text", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "long" } });
    const t = text(r as never);
    expect(t).toContain("more=design");
    expect(t).toContain("design line 250");
    expect(t).not.toContain("design line 1\n");
    const p1 = await client.callTool({
      name: "brief",
      arguments: { id: "long", more: "design", page: 1 },
    });
    const t1 = text(p1 as never);
    expect(t1).toContain("section design — page 1/2");
    expect(t1).toContain("design line 1\n");
    expect(t1).toContain("design line 200");
    expect(t1).not.toContain("design line 201");
    const p2 = await client.callTool({
      name: "brief",
      arguments: { id: "long", more: "design", page: 2 },
    });
    const t2 = text(p2 as never);
    expect(t2).toContain("page 2/2 (lines 201–250 of 250)");
    expect(t2).toContain("design line 250");
    // ## Knowledge is user text on a document — more=knowledge answers the
    // section, never the budget's leftover-candidates block
    const k = await client.callTool({
      name: "brief",
      arguments: { id: "long", more: "knowledge" },
    });
    const kt = text(k as never);
    expect(kt).toContain("section knowledge");
    expect(kt).toContain("The knowledge section text an agent must still reach.");
  });

  it("a repeat read omits unchanged text, a section edit reprints only that section, full restores the overview", async () => {
    const c = new Client({ name: "budget-doc-repeat", version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    try {
      await c.callTool({ name: "hello", arguments: { agent: "budget-doc-repeat" } });
      const first = text(
        (await c.callTool({ name: "brief", arguments: { id: "web" } })) as never,
      );
      expect(first).toContain("## Purpose");
      const second = text(
        (await c.callTool({ name: "brief", arguments: { id: "web" } })) as never,
      );
      expect(second).toContain("web unchanged since v1");
      // a human edits the document file — the index picks it up on reindex
      writeFileSync(
        join(wsRoot, "apps", "web.app.md"),
        "---\nid: web\ntitle: Web app\nstatus: active\nkind: module\nversion: 1\n---\n\n## Purpose\nCustomer-facing ticket UI.\n\n## Technology\nRust and Node.js.\n\n## Open decisions\n- Which schema owns ticket state?\n",
      );
      await store.reindex();
      const third = text(
        (await c.callTool({ name: "brief", arguments: { id: "web" } })) as never,
      );
      expect(third).toContain("changed since your last brief");
      expect(third).toContain("## Technology");
      expect(third).toContain("Rust and Node.js.");
      expect(third).not.toContain("## Purpose");
      const full = text(
        (await c.callTool({ name: "brief", arguments: { id: "web", full: true } })) as never,
      );
      expect(full).toContain("## Purpose");
      expect(full).toContain("## Technology");
      expect(full).toContain("document: apps/web.app.md");
    } finally {
      await c.close();
    }
  });

  it("a name-only skill document briefs by its name with no undefined", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "demo-skill" } });
    const t = text(r as never);
    expect(t.split("\n")[0]).toContain('"demo-skill"');
    expect(t).not.toContain("undefined");
    expect(t).toContain("document: skills/demo-skill/SKILL.md");
  });
});

describe("write-tool replies (TE-0317)", () => {
  // The same probe sequence scripts/mcp-meter.mjs measureWrites runs —
  // keep the two identical. It mutates the fixture, so it stays last:
  // the review/bounce on FA-0003 would change what the brief tests above
  // measure.
  it("each write reply stays under its budget and echoes no payload", async () => {
    const sizes = new Map<keyof typeof BUDGET, number>();
    const replies: { name: string; text: string }[] = [];
    // DE-0337: fold the TMPDIR-dependent fixture home to a fixed token so
    // the measured reply size does not depend on the machine's TMPDIR
    const foldHome = (t: string) =>
      t.replaceAll(home, "<home>").replaceAll(realpathSync(home), "<home>");
    const probe = async (name: string, args: Record<string, unknown>) => {
      const t = text((await client.callTool({ name, arguments: args })) as never);
      const key = `write_${name}` as keyof typeof BUDGET;
      sizes.set(key, Math.max(sizes.get(key) ?? 0, foldHome(t).length));
      replies.push({ name, text: t });
      return t;
    };
    // FA-0003 (in_review, another machine's claim): the review pair
    await probe("review", { id: "FA-0003", verdict: "ok", summary: "budget review ok" });
    await probe("bounce", {
      id: "FA-0003",
      reason: "budget probe",
      summary: "budget review issues",
      ask_human: { problem: "budget problem", recommendation: "budget fix", options: ["a", "b"] },
      // TE-0404: an issues verdict answers the harvest question — 'none' is legal
      lesson: { text: "none" },
    });
    // TE-0350: start does hello + claim + brief in one reply — FA-0091 is
    // released right after so the claim probe below still measures a claim
    await probe("start", { item: "FA-0091" });
    await probe("release", { id: "FA-0091" });
    // FA-0091 (ready, free targets): claim returns the worktree paths
    const firstClaim = await probe("claim", { id: "FA-0091" });
    await probe("log", { id: "FA-0091", note: "budget probe" });
    await probe("note", { id: "FA-0091", text: "budget probe note" });
    await probe("release", { id: "FA-0091" });
    // FB-0008 (ready, no targets) carries the rest of the lifecycle —
    // FA-0004's targets overlap FA-0003's claim, so it stays refused
    await probe("claim", { id: "FB-0008" });
    await probe("submit", {
      id: "FB-0008",
      commits: ["abc123"],
      summary: "budget fixture submit",
      tests: "n/a",
    });
    await probe("withdraw", { id: "FB-0008" });
    await probe("handoff", {
      id: "FB-0008",
      problem: "budget probe",
      tried: "nothing yet",
      state: "branch kept",
      next: "continue",
    });
    await probe("claim", { id: "FB-0008" }); // re-claim — the resume path
    await probe("ask", { id: "FB-0008", question: "budget probe — pick one?", options: ["a", "b"] });
    // propose feeds edit its fresh draft — TE-0842's App document fixtures
    // activate the apps pack, so the draft marks itself cross-cutting to
    // keep the measured reply free of the no-App warning line
    const p = await probe("propose", {
      items: [
        {
          title: "budget probe item",
          domains: ["flux"],
          touches: ["cross-cutting — budget probe"],
        },
      ],
    });
    const pid = /^proposed (\S+)/m.exec(p)?.[1];
    expect(pid).toBeTruthy();
    await probe("edit", { id: pid, reason: "budget probe", title: "budget probe item v2" });

    const measured = [...sizes.entries()].map(([name, chars]) => ({ name, chars }));
    expect(
      budgetViolations(measured),
      `write replies: ${JSON.stringify(Object.fromEntries(sizes))}`,
    ).toEqual([]);

    // claim returns the worktree paths and the brief pointer (TE-0317)
    expect(firstClaim).toContain("paths:");
    expect(firstClaim).toContain("brief FA-0091");
    // every probe succeeded — an ERROR reply would measure the wrong thing
    for (const r of replies) expect(r.text.startsWith("ERROR")).toBe(false);
    // no reply repeats the item body or the payload the agent sent —
    // start is exempt: its reply IS the item's brief
    for (const r of replies) {
      if (r.name === "start") continue;
      expect(r.text).not.toContain("## Acceptance");
      expect(r.text).not.toContain("budget probe note");
      expect(r.text).not.toContain("budget probe — pick one?");
      expect(r.text).not.toContain("budget fixture submit");
      expect(r.text).not.toContain("budget problem");
    }
  });
});
