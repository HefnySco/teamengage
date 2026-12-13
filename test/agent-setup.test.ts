/**
 * test/agent-setup.test.ts — the reusable isolated half of the one-prompt
 * proof for Antigravity and VS Code + Copilot (TE-0743).
 *
 * Everything here is automated and disposable — fixture homes and tmp
 * workspaces, never a real profile. Two halves:
 *
 *  1. `te setup` against the real client adapters: a seeded config keeps
 *     its comments and foreign servers, a second apply is a no-op,
 *     removal restores the file byte-for-byte, and a client setup cannot
 *     reach stops with a named next action.
 *  2. the stdio handshake a client performs on launch: spawn
 *     `te mcp --profile coder` exactly as the registered entry does,
 *     initialize, list tools and read a sample brief over MCP. A read
 *     never claims — the task stays `ready` with no claim file.
 *
 * This is the automated evidence only. The dated real-client reads (or
 * their "unverified — human test" records) live in
 * docs/integrations/verification.md — a passing run here is not a client
 * result.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { setupCmd, type SetupDeps } from "../src/cli/commands/setup.js";
import type { SetupEnv } from "../src/cli/setup/types.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerMcpRoutes } from "../src/mcp/server/mcp.js";
import { registerReadTools } from "../src/mcp/tools/read.js";
import { registerWriteTools } from "../src/mcp/tools/write.js";

/** a fake home + workspace for every fixture — never the real one */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-agent-setup-"));
  const ws = join(home, "ws");
  mkdirSync(ws, { recursive: true });
  homes.push(home);
  return { home, ws };
}
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

/** a seeded client config — a comment and a foreign server that must survive */
const SEEDED_CONFIG = `{
  // the user's own servers and comments must survive setup
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"] }
  }
}
`;

function seedFile(base: string, rel: string, content: string): string {
  const p = join(base, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

/** captured output lines for one setupCmd run */
function capture(): { lines: string[]; out: (l: string) => void } {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(l) };
}

function deps(env: SetupEnv, extra?: Partial<SetupDeps>) {
  const cap = capture();
  const d: SetupDeps = {
    env,
    pathDirs: [],
    interactive: false,
    out: cap.out,
    ...extra,
  };
  return { d, lines: cap.lines };
}

const OCCURRENCES = (text: string, needle: string) => text.split(needle).length - 1;

describe("isolated te setup — real adapters, fixture home", () => {
  it("vscode-copilot: apply merges next to existing entries, a repeat is a no-op, removal restores the file", async () => {
    const { home, ws } = tmpHome();
    const file = seedFile(ws, ".mcp.json", SEEDED_CONFIG);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };

    // preview writes nothing
    const preview = deps(env);
    expect(await setupCmd(["--agent", "vscode-copilot"], undefined, preview.d)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(SEEDED_CONFIG);

    // apply: the entry lands next to the foreign server, the comment stays
    const applied = deps(env);
    expect(await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, applied.d)).toBe(1);
    const afterApply = readFileSync(file, "utf8");
    expect(afterApply).toContain("// the user's own servers and comments must survive setup");
    expect(afterApply).toContain('"filesystem"');
    expect(OCCURRENCES(afterApply, '"teamengage"')).toBe(1);
    expect(applied.lines.join("\n")).toContain("result: user_action_required");
    expect(applied.lines.join("\n")).toContain("you must: approve the server trust prompt");

    // a second setup: identical plan, no duplicate entry
    const repeated = deps(env);
    expect(await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, repeated.d)).toBe(1);
    expect(OCCURRENCES(readFileSync(file, "utf8"), '"teamengage"')).toBe(1);
    expect(repeated.lines.join("\n")).toContain("'teamengage' already set");

    // removal restores the original file exactly
    const removed = deps(env);
    expect(await setupCmd(["--agent", "vscode-copilot", "--uninstall", "--yes"], undefined, removed.d)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(SEEDED_CONFIG);
  });

  it("antigravity: apply writes the entry and links the skills, a repeat is a no-op, removal undoes both", async () => {
    const { home, ws } = tmpHome();
    const file = seedFile(ws, join(".agents", "mcp_config.json"), SEEDED_CONFIG);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const skillsDir = join(ws, ".agents", "skills");

    const applied = deps(env);
    expect(await setupCmd(["--agent", "antigravity", "--apply", "--yes"], undefined, applied.d)).toBe(1);
    const afterApply = readFileSync(file, "utf8");
    expect(afterApply).toContain("// the user's own servers and comments must survive setup");
    expect(OCCURRENCES(afterApply, '"teamengage"')).toBe(1);
    expect(applied.lines.join("\n")).toContain("result: user_action_required");
    // the te-* skills link into .agents/skills
    expect(existsSync(join(skillsDir, "te-work"))).toBe(true);
    expect(existsSync(join(skillsDir, "te-review"))).toBe(true);

    const repeated = deps(env);
    await setupCmd(["--agent", "antigravity", "--apply", "--yes"], undefined, repeated.d);
    expect(OCCURRENCES(readFileSync(file, "utf8"), '"teamengage"')).toBe(1);
    expect(repeated.lines.join("\n")).toContain("'teamengage' already set");
    expect(repeated.lines.join("\n")).toContain("already linked");

    const removed = deps(env);
    expect(await setupCmd(["--agent", "antigravity", "--uninstall", "--yes"], undefined, removed.d)).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(SEEDED_CONFIG);
    expect(existsSync(join(skillsDir, "te-work"))).toBe(false);
  });

  it("a client setup cannot reach stops with a named next action — unknown client and refused profile", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };

    // an unknown client: unsupported, and the report names the manual path
    const unknown = deps(env);
    expect(await setupCmd(["--agent", "frobnicate-ide"], undefined, unknown.d)).toBe(1);
    const uText = unknown.lines.join("\n");
    expect(uText).toContain("status: unsupported");
    expect(uText).toContain("register where the client keeps its MCP servers");
    expect(uText).toContain("verify by hand");

    // a profile setup never installs: refused before any change
    const refused = deps(env);
    expect(
      await setupCmd(["--agent", "vscode-copilot", "--profile", "human"], undefined, refused.d),
    ).toBe(2);
    expect(refused.lines.join("\n")).toContain("'human' and 'full' grant powers setup never installs");
  });
});

// --- the stdio handshake + a sample brief --------------------------------

const SAMPLE_ID = "WS-0001";
const SAMPLE_TITLE = "Sample task for the one-prompt check";

describe("the stdio MCP handshake and a sample brief (as the client sees it)", () => {
  let home: string;
  let plans: string;
  let daemon: DaemonHandle;
  let client: Client;

  beforeAll(async () => {
    const base = tmpHome();
    home = base.home;
    const root = base.ws;
    plans = join(root, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    writeFileSync(
      join(plans, "workspace.yaml"),
      "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: . }\n",
    );
    writeFileSync(
      join(plans, "items", "WS", `${SAMPLE_ID}.md`),
      `---\nid: ${SAMPLE_ID}\ntype: task\ntitle: ${SAMPLE_TITLE}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${SAMPLE_TITLE}\n`,
    );
    execFileSync("git", ["init", "-b", "main"], { cwd: plans });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
    execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
    execFileSync("git", ["add", "-A"], { cwd: plans });
    execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

    const wsObj = resolveWorkspace(root, { home });
    const store = new PlansStore(wsObj, "test");
    await store.init();
    const ctx: DaemonCtx = {
      home,
      machine: "test",
      workspaces: new Map([["ws", { ws: wsObj, store }]]),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    daemon = await startDaemon({
      home,
      register: (app) =>
        registerMcpRoutes(app, {
          ctx,
          tools: (s, b, c) => {
            registerReadTools(s, b, c);
            registerWriteTools(s, b, c);
          },
        }),
    });

    // spawn the shim exactly as a client's mcpServers entry does —
    // "command": "node", "args": ["<repo>/dist/cli/main.js", "mcp", "--profile", "coder"]
    client = new Client({ name: "agent-setup-test", version: "0.0.1" });
    await client.connect(
      new StdioClientTransport({
        command: "node",
        args: [resolve("dist/cli/main.js"), "mcp", "--profile", "coder"],
        env: { ...(process.env as Record<string, string>), TEAMENGAGE_HOME: home },
      }),
    );
  });

  afterAll(async () => {
    await client.close().catch(() => {});
    await daemon.close();
  });

  it("the handshake answers with the teamengage server and its protocol instructions", () => {
    expect(client.getServerVersion()?.name).toBe("teamengage");
    // the agent protocol travels in the instructions — a client that reads
    // them learns claim-before-code without a TeamEngage skill
    expect(client.getInstructions()).toMatch(/start \{item or pick\}[\s\S]*propose/);
  });

  it("lists the read tool the check needs — brief is callable, listing claims nothing", async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain("brief");
    expect(names).toContain("start");
  });

  it("a brief call returns the sample task's id and title — and never claims it", async () => {
    const first = await client.callTool({ name: "brief", arguments: { id: SAMPLE_ID } });
    const text = (first.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
    expect(text).toContain(SAMPLE_ID);
    expect(text).toContain(SAMPLE_TITLE);
    expect(text).toContain("ready");
    // a read is not a claim — no claim file, the status stays ready
    expect(existsSync(join(plans, "claims", `${SAMPLE_ID}.yaml`))).toBe(false);

    const second = await client.callTool({ name: "brief", arguments: { id: SAMPLE_ID } });
    const again = (second.content as Array<{ text?: string }>).map((c) => c.text ?? "").join("\n");
    expect(again).toContain(SAMPLE_ID);
    expect(existsSync(join(plans, "claims", `${SAMPLE_ID}.yaml`))).toBe(false);
  });
});
