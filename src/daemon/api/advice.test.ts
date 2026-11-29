import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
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
 * TE-0362: the `advise` agent call — one stored recommendation per
 * (machine, item) at advice/<machine>/<ID>.json, plus GET /api/advice
 * which folds the newest record per item, drops stale ones and groups
 * the rest by the action they recommend.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

function item(id: string, status = "draft", extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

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

async function hello(agent: string, model?: string): Promise<string> {
  const r = await call("POST", "/agent/hello", { body: { agent, ...(model ? { model } : {}) } });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

const adviceOn = (
  token: string,
  id: string,
  body: Record<string, unknown>,
): Promise<{ status: number; text: string }> =>
  call("POST", `/agent/advise/${id}`, { token, body });

const ops = () => {
  const wsr = ctx.workspaces.get("ws")!;
  return new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-advice-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    item("WS-0001", "ready", 'targets: ["@self:src/a.ts"]\n'),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0002.md"),
    item("WS-0002", "ready", 'targets: ["@self:src/b.ts"]\n'),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0009.md"),
    item(
      "WS-0009",
      "waiting",
      "question:\n  text: which?\n  options: [a, b]\n  asked_by: x\n  asked_at: 2026-10-10T00:00:00Z\n",
    ),
  );
  // TE-0368 fixtures: three for the claim→submit→accept/reject path, two
  // drafts for the batch approve
  writeFileSync(
    join(plans, "items", "WS", "WS-0003.md"),
    item("WS-0003", "ready", 'targets: ["@self:src/c.ts"]\n'),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0004.md"),
    item("WS-0004", "ready", 'targets: ["@self:src/d.ts"]\n'),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0005.md"),
    item("WS-0005", "ready", 'targets: ["@self:src/e.ts"]\n'),
  );
  writeFileSync(join(plans, "items", "WS", "WS-0006.md"), item("WS-0006", "draft"));
  writeFileSync(join(plans, "items", "WS", "WS-0007.md"), item("WS-0007", "draft"));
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

describe("advise (TE-0362)", () => {
  it("refuses calls without a session, with bad args and on unknown items", async () => {
    expect((await call("POST", "/agent/advise/WS-0001", { body: {} })).status).toBe(401);
    const t = await hello("prober");
    // missing fields and an out-of-enum risk are usage errors
    for (const body of [
      {},
      { action: "accept" },
      { action: "accept", plain: "p", reason: "r", risk: "wild" },
    ]) {
      const r = await adviceOn(t, "WS-0001", body);
      expect(r.status).toBe(400);
      expect(r.text).toContain("ERROR USAGE");
    }
    expect(
      (await adviceOn(t, "WS-9999", { action: "drop", plain: "p", reason: "r", risk: "low" }))
        .status,
    ).toBe(404);
  });

  it("a non-admitted action is refused — the reply names the admitted ones", async () => {
    const t = await hello("prober2");
    // WS-0001 is ready: accept only exists on in_review
    const r = await adviceOn(t, "WS-0001", {
      action: "accept",
      plain: "ship it",
      reason: "looks done",
      risk: "low",
    });
    expect(r.status).toBe(403);
    expect(r.text).toContain("not admitted");
    expect(r.text).toContain("admitted:");
    // and it names actions that ARE admitted on a ready item
    expect(r.text).toMatch(/admitted: .*(hold|drop|complete)/);
    expect(existsSync(join(plans, "advice"))).toBe(false);
  });

  it("stores a recommendation, refuses the submitter, and drops the record once the item moves", async () => {
    // worker (model coder-a) claims and submits WS-0002 → in_review
    const worker = await hello("worker", "coder-a");
    expect((await call("POST", "/agent/claim/WS-0002", { token: worker })).text).toMatch(
      /^claimed/,
    );
    const sub = await call("POST", "/agent/submit/WS-0002", {
      token: worker,
      body: { what: "did the task", how: "ran the steps", tests: "1 passed" },
    });
    expect(sub.text).toMatch(/^in_review/);

    // the submitter may not advise on its own submission — same rule as review
    const own = await adviceOn(worker, "WS-0002", {
      action: "accept",
      plain: "ship it",
      reason: "it works",
      risk: "low",
    });
    expect(own.status).toBe(403);
    expect(own.text).toContain("different model");
    // nor may a second session of the same model
    const same = await hello("twin", "coder-a");
    expect(
      (
        await adviceOn(same, "WS-0002", {
          action: "accept",
          plain: "ship it",
          reason: "it works",
          risk: "low",
        })
      ).status,
    ).toBe(403);

    // a different model advises → the record lands at advice/<machine>/<ID>.json
    const advisor = await hello("advisor", "coder-b");
    const ok = await adviceOn(advisor, "WS-0002", {
      action: "accept",
      plain: "ship it",
      reason: "tests pass and acceptance is met",
      risk: "low",
    });
    expect(ok.status).toBe(200);
    expect(ok.text.trim()).toBe("advised WS-0002: accept");
    const recPath = join(plans, "advice", "test", "WS-0002.json");
    expect(existsSync(recPath)).toBe(true);
    const rec = JSON.parse(readFileSync(recPath, "utf8"));
    expect(rec).toMatchObject({
      item: "WS-0002",
      action: "accept",
      plain: "ship it",
      reason: "tests pass and acceptance is met",
      risk: "low",
      machine: "test",
      model: "coder-b",
      status: "in_review",
    });

    // GET /api/advice folds it under the recommended action
    const grouped = (await (await api("/api/advice")).json()) as Record<
      string,
      Array<{ item: string; action: string }>
    >;
    expect(grouped.accept?.map((r) => r.item)).toEqual(["WS-0002"]);

    // a newer record from the same machine replaces the file — never a second file
    const again = await adviceOn(advisor, "WS-0002", {
      action: "reject",
      plain: "send it back",
      reason: "a test is missing",
      risk: "medium",
    });
    expect(again.status).toBe(200);
    expect(JSON.parse(readFileSync(recPath, "utf8")).action).toBe("reject");
    const regrouped = (await (await api("/api/advice")).json()) as Record<
      string,
      Array<{ item: string }>
    >;
    expect(regrouped.reject?.map((r) => r.item)).toEqual(["WS-0002"]);
    expect(regrouped.accept).toBeUndefined();

    // the human bounces the item — status+version move, the record is stale
    await ops().reject("WS-0002", "not yet");
    expect(await ops().adviceFor("WS-0002")).toBeUndefined();
    const after = (await (await api("/api/advice")).json()) as Record<string, unknown[]>;
    expect(Object.values(after).flat()).toHaveLength(0);
    // the file stays on disk — evidence, not authority (SC-08)
    expect(existsSync(recPath)).toBe(true);
  });

  it("advise answer needs the picked option; word-limit overflow warns", async () => {
    const t = await hello("answerer", "coder-c");
    const noOption = await adviceOn(t, "WS-0009", {
      action: "answer",
      plain: "pick one",
      reason: "a is safer",
      risk: "low",
    });
    expect(noOption.status).toBe(400);
    expect(noOption.text).toContain("option");

    const ok = await adviceOn(t, "WS-0009", {
      action: "answer",
      plain: "answer b",
      reason: "a is the slower path",
      risk: "medium",
      option: "b",
    });
    expect(ok.status).toBe(200);
    const rec = JSON.parse(readFileSync(join(plans, "advice", "test", "WS-0009.json"), "utf8"));
    expect(rec).toMatchObject({ item: "WS-0009", action: "answer", option: "b" });
    const grouped = (await (await api("/api/advice")).json()) as Record<
      string,
      Array<{ item: string }>
    >;
    expect(grouped.answer?.map((r) => r.item)).toEqual(["WS-0009"]);

    // over the 30-word limit (+slack) the write still lands — with a warn line
    const long = Array.from({ length: 50 }, (_, i) => `w${i}`).join(" ");
    const warned = await adviceOn(t, "WS-0009", {
      action: "answer",
      plain: long,
      reason: "r",
      risk: "low",
      option: "a",
    });
    expect(warned.status).toBe(200);
    expect(warned.text).toContain("warn: advise.plain");
  });
});

describe("advice outcomes (TE-0368)", () => {
  // claim + submit puts the item in_review; a different model then advises
  async function toReview(id: string, workerModel = "coder-a") {
    const w = await hello(`w-${id.toLowerCase()}`, workerModel);
    expect((await call("POST", `/agent/claim/${id}`, { token: w })).text).toMatch(
      /^claimed/,
    );
    const sub = await call("POST", `/agent/submit/${id}`, {
      token: w,
      body: { what: "did the task", how: "ran the steps", tests: "1 passed" },
    });
    expect(sub.text).toMatch(/^in_review/);
  }

  const trust = async () =>
    (await (await api("/api/advice/trust")).json()) as {
      action: string;
      item_type: string;
      tier: string;
      project: string;
      risk: string;
      followed: number;
      overridden: number;
      run: number;
    }[];

  const outcomeEvents = (id: string) => {
    const dir = join(plans, "events", "test");
    if (!existsSync(dir)) return [] as Record<string, unknown>[];
    const out: Record<string, unknown>[] = [];
    for (const f of readdirSync(dir)) {
      for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
        if (!line.trim()) continue;
        const e = JSON.parse(line) as Record<string, unknown>;
        if (e.item === id && e.action === "advice_outcome") out.push(e);
      }
    }
    return out;
  };

  it("an accept on advised accept records followed; a reject on the same advice records overridden", async () => {
    // WS-0003: the advisor recommends accept and the human accepts → followed
    await toReview("WS-0003");
    const adv3 = await hello("adv-3", "coder-b");
    expect(
      (
        await adviceOn(adv3, "WS-0003", {
          action: "accept",
          plain: "ship it",
          reason: "it works",
          risk: "low",
        })
      ).status,
    ).toBe(200);
    expect((await api("/api/items/WS-0003/accept", { method: "POST" })).status).toBe(200);
    let evs = outcomeEvents("WS-0003");
    expect(evs).toHaveLength(1);
    expect(evs[0].actor).toBe("human");
    expect((evs[0].data as { advice: Record<string, unknown> }).advice).toMatchObject({
      action: "accept",
      applied: "accept",
      outcome: "followed",
      risk: "low",
      item_type: "task",
    });

    // WS-0004: the advisor recommends accept and the human rejects → overridden
    await toReview("WS-0004");
    const adv4 = await hello("adv-4", "coder-b");
    expect(
      (
        await adviceOn(adv4, "WS-0004", {
          action: "accept",
          plain: "ship it",
          reason: "looks done",
          risk: "medium",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api("/api/items/WS-0004/reject", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "not yet" }),
        })
      ).status,
    ).toBe(200);
    evs = outcomeEvents("WS-0004");
    expect(evs).toHaveLength(1);
    expect((evs[0].data as { advice: Record<string, unknown> }).advice).toMatchObject({
      action: "accept",
      applied: "reject",
      outcome: "overridden",
      risk: "medium",
    });

    // WS-0005: an accept with no current advice records neither
    await toReview("WS-0005");
    expect((await api("/api/items/WS-0005/accept", { method: "POST" })).status).toBe(200);
    expect(outcomeEvents("WS-0005")).toHaveLength(0);

    // GET /api/advice/trust folds the same events: followed, overridden and
    // the current run per advice type
    const rows = await trust();
    const low = rows.find((r) => r.action === "accept" && r.risk === "low")!;
    expect(low).toMatchObject({ item_type: "task", followed: 1, overridden: 0, run: 1 });
    const med = rows.find((r) => r.action === "accept" && r.risk === "medium")!;
    expect(med).toMatchObject({ followed: 0, overridden: 1, run: 0 });
  });

  it("a batch action records one outcome for each item", async () => {
    for (const id of ["WS-0006", "WS-0007"]) {
      const a = await hello(`adv-${id.toLowerCase()}`, "coder-c");
      expect(
        (
          await adviceOn(a, id, {
            action: "approve_plan",
            plain: "ready to go",
            reason: "scoped",
            risk: "low",
          })
        ).status,
      ).toBe(200);
    }
    const r = await api("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "approve", ids: ["WS-0006", "WS-0007"] }),
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { done: string[] };
    expect(body.done.sort()).toEqual(["WS-0006", "WS-0007"]);
    expect(outcomeEvents("WS-0006")).toHaveLength(1);
    expect(outcomeEvents("WS-0007")).toHaveLength(1);
    const row = (await trust()).find((x) => x.action === "approve_plan")!;
    expect(row).toMatchObject({ followed: 2, overridden: 0, run: 2 });
  });

  it("the counts come from the events — a fresh replay gives the same rows", async () => {
    // the endpoint itself replays the log every call, so this is what a
    // daemon restart re-derives: same rows, nothing stored
    const { readAllEvents } = await import("../../core/events/log.js");
    const { deriveAdviceTrust } = await import("../../core/metrics/metrics.js");
    const replayed = deriveAdviceTrust(
      (await readAllEvents(join(plans, "events"))).events,
    );
    expect(replayed).toEqual(await trust());
  });
});
