import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { deskFor } from "../src/daemon/api/recommend.js";

/**
 * TE-0637 — POST /api/items/<id>/recommend: the your-desk advisor run.
 * Fresh answer advice answers at once; a live run dedupes to its id; no
 * run.advisor and no run.reviewer refuses naming machine.yaml. The advisor
 * child is a fake shell script — the test never waits on a real agent.
 */

interface SeedItem {
  id: string;
  status?: string;
  question?: { text: string; options?: string[]; to?: "peer" };
}

let home: string;
let sessions: SessionRegistry;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

async function makeWs(seedItems: SeedItem[]): Promise<WorkspaceRuntime> {
  const root = join(home, `ws-${Math.random().toString(36).slice(2, 7)}`);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\npacks: [teamengage]\nresources:\n  self: { kind: git, path: ., worktree: false }\n`,
  );
  for (const item of seedItems) {
    const lines = [
      `id: ${item.id}`,
      "type: task",
      `title: ${item.id} title`,
      `status: ${item.status ?? "ready"}`,
    ];
    if (item.question) {
      lines.push(
        "question:",
        `  text: ${item.question.text}`,
        ...(item.question.options?.length
          ? ["  options:", ...item.question.options.map((o) => `    - "${o}"`)]
          : []),
        ...(item.question.to ? [`  to: ${item.question.to}`] : []),
        "  asked_by: agent@test#1234",
        '  asked_at: "2026-11-23T00:00:00.000Z"',
      );
    }
    lines.push("version: 1");
    writeFileSync(
      join(plans, "items", "WS", `${item.id}.md`),
      `---\n${lines.join("\n")}\n---\n\n## Summary\nx\n`,
    );
  }
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws: LoadedWorkspace = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  return { ws, store };
}

/** a fake advisor CLI that stays alive so its run id validates dedupe */
function fakeAdvisor(name = "fake-advisor"): string {
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, name);
  writeFileSync(script, '#!/bin/sh\necho "advisor alive on $TE_ITEM"\nexec sleep 60\n');
  chmodSync(script, 0o755);
  return script;
}

/**
 * a fake advisor that does the real loop: reads TE_SESSION/TE_URL/TE_ITEM
 * and stores an answer advice record through /agent/advise — proves the
 * minted session, the workspace binding and the advise admission all work.
 */
function fakeAdvisorThatAnswers(name = "fake-advisor-answer"): string {
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, name);
  writeFileSync(
    script,
    [
      "#!/bin/sh",
      'curl -s -X POST "$TE_URL/agent/advise/$TE_ITEM" \\',
      '  -H "X-TE-Session: $TE_SESSION" -H "content-type: application/json" \\',
      `  -d '{"action":"answer","plain":"use port 8080","reason":"the brief names it","risk":"low","option":"use port 8080","ws":"ws"}'`,
      "echo advise-done",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(script, 0o755);
  return script;
}

function writeMachineRun(block: string): void {
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(join(home, ".teamengage", "machine.yaml"), `name: test\nrun:\n${block}  nice: 0\n`);
}

/** store a fresh answer advice record the way ops.advise would write it */
function writeAnswerAdvice(
  plansDir: string,
  item: { id: string; status: string; version: number },
  at?: string,
) {
  const dir = join(plansDir, "advice", "test");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${item.id}.json`),
    `${JSON.stringify(
      {
        item: item.id,
        action: "answer",
        plain: "use port 8080",
        reason: "the brief names it",
        risk: "low",
        option: "use port 8080",
        by: "adv@test#1",
        machine: "test",
        at: at ?? new Date().toISOString(),
        status: item.status,
        version: item.version,
      },
      null,
      2,
    )}\n`,
  );
}

const post = (path: string, body: unknown = {}) =>
  api(`${path}${path.includes("?") ? "&" : "?"}ws=ws`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-recommend-"));
  sessions = new SessionRegistry("test");
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions,
    bus: new EventBus(),
    dispatchers: new Map(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerAgentRoutes(app, ctx);
      registerApiRoutes(app, ctx);
    },
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterEach(() => {
  deskFor(ctx).stopAll();
  for (const session of sessions.list()) sessions.disconnect(session.id);
  ctx.workspaces.clear();
  rmSync(join(home, ".teamengage", "machine.yaml"), { force: true });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("recommend (TE-0637)", () => {
  it("starts the advisor once, dedupes the second call to the same run id, and GET reports it", async () => {
    writeMachineRun(`  advisor: "${fakeAdvisor()}"\n`);
    const wsr = await makeWs([
      {
        id: "WS-0001",
        status: "waiting",
        question: { text: "which port?", options: ["8080", "9090"] },
      },
    ]);
    ctx.workspaces.set("ws", wsr);

    const first = await post("/api/items/WS-0001/recommend");
    expect(first.status).toBe(200);
    const started = (await first.json()) as { run: string | null; advice: unknown };
    expect(started.run).toMatch(/^recommend-WS-0001-/);
    expect(started.advice).toBeNull();

    const second = await post("/api/items/WS-0001/recommend");
    expect(second.status).toBe(200);
    const deduped = (await second.json()) as { run: string | null };
    expect(deduped.run).toBe(started.run);

    const status = await api("/api/items/WS-0001/recommend?ws=ws");
    expect(status.status).toBe(200);
    const st = (await status.json()) as { run: string | null; advice: unknown };
    expect(st.run).toBe(started.run);
    expect(st.advice).toBeNull();
  }, 30_000);

  it("falls back to run.reviewer when run.advisor is unset", async () => {
    writeMachineRun(`  reviewer: "${fakeAdvisor("fake-reviewer")}"\n`);
    const wsr = await makeWs([
      { id: "WS-0001", status: "waiting", question: { text: "which port?" } },
    ]);
    ctx.workspaces.set("ws", wsr);

    const res = await post("/api/items/WS-0001/recommend");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { run: string | null };
    expect(body.run).toMatch(/^recommend-WS-0001-/);
  }, 30_000);

  it("refuses with a reason naming machine.yaml when neither advisor nor reviewer is set", async () => {
    writeMachineRun("");
    const wsr = await makeWs([
      { id: "WS-0001", status: "waiting", question: { text: "which port?" } },
    ]);
    ctx.workspaces.set("ws", wsr);

    const res = await post("/api/items/WS-0001/recommend");
    expect(res.status).toBe(403);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("machine.yaml");
    expect(body.message).toContain("run.advisor");
  });

  it("answers with fresh answer advice at once and starts no run", async () => {
    writeMachineRun(`  advisor: "${fakeAdvisor()}"\n`);
    const wsr = await makeWs([
      { id: "WS-0001", status: "waiting", question: { text: "which port?" } },
    ]);
    ctx.workspaces.set("ws", wsr);
    writeAnswerAdvice(wsr.ws.plansDir, { id: "WS-0001", status: "waiting", version: 1 });

    const res = await post("/api/items/WS-0001/recommend");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      run: string | null;
      advice: { action: string; option?: string } | null;
    };
    expect(body.run).toBeNull();
    expect(body.advice?.action).toBe("answer");
    expect(body.advice?.option).toBe("use port 8080");

    // and the GET the popover opens with shows the same advice, still no run
    const status = await api("/api/items/WS-0001/recommend?ws=ws");
    const st = (await status.json()) as { run: string | null; advice: { option?: string } | null };
    expect(st.run).toBeNull();
    expect(st.advice?.option).toBe("use port 8080");
  });

  it("the spawned advisor's advise call lands as fresh answer advice the GET then serves", async () => {
    writeMachineRun(`  advisor: "${fakeAdvisorThatAnswers()}"\n`);
    const wsr = await makeWs([
      { id: "WS-0001", status: "waiting", question: { text: "which port?" } },
    ]);
    ctx.workspaces.set("ws", wsr);

    const res = await post("/api/items/WS-0001/recommend");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { run: string | null };
    expect(body.run).toMatch(/^recommend-WS-0001-/);

    // the child writes the advice and exits — poll GET until both land:
    // the advice record and the run's removal on child exit
    const deadline = Date.now() + 20_000;
    let st = { run: null as string | null, advice: null as { option?: string } | null };
    while (Date.now() < deadline) {
      const r = await api("/api/items/WS-0001/recommend?ws=ws");
      st = (await r.json()) as typeof st;
      if (st.advice && st.run === null) break;
      await new Promise((r2) => setTimeout(r2, 200));
    }
    expect(st.advice?.option).toBe("use port 8080");
    expect(st.run).toBeNull(); // the child exited — no live run left
  }, 30_000);

  it("refuses an item with no open question", async () => {
    writeMachineRun(`  advisor: "${fakeAdvisor()}"\n`);
    const wsr = await makeWs([{ id: "WS-0001", status: "ready" }]);
    ctx.workspaces.set("ws", wsr);

    const res = await post("/api/items/WS-0001/recommend");
    expect(res.status).toBe(400);
  });
});
