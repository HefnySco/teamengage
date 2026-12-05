import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";
import { WEB_KIT_MAJOR } from "../src/core/pack/index.js";

/**
 * TE-0542 / SV6: pack views end to end. The fixture workspace ships its
 * own teamengage pack — the shipped one plus `unit`/`value`/`target`
 * fields and four `views:` entries — so /agent/view/<id>, the MCP `view`
 * tool and GET /api/view/<id> all answer the same query shape.
 */

let home: string;
let daemon: DaemonHandle;
let client: Client;
let token: string;

// TE-0578 / PS4: the fixture pack ships one view with its own screen —
// the module the daemon serves at /api/view-screen/<id>
const SCREEN_JS = [
  "export default function Hello({ data, kit }) {",
  '  return kit.html`<div class="hello-screen">${data.view.id}</div>`;',
  "}",
  "",
].join("\n");

const url = (p: string) => `${daemon.url}${p}`;

async function call(path: string): Promise<{ status: number; text: string }> {
  const res = await fetch(url(path), { headers: { [SESSION_HEADER]: token } });
  return { status: res.status, text: await res.text() };
}

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

const api = (path: string) =>
  fetch(url(path), { headers: { authorization: `Bearer ${daemon.token}` } });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-agent-view-"));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WV"), { recursive: true });
  mkdirSync(join(root, "packs", "teamengage"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    // a lone `packs: [teamengage]` keeps the shipped PACK and never reads
    // the workspace file — naming ops too puts the load on the registry
    // path, where packs/teamengage/pack.yaml (with the views) wins
    "name: ws\nprefix: WV\npacks: [teamengage, ops]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );

  // the shipped pack plus the fixture's view vocabulary
  const packPath = fileURLToPath(
    new URL("../src/packs/teamengage/pack.yaml", import.meta.url),
  );
  const packYaml = YAML.parse(readFileSync(packPath, "utf8"));
  packYaml.fields = {
    ...packYaml.fields,
    unit: { kind: "string", optional: true },
    value: { kind: "number", optional: true },
    target: { kind: "number", optional: true },
  };
  packYaml.views = [
    {
      id: "plan-tree",
      kind: "tree",
      types: ["epic", "task"],
      edge: "contains",
      root: "epic",
      columns: ["unit"],
    },
    {
      id: "task-board",
      kind: "board",
      types: ["task"],
      lanes: ["unit"],
    },
    {
      id: "scorecard",
      kind: "scorecard",
      types: ["task"],
      columns: ["value", "target"],
      filter: { unit: "main" },
    },
    {
      id: "task-list",
      kind: "list",
      types: ["task"],
      columns: ["unit", "priority"],
    },
    {
      id: "hello-screen",
      kind: "list",
      types: ["task"],
      columns: ["unit"],
      screen: "screens/hello.js",
      kit: WEB_KIT_MAJOR,
    },
  ];
  writeFileSync(join(root, "packs", "teamengage", "pack.yaml"), YAML.stringify(packYaml));
  mkdirSync(join(root, "packs", "teamengage", "screens"), { recursive: true });
  writeFileSync(join(root, "packs", "teamengage", "screens", "hello.js"), SCREEN_JS);

  const item = (id: string, type: string, status: string, extra = "") =>
    writeFileSync(
      join(plans, "items", "WV", `${id}.md`),
      `---\nid: ${id}\ntype: ${type}\ntitle: ${id} title\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\nx\n`,
    );
  item("WV-0001", "epic", "in_progress", "unit: hq\n");
  item("WV-0002", "task", "done", "parent: WV-0001\nunit: main\nvalue: 7\ntarget: 10\n");
  item("WV-0003", "task", "in_progress", "parent: WV-0001\nunit: main\nvalue: 3\ntarget: 5\n");
  item("WV-0004", "task", "ready", "parent: WV-0001\nunit: east\n");
  item("WV-0005", "task", "done", "unit: east\n");

  for (const a of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", a, { cwd: plans });
  }

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerAgentRoutes(app, ctx);
      registerApiRoutes(app, ctx);
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      });
    },
  });

  const hello = await fetch(url("/agent/hello"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: "view-test" }),
  });
  token = /^token (\S+)/m.exec(await hello.text())![1];

  client = new Client({ name: "view-test", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
      requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
    }),
  );
  await client.callTool({ name: "hello", arguments: { agent: "view-test-mcp" } });
}, 60_000);

afterAll(async () => {
  await client.close().catch(() => {});
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("/agent/view/<id> (TE-0542 / SV6)", () => {
  it("prints the tree with status, phase and progress", async () => {
    const r = await call("/agent/view/plan-tree");
    expect(r.status).toBe(200);
    expect(r.text).toContain("view plan-tree (tree) pack=teamengage");
    expect(r.text).toContain("- WV-0001 in_progress (in_progress) — WV-0001 title progress 1/3 unit=hq");
    expect(r.text).toContain("  - WV-0002 done (done) — WV-0002 title unit=main");
    expect(r.text).toContain("  - WV-0003 in_progress (in_progress) — WV-0003 title unit=main");
    expect(r.text).toContain("  - WV-0004 ready (ready) — WV-0004 title unit=east");
  });

  it("the MCP view tool answers the same compact text", async () => {
    const agent = await call("/agent/view/plan-tree");
    // the MCP transport pads the payload with a trailing newline — the
    // view text itself is the same on both surfaces
    const same = (s: string) => s.replace(/\n+$/, "");
    const mcp = await client.callTool({ name: "view", arguments: { view: "plan-tree" } });
    expect(same(text(mcp as never))).toBe(same(agent.text));
    // the path form feeds the same handler
    const mcpPath = await client.callTool({ name: "view", arguments: { id: "plan-tree" } });
    expect(same(text(mcpPath as never))).toBe(same(agent.text));
  });

  it("board groups phases with unit lanes; a filter narrows them", async () => {
    const r = await call("/agent/view/task-board");
    expect(r.status).toBe(200);
    expect(r.text).toContain("done (2)");
    expect(r.text).toContain("  east (1)");
    expect(r.text).toContain("  main (1)");
    const filtered = await call("/agent/view/task-board?filter=unit=main");
    expect(filtered.text).not.toContain("WV-0004");
    expect(filtered.text).not.toContain("WV-0005");
  });

  it("scorecard prints value vs target under the pack's own filter", async () => {
    const r = await call("/agent/view/scorecard");
    expect(r.status).toBe(200);
    expect(r.text).toContain("value=7 target=10");
    expect(r.text).toContain("value=3 target=5");
    expect(r.text).not.toContain("WV-0004");
    expect(r.text).not.toContain("WV-0005");
  });

  it("an unknown view refuses and lists the declared ones", async () => {
    const r = await call("/agent/view/ghost");
    expect(r.status).toBe(404);
    expect(r.text).toContain("unknown view 'ghost'");
    for (const id of ["plan-tree", "task-board", "scorecard", "task-list"]) {
      expect(r.text).toContain(id);
    }
  });
});

describe("GET /api/view/<id> (TE-0542 / SV6)", () => {
  it("answers the same view as JSON data", async () => {
    const res = await api("/api/view/plan-tree");
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.view).toEqual({ id: "plan-tree", kind: "tree", pack: "teamengage" });
    expect(data.roots).toHaveLength(1);
    expect(data.roots[0].id).toBe("WV-0001");
    expect(data.roots[0].progress).toEqual({ done: 1, total: 3 });
    expect(data.roots[0].children.map((c: { id: string }) => c.id)).toEqual([
      "WV-0002",
      "WV-0003",
      "WV-0004",
    ]);
  });

  it("list and scorecard rows carry the declared columns", async () => {
    const res = await api("/api/view/scorecard");
    const data = await res.json();
    expect(data.rows.map((r: { id: string }) => r.id)).toEqual(["WV-0002", "WV-0003"]);
    expect(data.rows[0].values).toEqual({ value: 7, target: 10 });
  });

  it("an unknown view is a 404 naming the declared views", async () => {
    const res = await api("/api/view/ghost");
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).toContain("plan-tree");
  });
});

describe("GET /api/view-screen/<id> and /agent/view compatibility (TE-0578 / PS4)", () => {
  it("serves the view's screen module read-only behind the UI token", async () => {
    const res = await api("/api/view-screen/hello-screen");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(await res.text()).toBe(SCREEN_JS);
  });

  it("refuses without the token, for a view without a screen, and for an unknown view", async () => {
    const anon = await fetch(url("/api/view-screen/hello-screen"));
    expect(anon.status).toBe(401);
    expect((await api("/api/view-screen/task-list")).status).toBe(404);
    expect((await api("/api/view-screen/ghost")).status).toBe(404);
  });

  it("/agent/view output is byte-identical for every declared view", async () => {
    for (const id of ["plan-tree", "task-board", "scorecard", "task-list", "hello-screen"]) {
      const r = await call(`/agent/view/${id}`);
      expect(r.status).toBe(200);
      expect(r.text).toMatchSnapshot(id);
    }
  });

  it("/api/view and /api/pack carry the declaration without leaking the pack dir", async () => {
    const view = await (await api("/api/view/hello-screen")).json();
    expect(view.view).toEqual({ id: "hello-screen", kind: "list", pack: "teamengage" });
    const packRes = await (await api("/api/pack")).json();
    const spec = packRes.packs.teamengage.views.find(
      (v: { id: string }) => v.id === "hello-screen",
    );
    expect(spec.screen).toBe("screens/hello.js");
    expect(spec.kit).toBe(WEB_KIT_MAJOR);
    expect(packRes.packs.teamengage.dir).toBeUndefined();
  });
});
