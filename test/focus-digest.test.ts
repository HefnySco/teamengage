import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { cpSync, mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes } from "../src/agent/http.js";

/**
 * TE-0698: skills/te-focus-digest/digest.mjs against the real Focus demo —
 * the default model path hits only the workspace's `digest_endpoint` (a
 * fake local endpoint here), the write lands summary + per-person
 * `## Timeline` lines + draft asks linked `source:` to the conversation,
 * and a second run exits before it calls any model.
 */

let home: string;
let wsRoot: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let model: Server;
const modelHits: { body: string }[] = [];

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const demoFocus = join(repo, "demos", "focus");
const script = join(repo, "skills", "te-focus-digest", "digest.mjs");

const digestJson = {
  summary: "Sara needs the roadmap deck before Thursday's steering call; the v2 outline goes tonight.",
  state: "waiting_on_them",
  persons: [{ person: "Sara", line: "asked for the roadmap deck before Thursday, offered the v2 outline" }],
  asks: [
    { title: "Send Sara the roadmap outline", direction: "i_owe", person: "Sara", due: "2026-12-09" },
    { title: "Sara marks up the outline before the call", direction: "they_owe", person: "Sara" },
  ],
};

// async spawn, never execFileSync — the daemon lives on this event loop
// and a synchronous wait would freeze it mid-request
function runDigest(id: string): Promise<{ code: number; out: string }> {
  return new Promise((resolvePromise) => {
    const env = { ...process.env, TE_URL: daemon.url };
    delete env.TE_SESSION; // a caller's token must not reach the test daemon — the script hellos itself
    execFile(
      "node",
      [script, id],
      { env, encoding: "utf8", timeout: 30_000 },
      (err, stdout, stderr) => {
        const e = err as { code?: number } | null;
        resolvePromise({
          code: e === null ? 0 : typeof e?.code === "number" ? e.code : 1,
          out: `${stdout ?? ""}${stderr ?? ""}`,
        });
      },
    );
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-focus-digest-"));
  wsRoot = join(home, "focus-ws");
  cpSync(demoFocus, wsRoot, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: wsRoot });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: wsRoot });
  execFileSync("git", ["config", "user.name", "t"], { cwd: wsRoot });
  execFileSync("git", ["add", "-A"], { cwd: wsRoot });
  execFileSync("git", ["commit", "-m", "init"], { cwd: wsRoot });

  // a fake local model endpoint — the only place the slice may go
  model = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      modelHits.push({ body });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify(digestJson) } }] }),
      );
    });
  });
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  const port = (model.address() as AddressInfo).port;

  const wsYaml = readFileSync(join(wsRoot, "workspace.yaml"), "utf8");
  writeFileSync(
    join(wsRoot, "workspace.yaml"),
    `${wsYaml}digest_endpoint: http://127.0.0.1:${port}/v1/chat/completions\n`,
  );

  const ws = resolveWorkspace(wsRoot, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["demo_focus", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  store.onEvent = (ev) => ctx.bus.publish(ev);

  daemon = await startDaemon({
    home,
    register: (app) => registerAgentRoutes(app, ctx),
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  model.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te-focus-digest (TE-0698)", () => {
  it("the default run calls only the local endpoint and writes the whole slice", async () => {
    const r = await runDigest("CON-0001");
    expect(r.out).toContain("digested CON-0001");
    expect(r.code).toBe(0);

    // one local-endpoint call, an OpenAI-style chat body — nothing remote
    expect(modelHits).toHaveLength(1);
    const sent = JSON.parse(modelHits[0].body) as {
      messages: { role: string; content: string }[];
    };
    expect(sent.messages[0].content).toContain("Sara");
    expect(sent.messages[0].content).toContain("roadmap deck");

    // the conversation carries the new summary, the state and the witness
    const conv = readFileSync(join(wsRoot, "conversations", "CON-0001.conversation.md"), "utf8");
    expect(conv).toContain("state: waiting_on_them");
    expect(conv).toMatch(/## Summary\n\nSara needs the roadmap deck/);
    expect(conv).toMatch(/## Digest\n- .* digested:/);

    // one dated timeline line on Sara's card
    const sara = readFileSync(join(wsRoot, "people", "PER-0001.person.md"), "utf8");
    expect(sara).toMatch(/## Timeline\n- \d{4}-\d{2}-\d{2} CON-0001: asked for the roadmap deck/);

    // two draft asks in the inbox, linked to the conversation
    const asks = readdirSync(join(wsRoot, "captures"))
      .map((f) => readFileSync(join(wsRoot, "captures", f), "utf8"))
      .filter((t) => t.includes("source: CON-0001"));
    expect(asks).toHaveLength(2);
    const mine = asks.find((t) => t.includes("Send Sara the roadmap outline"))!;
    expect(mine).toContain("status: draft");
    expect(mine).toContain("for: me");
    expect(mine).toContain("about_person: Sara");
    expect(mine).toContain("due: 2026-12-09");
    const theirs = asks.find((t) => t.includes("marks up the outline"))!;
    expect(theirs).toContain("for: Sara");
  });

  it("a second digest adds nothing and never calls a model", async () => {
    const r = await runDigest("CON-0001");
    expect(r.code).toBe(0);
    expect(r.out).toContain("digested already");
    expect(modelHits).toHaveLength(1);

    const asks = readdirSync(join(wsRoot, "captures"))
      .map((f) => readFileSync(join(wsRoot, "captures", f), "utf8"))
      .filter((t) => t.includes("source: CON-0001"));
    expect(asks).toHaveLength(2);
  });
});
