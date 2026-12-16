import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Dispatcher } from "../src/daemon/dispatch/dispatch.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import type { DaemonCtx, WorkspaceRuntime } from "../src/daemon/server/context.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";

/**
 * TE-0819 — a steward decision on a lowercase-id item. /api/steward/decision
 * uppercases body.item, and the mandate scope check plus store.annotate
 * then did exact-case index.get lookups — a document node (a skill keeps
 * its kebab-case id) missed both, so every powered action answered
 * FORBIDDEN "mandate scope does not cover" and advice answered NOT_FOUND.
 * The lookups now fold case like ops.item, the route hands the ops the
 * stored id, and annotate keeps the stored id for its record and commit.
 *
 * Fixture: one workspace, a `draft-skill` (draft) and a `review-rule`
 * rule document. TE-0817 gave the skill type its lifecycle — draft/hold/
 * done, human-only, persisting only its frontmatter status line — so the
 * powered-ok proof rides `hold` (draft → hold), approve still stops at
 * the transition layer (skills have no approve row), and advice lands on
 * the rule: a status_line document refuses every write but its status.
 */

let home: string;
let sessions: SessionRegistry;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;
const activeDispatchers: Dispatcher[] = [];

function skill(root: string, name: string, status: string) {
  mkdirSync(join(root, "skills", name), { recursive: true });
  writeFileSync(
    join(root, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name}\nstatus: ${status}\n---\n# ${name}\n\nBody.\n`,
  );
}

function rule(root: string, name: string) {
  mkdirSync(join(root, "rules"), { recursive: true });
  writeFileSync(
    join(root, "rules", `${name}.rule.md`),
    `---\nid: ${name}\ntitle: ${name}\nstatus: draft\nstate: active\napplies: [all]\nversion: 1\n---\n# ${name}\n\nBody.\n`,
  );
}

async function makeWs(): Promise<WorkspaceRuntime> {
  const root = join(home, `ws-${Math.random().toString(36).slice(2, 7)}`);
  const plans = join(root, ".teamengage");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage]\nresources:\n  self: { kind: git, path: . }\n",
  );
  skill(root, "draft-skill", "draft");
  rule(root, "review-rule");
  // the task folder root is the plans repo — document nodes live outside
  // .teamengage, so ../-relative paths must stay inside it
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  return { ws, store };
}

/** a live steward run without a spawned child — pidAlive(process.pid) holds */
function seatRun(d: Dispatcher, runId: string, mandate: string, items: string[]): void {
  type Runs = Map<
    string,
    { id: string; mandate: string; items: string[]; pid: number; started_at: string }
  >;
  (d as unknown as { stewardRuns: Runs }).stewardRuns.set(runId, {
    id: runId,
    mandate,
    items,
    pid: process.pid,
    started_at: new Date().toISOString(),
  });
}

async function setup(): Promise<{ wsr: WorkspaceRuntime; runId: string }> {
  const wsr = await makeWs();
  ctx.workspaces.set("ws", wsr);
  const d = new Dispatcher(wsr, sessions, home);
  activeDispatchers.push(d);
  ctx.dispatchers?.set("ws", d);
  const res = await api("/api/mandates?ws=ws", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      request: "seat over the skills",
      scope: "*",
      powers: ["approve", "answer", "accept", "reject", "hold"],
    }),
  });
  expect(res.status).toBe(200);
  const { mandate } = (await res.json()) as { mandate: { id: string } };
  const confirm = await api(`/api/mandates/${mandate.id}/confirm?ws=ws`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  expect(confirm.status).toBe(200);
  // the dispatcher stores scope ids uppercased — the seat run sees them so
  const runId = "steward-M-0001-seat-1";
  seatRun(d, runId, mandate.id, ["DRAFT-SKILL", "REVIEW-RULE"]);
  return { wsr, runId };
}

function decide(body: Record<string, unknown>) {
  return api("/api/steward/decision?ws=ws", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-steward-case-"));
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
    register: (app) => registerApiRoutes(app, ctx),
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterEach(() => {
  while (activeDispatchers.length) activeDispatchers.pop()?.stopAll();
  ctx.workspaces.clear();
  ctx.dispatchers?.clear();
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("TE-0819 — steward decisions on lowercase-id items", () => {
  it("a powered steward action returns ok and records the decision under the mandate", async () => {
    const { wsr, runId } = await setup();
    const res = await decide({
      run: runId,
      mandate: "M-0001",
      item: "draft-skill",
      action: "hold",
      text: "park it",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { ok: boolean; decision: { mandate: string; item: string; action: string } };
    expect(body.ok).toBe(true);
    expect(body.decision.mandate).toBe("M-0001");
    expect(body.decision.action).toBe("hold");

    // the decision log names the mandate and the item
    const decisions = await api("/api/steward/decisions?ws=ws", { headers: { authorization: `Bearer ${daemon.token}` } });
    expect(decisions.status).toBe(200);
    const { decisions: rows } = (await decisions.json()) as {
      decisions: Array<{ mandate?: string; item?: string; decision?: string }>;
    };
    expect(rows.some((r) => r.mandate === "M-0001" && r.item === "DRAFT-SKILL" && r.decision === "hold")).toBe(true);

    // TE-0817: the skill file took the hold — and only its status line;
    // no log line and no item-schema keys landed in the document
    const skillFile = readFileSync(join(wsr.ws.root, "skills", "draft-skill", "SKILL.md"), "utf8");
    expect(skillFile).toContain("status: hold");
    expect(skillFile).toContain("name: draft-skill");
    expect(skillFile).not.toContain("type: skill");
    expect(skillFile).not.toContain("under M-0001");
  });

  it("a steward approve passes the mandate gate — the skill lifecycle refusal is TE-0817's, not FORBIDDEN", async () => {
    const { runId } = await setup();
    const res = await decide({
      run: runId,
      mandate: "M-0001",
      item: "DRAFT-SKILL",
      action: "approve",
    });
    // before TE-0819 this answered 403 FORBIDDEN "mandate ... scope does
    // not cover"; now the mandate check passes and the pack's own
    // transition table refuses — a skill has no approve row
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string; message?: string };
    expect(body.error).not.toBe("FORBIDDEN");
    expect(body.error).toBe("INVALID_TRANSITION");
  });

  it("steward advice records the recommendation on the lowercase-id item instead of NOT_FOUND", async () => {
    const { wsr, runId } = await setup();
    const res = await decide({
      run: runId,
      mandate: "M-0001",
      item: "review-rule",
      action: "advice",
      recommendation: "looks fine",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { recorded: boolean };
    expect(body.recorded).toBe(true);

    const ruleFile = readFileSync(join(wsr.ws.root, "rules", "review-rule.rule.md"), "utf8");
    expect(ruleFile).toContain("steward advice under M-0001: looks fine");
    // the write kept the document's own frontmatter — no item-schema keys
    expect(ruleFile).toContain("id: review-rule");
    expect(ruleFile).not.toContain("type: rule");

    // the same recommendation on the same item lands once
    const again = await decide({
      run: runId,
      mandate: "M-0001",
      item: "REVIEW-RULE",
      action: "advice",
      recommendation: "looks fine",
    });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { recorded: boolean }).recorded).toBe(false);
  });
});
