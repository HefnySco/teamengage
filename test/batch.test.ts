import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";

/**
 * TEO-0015 (DISC-26) — the batch record end to end: an agent proposes the
 * night's chosen items with a reason each, one live batch per workspace,
 * bad seeds refused by name, the human seat confirms (a session only with
 * the human's recorded words), edits membership with a history entry per
 * change, and closes with the reason recorded. A batch never writes an
 * item — the item files keep their bytes through the whole lifecycle.
 */

let home: string;
let root: string;
let plans: string;
let daemon: DaemonHandle;

const itemText = (id: string, type: string, status: string) => `---
id: ${id}
type: ${type}
title: ${id} title
status: ${status}
version: 1
---

## Summary
${id} summary.

## Acceptance
- [ ] it works
`;

function itemFile(id: string, type: string, status: string) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(join(plans, "items", prefix, `${id}.md`), itemText(id, type, status));
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${daemon.url}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
const get = (path: string) =>
  fetch(`${daemon.url}${path}`, { headers: { authorization: `Bearer ${daemon.token}` } });

const errText = async (res: Response) => {
  const j = (await res.json()) as { error?: string; message?: string };
  return `${j.error ?? ""} ${j.message ?? ""}`;
};

const seeds = (ids: string[]) => ids.map((id) => ({ id, reason: `${id} runs tonight` }));
const endRules = { on_empty: true };

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-batch-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage]\n",
  );
  itemFile("WS-0001", "task", "ready");
  itemFile("WS-0002", "task", "ready");
  itemFile("WS-0003", "task", "done");
  itemFile("WS-0004", "task", "ready");
  itemFile("WS-0005", "epic", "ready");
  itemFile("WS-0006", "idea", "ready");
  itemFile("WS-0007", "discussion", "ready");

  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
  ] as const)
    execFileSync("git", [...args], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("TEO-0015 — seed validation refuses what cannot run, naming it", () => {
  it("a seed that does not exist is refused and the reply names it", async () => {
    const r = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0001", "WS-9999"]), end_rules: endRules });
    expect(r.status).toBe(400);
    const text = await errText(r);
    expect(text).toContain("WS-9999");
  });

  it("a done seed is refused and the reply names it", async () => {
    const r = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0003"]), end_rules: endRules });
    expect(r.status).toBe(400);
    const text = await errText(r);
    expect(text).toContain("WS-0003");
  });

  it.each([
    ["WS-0005", "epic"],
    ["WS-0006", "idea"],
    ["WS-0007", "discussion"],
  ])("a seed of type %s (%s) is refused and the reply names it", async (id, type) => {
    const r = await post("/api/batches?ws=ws", { seeds: seeds([id]), end_rules: endRules });
    expect(r.status).toBe(400);
    const text = await errText(r);
    expect(text).toContain(id);
    expect(text).toContain(type);
  });

  it("no batch file exists after the refusals", async () => {
    const r = await get("/api/batches?ws=ws");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { batches: unknown[] };
    expect(body.batches).toEqual([]);
  });

  it("an empty seed list, a missing on_empty and a bad until are refused", async () => {
    const empty = await post("/api/batches?ws=ws", { seeds: [], end_rules: endRules });
    expect(empty.status).toBe(400);
    const noOnEmpty = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0001"]), end_rules: {} });
    expect(noOnEmpty.status).toBe(400);
    const badUntil = await post("/api/batches?ws=ws", {
      seeds: seeds(["WS-0001"]),
      end_rules: { on_empty: false, until: "not-a-date" },
    });
    expect(badUntil.status).toBe(400);
    expect(await errText(badUntil)).toContain("until");
  });

  it("a seed named twice is refused", async () => {
    const r = await post("/api/batches?ws=ws", {
      seeds: [...seeds(["WS-0001"]), { id: "ws-0001", reason: "again" }],
      end_rules: endRules,
    });
    expect(r.status).toBe(400);
    expect(await errText(r)).toContain("WS-0001");
  });
});

describe("TEO-0015 — propose, confirm, members, close", () => {
  let itemBytesBefore: string;

  it("POST /api/batches creates a proposed batch and the reply gives the B-NNNN id", async () => {
    itemBytesBefore = readFileSync(join(plans, "items", "WS", "WS-0001.md"), "utf8");
    const r = await post(
      "/api/batches?ws=ws",
      { seeds: seeds(["WS-0001", "WS-0002"]), end_rules: endRules },
      { "x-te-session": "agent-session-1" },
    );
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      batch: {
        id: string;
        state: string;
        seeds: Array<{ id: string; reason: string }>;
        members: Array<{ id: string; kind: string; depth: number }>;
        end_rules: { on_empty: boolean };
        limits: { max_grown: number; max_depth: number };
      };
    };
    expect(body.batch.id).toBe("B-0001");
    expect(body.batch.state).toBe("proposed");
    expect(body.batch.seeds.map((s) => s.id)).toEqual(["WS-0001", "WS-0002"]);
    expect(body.batch.seeds[0].reason).toBe("WS-0001 runs tonight");
    expect(body.batch.members.length).toBe(2);
    expect(body.batch.members[0].kind).toBe("seed");
    expect(body.batch.members[0].depth).toBe(0);
    expect(body.batch.end_rules.on_empty).toBe(true);
    expect(body.batch.limits).toEqual({ max_grown: 10, max_depth: 2 });
  });

  it("a second propose while one is proposed is refused naming the batch that exists", async () => {
    const r = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0004"]), end_rules: endRules });
    expect(r.status).toBe(409);
    const text = await errText(r);
    expect(text).toContain("B-0001");
  });

  it("an agent session without the human's words cannot confirm", async () => {
    const r = await post("/api/batches/B-0001/confirm?ws=ws", {}, { "x-te-session": "agent-session-1" });
    expect(r.status).toBe(403);
    expect(await errText(r)).toContain("words");
  });

  it("a seat session confirms with the human's words and the record keeps them", async () => {
    const r = await post(
      "/api/batches/B-0001/confirm?ws=ws",
      { words: "run these two tonight, the phone tasks wait" },
      { "x-te-session": "agent-session-1" },
    );
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      batch: { state: string; human_words?: string; confirmed_by?: { session: string } };
    };
    expect(body.batch.state).toBe("open");
    expect(body.batch.human_words).toBe("run these two tonight, the phone tasks wait");
    expect(body.batch.confirmed_by?.session).toBe("agent-session-1");
  });

  it("a second propose while one is open is refused naming it", async () => {
    const r = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0004"]), end_rules: endRules });
    expect(r.status).toBe(409);
    expect(await errText(r)).toContain("B-0001");
  });

  it("an agent session cannot add or remove a member", async () => {
    const r = await post(
      "/api/batches/B-0001/members?ws=ws",
      { op: "add", id: "WS-0004", reason: "joins the night" },
      { "x-te-session": "agent-session-1" },
    );
    expect(r.status).toBe(403);
  });

  it("the human seat adds a member — one history entry records it", async () => {
    const r = await post("/api/batches/B-0001/members?ws=ws", {
      op: "add",
      id: "WS-0004",
      reason: "joins the night",
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      batch: {
        members: Array<{ id: string; kind: string; reason: string }>;
        history: Array<{ action: string; member: string; reason?: string }>;
      };
    };
    expect(body.batch.members.map((m) => m.id)).toEqual(["WS-0001", "WS-0002", "WS-0004"]);
    expect(body.batch.members[2].kind).toBe("seed");
    expect(body.batch.history.length).toBe(1);
    expect(body.batch.history[0].action).toBe("add");
    expect(body.batch.history[0].member).toBe("WS-0004");
    expect(body.batch.history[0].reason).toBe("joins the night");
  });

  it("a duplicate add is refused, and an add of a done item names it", async () => {
    const dup = await post("/api/batches/B-0001/members?ws=ws", {
      op: "add",
      id: "WS-0004",
      reason: "again",
    });
    expect(dup.status).toBe(409);
    const done = await post("/api/batches/B-0001/members?ws=ws", {
      op: "add",
      id: "WS-0003",
      reason: "done item",
    });
    expect(done.status).toBe(400);
    expect(await errText(done)).toContain("WS-0003");
  });

  it("the human seat removes a member — one history entry records it", async () => {
    const r = await post("/api/batches/B-0001/members?ws=ws", {
      op: "remove",
      id: "WS-0004",
      reason: "needs the phone after all",
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      batch: {
        members: Array<{ id: string }>;
        history: Array<{ action: string; member: string; reason?: string }>;
      };
    };
    expect(body.batch.members.map((m) => m.id)).toEqual(["WS-0001", "WS-0002"]);
    expect(body.batch.history.length).toBe(2);
    expect(body.batch.history[1].action).toBe("remove");
    expect(body.batch.history[1].member).toBe("WS-0004");
    expect(body.batch.history[1].reason).toBe("needs the phone after all");
  });

  it("removing a member the batch does not hold is a 404", async () => {
    const r = await post("/api/batches/B-0001/members?ws=ws", { op: "remove", id: "WS-0004" });
    expect(r.status).toBe(404);
  });

  it("an agent session cannot close the batch", async () => {
    const r = await post("/api/batches/B-0001/close?ws=ws", {}, { "x-te-session": "agent-session-1" });
    expect(r.status).toBe(403);
  });

  it("close moves open to closed and records the reason", async () => {
    const r = await post("/api/batches/B-0001/close?ws=ws", { reason: "manual" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      batch: { state: string; closed_reason?: string; closed_at?: string };
    };
    expect(body.batch.state).toBe("closed");
    expect(body.batch.closed_reason).toBe("manual");
    expect(body.batch.closed_at).toBeDefined();
  });

  it("the batch never changed an item — the file keeps its bytes and its status", async () => {
    expect(readFileSync(join(plans, "items", "WS", "WS-0001.md"), "utf8")).toBe(itemBytesBefore);
    const r = await get("/api/items/WS-0001?ws=ws");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { item: { meta: { status: string; parent?: string } } };
    expect(body.item.meta.status).toBe("ready");
  });

  it("a closed batch stays readable at GET /api/batches/:id, in any case", async () => {
    for (const id of ["B-0001", "b-0001"]) {
      const r = await get(`/api/batches/${id}?ws=ws`);
      expect(r.status).toBe(200);
      const body = (await r.json()) as { id: string; state: string };
      expect(body.id).toBe("B-0001");
      expect(body.state).toBe("closed");
    }
  });
});

describe("TEO-0015 — the slot frees at close, the list reads newest first", () => {
  it("a new propose works once the live batch is closed", async () => {
    const r = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0004"]), end_rules: endRules });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { batch: { id: string } };
    expect(body.batch.id).toBe("B-0002");
  });

  it("the human confirms directly — no session, no words needed", async () => {
    const r = await post("/api/batches/B-0002/confirm?ws=ws", {});
    expect(r.status).toBe(200);
    const body = (await r.json()) as { batch: { state: string; human_words?: string } };
    expect(body.batch.state).toBe("open");
    expect(body.batch.human_words).toBeUndefined();
  });

  it("close records a non-manual reason, case-converted", async () => {
    const r = await post("/api/batches/B-0002/close?ws=ws", { reason: "UNTIL" });
    expect(r.status).toBe(200);
    const body = (await r.json()) as { batch: { state: string; closed_reason?: string } };
    expect(body.batch.state).toBe("closed");
    expect(body.batch.closed_reason).toBe("until");
  });

  it("GET /api/batches lists every batch, newest first", async () => {
    const r = await get("/api/batches?ws=ws");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { batches: Array<{ id: string; state: string }> };
    expect(body.batches.map((b) => b.id)).toEqual(["B-0002", "B-0001"]);
    expect(body.batches.every((b) => b.state === "closed")).toBe(true);
  });

  it("end rules and limits round-trip with their values", async () => {
    const r = await post("/api/batches?ws=ws", {
      seeds: seeds(["WS-0001"]),
      end_rules: { on_empty: false, until: "2026-12-24T06:00:00.000Z", max_failures: 3, max_questions: 2 },
      limits: { max_grown: 5, max_depth: 1 },
    });
    expect(r.status).toBe(200);
    const body = (await r.json()) as {
      batch: {
        id: string;
        end_rules: { until?: string; on_empty: boolean; max_failures?: number; max_questions?: number };
        limits: { max_grown: number; max_depth: number };
      };
    };
    expect(body.batch.end_rules).toEqual({
      on_empty: false,
      until: "2026-12-24T06:00:00.000Z",
      max_failures: 3,
      max_questions: 2,
    });
    expect(body.batch.limits).toEqual({ max_grown: 5, max_depth: 1 });
    const close = await post(`/api/batches/${body.batch.id}/close?ws=ws`, {});
    expect(close.status).toBe(200);
  });

  it("a close reason outside the enum is refused", async () => {
    const propose = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0001"]), end_rules: endRules });
    expect(propose.status).toBe(200);
    const created = (await propose.json()) as { batch: { id: string } };
    const r = await post(`/api/batches/${created.batch.id}/close?ws=ws`, { reason: "bored" });
    expect(r.status).toBe(400);
    const text = await errText(r);
    expect(text).toContain("bored");
    const ok = await post(`/api/batches/${created.batch.id}/close?ws=ws`, {});
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { batch: { closed_reason?: string } };
    expect(body.batch.closed_reason).toBe("manual");
  });

  it("an unwanted proposal leaves the live slot through close", async () => {
    const propose = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0001"]), end_rules: endRules });
    expect(propose.status).toBe(200);
    const created = (await propose.json()) as { batch: { id: string } };
    const close = await post(`/api/batches/${created.batch.id}/close?ws=ws`, {});
    expect(close.status).toBe(200);
    const closed = (await close.json()) as { batch: { state: string } };
    expect(closed.batch.state).toBe("closed");
    // the slot is free again — a new proposal is accepted at once
    const next = await post("/api/batches?ws=ws", { seeds: seeds(["WS-0002"]), end_rules: endRules });
    expect(next.status).toBe(200);
    const nextId = ((await next.json()) as { batch: { id: string } }).batch.id;
    await post(`/api/batches/${nextId}/close?ws=ws`, {});
  });

  it("confirm of a closed batch is a conflict, and an unknown batch is a 404", async () => {
    const conflict = await post("/api/batches/B-0001/confirm?ws=ws", {});
    expect(conflict.status).toBe(409);
    const missing = await get("/api/batches/B-9999?ws=ws");
    expect(missing.status).toBe(404);
  });
});
