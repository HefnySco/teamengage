#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import type { JSONRPCRequest, Notification } from "@modelcontextprotocol/sdk/types.js";
import { readDaemonInfo, runningDaemon } from "../../daemon/server/server.js";
import {
  daemonLockPid,
  systemdUnitForHome,
  unitActiveState,
  waitForDaemon,
} from "../../cli/client.js";
import { CLIENT_PID_HEADER } from "../format.js";
import { SERVER_INFO } from "../server-info.js";
import { MCP_PROFILE_NAMES, isMcpProfile, type McpProfile } from "../server/mcp.js";

/**
 * `teamengage mcp` — stdio MCP shim for IDEs that only spawn local commands
 * (DESIGN §6.1). Proxies JSON-RPC verbatim to the daemon's Streamable HTTP
 * `/mcp`; starts the daemon detached when `daemon.json` is missing/stale and
 * reconnects (replaying the last `hello`) if the daemon restarts.
 */

const here = dirname(fileURLToPath(import.meta.url));
// dist/mcp/shim/shim.js → dist/daemon/main.js
const daemonEntry = join(here, "..", "..", "daemon", "main.js");

/** The header a dispatched agent's session token rides on (TE-0004). */
export const SESSION_TOKEN_HEADER = "x-te-session";

/** Loopback spellings that name the same daemon address. */
function sameDaemonHost(a: string, b: string): boolean {
  const norm = (h: string) =>
    h === "localhost" || h === "::1" || h === "[::1]" ? "127.0.0.1" : h;
  return norm(a) === norm(b);
}

/**
 * TE-0004: the TE_SESSION token `te mcp` forwards to the daemon — but only
 * to the daemon TE_URL names. TE_SESSION/TE_URL reach this process through
 * the agent's environment, and other processes can inherit them (TE-0238);
 * a token must never land on a daemon it was not minted for (TE-0209).
 * No TE_URL, an unparsable one, or a different host:port → no header.
 */
export function sessionTokenFor(url: URL, env = process.env): string | undefined {
  const token = env.TE_SESSION?.trim();
  const target = env.TE_URL?.trim();
  if (!token || !target) return undefined;
  let want: URL;
  try {
    want = new URL(target);
  } catch {
    return undefined;
  }
  if (want.protocol !== url.protocol) return undefined;
  if (!sameDaemonHost(want.hostname, url.hostname)) return undefined;
  const port = (u: URL) => u.port || (u.protocol === "https:" ? "443" : "80");
  return port(want) === port(url) ? token : undefined;
}

/** Does a local process exist? (signal 0 probes without sending anything) */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else — still alive
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** seams so tests can pin the wait without a real daemon (TE-0756) */
export const shimEnsureDeps = {
  runningDaemon,
  daemonInfo: readDaemonInfo,
  pidAlive,
  /** daemon.lock contents — the pid of a daemon still starting up */
  lockPid: daemonLockPid,
  /** systemd ActiveState for the unit that may own this home's daemon */
  unitState: unitActiveState,
  /** starts the daemon detached; returns its pid when known */
  startDaemon: (): number | undefined => {
    // only needed when we must start the daemon ourselves
    if (!existsSync(daemonEntry)) throw new Error(`daemon entry not found at ${daemonEntry}`);
    const child = spawn(process.execPath, [daemonEntry], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env },
      windowsHide: true,
    });
    child.unref();
    return child.pid;
  },
  note: (line: string): void => {
    process.stderr.write(`${line}\n`);
  },
  sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
};

/**
 * Same wait rule as the CLI's ensureDaemon (TE-0756): a daemon that is
 * alive but still loading workspaces gets the long limit and one
 * "loading" line, and "daemon did not start" only when no process is
 * running or the limit ends.
 */
export async function ensureDaemon(home?: string): Promise<{ port: number; token: string }> {
  let spawnedPid: number | undefined;
  return waitForDaemon({
    probe: () => shimEnsureDeps.runningDaemon(home),
    start: async () => {
      spawnedPid = shimEnsureDeps.startDaemon();
    },
    alive: async () => {
      const info = shimEnsureDeps.daemonInfo(home);
      if (info && shimEnsureDeps.pidAlive(info.pid)) return true;
      if (spawnedPid !== undefined && shimEnsureDeps.pidAlive(spawnedPid)) return true;
      // a live daemon.lock holder is a daemon still loading — it takes the
      // lock before loading workspaces and writes daemon.json only once it
      // listens. Covers a respawn that exits on another start's lock, e.g.
      // a systemd restart in progress.
      const lockPid = shimEnsureDeps.lockPid(home);
      if (lockPid !== null && shimEnsureDeps.pidAlive(lockPid)) return true;
      if (spawnedPid !== undefined) return false;
      // a stale daemon.json with a dead pid means nothing is running; no
      // daemon.json at all means the spawn has not written one yet — wait
      return info ? false : true;
    },
    // the shim only ever spawns directly, but the loader may be the systemd
    // unit — point at the journal only when systemd is actually involved
    hint: async () => {
      const unit = systemdUnitForHome(home);
      if (unit) {
        const state = await shimEnsureDeps.unitState(unit);
        if (state === "active" || state === "activating" || state === "reloading" || state === "failed") {
          return `next: journalctl --user -u ${unit}`;
        }
      }
      return "next: run `te daemon` in the foreground to see why it exits";
    },
    note: (line) => shimEnsureDeps.note(line),
    sleep: (ms) => shimEnsureDeps.sleep(ms),
  });
}

class Shim {
  private client!: Client;
  private t?: StreamableHTTPClientTransport;
  private closing = false;
  private lastHello?: { agent: string; workspace?: string };
  private reconnecting = false;

  constructor(
    private url: URL,
    private token: string,
    private home?: string,
  ) {}

  private transport() {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      // lets the daemon probe whether this shim (≈ the IDE) still exists
      [CLIENT_PID_HEADER]: String(process.pid),
    };
    // TE-0004: a dispatched agent's session token — the daemon borrows the
    // session it names instead of minting a second one. Only to the daemon
    // TE_URL names; never to another.
    const sessionToken = sessionTokenFor(this.url);
    if (sessionToken) headers[SESSION_TOKEN_HEADER] = sessionToken;
    return new StreamableHTTPClientTransport(this.url, {
      requestInit: { headers },
    });
  }

  async connect(): Promise<void> {
    this.client = new Client({ name: "teamengage-shim", version: "0.1.0" });
    const t = this.transport();
    t.onclose = () => void this.onClose();
    await this.client.connect(t);
    this.t = t;
  }

  /**
   * The IDE went away (stdin closed, SIGTERM/SIGINT): end the MCP session so
   * the daemon marks it dead at once and a reconnecting agent can rebind its
   * claims. A crash skips this — the daemon's pid probe covers that case.
   */
  async shutdown(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    try {
      await Promise.race([this.t?.terminateSession(), new Promise((r) => setTimeout(r, 2000))]);
    } catch {
      /* daemon already gone — nothing to end */
    }
    await this.client.close().catch(() => {});
  }

  private async onClose(): Promise<void> {
    if (this.reconnecting || this.closing) return;
    this.reconnecting = true;
    for (let i = 0; i < 120; i++) {
      try {
        const info = await runningDaemon(this.home);
        if (info) {
          this.token = info.token;
          await this.connect();
          if (this.lastHello) {
            await this.client
              .request(
                { method: "tools/call", params: { name: "hello", arguments: this.lastHello } },
                z.object({}).passthrough(),
              )
              .catch(() => {});
          }
          this.reconnecting = false;
          return;
        }
      } catch {
        /* daemon not up yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    this.reconnecting = false;
  }

  /** Forward any JSON-RPC request to the daemon; remember hello args. */
  async forward(req: JSONRPCRequest): Promise<unknown> {
    if (req.method === "tools/call") {
      const params = req.params as {
        name?: string;
        arguments?: { agent?: string; workspace?: string };
      };
      if (params?.name === "hello" && params.arguments?.agent) {
        this.lastHello = { agent: params.arguments.agent, workspace: params.arguments.workspace };
      }
    }
    return this.client.request(req as never, z.object({}).passthrough());
  }

  async forwardNotification(n: Notification): Promise<void> {
    await this.client.notification(n as never).catch(() => {});
  }

  clientCaps() {
    return this.client.getServerCapabilities() as Record<string, unknown> | undefined;
  }

  /** The daemon's server instructions (protocol + authoring rules). */
  instructions(): string | undefined {
    return this.client.getInstructions();
  }
}

/**
 * The tool profile this stdio session serves (TE-0315): `--profile <name>`
 * on `te mcp`, or `TE_MCP_PROFILE` in the environment — the value is passed
 * to the daemon as `?profile=` on the upstream /mcp URL. TE-0353: `full`
 * stays explicit — a bare connect now serves the workspace's default
 * (core), not every tool.
 */
function profileOf(args: string[]): string | undefined {
  let raw = process.env.TE_MCP_PROFILE;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--profile") {
      raw = args[i + 1];
      if (raw === undefined) {
        throw new Error(`--profile needs a name — have: ${MCP_PROFILE_NAMES.join(", ")}`);
      }
    } else if (a.startsWith("--profile=")) raw = a.slice("--profile=".length);
    // TE-0592: the human seat — same profile as --profile human
    else if (a === "--human") raw = "human";
  }
  if (raw === undefined) return undefined;
  const p = raw.toLowerCase();
  if (!isMcpProfile(p)) {
    throw new Error(`unknown profile '${raw}' — have: ${MCP_PROFILE_NAMES.join(", ")}`);
  }
  return p;
}

/**
 * `te mcp --print-config <profile>` (TE-0353): the IDE `mcpServers` block
 * with the profile set — paste-ready JSON, the same block
 * docs/AGENTS-SETUP.md shows for each role.
 */
export function mcpConfigBlock(profile: McpProfile): string {
  // TE-0592: the human seat gets its own server name so it can sit next to
  // the agent server in one mcpServers block
  const human = profile === "human";
  return JSON.stringify(
    {
      mcpServers: {
        [human ? "teamengage-human" : "teamengage"]: {
          command: "te",
          args: human ? ["mcp", "--human"] : ["mcp", "--profile", profile],
        },
      },
    },
    null,
    2,
  );
}

/** The `--print-config` profile in the args, or undefined — validates like profileOf. */
function printConfigOf(args: string[]): McpProfile | undefined {
  let raw: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--print-config") {
      raw = args[i + 1];
      if (raw === undefined) {
        throw new Error(`--print-config needs a profile — have: ${MCP_PROFILE_NAMES.join(", ")}`);
      }
    } else if (a.startsWith("--print-config=")) raw = a.slice("--print-config=".length);
  }
  if (raw === undefined) return undefined;
  const p = raw.toLowerCase();
  if (!isMcpProfile(p)) {
    throw new Error(`unknown profile '${raw}' — have: ${MCP_PROFILE_NAMES.join(", ")}`);
  }
  return p;
}

export async function runShim(
  home?: string,
  args: string[] = process.argv.slice(2),
): Promise<void> {
  const print = printConfigOf(args);
  if (print) {
    // --print-config answers on stdout and exits — no daemon needed
    process.stdout.write(`${mcpConfigBlock(print)}\n`);
    return;
  }
  const { port, token } = await ensureDaemon(home);
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const profile = profileOf(args);
  if (profile) url.searchParams.set("profile", profile);
  const shim = new Shim(url, token, home);
  await shim.connect();

  // the shim answers initialize itself — pass the daemon's instructions on so
  // stdio clients (Devin, Claude Code via `te mcp`) put the rules in the prompt
  const server = new Server(SERVER_INFO, {
    capabilities: { tools: {}, ...(shim.clientCaps() ?? {}) },
    instructions: shim.instructions(),
  });
  server.fallbackRequestHandler = async (req) => (await shim.forward(req)) as never;
  server.fallbackNotificationHandler = (n) => shim.forwardNotification(n);
  await server.connect(new StdioServerTransport());

  const bye = () => void shim.shutdown().finally(() => process.exit(0));
  process.stdin.once("end", bye);
  process.stdin.once("close", bye);
  process.once("SIGTERM", bye);
  process.once("SIGINT", bye);
}

// compare real paths: a symlinked install (or node_modules) makes argv[1]
// differ from import.meta.url even when this file IS the entry point
const isEntry = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();
if (isEntry) {
  runShim(process.env.TEAMENGAGE_HOME).catch((e) => {
    process.stderr.write(`teamengage mcp: ${(e as Error).message}\n`);
    process.exit(1);
  });
}
