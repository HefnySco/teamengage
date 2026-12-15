import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";
import { WorkspaceOps } from "./ops.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus, registerEventRoutes } from "./events.js";
import { registerApiRoutes } from "./api.js";
import { registerAgentRoutes, SESSION_HEADER } from "../../agent/http.js";

/**
 * TE-0369: the trust rule. After trust_suggest_after followed outcomes in a
 * row on a low-risk advice type, /api/inbox carries a suggestion card; the
 * human's click on POST /api/trust/decision is the only path that writes a
 * rule into workspace.yaml. Snooze hides until the run doubles, 'off'
 * removes the live rule, and an override on a ruled type raises the
 * keep-or-off card. auto_approve_rules lets the daemon sweep approve a
 * matching draft that holds a current low-risk approve advice.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

function item(id: string, status = "draft", extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

const ops = () => {
  const wsr = ctx.workspaces.get("ws")!;
  return new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
};

const yaml = () => readFileSync(join(plans, "workspace.yaml"), "utf8");

const now = () => new Date().toISOString();

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${daemon.url}${path}`, {
    method,
    headers: opts.token ? { [SESSION_HEADER]: opts.token } : {},
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

const trustDecide = (body: Record<string, unknown>) =>
  api("/api/trust/decision", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const ACCEPT_TYPE = {
  action: "accept",
  item_type: "task",
  tier: "unset",
  project: "",
  risk: "low",
};
const APPROVE_TYPE = { ...ACCEPT_TYPE, action: "approve_plan" };

/** One advice_outcome event — the same record humanPerform stamps. */
const outcome = async (
  advice: Record<string, unknown>,
  oc: "followed" | "overridden" = "followed",
) =>
  ctx.workspaces.get("ws")!.store.logEvent({
    ts: now(),
    actor: "human",
    action: "advice_outcome",
    data: { advice: { ...advice, outcome: oc } },
  });

/** The real claim→submit→advise→human-accept path — one followed outcome. */
async function followAccept(id: string) {
  const w = ctx.sessions.hello(`w-${id}`, { model: "coder" });
  await ops().claim(id, w);
  await ops().submit(id, w, { summary: "did the work" });
  const a = ctx.sessions.hello(`a-${id}`, { model: "advisor" });
  await ops().advise(a, id, {
    action: "accept",
    plain: "looks fine",
    reason: "checked",
    risk: "low",
  });
  await ops().accept(id);
}

/** One followed approve_plan outcome on a draft. */
async function followApprove(id: string) {
  const a = ctx.sessions.hello(`a-${id}`, { model: "advisor" });
  await ops().advise(a, id, {
    action: "approve_plan",
    plain: "looks fine",
    reason: "checked",
    risk: "low",
  });
  await ops().approve(id);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-trust-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nautonomy: solo\nauto_accept_after: 1ms\ntrust_suggest_after: 2\n" +
      "resources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // accept-type runs: 0001+0002 reach the bar, 0003+0004 the doubled run,
  // 0005+0006 the two overrides on the ruled type
  for (const id of ["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005", "WS-0006"])
    writeFileSync(join(plans, "items", "WS", `${id}.md`), item(id, "ready"));
  // approve-type run
  writeFileSync(join(plans, "items", "WS", "WS-0010.md"), item("WS-0010", "draft"));
  writeFileSync(join(plans, "items", "WS", "WS-0011.md"), item("WS-0011", "draft"));
  // auto_approve fixtures: matching draft, no-advice draft, key task, needs_human
  writeFileSync(join(plans, "items", "WS", "WS-0012.md"), item("WS-0012", "draft"));
  writeFileSync(join(plans, "items", "WS", "WS-0013.md"), item("WS-0013", "draft"));
  writeFileSync(
    join(plans, "items", "WS", "WS-0014.md"),
    item("WS-0014", "draft", "unblocks_on: done\n"),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0015.md"),
    item(
      "WS-0015",
      "draft",
      'ai_review: { verdict: ok, reviewed_by: "x@test#aa", reviewed_at: "2026-01-01T00:00:00Z", needs_human: true }\n',
    ),
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  store.onEvent = (ev) => ctx.bus.publish(ev);
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
      registerAgentRoutes(app, ctx);
    },
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("trust suggestions (TE-0369)", () => {
  it("a suggestion appears after trust_suggest_after followed low-risk outcomes in a row", async () => {
    await followAccept("WS-0001");
    expect(await ops().trustSuggestions()).toHaveLength(0);
    await followAccept("WS-0002");

    const inbox = (await (await api("/api/inbox")).json()) as {
      trust_suggestions: Array<Record<string, unknown>>;
      trust_rule_checks: unknown[];
    };
    expect(inbox.trust_rule_checks).toHaveLength(0);
    expect(inbox.trust_suggestions).toHaveLength(1);
    const s = inbox.trust_suggestions[0];
    expect(s.advice).toEqual(ACCEPT_TYPE);
    expect(s.run).toBe(2);
    expect(s.list).toBe("auto_accept_rules");
    expect(String(s.text)).toContain("2 times in a row");
    expect(String(s.rule_text)).toContain("auto_accept_rules");
    expect(s.rule).toMatchObject({ after: "1ms", require_verified: true });
    // nothing written yet — a suggestion never turns a rule on by itself
    expect(yaml()).not.toContain("auto_accept_rules");
  });

  it("no suggestion for reject, drop or answer outcomes, nor for medium or high risk", async () => {
    // each ineligible type at run 2 — over the bar, still no card
    for (const action of ["reject", "drop", "answer"]) {
      await outcome({ ...ACCEPT_TYPE, action, applied: action });
      await outcome({ ...ACCEPT_TYPE, action, applied: action });
    }
    await outcome({ ...ACCEPT_TYPE, applied: "accept", risk: "medium" });
    await outcome({ ...ACCEPT_TYPE, applied: "accept", risk: "medium" });
    await outcome({ ...APPROVE_TYPE, applied: "approve_plan", risk: "high" });
    await outcome({ ...APPROVE_TYPE, applied: "approve_plan", risk: "high" });

    const suggestions = await ops().trustSuggestions();
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].advice).toEqual(ACCEPT_TYPE);
  });

  it("'not now' snoozes the card until the run doubles", async () => {
    const r = await trustDecide({ kind: "snooze", advice: ACCEPT_TYPE });
    expect(r.status).toBe(200);
    expect(await ops().trustSuggestions()).toHaveLength(0);
    // one more follow — run 3 < 4 — still hidden
    await followAccept("WS-0003");
    expect(await ops().trustSuggestions()).toHaveLength(0);
    // run 4 — double the snoozed count — the card returns
    await followAccept("WS-0004");
    const suggestions = await ops().trustSuggestions();
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0].run).toBe(4);
  });

  it("'turn on' writes the rule into workspace.yaml — the only path that does", async () => {
    const r = await trustDecide({ kind: "on", advice: ACCEPT_TYPE });
    expect(r.status).toBe(200);
    expect(yaml()).toContain("auto_accept_rules");
    expect(yaml()).toContain("require_verified: true");
    // the card is gone — the type is ruled now
    expect(await ops().trustSuggestions()).toHaveLength(0);
  });

  it("an override on a ruled type raises the keep-or-off card; 'keep' dismisses it", async () => {
    const w = ctx.sessions.hello("w-WS-0005", { model: "coder" });
    await ops().claim("WS-0005", w);
    await ops().submit("WS-0005", w, { summary: "did the work" });
    const a = ctx.sessions.hello("a-WS-0005", { model: "advisor" });
    await ops().advise(a, "WS-0005", {
      action: "accept",
      plain: "looks fine",
      reason: "checked",
      risk: "low",
    });
    await ops().reject("WS-0005", "not this time");

    const checks = await ops().trustRuleChecks();
    expect(checks).toHaveLength(1);
    expect(checks[0].advice).toEqual(ACCEPT_TYPE);
    expect(checks[0].list).toBe("auto_accept_rules");
    expect(checks[0].index).toBe(0);

    const r = await trustDecide({ kind: "keep", advice: ACCEPT_TYPE });
    expect(r.status).toBe(200);
    expect(await ops().trustRuleChecks()).toHaveLength(0);
    // the rule still stands
    expect(yaml()).toContain("auto_accept_rules");
  });

  it("a second override brings the card back; 'turn off' removes the rule", async () => {
    const w = ctx.sessions.hello("w-WS-0006", { model: "coder" });
    await ops().claim("WS-0006", w);
    await ops().submit("WS-0006", w, { summary: "did the work" });
    const a = ctx.sessions.hello("a-WS-0006", { model: "advisor" });
    await ops().advise(a, "WS-0006", {
      action: "accept",
      plain: "looks fine",
      reason: "checked",
      risk: "low",
    });
    await ops().reject("WS-0006", "overruled again");

    expect(await ops().trustRuleChecks()).toHaveLength(1);
    const r = await trustDecide({ kind: "off", advice: ACCEPT_TYPE });
    expect(r.status).toBe(200);
    expect(yaml()).not.toContain("auto_accept_rules");
    expect(await ops().trustRuleChecks()).toHaveLength(0);
    // 'off' also snoozes — no suggestion until the run doubles past 6
    expect(await ops().trustSuggestions()).toHaveLength(0);
  });

  it("trust decisions are human-only — an agent session gets a 401", async () => {
    const hello = await call("POST", "/agent/hello", { body: { agent: "prober" } });
    const token = /^token (\S+)/.exec(hello.text)![1];
    const r = await call("POST", "/api/trust/decision", {
      token,
      body: { kind: "on", advice: ACCEPT_TYPE },
    });
    expect(r.status).toBe(401);
    // bad kinds and unknown actions are refused too
    expect((await trustDecide({ kind: "wild", advice: ACCEPT_TYPE })).status).toBe(400);
    expect(
      (await trustDecide({ kind: "on", advice: { ...ACCEPT_TYPE, action: "drop" } })).status,
    ).toBe(400);
  });
});

describe("auto_approve_rules (TE-0369)", () => {
  it("turning the approve suggestion on writes auto_approve_rules", async () => {
    await followApprove("WS-0010");
    expect(
      (await ops().trustSuggestions()).filter((s) => s.advice.action === "approve_plan"),
    ).toHaveLength(0);
    await followApprove("WS-0011");
    const suggestions = await ops().trustSuggestions();
    const approve = suggestions.find((s) => s.advice.action === "approve_plan");
    expect(approve).toBeDefined();
    expect(approve!.list).toBe("auto_approve_rules");

    const r = await trustDecide({ kind: "on", advice: APPROVE_TYPE });
    expect(r.status).toBe(200);
    expect(yaml()).toContain("auto_approve_rules");
  });

  it("a matching draft with current low-risk approve advice lands ready; the protected ones stay drafts", async () => {
    // current low-risk approve advice on 0012 and the two protected drafts
    for (const id of ["WS-0012", "WS-0014", "WS-0015"]) {
      const a = ctx.sessions.hello(`aa-${id}`, { model: "advisor" });
      await ops().advise(a, id, {
        action: "approve_plan",
        plain: "looks fine",
        reason: "checked",
        risk: "low",
      });
    }
    const due = await ops().autoApproveDue(Date.now() + 60_000);
    expect(due).toContain("WS-0012");
    expect(due).not.toContain("WS-0013"); // no advice — the human decides
    expect(due).not.toContain("WS-0014"); // key task — never a rule match
    expect(due).not.toContain("WS-0015"); // needs_human — never a rule match

    const done = await ops().autoApprove(Date.now() + 60_000);
    expect(done).toEqual(["WS-0012"]);
    const it = ops().index.get("WS-0012")!;
    expect(it.meta.status).toBe("ready");
    const text = readFileSync(join(plans, "items", "WS", "WS-0012.md"), "utf8");
    expect(text).toContain("auto_approve_rules #1");
    // the rest are still drafts
    for (const id of ["WS-0013", "WS-0014", "WS-0015"])
      expect(ops().index.get(id)!.meta.status).toBe("draft");
  });
});
