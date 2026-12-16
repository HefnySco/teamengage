import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import type { AgentBinding } from "../src/mcp/server/mcp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolResult } from "../src/mcp/format.js";
import type { Session } from "../src/core/model/session.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { lsCmd, showCmd } from "../src/cli/commands/read.js";

/**
 * TE-0815: a document node (a skill's SKILL.md) has a `name` but no
 * `title`. Every printed title line — the agent query row, the brief
 * header and its "changed since" repeat, `te ls`, `te show`, `te
 * search` — falls back title → name → id through the one shared
 * metaTitleText in core/model, so "undefined" never prints.
 */

let home: string;
let root: string;
let ctx: DaemonCtx;
let wsr: WorkspaceRuntime;
let session: Session;
let daemon: { close: () => Promise<void> };
const tools = new Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>();

const toolText = (r: ToolResult) => r.content.map((c) => c.text ?? "").join("\n");

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-doc-title-"));
  root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );
  // the bug's node: name, no title
  doc(
    "skills/de-cpp-engineer/SKILL.md",
    "---\nname: de-cpp-engineer\ndescription: The C++ engineer.\n---\n# de-cpp-engineer\n\nBody.\n",
  );
  // a titled document node — its lines must read exactly as before
  doc(
    "apps/cool.app.md",
    "---\nid: app-cool\ntitle: app-cool\nstatus: active\nkind: module\nrepo: droneengage_cool\n---\n\nthe app\n",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const [{ resolveWorkspace }, { PlansStore }, { SessionRegistry }, { FakeClock }, { EventBus }, { registerApiRoutes }, { startDaemon }] =
    await Promise.all([
      import("../src/core/config/config.js"),
      import("../src/daemon/store/store.js"),
      import("../src/daemon/sessions/sessions.js"),
      import("../src/core/clock/clock.js"),
      import("../src/daemon/api/events.js"),
      import("../src/daemon/api/api.js"),
      import("../src/daemon/server/server.js"),
    ]);
  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  session = sessions.hello("title-checker", { tier: "standard" });
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", wsr]]),
    sessions,
    bus: new EventBus(),
  };

  // the MCP read tools, driven through a stub server — same handlers the
  // daemon registers, without the HTTP transport
  const binding: AgentBinding = { wsr, session };
  const server = {
    registerTool: (name: string, _cfg: unknown, cb: (args: Record<string, unknown>) => Promise<ToolResult>) => {
      tools.set(name, cb);
    },
  } as unknown as McpServer;
  registerReadTools(server, binding, ctx);

  daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
}, 30_000);

afterAll(async () => {
  await daemon?.close();
  rmSync(home, { recursive: true, force: true });
});

describe("document node title fallback (TE-0815)", () => {
  it("the agent query row shows the skill's name, not undefined", async () => {
    const r = await tools.get("query")!({ type: "skill" });
    const t = toolText(r);
    expect(t).toContain("de-cpp-engineer");
    expect(t).not.toContain("undefined");
  });

  it("query --fields title prints the name too", async () => {
    const r = await tools.get("query")!({ type: "skill", fields: "id,title" });
    const t = toolText(r);
    expect(t).toContain("de-cpp-engineer\tde-cpp-engineer");
    expect(t).not.toContain("undefined");
  });

  it("the brief's first line and its changed-since repeat show the name", async () => {
    const first = toolText(await tools.get("brief")!({ id: "de-cpp-engineer" }));
    expect(first.split("\n")[0]).toContain('"de-cpp-engineer"');
    expect(first).not.toContain("undefined");
    // a version bump so the repeat brief takes the changed-since path
    writeFileSync(
      join(root, "skills/de-cpp-engineer/SKILL.md"),
      "---\nname: de-cpp-engineer\ndescription: The C++ engineer.\nversion: 2\n---\n# de-cpp-engineer\n\nBody.\n",
    );
    await wsr.store.reindex();
    const second = toolText(await tools.get("brief")!({ id: "de-cpp-engineer" }));
    expect(second).toContain("changed since your last brief");
    expect(second).toContain('"de-cpp-engineer"');
    expect(second).not.toContain("undefined");
  });

  it("te ls and te show do not print undefined for a skill", async () => {
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
    try {
      await lsCmd(["--type", "skill"], home);
      await showCmd(["de-cpp-engineer"], home);
    } finally {
      spy.mockRestore();
    }
    const t = out.join("");
    expect(t).toContain("de-cpp-engineer");
    expect(t).not.toContain("undefined");
  });

  it("te ls --fields title prints the name for a skill", async () => {
    const out: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
    try {
      await lsCmd(["--type", "skill", "--fields", "id,title"], home);
    } finally {
      spy.mockRestore();
    }
    const t = out.join("");
    expect(t).toContain("de-cpp-engineer\tde-cpp-engineer");
    expect(t).not.toContain("undefined");
  });

  it("a titled document node prints the same line as before", async () => {
    const q = toolText(await tools.get("query")!({ type: "app" }));
    expect(q).toContain('"app-cool"');
    expect(q).not.toContain("undefined");
    const b = toolText(await tools.get("brief")!({ id: "app-cool" }));
    expect(b.split("\n")[0]).toContain('"app-cool"');
    expect(b).not.toContain("undefined");
  });
});
