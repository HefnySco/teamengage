#!/usr/bin/env node
/**
 * scripts/mcp-meter.mjs — the MCP context-cost meter (TE-0313, epic TE-0312).
 *
 * Measures, in chars and approximate tokens (chars / 4): the tools/list
 * payload in total and per tool, the server instructions, the serverInfo
 * block, and the reply size of hello, brief, next, query and overview.
 *
 *   node scripts/mcp-meter.mjs
 *       fixture mode: builds the test fixture (scripts/fake-workspace.ts,
 *       seed 1, small), starts a daemon in-process and measures it.
 *
 *   node scripts/mcp-meter.mjs --url http://127.0.0.1:4747
 *       daemon mode: measures a running daemon. The bearer token comes
 *       from --token, $TE_TOKEN or --token-file (default ~/.teamengage/token).
 *       brief measures --brief <id>, else the first id query returns.
 *
 * Options: --seed <n> --size small|large (fixture), --agent <name> (hello).
 *
 * Fixture mode needs the compiled tree: run `npx tsc` (or npm run build)
 * first — `npm run mcp:meter` does it for you.
 */

import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const HERE = dirname(fileURLToPath(import.meta.url)); // scripts/
const ROOT = resolve(HERE, "..");

// ---------- args ----------

function parseArgs(argv) {
  const opt = (n) => {
    const i = argv.indexOf(n);
    return i === -1 ? undefined : argv[i + 1];
  };
  return {
    url: opt("--url"),
    token: opt("--token") ?? process.env.TE_TOKEN,
    tokenFile: opt("--token-file") ?? join(homedir(), ".teamengage", "token"),
    brief: opt("--brief"),
    agent: opt("--agent") ?? "meter",
    profile: opt("--profile"), // TE-0315: measure one tool profile (?profile=)
    seed: Number(opt("--seed") ?? "1"),
    size: opt("--size") ?? "small",
  };
}

// ---------- measure ----------

const text = (r) => (r?.content ?? []).map((c) => c.text ?? "").join("");

async function call(client, name, args) {
  return text(await client.callTool({ name, arguments: args }));
}

/** Everything the budget test measures — keep the two implementations identical. */
async function measure(client, opts) {
  const { tools } = await client.listTools();
  const perTool = tools
    .map((t) => ({
      name: t.name,
      chars: JSON.stringify(t).length,
      desc: (t.description ?? "").length,
    }))
    .sort((a, b) => b.chars - a.chars);
  const instructions = client.getInstructions() ?? "";
  const serverInfo = client.getServerVersion();

  const replies = {};
  replies.hello = await call(client, "hello", { agent: opts.agent });
  replies.next = await call(client, "next", {});
  replies.query = await call(client, "query", {});
  replies.overview = await call(client, "overview", {});
  let briefId = opts.brief;
  if (!briefId) briefId = /^([A-Z]+-\d+)/m.exec(replies.query)?.[1];
  if (briefId) replies[`brief ${briefId}`] = await call(client, "brief", { id: briefId });

  return {
    tools,
    perTool,
    toolsChars: JSON.stringify(tools).length,
    descChars: perTool.reduce((s, t) => s + t.desc, 0),
    instructions,
    serverInfo,
    replies,
  };
}

// ---------- fixture daemon ----------

async function startFixture(opts) {
  const dist = join(ROOT, "dist", "mcp", "server", "mcp.js");
  if (!existsSync(dist)) {
    throw new Error(
      `compiled tree missing at ${ROOT}/dist — run 'npx tsc' (or npm run build) first`,
    );
  }
  const [
    { resolveWorkspace },
    { PlansStore },
    { startDaemon },
    { SessionRegistry },
    { EventBus },
    { registerMcpRoutes },
    { registerReadTools },
    { registerWriteTools },
  ] = await Promise.all([
    import("../dist/core/config/config.js"),
    import("../dist/daemon/store/store.js"),
    import("../dist/daemon/server/server.js"),
    import("../dist/daemon/sessions/sessions.js"),
    import("../dist/daemon/api/events.js"),
    import("../dist/mcp/server/mcp.js"),
    import("../dist/mcp/tools/read.js"),
    import("../dist/mcp/tools/write.js"),
  ]);

  const home = mkdtempSync(join(tmpdir(), "te-mcp-meter-"));
  const root = join(home, "ws");
  mkdirSync(root, { recursive: true });
  execFileSync(process.execPath, [
    "--experimental-strip-types",
    join(HERE, "fake-workspace.ts"),
    "--out",
    root,
    "--seed",
    String(opts.seed),
    "--size",
    opts.size,
  ]);

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "meter");
  await store.init();
  const ctx = {
    home,
    machine: "meter",
    workspaces: new Map([[ws.name, { ws, store }]]),
    sessions: new SessionRegistry("meter"),
    bus: new EventBus(),
  };
  const daemon = await startDaemon({
    home,
    register: (app) =>
      registerMcpRoutes(app, {
        ctx,
        tools: (server, binding, c) => {
          registerReadTools(server, binding, c);
          registerWriteTools(server, binding, c);
        },
      }),
  });
  return {
    url: daemon.url,
    token: daemon.token,
    label: `fixture (fake_ws · scripts/fake-workspace.ts · seed ${opts.seed} · ${opts.size})`,
    cleanup: async () => {
      await daemon.close().catch(() => {});
      rmSync(home, { recursive: true, force: true });
    },
  };
}

// ---------- report ----------

const tok = (chars) => `~${Math.round(chars / 4)} tok`;
const pad = (s, n) => String(s).padEnd(n);
const rpad = (s, n) => String(s).padStart(n);

function report(m, label) {
  const out = [];
  out.push(`MCP token meter — ${label}`);
  out.push("tokens are approximate: chars / 4");
  out.push("");
  out.push("== fixed per session ==");
  out.push(
    `  tools/list    ${m.tools.length} tools  ${rpad(m.toolsChars, 7)} chars  ${tok(m.toolsChars)}`,
  );
  out.push(`    descriptions              ${rpad(m.descChars, 7)} chars  ${tok(m.descChars)}`);
  out.push(
    `  instructions                ${rpad(m.instructions.length, 7)} chars  ${tok(m.instructions.length)}`,
  );
  const si = m.serverInfo ? JSON.stringify(m.serverInfo).length : 0;
  out.push(
    `  serverInfo                  ${rpad(si, 7)} chars  ${tok(si)}  (clients normally keep it out of context)`,
  );
  out.push("");
  out.push("== per tool (total chars | desc chars | ~tok) ==");
  for (const t of m.perTool) {
    out.push(`  ${pad(t.name, 16)} ${rpad(t.chars, 6)} | ${rpad(t.desc, 6)} | ${tok(t.chars)}`);
  }
  out.push("");
  out.push("== reply sizes ==");
  for (const [name, body] of Object.entries(m.replies)) {
    out.push(`  ${pad(name, 16)} ${rpad(body.length, 7)} chars  ${tok(body.length)}`);
  }
  return out.join("\n");
}

// ---------- main ----------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let url,
    token,
    label,
    cleanup = async () => {};
  if (opts.url) {
    url = opts.url.replace(/\/+$/, "");
    token = opts.token ?? readFileSync(opts.tokenFile, "utf8").trim();
    label = url;
  } else {
    ({ url, token, label, cleanup } = await startFixture(opts));
    // the fixture's richest item — the same brief budget.test.ts budgets
    opts.brief ??= "FA-0003";
  }
  const client = new Client({ name: "te-mcp-meter", version: "0.0.1" });
  try {
    const mcpUrl = `${url}/mcp${opts.profile ? `?profile=${encodeURIComponent(opts.profile)}` : ""}`;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const m = await measure(client, opts);
    console.log(report(m, label + (opts.profile ? ` · profile ${opts.profile}` : "")));
  } finally {
    await client.close().catch(() => {});
    await cleanup();
  }
}

main().catch((e) => {
  process.stderr.write(`mcp-meter: ${e.message ?? e}\n`);
  process.exit(1);
});
