import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { routeChat } from "../src/core/route/route.js";
import { routeCmd } from "../src/cli/commands/route.js";

/**
 * TE-0791: route a chat text or folder to a workspace and its Apps —
 * the core scorer, POST /agent/route, the MCP tool and `te route`.
 */

let home: string;
let base: string;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-route-home-"));
  base = mkdtempSync(join(tmpdir(), "te-route-"));
  // sibling repo dirs the de_tasks repos glob sees
  mkdirSync(join(base, "repos", "droneengage_mavlink"), { recursive: true });
  mkdirSync(join(base, "repos", "droneengage_studio"), { recursive: true });
  mkdirSync(join(base, "code", "mcp", "teamengage"), { recursive: true });

  makeWorkspace(join(base, "de_tasks"), DE_TASKS_YAML, {
    droneengage_mavlink: appDoc(
      "droneengage_mavlink",
      "repo: droneengage_mavlink\naliases: [de_mavlink, de_mavlink_sim]\n",
    ),
    droneengage_studio: appDoc("droneengage_studio", "repo: droneengage_studio\n"),
    sharedtool: appDoc("sharedtool", "repo: sharedtool\n"),
  });
  makeWorkspace(join(base, "teamengage_os"), TE_OS_YAML, {
    teamengage: appDoc("teamengage", "repo: teamengage\naliases: [te, teamengaged]\n"),
    sharedtool: appDoc("sharedtool", "repo: sharedtool\n"),
  });
  // de_tasks' repos glob must see the mavlink + studio dirs
  mkdirSync(join(base, "repos", "sharedtool"), { recursive: true });
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(base, { recursive: true, force: true });
});

const text = (r: { content: Array<{ type: string; text?: string }> }) =>
  r.content.map((c) => c.text ?? "").join("");

const appDoc = (id: string, extra = "") =>
  `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\n${extra}---\n\nthe app\n`;

/** one fixture workspace: <root>/.teamengage + apps/ + sibling repo dirs */
function makeWorkspace(
  root: string,
  yaml: string,
  apps: Record<string, string> = {},
): void {
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), yaml);
  mkdirSync(join(root, "apps"), { recursive: true });
  for (const [id, doc] of Object.entries(apps)) {
    writeFileSync(join(root, "apps", `${id}.app.md`), doc);
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
}

const DE_TASKS_YAML = `name: de_tasks
prefix: DE
plans: .teamengage
mode: overlay
packs: [teamengage, ops, apps]
projects:
  mavlink: { prefix: MV }
repos:
  - ../repos/*
domains:
  mavlink: { keywords: [de_mavlink, ardupilot, failsafe] }
`;

const TE_OS_YAML = `name: teamengage_os
prefix: TEO
plans: .teamengage
mode: overlay
packs: [teamengage, ops, apps]
projects:
  teamengage: { prefix: TE }
repos:
  - ../code/mcp/teamengage
domains:
  teamengage: { keywords: [teamengage] }
`;

function targets() {
  return ["de_tasks", "teamengage_os"].map((name) => ({
    name,
    ws: resolveWorkspace(join(base, name), { home }),
  }));
}

describe("routeChat core scoring (TE-0791)", () => {
  it("an App alias in the text routes to its workspace and App", () => {
    const r = routeChat(targets(), { text: "de_mavlink failsafe" }, { home });
    expect(r.confident).toBe(true);
    expect(r.workspace).toBe("de_tasks");
    expect(r.apps[0].id).toBe("droneengage_mavlink");
    expect(r.apps[0].why).toContain("alias de_mavlink");
  });

  it("a cwd inside an App's repo routes from the folder signal", () => {
    const r = routeChat(
      targets(),
      { text: "", cwd: join(base, "repos", "droneengage_studio", "sub", "dir") },
      { home },
    );
    expect(r.confident).toBe(true);
    expect(r.workspace).toBe("de_tasks");
    expect(r.apps[0].id).toBe("droneengage_studio");
    expect(r.apps[0].why).toContain("folder droneengage_studio");
  });

  it("a cwd inside a task folder routes to that workspace", () => {
    const r = routeChat(
      targets(),
      { text: "", cwd: join(base, "teamengage_os", "teamengage") },
      { home },
    );
    expect(r.workspace).toBe("teamengage_os");
  });

  it("an item id routes by its prefix (TE-0517)", () => {
    const r = routeChat(targets(), { text: "look at TE-0760 please" }, { home });
    expect(r.confident).toBe(true);
    expect(r.workspace).toBe("teamengage_os");
  });

  it("an App id matching two workspaces is not confident and lists both", () => {
    const r = routeChat(targets(), { text: "sharedtool is broken" }, { home });
    expect(r.confident).toBe(false);
    expect(r.workspace).toBeNull();
    const names = r.alternatives.map((a) => a.workspace).sort();
    expect(names).toEqual(["de_tasks", "teamengage_os"]);
  });

  it("a text with no match is not confident and names no workspace", () => {
    const r = routeChat(targets(), { text: "hello there" }, { home });
    expect(r.confident).toBe(false);
    expect(r.workspace).toBeNull();
    expect(r.apps).toEqual([]);
    expect(r.alternatives).toEqual([]);
  });
});

describe("te route CLI (TE-0791)", () => {
  let cliHome: string;
  let out: string[];
  const origLog = console.log;
  const origErr = console.error;

  beforeAll(() => {
    cliHome = mkdtempSync(join(tmpdir(), "te-route-cli-"));
    // the registry + workspace.yaml files routeCmd reads through `home`
    const regDir = join(cliHome, ".teamengage");
    mkdirSync(regDir, { recursive: true });
    writeFileSync(
      join(regDir, "workspaces.yaml"),
      `workspaces:\n  de_tasks: { root: ${join(base, "de_tasks")} }\n  teamengage_os: { root: ${join(base, "teamengage_os")} }\n`,
    );
    out = [];
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    console.error = () => {};
  });

  afterAll(() => {
    console.log = origLog;
    console.error = origErr;
    rmSync(cliHome, { recursive: true, force: true });
  });

  it("prints the workspace, the App and its why", async () => {
    out = [];
    const code = await routeCmd(["--cwd", "/nonexistent-te-route", "de_mavlink failsafe"], cliHome);
    expect(code).toBe(0);
    const printed = out.join("\n");
    expect(printed).toContain("workspace de_tasks");
    expect(printed).toContain("droneengage_mavlink");
    expect(printed).toContain("alias de_mavlink");
  });
});

describe("route over HTTP and MCP (TE-0791)", () => {
  let ctx: DaemonCtx;
  let daemon: DaemonHandle;

  async function addDaemonWorkspace(key: string, root: string): Promise<WorkspaceRuntime> {
    const store = new PlansStore(resolveWorkspace(root, { home: ctx.home }), "test");
    await store.init();
    const wsr = { ws: resolveWorkspace(root, { home: ctx.home }), store };
    ctx.workspaces.set(key, wsr);
    return wsr;
  }

  async function mcpClient(name: string): Promise<Client> {
    const c = new Client({ name, version: "0.0.1" });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`${daemon.url}/mcp?profile=full`), {
        requestInit: { headers: { authorization: `Bearer ${daemon.token}` } },
      }),
    );
    return c;
  }

  beforeAll(async () => {
    ctx = {
      home: mkdtempSync(join(tmpdir(), "te-route-daemon-")),
      machine: "test",
      workspaces: new Map(),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    await addDaemonWorkspace("de_tasks", join(base, "de_tasks"));
    await addDaemonWorkspace("teamengage_os", join(base, "teamengage_os"));

    daemon = await startDaemon({
      home: ctx.home,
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
  });

  afterAll(async () => {
    await daemon.close();
    rmSync(ctx.home, { recursive: true, force: true });
  });

  it("POST /agent/route works without a session and answers the route JSON", async () => {
    const res = await fetch(`${daemon.url}/agent/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "de_mavlink failsafe" }),
    });
    expect(res.status).toBe(200);
    const r = JSON.parse(await res.text()) as ReturnType<typeof routeChat>;
    expect(r.workspace).toBe("de_tasks");
    expect(r.apps[0].id).toBe("droneengage_mavlink");
    expect(r.confident).toBe(true);
  });

  it("the MCP route tool returns the same data", async () => {
    const c = await mcpClient("route-mcp");
    try {
      const r = await c.callTool({
        name: "route",
        arguments: { text: "TE-0760" },
      });
      const t = text(r as never);
      expect(r.isError).toBeUndefined();
      const parsed = JSON.parse(t) as ReturnType<typeof routeChat>;
      expect(parsed.workspace).toBe("teamengage_os");
      expect(parsed.confident).toBe(true);
    } finally {
      await c.close();
    }
  });
});
