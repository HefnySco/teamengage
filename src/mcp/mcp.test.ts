import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { z } from "zod";
import YAML from "yaml";
import {
  copyFileSync,
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../daemon/store/store.js";
import { resolveWorkspace } from "../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../daemon/server/server.js";
import type { DaemonCtx } from "../daemon/server/context.js";
import { SessionRegistry } from "../daemon/sessions/sessions.js";
import { EventBus } from "../daemon/api/events.js";
import { registerMcpRoutes, TOOL_PROFILES, profilesHaving, TOOL_ALIASES, aliasNoteLine } from "./server/mcp.js";
import {
  registerReadTools,
  HELLO_RULES,
  TIER_RULES,
  ROLE_RULES,
  SOLO_RULES,
  ROLE_HELLO_RULES,
  RULES_POINTER,
  RULES_TOPICS,
} from "./tools/read.js";
import { registerWriteTools } from "./tools/write.js";
import { registerApiRoutes } from "../daemon/api/api.js";
import { agentGuide, agentGuideSections } from "../agent/http.js";

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let client: Client;

function item(id: string, status = "ready", extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mcp-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: . }\npacks: [teamengage, ops, apps]\n",
  );
  // TE-0328 / K-c: the workspace's own teamengage pack — the shipped one
  // plus a fixture relation whose context names node fields on both
  // surfaces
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
      context: { show: ["title", "path"], on: ["brief", "claim"] },
    },
  ];
  mkdirSync(join(root, "packs", "teamengage"), { recursive: true });
  writeFileSync(
    join(root, "packs", "teamengage", "pack.yaml"),
    YAML.stringify(packYaml),
  );
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  mkdirSync(join(root, "packs", "teamengage", "screens"), { recursive: true });
  copyFileSync(
    fileURLToPath(new URL("../packs/teamengage/screens/plans.js", import.meta.url)),
    join(root, "packs", "teamengage", "screens", "plans.js"),
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    item("WS-0001", "ready", 'targets: ["@self:src/a.ts"]\npath: src/a.ts\n'),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0002.md"),
    item("WS-0002", "ready", 'targets: ["@self:src/b.ts"]\npath: src/b.ts\n'),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0003.md"),
    item("WS-0003", "ready", 'targets: ["@self:src/a.ts"]\ndepends_on: [WS-0001]\n'),
  );
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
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
      registerApiRoutes(app, ctx);
    },
  });

  client = new Client({ name: "test-agent", version: "0.0.1" });
  // TE-0353: a bare connect serves `core` — the shared client drives write
  // tools, so it asks for `full` explicitly.
  const transport = new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
    requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
  });
  await client.connect(transport);
});

afterAll(async () => {
  await client.close().catch(() => {});
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("MCP tools (MC-0001/2/3)", () => {
  it("lists all tools — merged twins only, the old names are hidden aliases (TE-0352)", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    // TE-0352: the alias names stay callable but leave the list — 47 tools
    // (TE-0403 added `think`, TE-0406 `conflict`, TE-0407 `why`, TE-0435 `digest`, TE-0527 the folder writes, TE-0793 `focus`, TEO-0020 the batch tools)
    expect(names).toEqual(
      [
        "actions",
        "answer_peer",
        "ask",
        "attach",
        "batch_propose",
        "batch_report",
        "batch_status",
        "brief",
        "capture",
        "conflict",
        "digest",
        "dispatch_block",
        "edit",
        "flag_drop",
        "focus",
        "graph",
        "handoff",
        "harvest",
        "history",
        "lesson",
        "log",
        "mail",
        "mandate_propose",
        "mkdir",
        "mv",
        "note",
        "overview",
        "promote",
        "propose",
        "query",
        "release",
        "rename",
        "repo_context",
        "review",
        "rm",
        "route",
        "rules",
        "search",
        "simple",
        "start",
        "submit",
        "supersede",
        "think",
        "tools",
        "vet",
        "view",
        "why",
      ].sort(),
    );
    for (const alias of Object.keys(TOOL_ALIASES)) {
      expect(names).not.toContain(alias);
    }
    // no $schema or additionalProperties keys survive on the wire
    for (const t of tools) {
      expect(JSON.stringify(t)).not.toContain("$schema");
      expect(JSON.stringify(t)).not.toContain("additionalProperties");
    }
  });

  it("an alias stays callable on every profile and its reply names the replacement", async () => {
    const c = new Client({ name: "bare-alias", version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    try {
      // claim is not in the core profile, yet as an alias it still reaches
      // its handler — NO_SESSION, not NOT_IN_PROFILE — and names start
      const r = await c.callTool({ name: "claim", arguments: { id: "WS-0001" } });
      const t = text(r as never);
      expect(t).toContain("NO_SESSION");
      expect(t).toContain(aliasNoteLine("claim"));
      expect(t).toContain('start {item:"<id>"}');
      // hello over an alias connection still opens a session
      const h = await c.callTool({ name: "hello", arguments: { agent: "bare-alias" } });
      expect(text(h as never)).toMatch(/session bare-alias@test#/);
      // next answers with the pick hint — and names its replacement
      const n = await c.callTool({ name: "next", arguments: {} });
      expect(text(n as never)).toContain(aliasNoteLine("next"));
    } finally {
      await c.close();
    }
  });

  it("hello returns session + resume hint", async () => {
    const r = await client.callTool({ name: "hello", arguments: { agent: "claude" } });
    const t = text(r as never);
    expect(t).toMatch(/session claude@test#[0-9a-f]{4}/);
    expect(t).toContain("workspace ws");
    // the rules reach every session, whatever its instruction files say
    expect(t).toMatch(/^rules: claim before code · new tasks only via propose/m);
  });

  it("hello sends one rule line for the declared role (TE-0351)", async () => {
    const c2 = new Client({ name: "role-coder", version: "0.0.1" });
    const tr = new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    await c2.connect(tr);
    try {
      const r = await c2.callTool({
        name: "hello",
        arguments: { agent: "role-coder", role: "coder" },
      });
      const t = text(r as never);
      expect(t).toContain(ROLE_HELLO_RULES.coder);
      // the pointer names the topics that hold the moved texts; the reply
      // then ends with the alias note (TE-0352)
      expect(t).toContain(RULES_POINTER);
      expect(t.trimEnd().endsWith(aliasNoteLine("hello"))).toBe(true);
      // a coder does not get the reviewer/planner/tier/autonomy text
      expect(t).not.toContain(HELLO_RULES);
      expect(t).not.toContain(TIER_RULES);
      expect(t).not.toContain(ROLE_RULES);
      expect(t).not.toContain(SOLO_RULES);
      expect(t).not.toContain("reviewer");
      expect(t).not.toContain("planner");
    } finally {
      await c2.close();
    }
  });

  it("a second hello on one connection returns no rule line (TE-0351)", async () => {
    const c2 = new Client({ name: "twice", version: "0.0.1" });
    const tr = new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    await c2.connect(tr);
    try {
      await c2.callTool({ name: "hello", arguments: { agent: "twice", role: "coder" } });
      const r = await c2.callTool({
        name: "hello",
        arguments: { agent: "twice", role: "coder" },
      });
      const t = text(r as never);
      expect(t).toMatch(/^session twice@test#[0-9a-f]{4} on test role coder/);
      // only the session line and the changes — no rules, pointer or workspace
      expect(t).not.toContain("rules:");
      expect(t).not.toContain("role coder:");
      expect(t).not.toContain(RULES_POINTER);
      expect(t).not.toContain("workspace ws");
    } finally {
      await c2.close();
    }
  });

  it("the 'to vet' line appears only for role planner (TE-0351)", async () => {
    const mk = async (name: string) => {
      const c = new Client({ name, version: "0.0.1" });
      await c.connect(
        new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
        }),
      );
      return c;
    };
    const coder = await mk("vet-coder");
    const planner = await mk("vet-planner");
    const plain = await mk("vet-plain");
    try {
      // a light-authored draft — a VT id so the WS numbering is untouched
      mkdirSync(join(plans, "items", "VT"), { recursive: true });
      writeFileSync(
        join(plans, "items", "VT", "VT-0001.md"),
        item("VT-0001", "draft", "authored_tier: light\n"),
      );
      await ctx.workspaces.get("ws")!.store.idx.upsertFile(
        join(plans, "items", "VT", "VT-0001.md"),
      );

      const plannerHello = text(
        (await planner.callTool({
          name: "hello",
          arguments: { agent: "vet-planner", role: "planner" },
        })) as never,
      );
      expect(plannerHello).toContain("to vet (light-authored drafts):");

      const coderHello = text(
        (await coder.callTool({
          name: "hello",
          arguments: { agent: "vet-coder", role: "coder", tier: "heavy" },
        })) as never,
      );
      expect(coderHello).not.toContain("to vet");

      // a no-role session gets the general line — and no vet line either
      const plainHello = text(
        (await plain.callTool({
          name: "hello",
          arguments: { agent: "vet-plain", tier: "heavy" },
        })) as never,
      );
      expect(plainHello).toContain(HELLO_RULES);
      expect(plainHello).not.toContain("to vet");
    } finally {
      await coder.close();
      await planner.close();
      await plain.close();
    }
  });

  it("server instructions carry the protocol and authoring rules", () => {
    const ins = client.getInstructions() ?? "";
    // TE-0352: the flow teaches start — hello/next/claim are hidden aliases
    expect(ins).toMatch(/start \{item or pick\}/);
    expect(ins).toContain('Never edit or remove the "te:" frontmatter line');
  });

  it("write tools require hello first (new binding)", async () => {
    const c2 = new Client({ name: "other", version: "0.0.1" });
    // TE-0353: core hides write tools — ask for full so the call reaches the tool
    const tr = new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    await c2.connect(tr);
    const r = await c2.callTool({ name: "claim", arguments: { id: "WS-0002" } });
    expect(text(r as never)).toMatch(/ERROR NO_SESSION/);
    await c2.close();
  });

  it("next lists ready items with free targets only", async () => {
    const r = await client.callTool({ name: "next", arguments: { limit: 5 } });
    const t = text(r as never);
    expect(t).toContain("WS-0001");
    expect(t).toContain("WS-0002");
    // WS-0003 is blocked by WS-0001 — must not appear
    expect(t).not.toContain("WS-0003");
  });

  it("brief shows summary, target resolution, dep status", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "WS-0003" } });
    const t = text(r as never);
    expect(t).toContain("WS-0003");
    expect(t).toContain("dep WS-0001 ready");
    expect(t).toContain("target @self:src/a.ts → git");
  });

  it("claim → log → ask lifecycle with compact output", async () => {
    const c = await client.callTool({ name: "claim", arguments: { id: "WS-0001" } });
    const claimText = text(c as never);
    expect(claimText).toMatch(/^claimed WS-0001 v2/);
    // TE-0317: the reply also carries the work paths and the brief pointer
    expect(claimText).toContain("paths: self=");
    expect(claimText).toContain("brief WS-0001");
    expect(existsSync(join(plans, "claims", "WS-0001.yaml"))).toBe(true);

    // overlapping target — second agent's claim is refused
    const c2 = new Client({ name: "agent2", version: "0.0.1" });
    const tr = new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    await c2.connect(tr);
    await c2.callTool({ name: "hello", arguments: { agent: "codex" } });
    const refuse = await c2.callTool({ name: "claim", arguments: { id: "WS-0003" } });
    // WS-0003 is blocked anyway; refuse with a target-free item instead
    expect(text(refuse as never)).toMatch(/ERROR/);
    await c2.close();

    const l = await client.callTool({ name: "log", arguments: { id: "WS-0001", note: "wip" } });
    expect(text(l as never)).toBe("logged WS-0001");
    const a = await client.callTool({
      name: "ask",
      arguments: { id: "WS-0001", question: "which api?", options: ["a", "b"] },
    });
    expect(text(a as never)).toContain("waiting WS-0001");
  });

  it("TE-0669: a superglobal-prefixed id resolves to no project — not a work item", async () => {
    const base = ctx.workspaces.get("ws")!;
    ctx.superGlobal = {
      ws: { ...base.ws, prefixToProject: new Map([["SGL", null]]) },
      store: base.store,
    };
    ctx.superGlobalName = "superglobal";
    try {
      const r = await client.callTool({ name: "claim", arguments: { id: "SGL-0001" } });
      expect(text(r as never)).toContain("superglobal objects are not work items");
    } finally {
      delete ctx.superGlobal;
      delete ctx.superGlobalName;
    }
  });

  it("submit → human accept via REST completes lifecycle", async () => {
    // answer the question first via REST (human)
    const ans = await fetch(`${daemon.url}/api/items/WS-0001/answer`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ text: "use api a" }),
    });
    expect(ans.status).toBe(200);
    const s = await client.callTool({
      name: "submit",
      arguments: {
        id: "WS-0001",
        commits: ["abc123"],
        tests: "npm test ✓",
        walkthrough: "added the retry loop",
        what: "task done",
        how: "ran the steps",
      },
    });
    expect(text(s as never)).toBe("in_review WS-0001");
    const acc = await fetch(`${daemon.url}/api/items/WS-0001/accept`, {
      method: "POST",
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(acc.status).toBe(200);
    const store = ctx.workspaces.get("ws")!.store;
    expect(store.idx.get("WS-0001")!.meta.status).toBe("done");
    // claim file removed on completion
    expect(existsSync(join(plans, "claims", "WS-0001.yaml"))).toBe(false);
  });

  it("query + graph + propose work", async () => {
    const q = await client.callTool({ name: "query", arguments: { status: "ready" } });
    expect(text(q as never)).toContain("WS-0002");
    const g = await client.callTool({ name: "graph", arguments: {} });
    expect(text(g as never)).toContain("flowchart LR");
    const p = await client.callTool({
      name: "propose",
      arguments: { items: [{ title: "new thing", domains: ["meta"], project: undefined }] },
    });
    expect(text(p as never)).toMatch(/proposed WS-0004/);
    const it4 = ctx.workspaces.get("ws")!.store.idx.get("WS-0004")!;
    expect(it4.meta.status).toBe("draft");
  });

  it("search names the document section a phrase hit came from (TE-0843)", async () => {
    const root = join(plans, "..");
    const file = join(root, "apps", "de_comm.app.md");
    mkdirSync(join(root, "apps"), { recursive: true });
    writeFileSync(
      file,
      `---\nid: de_comm\ntitle: DE Comm module\nkind: module\nstatus: active\ndomains: [teamengage]\n---\n\n## Purpose\nThe comm server relay.\n\n## Open decisions\n- Pick the zebraquorum handshake for the link layer.\n`,
    );
    await ctx.workspaces.get("ws")!.store.idx.upsertFile(file);
    const r = await client.callTool({ name: "search", arguments: { text: "zebraquorum" } });
    const t = text(r as never);
    expect(t).toContain('item de_comm "DE Comm module"');
    expect(t).toContain("§ Open decisions");
    expect(t).toContain("zebraquorum");
  });

  it("release returns the item to ready", async () => {
    await client.callTool({ name: "claim", arguments: { id: "WS-0002" } });
    const r = await client.callTool({ name: "release", arguments: { id: "WS-0002" } });
    expect(text(r as never)).toContain("released WS-0002");
    expect(ctx.workspaces.get("ws")!.store.idx.get("WS-0002")!.meta.status).toBe("ready");
  });

  it("supersede appends a correction under ## Evidence and logs it — no claim needed (TE-0266)", async () => {
    const r = await client.callTool({
      name: "supersede",
      arguments: {
        id: "WS-0004",
        line: "commits: deadbeef",
        correct: "commits: cafe1234",
        reason: "wrong sha on the first submission",
      },
    });
    expect(text(r as never)).toBe("superseded evidence on WS-0004");
    const file = join(plans, ctx.workspaces.get("ws")!.store.idx.get("WS-0004")!.path);
    const body = readFileSync(file, "utf8");
    // append-only: the correction names the old line, the fix, the reason and who wrote it
    expect(body).toMatch(
      /## Evidence\n- supersedes "commits: deadbeef" → commits: cafe1234 — wrong sha on the first submission \(claude@test#[0-9a-f]{4}, /,
    );
    expect(body).toMatch(/## Log[\s\S]*superseded an Evidence line/);
    // a missing {line, correct} pair is refused
    const bad = await client.callTool({
      name: "supersede",
      arguments: { id: "WS-0004", line: "", correct: "" },
    });
    expect(text(bad as never)).toMatch(/ERROR|USAGE|needs/);
  });

  it("query pages, counts, picks fields and lists an epic's children (TE-0357)", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    writeFileSync(
      join(plans, "items", "WS", "WS-0059.md"),
      `---\nid: WS-0059\ntype: epic\ntitle: query fixture epic\nstatus: hold\nversion: 1\ncreated: 2026-01-05\n---\n\n## Summary\nepic\n`,
    );
    for (let n = 60; n <= 114; n++) {
      const id = `WS-${String(n).padStart(4, "0")}`;
      writeFileSync(
        join(plans, "items", "WS", `${id}.md`),
        item(id, "hold", "parent: WS-0059\n"),
      );
    }
    await store.init();

    // a list longer than one page ends with the range line; page=2 returns the rest.
    // TE-0656: the epic derives 'ready' from its held children, so the
    // hold filter — which reads the derived status — returns the 55 tasks
    const p1 = text(
      (await client.callTool({ name: "query", arguments: { status: "hold" } })) as never,
    );
    expect(p1).toContain("rows 1-50 of 55 — page=2 for more");
    const p2 = text(
      (await client.callTool({ name: "query", arguments: { status: "hold", page: 2 } })) as never,
    );
    expect(p2).toContain("WS-0114");
    expect(p2).toContain("rows 51-55 of 55");
    expect(p2).not.toContain("for more");

    // count: a table of counts by status (and type), no item rows
    const c = text(
      (await client.callTool({ name: "query", arguments: { status: "hold", count: true } })) as never,
    );
    expect(c).toContain("status\tcount");
    expect(c).toContain("hold\t55");
    expect(c).toContain("type\tcount");
    expect(c).toContain("task\t55");
    expect(c).not.toMatch(/epic\t/); // the epic's derived status is ready, not hold
    expect(c).not.toContain('"');

    // fields: tab-separated rows with the named columns only
    const f = text(
      (await client.callTool({
        name: "query",
        arguments: { status: "hold", page: 2, fields: "id,status" },
      })) as never,
    );
    expect(f).toContain("WS-0110\thold");
    for (const l of f.split("\n").filter((l) => l.startsWith("WS-"))) {
      expect(l).toMatch(/^WS-\d{4}\thold$/);
    }

    // parent: the epic's children only — 55 of them, paged like any list
    const kids = text(
      (await client.callTool({ name: "query", arguments: { parent: "WS-0059" } })) as never,
    );
    expect(kids).toContain("WS-0060");
    expect(kids).toContain("rows 1-50 of 55 — page=2 for more");
    expect(kids).not.toContain("WS-0001");
    expect(kids).not.toContain("WS-0059 ");
    const kids2 = text(
      (await client.callTool({ name: "query", arguments: { parent: "WS-0059", page: 2 } })) as never,
    );
    expect(kids2).toContain("WS-0114");
    expect(kids2).toContain("rows 51-55 of 55");

    // an unknown field name is a usage error naming the set
    const badFields = text(
      (await client.callTool({ name: "query", arguments: { fields: "id,bogus" } })) as never,
    );
    expect(badFields).toContain("ERROR USAGE");
  });
});

describe("archived dependencies stay visible to agents", () => {
  it("brief tags an archived dep but keeps its status, so the sequence still reads right", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const dep = store.idx.get("WS-0001")!;
    await store.perform("WS-0001", dep.meta.version, human, { type: "archive" });
    try {
      const t = text(
        (await client.callTool({ name: "brief", arguments: { id: "WS-0003" } })) as never,
      );
      expect(t).toMatch(/dep WS-0001 (\w+) \[archived\]/);
      expect(t).not.toMatch(/dep WS-0001 .*archived \(status/); // outcome is the real last step
      const own = text(
        (await client.callTool({ name: "brief", arguments: { id: "WS-0001" } })) as never,
      );
      expect(own).toMatch(/^WS-0001 \w+ \[archived\] /);
    } finally {
      const cur = store.idx.get("WS-0001")!;
      await store.perform("WS-0001", cur.meta.version, human, { type: "unarchive" });
    }
  });
});

describe("relation context projection (TE-0328 / K-c)", () => {
  beforeAll(async () => {
    // fixture items join mid-run so the id allocation above is untouched
    const store = ctx.workspaces.get("ws")!.store;
    for (const [id, extra] of [
      ["WS-0090", "ctx_links: [WS-0001]\n"],
      ["WS-0091", "ctx_links: [WS-0001, WS-0002]\n"],
    ] as const) {
      const p = join(plans, "items", "WS", `${id}.md`);
      writeFileSync(p, item(id, "ready", extra));
      await store.idx.upsertFile(p);
    }
  });

  it("brief prints one line per linked node with the show fields", async () => {
    const r = await client.callTool({ name: "brief", arguments: { id: "WS-0091" } });
    const t = text(r as never);
    expect(t).toContain('ctx_link WS-0001 title="WS-0001" path="src/a.ts"');
    expect(t).toContain('ctx_link WS-0002 title="WS-0002" path="src/b.ts"');
  });

  it("claim prints the same context lines — the relation declares on: [brief, claim]", async () => {
    const r = await client.callTool({ name: "claim", arguments: { id: "WS-0090" } });
    const t = text(r as never);
    expect(t).toMatch(/^claimed WS-0090 v2/);
    expect(t).toContain('ctx_link WS-0001 title="WS-0001" path="src/a.ts"');
    expect(t).toContain("brief WS-0090");
    // claimed for the reply — hand it back so later runs find it ready
    await client.callTool({ name: "release", arguments: { id: "WS-0090" } });
  });
});

describe("serverInfo icon (SEP-2640)", () => {
  it("initialize advertises the square favicon as PNG and SVG data-URI icons", () => {
    const info = client.getServerVersion()!;
    expect(info.name).toBe("teamengage");
    const icons = info.icons ?? [];
    expect(icons).toHaveLength(2);
    // PNG first (clients that skip SVG still get the mark), then the SVG
    const decode = (i: number, mime: string): Buffer => {
      expect(icons[i].mimeType).toBe(mime);
      const prefix = `data:${mime};base64,`;
      expect(icons[i].src.startsWith(prefix)).toBe(true);
      return Buffer.from(icons[i].src.slice(prefix.length), "base64");
    };
    const webFile = (name: string): Buffer =>
      readFileSync(fileURLToPath(new URL(`../../web/${name}`, import.meta.url)));
    expect(decode(0, "image/png").equals(webFile("favicon.png"))).toBe(true);
    expect(icons[0].sizes).toEqual(["256x256"]);
    const svg = decode(1, "image/svg+xml").toString("utf8");
    // the square mark — not the wide web/logo.svg lockup
    expect(svg).toBe(webFile("favicon.svg").toString("utf8"));
    expect(svg).toContain('viewBox="0 0 64 64"');
  });
});

describe("skills over MCP (SEP-2640)", () => {
  const connectFull = async (name: string): Promise<Client> => {
    const c = new Client({ name, version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    return c;
  };

  /** Add a minimal copy of the strategy demo workspace for one test. */
  const addStrategyDemo = async (): Promise<() => void> => {
    const root = join(home, "strategy-demo");
    const packDir = join(root, "packs", "strategy");
    const skillDir = join(packDir, "skills", "strategy-ingest");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(root, "workspace.yaml"),
      "name: demo_strategy\nprefix: ST\nmode: standard\npacks: [teamengage, strategy]\nresources: {}\n",
    );
    const demoPack = fileURLToPath(new URL("../../demos/strategy/packs/strategy", import.meta.url));
    writeFileSync(join(packDir, "pack.yaml"), readFileSync(join(demoPack, "pack.yaml"), "utf8"));
    writeFileSync(
      join(skillDir, "SKILL.md"),
      readFileSync(join(demoPack, "skills", "strategy-ingest", "SKILL.md"), "utf8"),
    );
    const ws = resolveWorkspace(root, { home });
    const store = new PlansStore(ws, "test");
    await store.init();
    ctx.workspaces.set("demo_strategy", { ws, store });
    return () => ctx.workspaces.delete("demo_strategy");
  };

  it("initialize advertises the resources capability and the skills extension", () => {
    const caps = client.getServerCapabilities()!;
    expect(caps.resources).toBeDefined();
    expect(caps.extensions).toMatchObject({ "io.modelcontextprotocol/skills": {} });
  });

  it("resources/list serves SKILL.md plus supporting files per skills/<name>", async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    // every skills/<name>/SKILL.md on disk must be served — machine-local
    // skills (gitignored, e.g. te-analysis) count on the machines that have them
    const skillsRoot = fileURLToPath(new URL("../../skills", import.meta.url));
    const shipped = readdirSync(skillsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(skillsRoot, d.name, "SKILL.md")))
      .map((d) => d.name);
    expect(shipped.length).toBeGreaterThan(0);
    for (const skill of shipped) {
      expect(uris).toContain(`skill://${skill}/SKILL.md`);
    }
    // supporting files are listed too
    expect(uris).toContain("skill://te-work/README.md");
    // entries carry name and description from the skill frontmatter
    const skillMd = resources.find((r) => r.uri === "skill://te-work/SKILL.md")!;
    expect(skillMd.name).toBe("te-work");
    expect(skillMd.description).toContain("TeamEngage");
  });

  it("resources/read returns the SKILL.md text and supporting files", async () => {
    const r = await client.readResource({ uri: "skill://te-work/SKILL.md" });
    const c = r.contents[0];
    expect(c.mimeType).toBe("text/markdown");
    expect("text" in c && c.text).toContain("name: te-work");
    const readme = await client.readResource({ uri: "skill://te-work/README.md" });
    const rc = readme.contents[0];
    expect("text" in rc && rc.text.length).toBeTruthy();
    // an unknown skill uri is an error
    await expect(client.readResource({ uri: "skill://no-such/SKILL.md" })).rejects.toThrow();
  });

  it("resources/list and read serve the strategy demo pack skill only in its bound workspace", async () => {
    const cleanup = await addStrategyDemo();
    const strategy = await connectFull("strategy-skills");
    const other = await connectFull("other-skills");
    try {
      await strategy.callTool({ name: "hello", arguments: { agent: "strategy-skills", workspace: "demo_strategy" } });
      await other.callTool({ name: "hello", arguments: { agent: "other-skills", workspace: "ws" } });

      const strategyList = await strategy.listResources();
      const strategyUris = strategyList.resources.map((r) => r.uri);
      expect(strategyUris).toContain("skill://te-work/SKILL.md");
      expect(strategyUris).toContain("skill://strategy-ingest/SKILL.md");
      const packSkill = strategyList.resources.find((r) => r.uri === "skill://strategy-ingest/SKILL.md")!;
      expect(packSkill.name).toBe("strategy-ingest");
      expect(packSkill.description).toContain("Ingest a strategy document");

      const read = await strategy.readResource({ uri: "skill://strategy-ingest/SKILL.md" });
      const content = read.contents[0];
      expect(content.mimeType).toBe("text/markdown");
      expect("text" in content && content.text).toContain("name: strategy-ingest");

      const otherList = await other.listResources();
      const otherUris = otherList.resources.map((r) => r.uri);
      expect(otherUris).toContain("skill://te-work/SKILL.md");
      expect(otherUris).not.toContain("skill://strategy-ingest/SKILL.md");
      await expect(other.readResource({ uri: "skill://strategy-ingest/SKILL.md" })).rejects.toThrow();
    } finally {
      await strategy.close().catch(() => {});
      await other.close().catch(() => {});
      cleanup();
    }
  });

  it("skills/list returns frontmatter and a sha256 manifest per skill", async () => {
    const res = await client.request(
      { method: "skills/list", params: {} } as never,
      z
        .object({
          resultType: z.string(),
          skills: z.array(
            z
              .object({
                uri: z.string(),
                frontmatter: z.record(z.string(), z.unknown()),
                resources: z.array(
                  z.object({ uri: z.string(), digest: z.string(), size: z.number() }).passthrough(),
                ),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
    );
    const entry = res.skills.find((s) => s.uri === "skill://te-work/SKILL.md")!;
    expect(entry.frontmatter.name).toBe("te-work");
    expect(entry.resources[0].digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(entry.resources.map((f) => f.uri)).toContain("skill://te-work/README.md");
  });

  it("skills/get returns one skill's entry by uri", async () => {
    const res = await client.request(
      { method: "skills/get", params: { uri: "skill://te-plan/SKILL.md" } } as never,
      z
        .object({ resultType: z.string(), skill: z.object({ uri: z.string() }).passthrough() })
        .passthrough(),
    );
    expect(res.skill.uri).toBe("skill://te-plan/SKILL.md");
    await expect(
      client.request(
        { method: "skills/get", params: { uri: "skill://nope/SKILL.md" } } as never,
        z.object({}).passthrough(),
      ),
    ).rejects.toThrow();
  });

  it("TE-0746: serves the bound workspace's own skills/ skills to that session only", async () => {
    const wsRoot = join(home, "ws");
    const skillDir = join(wsRoot, "skills", "house-style");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: house-style\ndescription: house style rules\n---\n\nWrite like the house.\n",
    );
    const cleanupDemo = await addStrategyDemo();
    const bound = await connectFull("ws-skills");
    const other = await connectFull("other-ws-skills");
    try {
      await bound.callTool({ name: "hello", arguments: { agent: "ws-skills", workspace: "ws" } });
      await other.callTool({
        name: "hello",
        arguments: { agent: "other-ws-skills", workspace: "demo_strategy" },
      });

      const boundUris = (await bound.listResources()).resources.map((r) => r.uri);
      expect(boundUris).toContain("skill://house-style/SKILL.md");
      const otherUris = (await other.listResources()).resources.map((r) => r.uri);
      expect(otherUris).not.toContain("skill://house-style/SKILL.md");

      const listed = await bound.request(
        { method: "skills/list", params: {} } as never,
        z.object({ skills: z.array(z.object({ uri: z.string() }).passthrough()) }).passthrough(),
      );
      expect(listed.skills.map((s) => s.uri)).toContain("skill://house-style/SKILL.md");

      const got = await bound.request(
        { method: "skills/get", params: { uri: "skill://house-style/SKILL.md" } } as never,
        z.object({ skill: z.object({ uri: z.string() }).passthrough() }).passthrough(),
      );
      expect(got.skill.uri).toBe("skill://house-style/SKILL.md");

      const read = await bound.readResource({ uri: "skill://house-style/SKILL.md" });
      const content = read.contents[0];
      expect("text" in content && content.text).toContain("name: house-style");
      await expect(other.readResource({ uri: "skill://house-style/SKILL.md" })).rejects.toThrow();
    } finally {
      await bound.close().catch(() => {});
      await other.close().catch(() => {});
      cleanupDemo();
      rmSync(join(wsRoot, "skills"), { recursive: true, force: true });
    }
  });
});

describe("MCP tool profiles (TE-0315)", () => {
  const profileClient = async (name: string, profile: string): Promise<Client> => {
    const c = new Client({ name, version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=${profile}`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    return c;
  };

  it("each profile serves exactly its table, every table name is a real tool, and ?profile=full lists all tools", async () => {
    // the shared client connected with ?profile=full — it must see every tool
    const { tools: all } = await client.listTools();
    // TE-0592: the human-seat tools register only on the human profile —
    // `full` never lists them, so "a real tool" means served by some profile
    const served = new Set(all.map((t) => t.name));
    for (const [profile, list] of Object.entries(TOOL_PROFILES)) {
      const c = await profileClient(`prof-${profile}`, profile);
      try {
        const { tools } = await c.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([...list].sort());
        for (const t of tools) served.add(t.name);
      } finally {
        await c.close();
      }
    }
    for (const [profile, list] of Object.entries(TOOL_PROFILES)) {
      for (const n of list) {
        expect(served.has(n), `profile '${profile}' names unknown tool '${n}'`).toBe(true);
      }
    }
  });

  it("folder write tools are listed for planner, not coder or reviewer (TE-0527)", async () => {
    const folderTools = ["mkdir", "rename", "mv", "rm"];
    for (const [profile, want] of [
      ["coder", false],
      ["reviewer", false],
      ["planner", true],
    ] as const) {
      const c = await profileClient(`folder-prof-${profile}`, profile);
      try {
        const { tools } = await c.listTools();
        const names = tools.map((t) => t.name);
        for (const n of folderTools) expect(names.includes(n), `${profile} ${n}`).toBe(want);
      } finally {
        await c.close();
      }
    }
  });

  it("hello names the profile, and a hidden tool's call names a profile that has it", async () => {
    const c = await profileClient("coder-1", "coder");
    try {
      const hello = await c.callTool({ name: "hello", arguments: { agent: "coder-1" } });
      expect(text(hello as never)).toContain("profile coder");
      // 'review' is registered but hidden from coder — the call answers
      // with a named error, not the SDK's bare 'Tool review disabled'
      const r = await c.callTool({
        name: "review",
        arguments: { id: "WS-0002", verdict: "ok", summary: "looks right" },
      });
      const t = text(r as never);
      expect(t).toContain("NOT_IN_PROFILE");
      expect(t).toContain("reviewer");
      expect(t).toContain("full");
      // TE-0353: the reply carries the IDE config line that selects a
      // profile having the tool — 'reviewer' is the first that has review
      expect(t).toContain('"args": ["mcp", "--profile", "reviewer"]');
      // a name that is no tool at all still gets the plain not-found error
      const bad = await c.callTool({ name: "no_such_tool", arguments: {} });
      expect(text(bad as never)).toMatch(/not found/i);
    } finally {
      await c.close();
    }
  });

  it("an unknown profile is refused at connect", async () => {
    const c = new Client({ name: "bad", version: "0.0.1" });
    const tr = new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=bogus`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    });
    await expect(c.connect(tr)).rejects.toThrow();
  });
});

describe("lean default profile (TE-0353)", () => {
  const bareClient = async (name: string): Promise<Client> => {
    const c = new Client({ name, version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    return c;
  };

  it("a connection with no profile lists the core tools only", async () => {
    const c = await bareClient("bare");
    try {
      const { tools } = await c.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_PROFILES.core].sort());
      const hello = await c.callTool({ name: "hello", arguments: { agent: "bare" } });
      expect(text(hello as never)).toContain("profile core");
    } finally {
      await c.close();
    }
  });

  it("the tools reply names every profile and the config that selects one", async () => {
    const c = await bareClient("bare-tools");
    try {
      const r = await c.callTool({ name: "tools", arguments: {} });
      const t = text(r as never);
      for (const p of ["coder", "reviewer", "planner", "ops", "human", "full"]) {
        expect(t).toContain(`profile ${p}`);
      }
      expect(t).toContain("profile core (13) (this connection)");
      expect(t).toContain('"args": ["mcp", "--profile", "<name>"]');
      // TE-0352: the hidden alias names are discoverable here, off the list
      expect(t).toContain("aliases (one version");
      for (const alias of Object.keys(TOOL_ALIASES)) expect(t).toContain(alias);
      // TE-0719: a repeat read stays compact; full:true asks for the list again
      const again = text((await c.callTool({ name: "tools", arguments: {} })) as never);
      expect(again).toBe("profiles unchanged — tools full:true resends all");
      const full = text((await c.callTool({ name: "tools", arguments: { full: true } })) as never);
      expect(full).toContain("profile core (13) (this connection)");
    } finally {
      await c.close();
    }
  });

  it("a tool outside the profile answers NOT_IN_PROFILE with the selecting config line", async () => {
    const c = await bareClient("bare-submit");
    try {
      // TE-0352: submit is off the core profile and not an alias — the gate fires
      const r = await c.callTool({ name: "submit", arguments: { id: "WS-0001" } });
      const t = text(r as never);
      expect(t).toContain("NOT_IN_PROFILE");
      // 'coder' is the first profile that has submit — the config line names it
      expect(t).toContain('"args": ["mcp", "--profile", "coder"]');
    } finally {
      await c.close();
    }
  });

  it("mcp_default_profile: full serves every tool to a connection with no profile", async () => {
    const config = ctx.workspaces.get("ws")!.ws.config;
    config.mcp_default_profile = "full";
    try {
      const c = await bareClient("bare-full");
      try {
        const { tools } = await c.listTools();
        const { tools: all } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual(all.map((t) => t.name).sort());
      } finally {
        await c.close();
      }
    } finally {
      config.mcp_default_profile = "core";
    }
  });
});

describe("rules tool topics (TE-0319)", () => {
  it("with no topic returns the same text as before", async () => {
    const r = await client.callTool({ name: "rules", arguments: {} });
    // the workspace fixture is not autonomy:solo — three hello rule lines
    expect(text(r as never)).toBe([HELLO_RULES, TIER_RULES, ROLE_RULES].join("\n"));
  });

  it("each guide topic returns the matching GET /agent section — from the same source", async () => {
    const sections = agentGuideSections(daemon.url);
    for (const topic of [
      "rules",
      "authoring",
      "writing",
      "session",
      "ops",
      "mail",
      "reviewing",
      "examples",
    ] as const) {
      const r = await client.callTool({ name: "rules", arguments: { topic } });
      const t = text(r as never);
      expect(t).toBe(sections[topic]);
      // the guide composes the same constants — the tool serves no copy
      expect(agentGuide(daemon.url, new Map())).toContain(sections[topic]);
    }
  });

  it("tiers, roles and autonomy return their hello rule lines", async () => {
    for (const [topic, line] of [
      ["tiers", TIER_RULES],
      ["roles", ROLE_RULES],
      ["autonomy", SOLO_RULES],
    ] as const) {
      const r = await client.callTool({ name: "rules", arguments: { topic } });
      expect(text(r as never)).toBe(line);
    }
  });

  it("an unknown topic is refused with every valid topic listed", async () => {
    const r = await client.callTool({ name: "rules", arguments: { topic: "bogus" } });
    expect(r.isError).toBe(true);
    const t = text(r as never);
    for (const topic of RULES_TOPICS) expect(t).toContain(topic);
  });

  it("rules is in every agent profile — the human seat has its own set (TE-0592)", () => {
    expect(profilesHaving("rules")).toEqual([
      ...Object.keys(TOOL_PROFILES).filter((p) => p !== "human"),
      "full",
    ]);
  });
});

describe("domains for agents", () => {
  it("query/next filter by domain; brief and lists show #tags", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    await store.setDomains("WS-0003", ["mavlink", "missions"], human);
    try {
      const q = text(
        (await client.callTool({ name: "query", arguments: { domain: "mavlink" } })) as never,
      );
      expect(q).toMatch(/^WS-0003 .*#mavlink #missions/m);
      expect(q.split("\n")).toHaveLength(1);
      const none = text(
        (await client.callTool({ name: "next", arguments: { domain: "nothing-here" } })) as never,
      );
      expect(none).toBe(`nothing ready\n${aliasNoteLine("next")}`);
      const b = text(
        (await client.callTool({ name: "brief", arguments: { id: "WS-0003" } })) as never,
      );
      expect(b).toContain("domains: #mavlink #missions");
    } finally {
      await store.setDomains("WS-0003", [], human);
    }
  });
});

describe("pending mail rides every tool result (TE-0286)", () => {
  const tell = (id: string, body: unknown) =>
    fetch(`${daemon.url}/api/items/${id}/tell`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${daemon.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  it("a log call by a session with a queued message returns the block, marks it delivered via=reply, then stops", async () => {
    // WS-0002 was claimed and released earlier — ready and free again
    const c = await client.callTool({ name: "claim", arguments: { id: "WS-0002" } });
    expect(text(c as never)).toMatch(/^claimed WS-0002/);

    const res = await tell("WS-0002", { text: "check the antenna plug" });
    expect(res.status).toBe(200);
    const m = (await res.json()) as { id: string; state: string };

    const r = await client.callTool({
      name: "log",
      arguments: { id: "WS-0002", note: "wip" },
    });
    const lines = text(r as never).split("\n");
    expect(lines[0]).toBe(
      `MESSAGE FROM THE HUMAN (${m.id}, normal): check the antenna plug — answer with ack ${m.id} {reply}`,
    );
    expect(lines[1]).toBe("logged WS-0002");

    const items = (await (
      await fetch(`${daemon.url}/api/items/WS-0002`, {
        headers: { authorization: `Bearer ${daemon.token}` },
      })
    ).json()) as { messages: Array<{ id: string; state: string; delivered_via?: string }> };
    expect(items.messages.find((x) => x.id === m.id)).toMatchObject({
      state: "delivered",
      delivered_via: "reply",
    });

    // delivered once — the next result carries no block for the same message
    const r2 = await client.callTool({
      name: "log",
      arguments: { id: "WS-0002", note: "wip2" },
    });
    expect(text(r2 as never)).toBe("logged WS-0002");

    // an error result keeps its ERROR first line and carries the block under it
    await tell("WS-0002", { text: "stop the flux run" });
    const bad = await client.callTool({ name: "brief", arguments: { id: "WS-9999" } });
    const bl = text(bad as never).split("\n");
    expect(bl[0]).toMatch(/^ERROR [A-Z_]+:/);
    expect(bl[1]).toMatch(/^MESSAGE FROM THE HUMAN \(M-\d+, urgent\): stop the flux run/);
  });
});

describe("start — hello, claim and brief in one reply (TE-0350)", () => {
  const mk = async (name: string) => {
    const c = new Client({ name, version: "0.0.1" });
    // TE-0353: core hides claim/submit/review — start tests need full
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    return c;
  };
  const mkItem = async (id: string, extra = "") => {
    const p = join(plans, "items", "WS", `${id}.md`);
    writeFileSync(p, item(id, "ready", extra));
    await ctx.workspaces.get("ws")!.store.idx.upsertFile(p);
  };

  it("with an item id returns the session line, the claim paths and the brief — the item is in progress and held", async () => {
    await mkItem("WS-0050", 'targets: ["@self:src/s50.ts"]\n');
    const c = await mk("st-one");
    try {
      const t = text(
        (await c.callTool({ name: "start", arguments: { agent: "st-one", item: "WS-0050" } })) as never,
      );
      const ls = t.split("\n");
      expect(ls[0]).toMatch(/^session st-one@test#\w{4} on test/);
      expect(t).toMatch(/^claimed WS-0050 v\d+ holder=st-one@test#\w{4}/m);
      expect(t).toMatch(/^paths: self=/m);
      expect(t).toMatch(/^WS-0050 in_progress /m);
      const store = ctx.workspaces.get("ws")!.store;
      expect(store.idx.get("WS-0050")!.meta.status).toBe("in_progress");
      expect(store.idx.get("WS-0050")!.claim!.holder).toBe(ls[0].split(" ")[1]);
      expect(existsSync(join(plans, "claims", "WS-0050.yaml"))).toBe(true);
    } finally {
      await c.close();
    }
  });

  it("a refused claim returns the session line and the claim refusal — no brief", async () => {
    const c = await mk("st-two");
    try {
      const r = await c.callTool({ name: "start", arguments: { agent: "st-two", item: "WS-0050" } });
      const t = text(r as never);
      expect(r.isError).toBe(true);
      expect(t).toMatch(
        /^session st-two@test#\w{4} on test label WS-0050\nERROR CLAIM_REFUSED: already claimed by st-one@test#/,
      );
      // TE-0343: the refusal names the call to make next
      expect(t).toMatch(/^next: query \{/m);
      expect(t).not.toContain("summary:");
      // the refused session still exists — later calls on it work
      const n = await c.callTool({ name: "next", arguments: {} });
      expect(n.isError).toBeUndefined();
    } finally {
      await c.close();
    }
  });

  it("pick takes the first item next returns for the role", async () => {
    const first = /^([A-Z]+-\d+)/m.exec(
      text((await client.callTool({ name: "next", arguments: { limit: 1 } })) as never),
    )?.[1];
    expect(first).toBeTruthy();
    const c = await mk("st-pick");
    try {
      const t = text(
        (await c.callTool({ name: "start", arguments: { agent: "st-pick", pick: true } })) as never,
      );
      expect(t).toMatch(new RegExp(`^claimed ${first} `, "m"));
      expect(t).toMatch(new RegExp(`^${first} in_progress `, "m"));
      // give the item back — the pool keeps its order for later tests
      await c.callTool({ name: "release", arguments: { id: first! } });
    } finally {
      await c.close();
    }
  });

  it("a reviewer session does not claim — pick returns the brief with the submission evidence", async () => {
    await mkItem("WS-0052", 'targets: ["@self:src/s52.ts"]\n');
    const sub = await mk("st-sub");
    const rev = await mk("st-rev");
    try {
      await sub.callTool({ name: "start", arguments: { agent: "st-sub", item: "WS-0052" } });
      const s = await sub.callTool({
        name: "submit",
        arguments: { id: "WS-0052", commits: ["abc123"], tests: "n/a", summary: "made the change" },
      });
      expect(text(s as never)).toMatch(/^in_review WS-0052/);
      const t = text(
        (await rev.callTool({
          name: "start",
          arguments: { agent: "st-rev", role: "reviewer", pick: true },
        })) as never,
      );
      expect(t).toMatch(/^session st-rev@test#\w{4} on test role reviewer/);
      expect(t).not.toMatch(/^claimed WS-0052/m);
      expect(t).toMatch(/^WS-0052 in_review /m);
      expect(t).toMatch(/^evidence:/m);
      // the claim stays with the submitter
      const store = ctx.workspaces.get("ws")!.store;
      expect(store.idx.get("WS-0052")!.claim!.holder).toMatch(/^st-sub@/);
    } finally {
      await sub.close();
      await rev.close();
    }
  });

  it("a read-only overview uses the requested role pool without creating a session or claim", async () => {
    await mkItem("WS-0197", 'targets: ["@self:src/s197.ts"]\n');
    await mkItem("WS-0198", 'targets: ["@self:src/s198.ts"]\n');
    const sub = await mk("ro-submit");
    const peer = await mk("ro-peer");
    const readOnly = new Client({ name: "ro-readonly", version: "0.0.1" });
    await readOnly.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=reviewer`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    try {
      await sub.callTool({ name: "start", arguments: { agent: "ro-submit", item: "WS-0197" } });
      const s = await sub.callTool({
        name: "submit",
        arguments: { id: "WS-0197", commits: ["abc123"], tests: "n/a", summary: "made the change" },
      });
      expect(text(s as never)).toMatch(/^in_review WS-0197/);

      const sessionsBefore = ctx.sessions.list().length;
      const reviewer = text(
        (await readOnly.callTool({ name: "overview", arguments: { role: "reviewer" } })) as never,
      );
      expect(reviewer).toContain("overview reviewer");
      expect(reviewer).toContain("read-only: no session");
      expect(reviewer).toContain("WS-0197");
      expect(reviewer).not.toContain("WS-0198");
      expect(reviewer).not.toContain("claimable:");
      expect(ctx.sessions.list()).toHaveLength(sessionsBefore);
      expect(ctx.workspaces.get("ws")!.store.idx.get("WS-0197")!.claim!.holder).toMatch(/^ro-submit@/);

      const coder = text(
        (await readOnly.callTool({ name: "overview", arguments: { role: "coder" } })) as never,
      );
      expect(coder).toContain("claimable:");
      expect(coder).toContain("WS-0198");
      expect(coder).not.toContain("WS-0197");
      const planner = text(
        (await readOnly.callTool({ name: "overview", arguments: { role: "planner" } })) as never,
      );
      expect(planner).toContain("to plan:");
      expect(ctx.sessions.list()).toHaveLength(sessionsBefore);

      // A signed-in submitter still never reviews its own work; a signed-in
      // peer reviewer with the reviewer role sees the same submission.
      const own = text((await sub.callTool({ name: "overview", arguments: { role: "reviewer" } })) as never);
      expect(own).not.toContain("WS-0197");
      await peer.callTool({ name: "hello", arguments: { agent: "ro-peer", role: "reviewer" } });
      const signedIn = text((await peer.callTool({ name: "overview", arguments: {} })) as never);
      expect(signedIn).toContain("WS-0197");
    } finally {
      await sub.close();
      await peer.close();
      await readOnly.close();
    }
  });

  it("a core read-only client selects a workspace and a conflict never switches it", async () => {
    const root2 = join(home, "ws2");
    const plans2 = join(root2, ".teamengage");
    mkdirSync(join(plans2, "items", "WX"), { recursive: true });
    writeFileSync(
      join(plans2, "workspace.yaml"),
      "name: ws2\nprefix: WX\npacks: [teamengage]\n",
    );
    writeFileSync(join(plans2, "items", "WX", "WX-0001.md"), item("WX-0001"));
    execFileSync("git", ["init", "-b", "main"], { cwd: plans2 });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans2 });
    execFileSync("git", ["config", "user.name", "t"], { cwd: plans2 });
    execFileSync("git", ["add", "-A"], { cwd: plans2 });
    execFileSync("git", ["commit", "-m", "init"], { cwd: plans2 });
    const ws2 = resolveWorkspace(root2, { home });
    const store2 = new PlansStore(ws2, "test");
    await store2.init();
    ctx.workspaces.set("ws2", { ws: ws2, store: store2 });

    const observer = new Client({ name: "ws-observer", version: "0.0.1" });
    await observer.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    const worker = await mk("ws-worker");
    try {
      const selected = await observer.callTool({
        name: "overview",
        arguments: { workspace: "ws2" },
      });
      expect(selected.isError).toBeUndefined();
      expect(text(selected as never)).toContain(
        "overview any — ws2 — profile core — session role none",
      );
      const counts = text(
        (await observer.callTool({ name: "query", arguments: { count: true } })) as never,
      );
      expect(counts).toContain("status\tcount");
      expect(counts).toContain("ready\t1");

      const conflict = await observer.callTool({
        name: "overview",
        arguments: { workspace: "ws" },
      });
      expect(conflict.isError).toBe(true);
      const conflictText = text(conflict as never);
      expect(conflictText).toContain("ERROR CONFLICT");
      expect(conflictText).toContain("bound to workspace 'ws2'");

      await mkItem("WS-0199", 'targets: ["@self:src/s199.ts"]\n');
      const started = text(
        (await worker.callTool({
          name: "start",
          arguments: { agent: "ws-worker", workspace: "ws", item: "WS-0199" },
        })) as never,
      );
      expect(started).toMatch(/^claimed WS-0199 /m);
      const workerConflict = await worker.callTool({
        name: "overview",
        arguments: { workspace: "ws2" },
      });
      expect(workerConflict.isError).toBe(true);
      expect(text(workerConflict as never)).toContain("bound to workspace 'ws'");
      expect(ctx.workspaces.get("ws")!.store.idx.get("WS-0199")!.claim!.holder).toMatch(/^ws-worker@/);
      const own = text((await worker.callTool({ name: "overview", arguments: {} })) as never);
      expect(own).toContain("— ws — profile full — session role none");
    } finally {
      await observer.close();
      await worker.close();
      ctx.workspaces.delete("ws2");
    }
  });

  it("a takeover puts the Handoff section first", async () => {
    // WS-0054 gets a Handoff section from a failed attempt, then a dead claim
    await mkItem("WS-0054", 'targets: ["@self:src/s54.ts"]\n');
    const a = await mk("st-a");
    const b = await mk("st-b");
    const c = await mk("st-c");
    try {
      await a.callTool({ name: "hello", arguments: { agent: "st-a" } });
      await a.callTool({ name: "claim", arguments: { id: "WS-0054" } });
      await a.callTool({
        name: "handoff",
        arguments: { id: "WS-0054", problem: "stuck on X", tried: "approach Y", next: "try Z" },
      });
      const h2 = text(
        (await b.callTool({ name: "hello", arguments: { agent: "st-b" } })) as never,
      );
      const deadSid = /^session (\S+)/.exec(h2)![1];
      await b.callTool({ name: "claim", arguments: { id: "WS-0054" } });
      // the holder goes away — the claim is dead and the next claim takes it over
      ctx.sessions.disconnect(deadSid);
      const t = text(
        (await c.callTool({ name: "start", arguments: { agent: "st-c", item: "WS-0054" } })) as never,
      );
      expect(t).toMatch(/^claimed WS-0054 /m);
      const ls = t.split("\n");
      const handoffLine = ls.findIndex((l) => l === "handoff:");
      const briefLine = ls.findIndex((l) => l.startsWith("WS-0054 in_progress"));
      expect(handoffLine).toBeGreaterThan(-1);
      expect(briefLine).toBeGreaterThan(handoffLine);
      // TE-0413: the stamped handoff record shows no raw trailer
      expect(t).not.toContain("<!--");
    } finally {
      await a.close();
      await b.close();
      await c.close();
    }
  });

  it("a fix pickup puts the Review section first", async () => {
    await mkItem("WS-0053", 'targets: ["@self:src/s53.ts"]\n');
    const holder = await mk("st-holder");
    const rev = await mk("st-rev2");
    const fixer = await mk("st-fix");
    try {
      const hs = text(
        (await holder.callTool({ name: "start", arguments: { agent: "st-holder", item: "WS-0053" } })) as never,
      );
      const deadSid = /^session (\S+)/.exec(hs)![1];
      await holder.callTool({
        name: "submit",
        arguments: { id: "WS-0053", commits: ["abc"], tests: "n/a", summary: "made it" },
      });
      await rev.callTool({ name: "hello", arguments: { agent: "st-rev2" } });
      const rw = await rev.callTool({
        name: "review",
        arguments: {
          id: "WS-0053",
          verdict: "issues",
          summary: "The change misses the check.",
          findings: [{ text: "run the checks", severity: "must" }],
          ask_human: {
            problem: "the work misses the checks",
            recommendation: "fix and resubmit",
            options: ["send it back", "I will check"],
          },
          lesson: { text: "none" },
        },
      });
      expect(text(rw as never)).toContain("sent back");
      // the holder's session dies mid-fix — the fixer's claim takes it over
      ctx.sessions.disconnect(deadSid);
      const t = text(
        (await fixer.callTool({ name: "start", arguments: { agent: "st-fix", item: "WS-0053" } })) as never,
      );
      expect(t).toMatch(/^claimed WS-0053 /m);
      const ls = t.split("\n");
      const reviewLine = ls.findIndex((l) => l === "review:");
      expect(reviewLine).toBeGreaterThan(-1);
      expect(ls.findIndex((l) => l.startsWith("WS-0053 in_progress"))).toBeGreaterThan(reviewLine);
      // TE-0413: the stamped review record shows no raw trailer
      expect(t).not.toContain("<!--");
    } finally {
      await holder.close();
      await rev.close();
      await fixer.close();
    }
  });
});

describe("each refusal names the next call (TE-0343)", () => {
  const mk = async (name: string) => {
    const c = new Client({ name, version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    return c;
  };
  const mkItem = async (id: string, extra = "", status = "ready") => {
    const p = join(plans, "items", "WS", `${id}.md`);
    writeFileSync(p, item(id, status, extra));
    await ctx.workspaces.get("ws")!.store.idx.upsertFile(p);
  };
  const tool = async (c: Client, name: string, args: Record<string, unknown> = {}) =>
    text((await c.callTool({ name, arguments: args })) as never);

  it("a table of the refusals an agent meets — every kind carries a non-empty next line", async () => {
    await mkItem("WS-0070", 'targets: ["@self:src/nx70.ts"]\n');
    await mkItem("WS-0071", 'targets: ["@self:src/nx70.ts"]\n');
    await mkItem("WS-0072", "tier: heavy\n");
    await mkItem("WS-0073", "depends_on: [WS-0074]\n");
    await mkItem("WS-0074");
    await mkItem("WS-0075");
    await mkItem("WS-0076");
    await mkItem("WS-0077");
    await mkItem("WS-0078");

    const clients: Client[] = [];
    const track = async (name: string) => {
      const c = await mk(name);
      clients.push(c);
      return c;
    };
    try {
      const holder = await track("nx-hold");
      await tool(holder, "start", { agent: "nx-hold", item: "WS-0070" });
      const sub = await track("nx-sub");
      await tool(sub, "start", { agent: "nx-sub", item: "WS-0076" });
      const own = await track("nx-own");
      await tool(own, "start", { agent: "nx-own", item: "WS-0078" });
      await tool(own, "submit", {
        id: "WS-0078",
        commits: ["abc123"],
        tests: "n/a",
        summary: "made the change",
      });
      const agent = await track("nx-agent");
      await tool(agent, "hello", { agent: "nx-agent" });

      const rows: Array<{ kind: string; text: string; want?: RegExp }> = [];
      const push = (kind: string, text: string, want?: RegExp) =>
        rows.push({ kind, text, want });

      const late = await track("nx-late");
      await tool(late, "hello", { agent: "nx-late" });
      push(
        "claim refused — held",
        await tool(late, "claim", { id: "WS-0070" }),
        /^next: query \{/m,
      );
      const lock = await track("nx-lock");
      await tool(lock, "hello", { agent: "nx-lock" });
      push(
        "claim refused — target locked",
        await tool(lock, "claim", { id: "WS-0071" }),
        /^next: query \{/m,
      );
      push(
        "claim refused — tier too low",
        await tool(await track("nx-lo"), "start", {
          agent: "nx-lo",
          item: "WS-0072",
          tier: "light",
        }),
      );
      push(
        "claim refused — deps open",
        await tool(await track("nx-dep"), "start", { agent: "nx-dep", item: "WS-0073" }),
      );
      push(
        "invalid transition",
        await tool(agent, "submit", { id: "WS-0075", summary: "x" }),
        /^next: claim WS-0075/m,
      );
      push(
        "submit refused",
        await tool(sub, "submit", { id: "WS-0076", commits: ["abc"], tests: "n/a" }),
        /^next: submit WS-0076/m,
      );
      push(
        "propose refused",
        await tool(agent, "propose", {
          items: [{ title: "qxj zzn wobble", summary: "qxj zzn" }],
        }),
        /^next: propose/m,
      );
      push(
        "review of own work",
        await tool(own, "review", { id: "WS-0078", verdict: "ok", summary: "fine" }),
        /^next: withdraw WS-0078/m,
      );
      push(
        "scope refusal — edit a non-draft",
        await tool(agent, "edit", { id: "WS-0077", reason: "fit", title: "t" }),
        /^next: ask WS-0077/m,
      );
      push(
        "unknown id",
        await tool(agent, "brief", { id: "WS-9999" }),
        /^next: query \{/m,
      );

      for (const row of rows) {
        expect(row.text, `${row.kind}: ${row.text}`).toMatch(/^ERROR [A-Z_]+:/m);
        const nextLine = row.text.split("\n").find((l) => l.startsWith("next: "));
        expect(nextLine, `${row.kind} has no next line: ${row.text}`).toBeTruthy();
        expect(nextLine!.length, `${row.kind}: empty next`).toBeGreaterThan("next: ".length);
        if (row.want) expect(row.text, `${row.kind}: ${row.text}`).toMatch(row.want);
      }

      // an error with no next stays one line, as before
      const usage = await tool(agent, "start", { item: "WS-0070", pick: true });
      expect(usage).toMatch(/^ERROR USAGE:/);
      expect(usage.trim().split("\n")).toHaveLength(1);
    } finally {
      for (const c of clients) await c.close().catch(() => {});
    }
  });
});

describe("merged twin calls — old names alias, new forms give the same change (TE-0352)", () => {
  const mk = async (name: string) => {
    const c = new Client({ name, version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    return c;
  };
  const mkItem = async (id: string, extra = "", status = "ready") => {
    const p = join(plans, "items", "WS", `${id}.md`);
    writeFileSync(p, item(id, status, extra));
    await ctx.workspaces.get("ws")!.store.idx.upsertFile(p);
  };
  const tool = async (c: Client, name: string, args: Record<string, unknown> = {}) =>
    text((await c.callTool({ name, arguments: args })) as never);
  const store = () => ctx.workspaces.get("ws")!.store;
  const rootDir = () => join(home, "ws");
  const SUBMIT = { commits: ["abc"], tests: "n/a", summary: "made the change" } as const;
  const AH = {
    problem: "the submission is broken",
    recommendation: "send it back",
    options: ["send back", "keep it"],
  } as const;
  /** the alias note is the only intended difference between twin replies */
  const stripNote = (s: string) => s.split("\n").filter((l) => !/^note: '/.test(l)).join("\n");

  it("a call to each old name still works and its reply names the replacing call", async () => {
    await mkItem("WS-0120");
    await mkItem("WS-0121");
    await mkItem("WS-0122");
    await mkItem("WS-0123", "", "draft");
    const holder = await mk("tw-hold");
    const other = await mk("tw-other");
    try {
      await tool(holder, "hello", { agent: "tw-hold" });
      await tool(other, "hello", { agent: "tw-other" });

      // withdraw: the holder pulls its own submission back
      await tool(holder, "claim", { id: "WS-0120" });
      await tool(holder, "submit", { id: "WS-0120", ...SUBMIT });
      const wd = await tool(holder, "withdraw", { id: "WS-0120" });
      expect(wd).toContain("withdrew WS-0120");
      expect(wd).toContain(aliasNoteLine("withdraw"));
      expect(store().idx.get("WS-0120")!.meta.status).toBe("in_progress");

      // bounce: a second session sends the next submission back — the
      // resubmit is a retried task, so it answers the lesson question too
      await tool(holder, "submit", { id: "WS-0120", ...SUBMIT, lesson: { text: "none" } });
      const bo = await tool(other, "bounce", {
        id: "WS-0120", reason: "tests are red", summary: "broken work", ask_human: AH,
        lesson: { text: "none" },
      });
      expect(bo).toContain("bounced WS-0120");
      expect(bo).toContain(aliasNoteLine("bounce"));
      expect(store().idx.get("WS-0120")!.meta.status).toBe("in_progress");

      // tell: relay the human's words to the item's holder, then ack them
      await tool(holder, "claim", { id: "WS-0121" });
      const tl = await tool(other, "tell", {
        id: "WS-0121", text: "check the antenna plug", relay: "the human asked for a check",
      });
      expect(tl).toContain(aliasNoteLine("tell"));
      const mid = /sent (M-\d+)/.exec(tl)![1];
      await tool(holder, "mail", {}); // delivers the queued message
      const ack = await tool(holder, "ack", { id: mid, reply: "plugged back in" });
      expect(ack).toContain(`acked ${mid} on WS-0121`);
      expect(ack).toContain(aliasNoteLine("ack"));

      // detach: the ## Artifacts line goes, the file stays
      writeFileSync(join(rootDir(), "shot-122.png"), Buffer.from([1, 2]));
      const at = await tool(holder, "attach", { id: "WS-0122", path: "shot-122.png", caption: "wiring" });
      const rel = /\.artifacts\/(\S+)/.exec(at)![1];
      const det = await tool(holder, "detach", { id: "WS-0122", path: rel });
      expect(det).toContain(`detached .artifacts/${rel}`);
      expect(det).toContain(aliasNoteLine("detach"));
      const doc = readFileSync(join(plans, store().idx.get("WS-0122")!.path), "utf8");
      expect(doc).not.toContain(`- ${rel} — wiring`);
      expect(existsSync(join(rootDir(), ".artifacts", rel))).toBe(true);

      // rescope: the call reaches its handler — off overlay the refusal still
      // names the replacement (the real change runs in overlay.test.ts)
      const rs = await tool(other, "rescope", {
        id: "WS-0123", reason: "needs core", touches: ["self: src/c.ts"],
      });
      expect(rs).toContain("ERROR");
      expect(rs).not.toContain("NOT_FOUND");
      expect(rs).toContain(aliasNoteLine("rescope"));
    } finally {
      await holder.close();
      await other.close();
    }
  });

  it("each merged call gives the same state change as the old call", async () => {
    await mkItem("WS-0124");
    await mkItem("WS-0125");
    await mkItem("WS-0126");
    await mkItem("WS-0127", "", "draft");
    const holder = await mk("mg-hold");
    const other = await mk("mg-other");
    try {
      await tool(holder, "hello", { agent: "mg-hold" });
      await tool(other, "hello", { agent: "mg-other" });

      // release on an in_review item = withdraw — back to in_progress, claim kept
      await tool(holder, "claim", { id: "WS-0124" });
      await tool(holder, "submit", { id: "WS-0124", ...SUBMIT });
      const rel = await tool(holder, "release", { id: "WS-0124" });
      expect(rel).toContain("withdrew WS-0124");
      expect(store().idx.get("WS-0124")!.meta.status).toBe("in_progress");
      expect(store().idx.get("WS-0124")!.claim!.holder).toMatch(/^mg-hold@/);

      // review verdict issues = bounce — sent back to the holder
      await tool(holder, "submit", { id: "WS-0124", ...SUBMIT, lesson: { text: "none" } });
      const rv = await tool(other, "review", {
        id: "WS-0124", verdict: "issues", summary: "broken work",
        findings: [{ text: "fix it", severity: "must" }], ask_human: AH,
        lesson: { text: "none" },
      });
      expect(rv).toContain("reviewed WS-0124: issues");
      expect(rv).toContain("sent back");
      expect(store().idx.get("WS-0124")!.meta.status).toBe("in_progress");

      // mail action send = tell, mail action ack = ack
      await tool(holder, "claim", { id: "WS-0125" });
      const ms = await tool(other, "mail", {
        action: "send", id: "WS-0125", text: "reseat the cable", relay: "the human asked",
      });
      const mid = /sent (M-\d+) on WS-0125/.exec(ms)![1];
      await tool(holder, "mail", {}); // delivers
      const ma = await tool(holder, "mail", { action: "ack", mid, reply: "reseated" });
      expect(ma).toContain(`acked ${mid} on WS-0125`);
      expect((await store().mailStore.get(mid))!.state).toBe("acked");

      // attach remove:true = detach — same line removal, file kept
      writeFileSync(join(rootDir(), "shot-126.png"), Buffer.from([3, 4]));
      const at = await tool(holder, "attach", { id: "WS-0126", path: "shot-126.png", caption: "mount" });
      const rel2 = /\.artifacts\/(\S+)/.exec(at)![1];
      const rm = await tool(holder, "attach", { id: "WS-0126", path: rel2, remove: true });
      expect(rm).toContain(`detached .artifacts/${rel2} from WS-0126`);
      const doc = readFileSync(join(plans, store().idx.get("WS-0126")!.path), "utf8");
      expect(doc).not.toContain(`- ${rel2} — mount`);
      expect(doc).toContain(`detached .artifacts/${rel2}`);
      expect(existsSync(join(rootDir(), ".artifacts", rel2))).toBe(true);

      // edit add_acceptance = rescope — the same code path, same refusal off overlay
      const viaEdit = await tool(other, "edit", {
        id: "WS-0127", reason: "needs core", touches: ["self: src/e.ts"],
        add_acceptance: ["new check"],
      });
      const viaRescope = await tool(other, "rescope", {
        id: "WS-0127", reason: "needs core", touches: ["self: src/e.ts"],
      });
      expect(viaEdit).toContain("rescope");
      expect(stripNote(viaEdit)).toBe(stripNote(viaRescope));
    } finally {
      await holder.close();
      await other.close();
    }
  });
});

describe("repeat brief sends only the changes (TE-0356)", () => {
  const mk = async (name: string) => {
    const c = new Client({ name, version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    return c;
  };
  const mkItem = async (id: string, extra = "", status = "ready") => {
    const p = join(plans, "items", "WS", `${id}.md`);
    writeFileSync(p, item(id, status, extra));
    await ctx.workspaces.get("ws")!.store.idx.upsertFile(p);
  };
  const tool = async (c: Client, name: string, args: Record<string, unknown> = {}) =>
    text((await c.callTool({ name, arguments: args })) as never);

  it("a second brief of an unchanged item returns one line of 80 characters or less", async () => {
    await mkItem("WS-0130");
    const c = await mk("rb-one");
    try {
      await tool(c, "hello", { agent: "rb-one" });
      const first = await tool(c, "brief", { id: "WS-0130" });
      expect(first).toContain("summary:");
      const second = await tool(c, "brief", { id: "WS-0130" });
      expect(second.split("\n")).toHaveLength(1);
      expect(second.length).toBeLessThanOrEqual(80);
      expect(second).toContain("unchanged since v1");
      // the short reply names the input that resends the whole text
      expect(second).toContain("full");
    } finally {
      await c.close();
    }
  });

  it("after a human answer a repeat brief returns the header and the decisions section only", async () => {
    await mkItem("WS-0131");
    const c = await mk("rb-two");
    try {
      await tool(c, "hello", { agent: "rb-two" });
      await tool(c, "claim", { id: "WS-0131" });
      await tool(c, "ask", { id: "WS-0131", question: "A or B?" });
      const first = await tool(c, "brief", { id: "WS-0131" });
      expect(first).toContain("open question for the human");
      const ans = await fetch(`${daemon.url}/api/items/WS-0131/answer`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${daemon.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "take A" }),
      });
      expect(ans.status).toBe(200);
      const second = await tool(c, "brief", { id: "WS-0131" });
      const ls = second.split("\n");
      expect(ls[0]).toMatch(/^WS-0131 in_progress "WS-0131" v\d+ — changed since your last brief/);
      expect(ls).toContain("## decisions");
      expect(second).toMatch(/decision D-\d+ \[this item\]: take A/);
      // only the changed section — the summary, targets and question are not resent
      expect(second).not.toContain("summary:");
      expect(second).not.toContain("## warnings");
      expect(second).not.toContain("open question");
    } finally {
      await c.close();
    }
  });

  it("brief with full:true returns the full text and resets the last send", async () => {
    await mkItem("WS-0132");
    const c = await mk("rb-three");
    try {
      await tool(c, "hello", { agent: "rb-three" });
      await tool(c, "brief", { id: "WS-0132" });
      const full = await tool(c, "brief", { id: "WS-0132", full: true });
      expect(full.split("\n").length).toBeGreaterThan(1);
      expect(full).toContain("summary:");
      expect(full).toMatch(/^WS-0132 ready "WS-0132" v1/m);
      // the full send counts as the last send — the next repeat is the one-liner
      const third = await tool(c, "brief", { id: "WS-0132" });
      expect(third).toContain("unchanged since v1");
    } finally {
      await c.close();
    }
  });

  it("a new session gets the full brief even right after another session's read", async () => {
    await mkItem("WS-0133");
    const a = await mk("rb-a");
    const b = await mk("rb-b");
    try {
      await tool(a, "hello", { agent: "rb-a" });
      await tool(b, "hello", { agent: "rb-b" });
      await tool(a, "brief", { id: "WS-0133" });
      expect(await tool(a, "brief", { id: "WS-0133" })).toContain("unchanged since v1");
      const first = await tool(b, "brief", { id: "WS-0133" });
      expect(first).toContain("summary:");
      expect(first).not.toContain("unchanged");
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("start's inlined brief counts as the send — a brief right after is the one-liner", async () => {
    await mkItem("WS-0134", 'targets: ["@self:src/rb134.ts"]\n');
    const c = await mk("rb-start");
    try {
      await tool(c, "start", { agent: "rb-start", item: "WS-0134" });
      const t = await tool(c, "brief", { id: "WS-0134" });
      expect(t).toMatch(/^WS-0134 unchanged since v\d+/);
    } finally {
      await c.close();
    }
  });
});
