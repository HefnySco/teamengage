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
 *       Write tools mutate state — on a live daemon they are measured only
 *       with --writes; fixture mode always measures them.
 *
 * The "start of session" block (TE-0359) totals what an agent pays before
 * its first code change: the coder profile's tools/list, the one `start`
 * reply, the `te agents-md` text and the te-work SKILL.md file. It prints
 * the same total for the epic's recorded baseline and the % below it.
 * The `start` reply mutates, so the total is complete only when write
 * probes ran (fixture mode always, a live daemon with --writes).
 *
 * Options: --seed <n> --size small|large (fixture), --agent <name> (hello),
 * --role <planner|coder|reviewer|ops> (hello),
 * --writes (measure write-tool replies on a live daemon), --profile <name>.
 *
 * Fixture mode needs the compiled tree: run `npx tsc` (or npm run build)
 * first — `npm run mcp:meter` does it for you.
 */

import { execFileSync } from "node:child_process";
import console from "node:console";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    doneBrief: opt("--done-brief"),
    agent: opt("--agent") ?? "meter",
    role: opt("--role"), // TE-0351: hello takes a role — each role's reply differs
    profile: opt("--profile"), // TE-0315: measure one tool profile (?profile=)
    writes: argv.includes("--writes"), // TE-0317: write replies mutate — opt-in on a live daemon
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
  replies.hello = await call(client, "hello", { agent: opts.agent, role: opts.role });
  // TE-0351: a repeat hello on the same connection drops the rule block
  replies["hello again"] = await call(client, "hello", { agent: opts.agent, role: opts.role });
  replies.next = await call(client, "next", {});
  replies.query = await call(client, "query", {});
  replies.overview = await call(client, "overview", {});
  let briefId = opts.brief;
  if (!briefId) briefId = /^([A-Z]+-\d+)/m.exec(replies.query)?.[1];
  if (briefId) {
    replies[`brief ${briefId}`] = await call(client, "brief", { id: briefId });
    // TE-0356: a session's second read of the unchanged item is the one-liner
    replies[`brief ${briefId} repeat`] = await call(client, "brief", { id: briefId });
  }
  if (opts.doneBrief) {
    // TE-0436: a done item with a digest pays the compressed memory brief.
    replies[`brief ${opts.doneBrief} done digest`] = await call(client, "brief", {
      id: opts.doneBrief,
      full: true,
    });
  }
  if (opts.writes) await measureWrites(client, replies);

  let doneDigestBudget;
  try {
    doneDigestBudget = (await import("../dist/mcp/format.js")).DONE_DIGEST_BRIEF_CHARS_BUDGET;
  } catch {
    doneDigestBudget = 390; // live-daemon mode can run before a local build
  }

  return {
    tools,
    perTool,
    toolsChars: JSON.stringify(tools).length,
    descChars: perTool.reduce((s, t) => s + t.desc, 0),
    instructions,
    serverInfo,
    replies,
    doneDigestBudget,
  };
}

/**
 * Write-tool replies (TE-0317): one probe per tool on the fake-workspace
 * fixture. FA-0003 (in_review, a claim on another machine) takes the
 * review pair; FB-0008 (ready, no targets) carries the claim lifecycle —
 * FA-0004's targets overlap FA-0003's claim and no fixture item pairs
 * free targets with ready status, so the paths line shows only in
 * budget.test.ts, which adds one. Every call is recorded even when it
 * answers ERROR, so a broken probe shows up in the report instead of
 * stopping the meter.
 */
async function measureWrites(client, replies) {
  const seen = new Map();
  const w = async (name, args) => {
    const k = `write ${name}`;
    const c = (seen.get(k) ?? 0) + 1;
    seen.set(k, c);
    replies[c === 1 ? k : `${k} #${c}`] = await call(client, name, args);
  };
  await w("review", { id: "FA-0003", verdict: "ok", summary: "meter review ok" });
  await w("bounce", {
    id: "FA-0003",
    reason: "meter probe",
    summary: "meter review issues",
    ask_human: { problem: "meter problem", recommendation: "meter fix", options: ["a", "b"] },
  });
  // TE-0350: the one-call setup — session + claim + brief in one reply;
  // released right after so the claim probe still measures a claim
  await w("start", { item: "FB-0008" });
  await w("release", { id: "FB-0008" });
  await w("claim", { id: "FB-0008" });
  await w("log", { id: "FB-0008", note: "meter probe" });
  await w("note", { id: "FB-0008", text: "meter probe note" });
  await w("release", { id: "FB-0008" });
  await w("claim", { id: "FB-0008" });
  await w("submit", {
    id: "FB-0008",
    commits: ["abc123"],
    summary: "meter fixture submit",
    tests: "n/a",
  });
  await w("withdraw", { id: "FB-0008" });
  await w("handoff", {
    id: "FB-0008",
    problem: "meter probe",
    tried: "nothing yet",
    state: "branch kept",
    next: "continue",
  });
  // re-claim after the handoff — exercises the resume path
  await w("claim", { id: "FB-0008" });
  await w("ask", { id: "FB-0008", question: "meter probe — pick one?", options: ["a", "b"] });
  replies["write propose"] = await call(client, "propose", {
    items: [{ title: "meter probe item", domains: ["flux"] }],
  });
  const pid = /^proposed (\S+)/m.exec(replies["write propose"])?.[1];
  if (pid) await w("edit", { id: pid, reason: "meter probe", title: "meter probe item v2" });
}

async function connectClient(url, token, profile) {
  const client = new Client({ name: "te-mcp-meter", version: "0.0.1" });
  const mcpUrl = `${url}/mcp${profile ? `?profile=${encodeURIComponent(profile)}` : ""}`;
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

// ---------- start of session (TE-0359) ----------

/**
 * The epic's recorded baseline for the same four parts (2026-11-29, task
 * summary of TE-0359): the pre-profile tools/list, the four-call start —
 * hello and brief were recorded, next and claim were not — the generated
 * Tasks/AGENTS.md and the te-work skill.
 */
const SESSION_BASELINE = {
  toolsList: 24130,
  startReply: 1847 + 1893,
  agentsMd: 4686,
  skill: 22144,
};
const SESSION_BASELINE_TOTAL = Object.values(SESSION_BASELINE).reduce((s, n) => s + n, 0);

/**
 * What one coder session pays before its first code change: the coder
 * profile's tools/list (a second read-only connection when the meter runs
 * another profile), the `start` reply (the write probe — undefined when
 * writes did not run), the `te agents-md` text for this daemon's URL and
 * the shipped te-work SKILL.md.
 */
async function sessionStart(m, url, token, opts) {
  const parts = {};
  if (opts.profile === "coder") {
    parts.toolsList = m.toolsChars;
  } else {
    const coder = await connectClient(url, token, "coder");
    try {
      parts.toolsList = JSON.stringify((await coder.listTools()).tools).length;
    } finally {
      await coder.close().catch(() => {});
    }
  }
  parts.startReply = m.replies["write start"]?.length;
  try {
    const { agentsMdText } = await import("../dist/core/files/template.js");
    parts.agentsMd = agentsMdText(url).length;
  } catch {
    parts.agentsMd = undefined; // no compiled tree on this machine
  }
  try {
    parts.skill = readFileSync(join(ROOT, "skills/te-work/SKILL.md"), "utf8").length;
  } catch {
    parts.skill = undefined;
  }
  return parts;
}

// ---------- fixture daemon ----------

/** TE-0436: one deterministic done item with a valid digest for the compressed-brief budget. */
function injectDoneDigestFixture(root) {
  mkdirSync(join(root, "alpha"), { recursive: true });
  mkdirSync(join(root, ".teamengage", "items", "FA"), { recursive: true });
  const source = `---\nte: FA-0093\n---\n# done digest fixture\n\n**Depends on:** nothing\n**Touches:** fake_repo: src/**\n\n## Summary\nA finished fixture item whose long memory must stay out of the default brief.\n\n## Acceptance\n- [ ] the brief shows the digest and acceptance only\n`;
  const longEvidence = Array.from({ length: 30 }, (_, i) => `- evidence line ${i + 1}`).join("\n");
  const longReview = Array.from({ length: 30 }, (_, i) => `- review line ${i + 1}`).join("\n");
  const record = `---
id: FA-0093
type: task
title: done digest fixture
status: done
project: alpha
domains: [flux]
priority: 2
version: 1
created: 2026-01-05T08:00:00.000Z
updated: 2026-01-05T09:00:00.000Z
finished_at: 2026-01-05T09:00:00.000Z
legacy_id: TASK-93-done-digest
source: alpha/TASK-93-done-digest.md
submitted_model: fixture-coder
---
## Digest
- outcome: the compressed memory serves the finished item · decisions: keep acceptance live and history on request · files: fake_repo: src/** · traps: none · proof: fixture measurement

## Evidence
${longEvidence}

## Review
${longReview}
`;
  writeFileSync(join(root, "alpha", "TASK-93-done-digest.md"), source);
  writeFileSync(join(root, ".teamengage", "items", "FA", "FA-0093.md"), record);
}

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
  injectDoneDigestFixture(root);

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

function report(m, label, start) {
  const out = [];
  out.push(`MCP token meter — ${label}`);
  out.push("tokens are approximate: chars / 4");
  out.push("");
  out.push("== start of session (TE-0359) — what an agent pays before its first code change ==");
  const row = (name, chars, base) =>
    out.push(
      `  ${pad(name, 18)} ${chars === undefined ? "not measured" : `${rpad(chars, 7)} chars`}` +
        (base === undefined ? "" : `   (baseline ${base})`),
    );
  row("tools/list coder", start.toolsList, SESSION_BASELINE.toolsList);
  row("start reply", start.startReply, SESSION_BASELINE.startReply);
  row("te agents-md", start.agentsMd, SESSION_BASELINE.agentsMd);
  row("te-work skill", start.skill, SESSION_BASELINE.skill);
  const total = Object.values(start).reduce((s, n) => s + (n ?? 0), 0);
  if (start.startReply === undefined) {
    out.push(
      `  total (no start reply — needs --writes)  ${rpad(total, 7)} chars  ${tok(total)}`,
    );
    out.push(`  baseline              ${rpad(SESSION_BASELINE_TOTAL, 7)} chars`);
  } else {
    const pct = ((1 - total / SESSION_BASELINE_TOTAL) * 100).toFixed(1);
    out.push(`  total                ${rpad(total, 7)} chars  ${tok(total)}`);
    out.push(
      `  baseline             ${rpad(SESSION_BASELINE_TOTAL, 7)} chars — ${pct}% below (target: 40%+)`,
    );
  }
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
    const digestBudget = name.endsWith("done digest") ? m.doneDigestBudget : undefined;
    const verdict =
      digestBudget === undefined
        ? ""
        : `  (budget ${digestBudget} — ${body.length < digestBudget ? "PASS" : "OVER"})`;
    out.push(`  ${pad(name, 16)} ${rpad(body.length, 7)} chars  ${tok(body.length)}${verdict}`);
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
    // TE-0436: the injected done item measures the compressed digest brief
    opts.doneBrief ??= "FA-0093";
    // the fixture is disposable — write probes always run there
    opts.writes = true;
  }
  const client = await connectClient(url, token, opts.profile);
  try {
    const m = await measure(client, opts);
    const start = await sessionStart(m, url, token, opts);
    console.log(report(m, label + (opts.profile ? ` · profile ${opts.profile}` : ""), start));
  } finally {
    await client.close().catch(() => {});
    await cleanup();
  }
}

main().catch((e) => {
  process.stderr.write(`mcp-meter: ${e.message ?? e}\n`);
  process.exit(1);
});
