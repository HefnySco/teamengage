import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { build } from "esbuild";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PlansStore } from "../../daemon/store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import type { DaemonCtx, WorkspaceRuntime } from "../../daemon/server/context.js";
import { SessionRegistry, pidAlive } from "../../daemon/sessions/sessions.js";
import { Dispatcher } from "../../daemon/dispatch/dispatch.js";
import { FakeClock } from "../../core/clock/clock.js";
import { EventBus } from "../../daemon/api/events.js";
import { WorkspaceOps } from "../../daemon/api/ops.js";
import { registerMcpRoutes } from "../server/mcp.js";
import { registerReadTools } from "../tools/read.js";
import { registerWriteTools } from "../tools/write.js";
import { registerAgentRoutes, agentTokens, SESSION_HEADER } from "../../agent/http.js";
import { CLIENT_PID_HEADER } from "../format.js";
import { sessionTokenFor } from "./shim.js";

/**
 * TE-0004: one dispatched agent owns one TeamEngage session, however many
 * te mcp connections it opens. The tests drive the real stdio shim where
 * TE_SESSION/TE_URL matter, and direct Streamable HTTP connections where
 * the server-side binding matters.
 */

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
let shimBundle: string;
let home: string;
let plans: string;
let ctx: DaemonCtx;
let wsr: WorkspaceRuntime;
let daemon: DaemonHandle;
let clock: FakeClock;

const text = (r: unknown) =>
  (r as { content: Array<{ text?: string }> }).content.map((c) => c.text ?? "").join("");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(25);
  }
}

async function waitForAsync(cond: () => Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(100);
  }
}

function item(id: string, extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\ntargets: ["@self:src/${id.toLowerCase()}.ts"]\n${extra}---\n\n## Summary\n${id}\n`;
}

async function makeWorkspace(homeDir: string, ids: string[] = [], config = ""): Promise<{
  ctx: DaemonCtx;
  wsr: WorkspaceRuntime;
  plans: string;
}> {
  const root = join(homeDir, "ws");
  const plansDir = join(root, ".teamengage");
  mkdirSync(join(plansDir, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plansDir, "workspace.yaml"),
    `name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n${config}`,
  );
  for (const id of ids) writeFileSync(join(plansDir, "items", "WS", `${id}.md`), item(id));
  for (const a of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", a, { cwd: plansDir });
  }
  const ws = resolveWorkspace(root, { home: homeDir });
  const store = new PlansStore(ws, "test");
  await store.init();
  const runtime: WorkspaceRuntime = { ws, store };
  const sessionsHome = homeDir === home && clock ? new SessionRegistry("test", undefined, clock) : new SessionRegistry("test");
  const context: DaemonCtx = {
    home: homeDir,
    machine: "test",
    workspaces: new Map([["ws", runtime]]),
    sessions: sessionsHome,
    bus: new EventBus(),
  };
  return { ctx: context, wsr: runtime, plans: plansDir };
}

async function startTestDaemon(homeDir: string, context: DaemonCtx, port?: number): Promise<DaemonHandle> {
  return startDaemon({
    home: homeDir,
    port,
    register: (app) => {
      registerMcpRoutes(app, {
        ctx: context,
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      });
      registerAgentRoutes(app, context);
    },
  });
}

async function mkItem(id: string) {
  const p = join(plans, "items", "WS", `${id}.md`);
  writeFileSync(p, item(id));
  await wsr.store.idx.upsertFile(p);
}

async function agentHelloOn(
  d: DaemonHandle,
  args: Record<string, unknown>,
): Promise<{ token: string; session: string; body: string }> {
  const res = await fetch(`${d.url}/agent/hello`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const body = await res.text();
  expect(res.status, body).toBe(200);
  const token = /^token (\S+)/m.exec(body)?.[1];
  const session = /^session (\S+)/m.exec(body)?.[1];
  expect(token, body).toBeTruthy();
  expect(session, body).toBeTruthy();
  return { token: token!, session: session!, body };
}

async function byeOn(d: DaemonHandle, token: string): Promise<void> {
  await fetch(`${d.url}/agent/bye`, { method: "POST", headers: { [SESSION_HEADER]: token } });
}

interface ShimAgent {
  client: Client;
  transport: StdioClientTransport;
  call: (name: string, args?: Record<string, unknown>) => Promise<string>;
}

function cleanSpawnEnv(): Record<string, string> {
  const env = { ...(process.env as Record<string, string>) };
  for (const key of ["TE_SESSION", "TE_URL", "TE_ITEM", "TE_MODE", "TE_ROLE", "TE_RUN", "TE_PROMPT"]) {
    delete env[key];
  }
  return env;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

async function spawnShim(opts: {
  home?: string;
  profile?: string;
  env?: Record<string, string>;
  throughParent?: boolean;
}): Promise<ShimAgent> {
  const env = cleanSpawnEnv();
  env.TEAMENGAGE_HOME = opts.home ?? home;
  env.TE_MCP_PROFILE = opts.profile ?? "full";
  // the bundle sits outside src/, so the pack's relative candidates miss — point at it directly
  env.TE_PACK_PATH = join(repo, "src", "packs", "teamengage", "pack.yaml");
  Object.assign(env, opts.env ?? {});
  const transport = new StdioClientTransport({
    command: opts.throughParent ? "bash" : process.execPath,
    args: opts.throughParent
      ? ["-c", `${shellQuote(process.execPath)} ${shellQuote(shimBundle)}; wait`]
      : [shimBundle],
    env,
    stderr: "ignore",
  });
  const client = new Client({ name: "te0004-ide", version: "0.0.1" });
  await client.connect(transport);
  return {
    client,
    transport,
    call: async (name, args = {}) => text(await client.callTool({ name, arguments: args })),
  };
}

async function closeShim(agent: ShimAgent): Promise<void> {
  const pid = agent.transport.pid;
  await agent.client.close().catch(() => {});
  if (pid) await waitFor(() => !pidAlive(pid), 3000).catch(() => {});
}

async function directMcp(
  profile: string,
  headers: Record<string, string> = {},
  d: DaemonHandle = daemon,
): Promise<Client> {
  const client = new Client({ name: "te0004-direct", version: "0.0.1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${d.url}/mcp?profile=${profile}`), {
      requestInit: { headers: { authorization: `Bearer ${d.token}`, ...headers } },
    }),
  );
  return client;
}

function sessionsOf(agent: string, context: DaemonCtx = ctx) {
  return context.sessions.list().filter((s) => s.agent === agent);
}

function processEnvValue(pid: number, name: string): string | undefined {
  try {
    return readFileSync(`/proc/${pid}/environ`, "latin1")
      .split("\0")
      .find((entry) => entry.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  } catch {
    return undefined;
  }
}

beforeAll(async () => {
  shimBundle = join(repo, "node_modules", ".cache", `shim-te0004-${process.pid}.mjs`);
  await build({
    entryPoints: [join(repo, "src", "mcp", "shim", "shim.ts")],
    outfile: shimBundle,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    logLevel: "silent",
  });
  clock = new FakeClock("2026-12-22T00:00:00Z");
  home = mkdtempSync(join(tmpdir(), "te-shim-session-"));
  const made = await makeWorkspace(home);
  ctx = made.ctx;
  wsr = made.wsr;
  plans = made.plans;
  daemon = await startTestDaemon(home, ctx);
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(shimBundle, { force: true });
});

describe("TE-0004 borrowed sessions through te mcp", () => {
  it("start through te mcp with TE_SESSION returns the dispatched session and mints no second one", async () => {
    await mkItem("WS-1000");
    const opened = await agentHelloOn(daemon, {
      agent: "te0004-dispatch",
      role: "coder",
      model: "coder-model",
      workspace: "ws",
      dispatch: true,
      label: "WS-1000",
    });
    const shim = await spawnShim({
      profile: "coder",
      env: { TE_SESSION: opened.token, TE_URL: daemon.url },
    });
    try {
      const started = await shim.call("start", { agent: "te0004-dispatch", item: "WS-1000" });
      expect(started).toContain(`session ${opened.session}`);
      expect(started).toMatch(/^claimed WS-1000 /m);
      expect(started).not.toContain(opened.token);
      expect(sessionsOf("te0004-dispatch").map((s) => s.id)).toEqual([opened.session]);
      expect(wsr.store.idx.get("WS-1000")!.claim!.holder).toBe(opened.session);
    } finally {
      await closeShim(shim);
    }
    await sleep(100);
    expect(ctx.sessions.isLive(opened.session)).toBe(true);
    await byeOn(daemon, opened.token);
    expect(ctx.sessions.isLive(opened.session)).toBe(false);
  });

  it("hello twice through te mcp with TE_SESSION returns the same session and never ends it", async () => {
    const opened = await agentHelloOn(daemon, {
      agent: "te0004-twice",
      workspace: "ws",
      dispatch: true,
    });
    const shim = await spawnShim({
      env: { TE_SESSION: opened.token, TE_URL: daemon.url },
    });
    try {
      const first = await shim.call("hello", { agent: "te0004-twice" });
      const seenBefore = ctx.sessions.get(opened.session)!.last_seen;
      clock.advance(1000);
      const second = await shim.call("hello", { agent: "te0004-twice" });
      expect(ctx.sessions.get(opened.session)!.last_seen).not.toBe(seenBefore);
      expect(first).toContain(`session ${opened.session}`);
      expect(second).toContain(`session ${opened.session}`);
      expect(first).not.toContain(opened.token);
      expect(second).not.toContain(opened.token);
      expect(sessionsOf("te0004-twice")).toHaveLength(1);
      expect(ctx.sessions.isLive(opened.session)).toBe(true);
    } finally {
      await closeShim(shim);
    }
    await sleep(100);
    expect(ctx.sessions.isLive(opened.session)).toBe(true);
    await byeOn(daemon, opened.token);
  });

  it("two profile connections share one token; after one closes the other reviews", async () => {
    await mkItem("WS-1002");
    const submitter = await directMcp("full");
    const opened = await agentHelloOn(daemon, {
      agent: "te0004-reviewer",
      role: "reviewer",
      model: "reviewer-model",
      workspace: "ws",
      dispatch: true,
      label: "WS-1002",
    });
    const env = { TE_SESSION: opened.token, TE_URL: daemon.url };
    const coder = await spawnShim({ profile: "coder", env });
    const reviewer = await spawnShim({ profile: "reviewer", env });
    try {
      const started = text(
        await submitter.callTool({ name: "start", arguments: { agent: "te0004-submitter", item: "WS-1002" } }),
      );
      expect(started).toMatch(/^claimed WS-1002 /m);
      const submitted = text(
        await submitter.callTool({
          name: "submit",
          arguments: { id: "WS-1002", commits: ["abc123"], tests: "n/a", summary: "made the change" },
        }),
      );
      expect(submitted).toMatch(/^in_review WS-1002/);

      const coderHello = await coder.call("hello", { agent: "te0004-reviewer" });
      const reviewerHello = await reviewer.call("hello", { agent: "te0004-reviewer" });
      expect(coderHello).toContain(`session ${opened.session}`);
      expect(reviewerHello).toContain(`session ${opened.session}`);
      expect(sessionsOf("te0004-reviewer")).toHaveLength(1);

      await closeShim(coder);
      await sleep(100);
      expect(ctx.sessions.isLive(opened.session)).toBe(true);
      const verdict = await reviewer.call("review", {
        id: "WS-1002",
        verdict: "issues",
        summary: "The proof is not complete.",
        findings: [{ text: "run the missing check", severity: "must" }],
        ask_human: {
          problem: "the proof is not complete",
          recommendation: "send it back for the check",
          options: ["send it back", "I will check"],
        },
        lesson: { text: "none" },
      });
      expect(verdict).toContain("reviewed WS-1002: issues");
      expect(verdict).not.toContain(opened.token);
    } finally {
      await submitter.close().catch(() => {});
      await closeShim(coder);
      await closeShim(reviewer);
    }
    await sleep(100);
    expect(ctx.sessions.isLive(opened.session)).toBe(true);
    await byeOn(daemon, opened.token);
    expect(ctx.sessions.isLive(opened.session)).toBe(false);
  });

  it("an unknown token retries inside the grace window, errors clearly after it, and never mints", async () => {
    const token = "te0004-unknown-token";
    const shim = await spawnShim({
      env: { TE_SESSION: token, TE_URL: daemon.url },
    });
    const before = ctx.sessions.list().length;
    try {
      const first = await shim.call("hello", { agent: "te0004-unknown" });
      expect(first).toContain("ERROR NO_SESSION");
      expect(first).toContain("retry");
      expect(first).not.toContain(token);
      expect(ctx.sessions.list()).toHaveLength(before);
      clock.advance(121_000);
      const second = await shim.call("hello", { agent: "te0004-unknown" });
      expect(second).toContain("ERROR NO_SESSION");
      expect(second).toContain("unknown session token");
      expect(second).toContain("next:");
      expect(second).not.toContain(token);
      expect(ctx.sessions.list()).toHaveLength(before);
    } finally {
      await closeShim(shim);
    }
    expect(ctx.sessions.list()).toHaveLength(before);
  });

  it("te mcp does not send the token to a daemon other than the one TE_URL names", async () => {
    const opened = await agentHelloOn(daemon, { agent: "te0004-origin", workspace: "ws", dispatch: true });
    const otherHome = mkdtempSync(join(tmpdir(), "te-shim-other-"));
    let otherDaemon: DaemonHandle | undefined;
    let shim: ShimAgent | undefined;
    try {
      const other = await makeWorkspace(otherHome);
      otherDaemon = await startTestDaemon(otherHome, other.ctx);
      shim = await spawnShim({
        home: otherHome,
        env: { TE_SESSION: opened.token, TE_URL: daemon.url },
      });
      const hello = await shim.call("hello", { agent: "te0004-wrong-daemon" });
      expect(hello).toMatch(/session te0004-wrong-daemon@test#/);
      expect(hello).not.toContain(opened.session);
      expect(other.ctx.sessions.list()).toHaveLength(1);
      expect(sessionsOf("te0004-origin")).toHaveLength(1);
      expect(ctx.sessions.isLive(opened.session)).toBe(true);
    } finally {
      if (shim) await closeShim(shim);
      if (otherDaemon) await otherDaemon.close();
      rmSync(otherHome, { recursive: true, force: true });
      await byeOn(daemon, opened.token);
    }
  });

  it("sessionTokenFor matches only the scheme, loopback host spelling and port TE_URL names", () => {
    const url = new URL("http://127.0.0.1:4747/mcp");
    const env = { TE_SESSION: "tok", TE_URL: "http://localhost:4747" };
    expect(sessionTokenFor(url, env)).toBe("tok");
    expect(sessionTokenFor(url, { TE_SESSION: "tok", TE_URL: "http://127.0.0.1:4748" })).toBeUndefined();
    expect(sessionTokenFor(url, { TE_SESSION: "tok", TE_URL: "https://127.0.0.1:4747" })).toBeUndefined();
    expect(sessionTokenFor(url, { TE_SESSION: "tok" })).toBeUndefined();
    expect(sessionTokenFor(url, { TE_URL: "http://127.0.0.1:4747" })).toBeUndefined();
  });

  it("a tokenless te mcp below the agent process binds to that agent's session", async () => {
    const opened = await agentHelloOn(daemon, { agent: "te0004-parent", workspace: "ws", dispatch: true });
    const shim = await spawnShim({ throughParent: true, env: { TE_URL: daemon.url } });
    try {
      expect(shim.transport.pid).toBeTruthy();
      // the bash parent stands in for the agent process: the real shim node
      // process runs below it and sends its own pid in x-te-client-pid
      ctx.sessions.attachPid(opened.session, shim.transport.pid!);
      const hello = await shim.call("hello", { agent: "te0004-child" });
      expect(hello).toContain(`session ${opened.session}`);
      expect(sessionsOf("te0004-parent")).toHaveLength(1);
      expect(sessionsOf("te0004-child")).toHaveLength(0);
    } finally {
      await closeShim(shim);
    }
    await byeOn(daemon, opened.token);
  });

  it("a token whose session ended does not mint another one", async () => {
    const opened = await agentHelloOn(daemon, { agent: "te0004-ended", workspace: "ws", dispatch: true });
    const shim = await spawnShim({
      env: { TE_SESSION: opened.token, TE_URL: daemon.url },
    });
    try {
      expect(await shim.call("hello", { agent: "te0004-ended" })).toContain(`session ${opened.session}`);
      await byeOn(daemon, opened.token);
      expect(ctx.sessions.isLive(opened.session)).toBe(false);
      const refused = await shim.call("hello", { agent: "te0004-ended" });
      expect(refused).toContain("ERROR NO_SESSION");
      expect(refused).toContain("session token ended");
      expect(refused).toContain("next:");
      expect(refused).not.toContain(opened.token);
      expect(sessionsOf("te0004-ended")).toHaveLength(0);
    } finally {
      await closeShim(shim);
    }
  });

  it("a borrowed session ends when the agent process ends", async () => {
    const opened = await agentHelloOn(daemon, { agent: "te0004-pid-end", workspace: "ws", dispatch: true });
    const child: ChildProcess = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], {
      stdio: "ignore",
    });
    expect(child.pid).toBeTruthy();
    ctx.sessions.attachPid(opened.session, child.pid!);
    const shim = await spawnShim({
      env: { TE_SESSION: opened.token, TE_URL: daemon.url },
    });
    try {
      expect(await shim.call("hello", { agent: "te0004-pid-end" })).toContain(`session ${opened.session}`);
      await closeShim(shim);
      expect(ctx.sessions.isLive(opened.session)).toBe(true);
      child.kill("SIGKILL");
      await waitFor(() => !ctx.sessions.isLive(opened.session));
    } finally {
      await closeShim(shim);
      child.kill("SIGKILL");
    }
  });

  it("a borrowed session ends when dispatch stops the run", async () => {
    const dispatchHome = mkdtempSync(join(tmpdir(), "te-shim-dispatch-"));
    const dispatchConfig =
      'dispatch:\n  enabled: true\n  filter: "*"\n  max_issues: 1\n  agents:\n    - { role: coder, command: "sleep 30" }\n';
    const made = await makeWorkspace(dispatchHome, ["WS-1008"], dispatchConfig);
    const dispatchDaemon = await startTestDaemon(dispatchHome, made.ctx);
    const dispatcher = new Dispatcher(made.wsr, made.ctx.sessions, dispatchHome);
    dispatcher.setBaseUrl(dispatchDaemon.url);
    let shim: ShimAgent | undefined;
    try {
      dispatcher.tick();
      await waitFor(
        () =>
          dispatcher.status().running[0]?.pid > 0 &&
          made.ctx.sessions.list().some((s) => s.pid === dispatcher.status().running[0].pid),
        8000,
      );
      const running = dispatcher.status().running[0];
      expect(running.id).toBe("WS-1008");
      const session = made.ctx.sessions.list().find((s) => s.pid === running.pid)!;
      const token = processEnvValue(running.pid, "TE_SESSION");
      expect(token).toBeTruthy();
      shim = await spawnShim({
        home: dispatchHome,
        env: { TE_SESSION: token!, TE_URL: dispatchDaemon.url },
      });
      expect(await shim.call("hello", { agent: "te0004-dispatch-stop" })).toContain(`session ${session.id}`);
      await closeShim(shim);
      expect(made.ctx.sessions.isLive(session.id)).toBe(true);
      await dispatcher.stopItem("WS-1008");
      await waitFor(() => !made.ctx.sessions.isLive(session.id));
    } finally {
      if (shim) await closeShim(shim);
      dispatcher.stopAll();
      await dispatchDaemon.close().catch(() => {});
      rmSync(dispatchHome, { recursive: true, force: true });
    }
  }, 20_000);

  it("a manual agent below no dispatched process gets its own session beside a reviewer of the same task", async () => {
    await mkItem("WS-1007");
    const reviewer = await agentHelloOn(daemon, {
      agent: "te0004-live-reviewer",
      role: "reviewer",
      workspace: "ws",
      dispatch: true,
      label: "WS-1007",
    });
    const reviewerProc = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { stdio: "ignore" });
    const manualProc = spawn(process.execPath, ["-e", "setTimeout(()=>{},10000)"], { stdio: "ignore" });
    ctx.sessions.attachPid(reviewer.session, reviewerProc.pid!);
    const manual = await directMcp("full", { [CLIENT_PID_HEADER]: String(manualProc.pid) });
    try {
      const hello = text(
        await manual.callTool({ name: "hello", arguments: { agent: "te0004-manual", label: "WS-1007" } }),
      );
      const manualSession = /^session (\S+)/m.exec(hello)?.[1];
      expect(manualSession).toBeTruthy();
      expect(manualSession).not.toBe(reviewer.session);
      expect(ctx.sessions.isLive(reviewer.session)).toBe(true);
      expect(ctx.sessions.isLive(manualSession!)).toBe(true);
    } finally {
      await manual.close().catch(() => {});
      await byeOn(daemon, reviewer.token);
      reviewerProc.kill("SIGKILL");
      manualProc.kill("SIGKILL");
    }
  });

  it("after a daemon restart the same te mcp sends the token again and stays one session", async () => {
    const restartHome = mkdtempSync(join(tmpdir(), "te-shim-restart-"));
    const made = await makeWorkspace(restartHome);
    let restartCtx = made.ctx;
    let restartDaemon = await startTestDaemon(restartHome, restartCtx);
    let shim: ShimAgent | undefined;
    try {
      const opened = await agentHelloOn(restartDaemon, {
        agent: "te0004-restart",
        role: "coder",
        workspace: "ws",
        dispatch: true,
      });
      shim = await spawnShim({
        home: restartHome,
        env: { TE_SESSION: opened.token, TE_URL: restartDaemon.url },
      });
      expect(await shim.call("hello", { agent: "te0004-restart" })).toContain(`session ${opened.session}`);

      const port = restartDaemon.port;
      await restartDaemon.close();
      await sleep(150);
      const restartedSessions = new SessionRegistry("test");
      restartCtx = { ...restartCtx, sessions: restartedSessions };
      restartDaemon = await startTestDaemon(restartHome, restartCtx, port);
      expect(restartDaemon.port).toBe(port);

      let retry = "";
      await waitForAsync(async () => {
        try {
          retry = await shim!.call("hello", { agent: "te0004-restart" });
          return retry.includes("session token not recognized yet");
        } catch {
          return false;
        }
      });
      expect(retry).toContain("retry");
      expect(retry).not.toContain(opened.token);
      expect(restartedSessions.list()).toHaveLength(0);

      // the dispatcher's orphan scan re-mints the agent's session and rebinds
      // the recovered TE_SESSION token, as TE-0219 does after a real restart
      const ops = new WorkspaceOps(made.wsr, restartedSessions, made.wsr.links, restartHome);
      const reminted = await ops.hello(
        "te0004-restart",
        undefined,
        undefined,
        "coder",
        undefined,
        undefined,
        true,
      );
      agentTokens.rebind?.(opened.token, reminted.session, made.wsr);

      let back = "";
      await waitForAsync(async () => {
        try {
          back = await shim!.call("hello", { agent: "te0004-restart" });
          return back.includes(`session ${reminted.session.id}`);
        } catch {
          return false;
        }
      });
      expect(back).not.toContain(opened.token);
      expect(restartedSessions.list().filter((s) => s.agent === "te0004-restart")).toHaveLength(1);
    } finally {
      if (shim) await closeShim(shim);
      await restartDaemon.close().catch(() => {});
      rmSync(restartHome, { recursive: true, force: true });
    }
  }, 30_000);
});
