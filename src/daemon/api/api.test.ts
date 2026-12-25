import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import Fastify from "fastify";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, utimesSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";
import { WorkspaceOps } from "./ops.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus, registerEventRoutes, eventId } from "./events.js";
import { registerApiRoutes, daemonRestartDeps, softKillLine, softKillScopeArgs } from "./api.js";
import { registerAgentRoutes } from "../../agent/http.js";
import type { Event } from "../../core/model/event.js";
import { NotFoundError } from "../../core/model/errors.js";

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;
// pids this file spawned — the ws dispatcher's discoverOrphans scan is
// scoped to them so a foreign suite's marked stray cannot be adopted
const ownAgentPids = new Set<number>();

function item(id: string, status = "draft", extra = "", body = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}## Summary\n${id}\n`;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-api-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: . }\n",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001", "ready", "targets: [\"@self:src/a.ts\"]\n", "**Touches:** self: src/a.ts\n"));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), item("WS-0002", "ready", "targets: [\"@self:src/a.ts\"]\n", "**Touches:** self: src/a.ts\n"));
  writeFileSync(join(plans, "items", "WS", "WS-0003.md"), item("WS-0003"));
  writeFileSync(
    join(plans, "items", "WS", "WS-0009.md"),
    item("WS-0009", "waiting", "question:\n  text: which?\n  options: [a, b]\n  asked_by: x\n  asked_at: 2026-10-10T00:00:00Z\n"),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0010.md"),
    item("WS-0010", "ready", "question:\n  text: widen?\n  options: [yes, no]\n  asked_by: x\n  asked_at: 2026-10-10T00:00:00Z\n"),
  );
  writeFileSync(join(plans, "items", "WS", "WS-0011.md"), item("WS-0011"));
  // TE-0285 mail fixtures — 0020 claimed+spoken to, 0021 unclaimed at tell time,
  // 0023 handed over while a delivered message is still open
  writeFileSync(join(plans, "items", "WS", "WS-0020.md"), item("WS-0020", "ready"));
  writeFileSync(join(plans, "items", "WS", "WS-0021.md"), item("WS-0021", "ready"));
  writeFileSync(join(plans, "items", "WS", "WS-0022.md"), item("WS-0022", "ready"));
  writeFileSync(join(plans, "items", "WS", "WS-0023.md"), item("WS-0023", "ready"));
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
  const { Dispatcher, scanProcesses } = await import("../dispatch/dispatch.js");
  const wsDispatcher = new Dispatcher(ctx.workspaces.get("ws")!, ctx.sessions, home);
  // TE-0682: registerApiRoutes' deferred boot scan — and the boot-scan
  // test's second registerApiRoutes — run discoverOrphans over the real
  // /proc. Under a parallel parity run another suite's marked stray (a
  // dispatch test's `sleep 30` child carrying TE_ITEM=WS-0001) matches
  // this fixture and gets adopted, logging dispatch_discover/reaped into
  // status events. Scope the scan to processes this file spawned; the
  // suite's only real adoption runs on ws2's own dispatcher.
  type DiscoverOrphansOpts = Parameters<Dispatcher["discoverOrphans"]>[0];
  const realDiscoverOrphans = wsDispatcher.discoverOrphans.bind(wsDispatcher);
  wsDispatcher.discoverOrphans = (opts: DiscoverOrphansOpts = {}) =>
    realDiscoverOrphans({
      ...opts,
      scan: opts?.scan ?? (() => scanProcesses().filter((p) => ownAgentPids.has(p.pid))),
    });
  ctx.dispatchers = new Map([["ws", wsDispatcher]]);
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

describe("REST API (DM-0005)", () => {
  it("lists items with derived flags", async () => {
    const res = await api("/api/items?status=ready");
    expect(res.status).toBe(200);
    const items = (await res.json()) as Array<{ id: string; ready: boolean }>;
    expect(items.map((i) => i.id).sort()).toEqual([
      "WS-0001",
      "WS-0002",
      "WS-0010",
      "WS-0020",
      "WS-0021",
      "WS-0022",
      "WS-0023",
    ]);
  });

  it("items carry the Touches-overlap warning field (GL-0326)", async () => {
    const items = (await (await api("/api/items?status=ready")).json()) as Array<{
      id: string;
      overlap?: { id: string; paths: string[] }[];
    }>;
    const w1 = items.find((i) => i.id === "WS-0001")!;
    expect(w1.overlap).toEqual([{ id: "WS-0002", paths: ["self: src/a.ts"] }]);
    const w2 = items.find((i) => i.id === "WS-0002")!;
    expect(w2.overlap).toEqual([{ id: "WS-0001", paths: ["self: src/a.ts"] }]);
  });

  it("rejects unauthenticated requests", async () => {
    const res = await fetch(`${daemon.url}/api/items`);
    expect(res.status).toBe(401);
  });

  it("brief resolves dep outcomes and target resources", async () => {
    const res = await api("/api/items/WS-0001");
    expect(res.status).toBe(200);
    const b = (await res.json()) as {
      item: { meta: { id: string } };
      targets: Array<{ ref: string; kind: string }>;
    };
    expect(b.item.meta.id).toBe("WS-0001");
    expect(b.targets[0].kind).toBe("git");
  });

  it("brief carries this machine and evidence record provenance (TE-0722)", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "Evidence provenance fixture" }], human);
    const evidence_file = join(plans, store.idx.get(ids[0])!.path);
    writeFileSync(
      evidence_file,
      `${readFileSync(evidence_file, "utf8")}\n## Evidence\n` +
        "- tests: results under var/results/harbor/index.html <!-- te:rec 2026-12-01T00:00:00Z reviewer@harbor#aa harbor commit:abc1234 -->\n" +
        "- tests: an older note with no provenance\n",
    );
    await store.idx.upsertFile(evidence_file);
    const brief = (await (await api(`/api/items/${ids[0]}`)).json()) as {
      machine: string;
      evidence_records: Array<{ machine: string; session: string; body: string }>;
    };
    expect(brief.machine).toBe("test");
    expect(brief.evidence_records[0]).toMatchObject({
      machine: "harbor",
      session: "reviewer@harbor#aa",
      body: "- tests: results under var/results/harbor/index.html",
    });
    expect(brief.evidence_records[1]).toMatchObject({ machine: "unknown", session: "unknown" });
  });

  it("brief dependents carry titles for the gate sheet (TE-0721)", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "GO gate: rehearse the release" },
        { type: "task", title: "Deploy the release to production", depends_on: ["#0"] },
      ],
      human,
    );
    const brief = (await (await api(`/api/items/${ids[0]}`)).json()) as {
      dependents: Array<{ ref: string; status: string; title?: string }>;
    };
    expect(brief.dependents).toEqual([
      { ref: ids[1], status: "draft", archived: false, title: "Deploy the release to production" },
    ]);
  });

  it("GET /api/items/:id/actions lists the kernel's answer with ui hints (TE-0278)", async () => {
    const res = await api("/api/items/WS-0001/actions");
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{
      action: string;
      call: { type: string };
      ok: boolean;
      reason?: string;
      ui?: Array<{ label?: string; group?: string }>;
    }>;
    // every pack action got an entry, with the representative call attached
    expect(list.length).toBeGreaterThan(10);
    for (const a of list) expect(a.call.type).toBe(a.action);
    const byName = (n: string) => list.filter((a) => a.action === n);
    // a ready unclaimed item: push lever draws, accept refuses with a reason
    const push = byName("dispatch_push").find((a) => a.ui?.length);
    expect(push?.ok).toBe(true);
    expect(push?.ui?.[0]?.group).toBe("dispatch");
    const accept = byName("accept")[0];
    expect(accept.ok).toBe(false);
    expect(accept.reason).toContain("accept");
    // the brief carries the same list for the web action bar
    const b = (await (await api("/api/items/WS-0001")).json()) as { actions: unknown[] };
    expect(Array.isArray(b.actions)).toBe(true);
    expect((b.actions as unknown[]).length).toBe(list.length);
  });

  it("the action names fire through the item routes (TE-0278)", async () => {
    // kernel name → route: approve_plan is the pack's name for POST …/approve
    const res = await api("/api/items/WS-0003/approve_plan", { method: "POST" });
    expect(res.status).toBe(200);
    const it3 = (await (await api("/api/items/WS-0003")).json()) as {
      item: { meta: { status: string } };
    };
    expect(it3.item.meta.status).toBe("ready");
    // undo so later tests see the draft they expect
    await api("/api/items/WS-0003/draft", { method: "POST" });
  });

  it("GET /api/claims serves the live claim records (TE-0266)", async () => {
    // an agent claim: approve the draft, hello, claim through the agent API
    await api("/api/items/WS-0011/approve", { method: "POST" });
    const h = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "claims-probe" }),
    });
    const token = /^token (\S+)/m.exec(await h.text())?.[1];
    expect(token).toBeDefined();
    const c = await fetch(`${daemon.url}/agent/claim/WS-0011`, {
      method: "POST",
      headers: { "x-te-session": token! },
    });
    expect(c.status).toBe(200);
    const claims = (await (await api("/api/claims")).json()) as Array<{
      item: string;
      holder: string;
      actor: string;
      machine: string;
    }>;
    const mine = claims.find((cl) => cl.item === "WS-0011");
    expect(mine, "agent claim missing from /api/claims").toMatchObject({
      actor: "agent",
      machine: "test",
    });
    expect(mine!.holder).toMatch(/^claims-probe@test#[0-9a-f]{4}$/);
    // release → the record leaves the route
    const rel = await fetch(`${daemon.url}/agent/release/WS-0011`, {
      method: "POST",
      headers: { "x-te-session": token! },
    });
    expect(rel.status).toBe(200);
    const after = (await (await api("/api/claims")).json()) as Array<{ item: string }>;
    expect(after.find((cl) => cl.item === "WS-0011")).toBeUndefined();
    // put the draft back — nothing after this test may see it as ready
    await api("/api/items/WS-0011/draft", { method: "POST" });
  });

  it("human actions: approve → reject → drop lifecycle", async () => {
    // WS-0003 draft → ready via approve
    const a = await api("/api/items/WS-0003/approve", { method: "POST" });
    expect(a.status).toBe(200);
    expect(((await a.json()) as { meta: { status: string } }).meta.status).toBe("ready");
    // human claims it, then drops
    await api("/api/items/WS-0003/claim", { method: "POST" });
    const d = await api("/api/items/WS-0003/drop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "nope" }),
    });
    expect(((await d.json()) as { meta: { status: string } }).meta.status).toBe("dropped");
  });

  it("findings + inbox endpoints work", async () => {
    const f = await api("/api/findings");
    expect(f.status).toBe(200);
    const inbox = await api("/api/inbox");
    expect(inbox.status).toBe(200);
    const data = (await inbox.json()) as {
      drafts: string[];
      finding_counts: { total: number; by_kind: Record<string, number>; by_severity: Record<string, number> };
    };
    // TE-0551: the inbox carries finding counts, not the list
    expect(data.finding_counts.total).toBeGreaterThanOrEqual(0);
    expect(Object.values(data.finding_counts.by_kind).reduce((a, b) => a + b, 0)).toBe(
      data.finding_counts.total,
    );
    expect(Object.values(data.finding_counts.by_severity).reduce((a, b) => a + b, 0)).toBe(
      data.finding_counts.total,
    );
  });

  it("TE-0551: /api/findings filters by kind/severity/q and pages with a total", async () => {
    const all = (await (await api("/api/findings")).json()) as Array<{
      kind: string;
      severity: string;
      item?: string;
      path?: string;
      message: string;
    }>;
    expect(Array.isArray(all)).toBe(true);
    const kind = all[0]?.kind ?? "check";
    const sev = all[0]?.severity ?? "warning";
    const byKind = (await (await api(`/api/findings?kind=${kind}`)).json()) as typeof all;
    expect(byKind.length).toBe(all.filter((f) => f.kind === kind).length);
    expect(byKind.every((f) => f.kind === kind)).toBe(true);
    const bySev = (await (await api(`/api/findings?severity=${sev}`)).json()) as typeof all;
    expect(bySev.every((f) => f.severity === sev)).toBe(true);
    // paging: limit+offset answer an envelope with the filtered total
    const page = (await (
      await api("/api/findings?limit=1&offset=0")
    ).json()) as { findings: typeof all; total: number; offset: number; limit: number };
    expect(page.total).toBe(all.length);
    expect(page.findings).toHaveLength(Math.min(1, all.length));
    expect(page.offset).toBe(0);
    const rest = (await (
      await api("/api/findings?limit=500&offset=1")
    ).json()) as { findings: typeof all; total: number };
    expect(rest.total).toBe(all.length);
    expect(page.findings.length + rest.findings.length).toBe(
      Math.min(all.length, 501),
    );
    // q: every word must hit item/path/message/kind
    if (all.length) {
      const word = all[0].message.split(/\s+/).find((w) => w.length > 3)!;
      const hit = (await (await api(`/api/findings?q=${encodeURIComponent(word)}`)).json()) as typeof all;
      expect(hit.length).toBeGreaterThan(0);
      expect(hit.every((f) => `${f.item ?? ""} ${f.path ?? ""} ${f.message} ${f.kind}`.toLowerCase().includes(word.toLowerCase()))).toBe(true);
    }
  });

  it("TE-0551: /api/inbox/counts answers the badge numbers without the payload", async () => {
    const inbox = (await (await api("/api/inbox")).json()) as {
      drafts: unknown[];
      questions: unknown[];
      reviews: unknown[];
      peer_questions?: unknown[];
      attention?: unknown[];
      claims: unknown[];
      drop_flags?: unknown[];
      promotions?: unknown[];
      cards: unknown[];
      finding_counts?: { total: number };
    };
    const counts = (await (await api("/api/inbox/counts")).json()) as Record<string, number>;
    expect(counts.drafts).toBe(inbox.drafts.length);
    expect(counts.questions).toBe(inbox.questions.length);
    expect(counts.reviews).toBe(inbox.reviews.length);
    expect(counts.peer_questions).toBe(inbox.peer_questions?.length ?? 0);
    expect(counts.attention).toBe(inbox.attention?.length ?? 0);
    expect(counts.claims).toBe(inbox.claims.length);
    expect(counts.drop_flags).toBe(inbox.drop_flags?.length ?? 0);
    expect(counts.promotions).toBe(inbox.promotions?.length ?? 0);
    expect(counts.cards).toBe(inbox.cards.length);
    // the findings count matches the inbox's finding_counts.total
    if (inbox.finding_counts) expect(counts.findings).toBe(inbox.finding_counts.total);
  });

  it("TE-0363: /api/inbox returns one decision card per draft, question, review and drop flag", async () => {
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const store = wsr.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "card draft" },
        { type: "task", title: "card question" },
        { type: "task", title: "card review" },
        { type: "task", title: "card flag" },
      ],
      human,
    );
    const [draftId, questionId, reviewId, flagId] = ids;
    // a question and a submission both need a live claim on a ready item
    await ops.approve(questionId);
    const asker = ctx.sessions.hello("card-asker");
    await ops.claim(questionId, asker);
    await ops.ask(questionId, asker, "keep the flag?", ["yes", "no"]);
    await ops.approve(reviewId);
    const coder = ctx.sessions.hello("card-coder");
    await ops.claim(reviewId, coder);
    await ops.submit(reviewId, coder, { summary: "the work is done and tested" });
    const flagger = ctx.sessions.hello("card-flagger");
    await ops.flagDrop(flagId, flagger, "superseded");

    const data = (await (await api("/api/inbox")).json()) as {
      drafts: string[];
      questions: Array<{ id: string }>;
      reviews: string[];
      drop_flags: Array<{ id: string }>;
      cards: Array<{
        id: string;
        kind: string;
        plain: string;
        recommendation: string;
        source: string;
        action?: string;
      }>;
    };
    // one card per entry of the four decide lists — each with a plain line
    const want = [
      ...data.drafts.map((id) => `draft:${id}`),
      ...data.questions.map((q) => `question:${q.id}`),
      ...data.reviews.map((id) => `review:${id}`),
      ...data.drop_flags.map((f) => `drop_flag:${f.id}`),
    ].sort();
    expect(data.cards.map((c) => `${c.kind}:${c.id}`).sort()).toEqual(want);
    for (const c of data.cards) expect(c.plain.trim().length).toBeGreaterThan(0);
    // the fresh entries: title as plain, 'no advice yet', no action button
    const card = (id: string, kind: string) =>
      data.cards.find((c) => c.id === id && c.kind === kind)!;
    expect(card(draftId, "draft")).toMatchObject({ plain: "card draft", source: "none" });
    expect(card(draftId, "draft").action).toBeUndefined();
    expect(card(questionId, "question").recommendation).toBe("no advice yet");
    // the submitted item's card reads its For-the-human summary line
    expect(card(reviewId, "review").plain).toBe("the work is done and tested");
    expect(card(flagId, "drop_flag").source).toBe("none");

    // a current advice record feeds the card: plain line, action, risk, source
    const meta = store.idx.get(draftId)!.meta;
    mkdirSync(join(plans, "advice", "test"), { recursive: true });
    writeFileSync(
      join(plans, "advice", "test", `${draftId}.json`),
      JSON.stringify({
        item: draftId,
        action: "approve_plan",
        plain: "approve it — the scope is small",
        reason: "low risk change",
        risk: "low",
        by: "card-asker@test",
        machine: "test",
        at: "2026-10-10T00:00:00Z",
        status: meta.status,
        version: meta.version,
      }),
    );
    const advised = (await (await api("/api/inbox")).json()) as {
      cards: Array<{ id: string; kind: string; plain: string; source: string; action?: string; risk?: string }>;
    };
    const ac = advised.cards.find((c) => c.id === draftId && c.kind === "draft")!;
    expect(ac).toMatchObject({
      source: "advice",
      action: "approve_plan",
      risk: "low",
      plain: "approve it — the scope is small",
    });
  });

  it("404 for unknown items, 409 on CAS-ish conflicts", async () => {
    const res = await api("/api/items/WS-9999/approve", { method: "POST" });
    expect(res.status).toBe(404);
  });
});

describe("SSE event stream (DM-0006)", () => {
  it("streams committed events with resumable ids", async () => {
    // connect an SSE client
    const ctrl = new AbortController();
    const res = await api("/events", { signal: ctrl.signal });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const read = async (ms = 3000): Promise<string> => {
      let buf = "";
      const t = setTimeout(() => ctrl.abort(), ms);
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value);
          if (buf.includes("\n\n") && buf.includes("data:")) {
            clearTimeout(t);
            return buf;
          }
        }
      } finally {
        clearTimeout(t);
      }
      return buf;
    };

    // first frame is the retry directive — drain one chunk
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("retry:");

    // trigger a mutation → event is pushed
    await api("/api/items/WS-0001/claim", { method: "POST" });
    const frame = await read();
    const m = /id: (.+)\ndata: (.+)/.exec(frame);
    expect(m).not.toBeNull();
    const ev = JSON.parse(m![2]) as Event;
    expect(ev.item).toBe("WS-0001");
    ctrl.abort();

    // reconnect with Last-Event-ID → only newer events replay
    const ctrl2 = new AbortController();
    const res2 = await api("/events", {
      signal: ctrl2.signal,
      headers: { "last-event-id": m![1] },
    });
    const reader2 = res2.body!.getReader();
    let replay = "";
    const collect = (async () => {
      const deadline = Date.now() + 10_000;
      try {
        for (;;) {
          const { done, value } = await reader2.read();
          if (done) break;
          replay += decoder.decode(value);
          // wait for the state under check — under suite load the release
          // event can take well over the old fixed 800 ms window
          if (replay.includes('"release"') || Date.now() >= deadline) break;
        }
      } catch {
        /* aborted */
      }
    })();
    const abortTimer = setTimeout(() => ctrl2.abort(), 10_000);
    await api("/api/items/WS-0001/release", { method: "POST" });
    await collect;
    clearTimeout(abortTimer);
    // contains the new release event but not the old claim one
    expect(replay).toContain('"release"');
    ctrl2.abort();
  });

  it("multiple clients each receive the same events", async () => {
    const c1 = new AbortController();
    const c2 = new AbortController();
    const [r1, r2] = await Promise.all([
      api("/events", { signal: c1.signal }),
      api("/events", { signal: c2.signal }),
    ]);
    const read1 = r1.body!.getReader();
    const read2 = r2.body!.getReader();
    // drain the retry frame
    await Promise.all([read1.read(), read2.read()]);
    await api("/api/items/WS-0002/claim", { method: "POST" });
    const [v1, v2] = await Promise.all([read1.read(), read2.read()]);
    const t1 = new TextDecoder().decode(v1.value);
    const t2 = new TextDecoder().decode(v2.value);
    expect(t1).toContain("WS-0002");
    expect(t2).toContain("WS-0002");
    c1.abort();
    c2.abort();
  });
});

describe("event ids", () => {
  it("are stable and ordered by machine|ts|seq", () => {
    const e = { machine: "m1", ts: "2026-01-01T00:00:00Z", seq: 3 } as Event;
    expect(eventId(e)).toBe("m1|2026-01-01T00:00:00Z|3");
  });
});

describe("import route (IM-0001)", () => {
  it("subfolder import, then its parent: same files are not imported twice", async () => {
    const src = join(home, "tasks");
    mkdirSync(join(src, "Phase-5", "Done"), { recursive: true });
    writeFileSync(join(src, "README.md"), "# Roadmap\n\nTop.\n");
    writeFileSync(join(src, "Phase-5", "README.md"), "# Phase 5 index\n\nIdx.\n");
    writeFileSync(join(src, "Phase-5", "Done", "TASK-P5-01-x.md"), "# TASK-P5-01: x\n\nDone.\n");
    const imp = (folder: string, apply: boolean) =>
      api("/api/import", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ folder, apply }),
      }).then((r) => r.json() as Promise<{ count?: number; created?: string[]; preview?: string }>);

    const sub = await imp(join(src, "Phase-5"), true);
    expect(sub.created).toHaveLength(2);
    // keys are absolute, so the parent sees the subfolder's files as done
    const dry = await imp(src, false);
    expect(dry.count).toBe(1);
    expect(dry.preview).toContain("Roadmap");
    expect(dry.preview).not.toContain("Phase 5 index");
    const parent = await imp(src, true);
    expect(parent.created).toHaveLength(1);
    // same-named READMEs in different folders are both kept
    const titles = [...ctx.workspaces.get("ws")!.store.idx.items.values()].map((i) => i.meta.title);
    expect(titles).toContain("Roadmap");
    expect(titles).toContain("Phase 5 index");
  });
});

describe("complete — human marks done from any status", () => {
  it("draft → done, and a claimed item → done with its claim released", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "finished long ago" },
        { type: "task", title: "finished by hand" },
      ],
      human,
    );
    const post = (path: string, body: unknown = {}) =>
      api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const r1 = await post(`/api/items/${ids[0]}/complete`, { note: "already done" });
    expect(r1.status).toBe(200);
    expect(store.idx.get(ids[0])!.meta.status).toBe("done");

    expect((await post(`/api/items/${ids[1]}/approve`)).status).toBe(200);
    expect((await post(`/api/items/${ids[1]}/claim`)).status).toBe(200);
    expect(existsSync(join(plans, "claims", `${ids[1]}.yaml`))).toBe(true);
    expect((await post(`/api/items/${ids[1]}/complete`)).status).toBe(200);
    expect(store.idx.get(ids[1])!.meta.status).toBe("done");
    expect(store.idx.claims.has(ids[1])).toBe(false);
    expect(existsSync(join(plans, "claims", `${ids[1]}.yaml`))).toBe(false);

    // done is terminal for complete
    expect((await post(`/api/items/${ids[1]}/complete`)).status).toBeGreaterThanOrEqual(400);
  });
});

describe("hold / unhold / to draft", () => {
  it("held items leave next and can't be claimed; resume and to-draft work", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "parked" }], human);
    const id = ids[0];
    const post = (path: string, body: unknown = {}) =>
      api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const nextIds = async () =>
      ((await (await api("/api/next?limit=50")).json()) as Array<{ meta: { id: string } }>).map((i) => i.meta.id);

    expect((await post(`/api/items/${id}/approve`)).status).toBe(200);
    expect(await nextIds()).toContain(id);

    expect((await post(`/api/items/${id}/hold`, { reason: "after the release" })).status).toBe(200);
    expect(store.idx.get(id)!.meta.status).toBe("hold");
    expect(await nextIds()).not.toContain(id);
    expect((await post(`/api/items/${id}/claim`)).status).toBeGreaterThanOrEqual(400);
    const held = (await (await api(`/api/items?status=hold`)).json()) as Array<{ id: string; turn: string }>;
    expect(held.find((i) => i.id === id)?.turn).toBe("human");

    expect((await post(`/api/items/${id}/unhold`)).status).toBe(200);
    expect(store.idx.get(id)!.meta.status).toBe("ready");
    expect(await nextIds()).toContain(id);

    expect((await post(`/api/items/${id}/draft`, { reason: "rethink" })).status).toBe(200);
    expect(store.idx.get(id)!.meta.status).toBe("draft");
    expect(store.idx.get(id)!.sections.find((s) => s.heading === "Log")!.body).toMatch(
      /put on hold \(from ready\): after the release[\s\S]*resumed from hold[\s\S]*moved back to draft \(from ready\): rethink/,
    );
  });

  it("a draft or held plan pauses its subtree — claim refused naming the plan, its status and the human step (TE-0754)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "plan gating its parts" }, // 0
        { type: "task", title: "plan part", parent: "#0" }, // 1
        { type: "epic", title: "sub plan", parent: "#0" }, // 2
        { type: "task", title: "deep part", parent: "#2" }, // 3
      ],
      human,
    );
    const [plan, part, sub, deep] = ids;
    const agent = ctx.sessions.hello("pause-agent");

    // ready parts under draft plans — approve_plan has no pause gate, so
    // the parts reach ready while the plans still gate them
    await ops.approve(part);
    await ops.approve(deep);
    expect(store.idx.get(part)!.ready).toBe(false);
    expect(store.idx.get(part)!.paused_by).toBe(plan);
    expect(store.idx.get(part)!.paused_status).toBe("draft");
    // two levels down the nearest draft ancestor is the sub-plan
    expect(store.idx.get(deep)!.paused_by).toBe(sub);

    // claim refuses with the plan id, its status and the human step
    await expect(ops.claim(part, agent)).rejects.toThrow(
      new RegExp(`plan ${plan} is draft — the human must approve the plan first`),
    );
    await expect(ops.claim(deep, agent)).rejects.toThrow(
      new RegExp(`plan ${sub} is draft — the human must approve the plan first`),
    );

    // approving the plan releases the subtree — the cascade lands the
    // draft sub-plan ready; the parts were already approved by hand
    await ops.approve(plan);
    expect(store.idx.get(part)!.paused).toBe(false);
    expect(store.idx.get(deep)!.paused).toBe(false);
    await ops.claim(part, agent);
    expect(store.idx.get(part)!.meta.status).toBe("in_progress");
    await ops.release(part, agent, "test done");

    // a held plan pauses the same way — the refusal names the unhold step
    await ops.hold(plan, "rethink the plan");
    expect(store.idx.get(deep)!.paused_by).toBe(plan);
    expect(store.idx.get(deep)!.paused_status).toBe("hold");
    await expect(ops.claim(deep, agent)).rejects.toThrow(
      new RegExp(`plan ${plan} is hold — the human must unhold the plan first`),
    );
    await ops.unhold(plan);
    expect(store.idx.get(deep)!.paused).toBe(false);
    await ops.claim(deep, agent);
    expect(store.idx.get(deep)!.meta.status).toBe("in_progress");
    await ops.release(deep, agent, "test done");
    ctx.sessions.disconnect(agent.id);
  });

  it("a done item goes back to draft and reopens the lifecycle", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "done by mistake" }], human);
    const id = ids[0];
    const post = (path: string, body: unknown = {}) =>
      api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    expect((await post(`/api/items/${id}/complete`)).status).toBe(200);
    expect(store.idx.get(id)!.meta.status).toBe("done");

    expect((await post(`/api/items/${id}/draft`, { reason: "marked by mistake" })).status).toBe(200);
    expect(store.idx.get(id)!.meta.status).toBe("draft");
    expect(store.idx.get(id)!.sections.find((s) => s.heading === "Log")!.body).toMatch(
      /moved back to draft \(from done\): marked by mistake/,
    );

    // back through the normal path: approve → claim
    expect((await post(`/api/items/${id}/approve`)).status).toBe(200);
    expect((await post(`/api/items/${id}/claim`)).status).toBe(200);
    expect(store.idx.get(id)!.meta.status).toBe("in_progress");
  });
});

describe("archive", () => {
  it("archived items leave items/next/inbox/graph, show on archived=true, and come back", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "old idea" }], human);
    const id = ids[0];
    const post = (path: string, body: unknown = {}) =>
      api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const listIds = async (q = "") => ((await (await api(`/api/items${q}`)).json()) as Array<{ id: string }>).map((i) => i.id);
    expect((await post(`/api/items/${id}/approve`)).status).toBe(200);

    expect((await post(`/api/items/${id}/archive`, { reason: "superseded" })).status).toBe(200);
    expect(store.idx.get(id)!.meta).toMatchObject({ status: "ready", archived: true });
    expect(await listIds()).not.toContain(id);
    expect(await listIds("?archived=true")).toEqual([id]);
    expect(await listIds("?archived=all")).toContain(id);
    const next = (await (await api("/api/next?limit=50")).json()) as Array<{ meta: { id: string } }>;
    expect(next.map((i) => i.meta.id)).not.toContain(id);
    expect((await post(`/api/items/${id}/claim`)).status).toBeGreaterThanOrEqual(400);
    const graph = (await (await api("/api/graph")).json()) as { mermaid: string };
    expect(graph.mermaid).not.toContain(id.replace("-", "_"));

    expect((await post(`/api/items/${id}/unarchive`)).status).toBe(200);
    expect(store.idx.get(id)!.meta.archived).toBeUndefined();
    expect(await listIds()).toContain(id);
    expect(store.idx.get(id)!.sections.find((s) => s.heading === "Log")!.body).toMatch(
      /archived \(status ready\): superseded[\s\S]*unarchived \(status ready\)/,
    );
  });
});

describe("GET /api/now (TE-0628)", () => {
  it("answers the human next-pick or an empty object", async () => {
    const res = await api("/api/now");
    expect(res.status).toBe(200);
    const pick = (await res.json()) as { id?: string; title?: string; reason?: string };
    // WS-0009 sits in the awaiting status with no `for` — it waits on the
    // human, so the default order's waiting_on_me_oldest rule leads
    expect(pick.id).toBe("WS-0009");
    expect(pick.title).toBeTruthy();
    expect(pick.reason).toBeTruthy();
  });

  it("rejects a non-numeric minutes", async () => {
    const res = await api("/api/now?minutes=abc");
    expect(res.status).toBe(400);
  });
});

describe("star", () => {
  it("starred items keep their place; colour flips; ?starred=true lists only them; unstar clears", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "watch me" }], human);
    const id = ids[0];
    const post = (path: string, body: unknown = {}) =>
      api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const listIds = async (q = "") => ((await (await api(`/api/items${q}`)).json()) as Array<{ id: string }>).map((i) => i.id);

    expect((await post(`/api/items/${id}/star`)).status).toBe(200);
    expect(store.idx.get(id)!.meta.star_color).toBe("yellow");
    expect(await listIds()).toContain(id); // starring hides nothing
    expect(await listIds("?starred=true")).toEqual([id]);

    expect((await post(`/api/items/${id}/star`, { color: "blue" })).status).toBe(200);
    expect(store.idx.get(id)!.meta.star_color).toBe("blue");
    expect((await post(`/api/items/${id}/star`, { color: "purple" })).status).toBe(400);

    expect((await post(`/api/items/${id}/unstar`)).status).toBe(200);
    expect(store.idx.get(id)!.meta.star_color).toBeUndefined();
    expect(await listIds("?starred=true")).toEqual([]);
  });
});

describe("notes (standard workspace)", () => {
  it("go into the item's ## Notes section", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const { ids } = await store.createItems([{ type: "task", title: "std note" }], { kind: "human", session: "human", machine: "test" });
    const r = await api(`/api/items/${ids[0]}/note`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "line 1\nline 2" }),
    });
    expect(r.status).toBe(200);
    const notes = store.idx.get(ids[0])!.sections.find((s) => s.heading === "Notes")!.body;
    expect(notes).toMatch(/· human\*\*\n\nline 1\nline 2/);
  });

  it("delnote removes the block identified by its ts · who header", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const { ids } = await store.createItems([{ type: "task", title: "std note rm" }], { kind: "human", session: "human", machine: "test" });
    const post = (p: string, body: unknown) =>
      api(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post(`/api/items/${ids[0]}/note`, { text: "keep me" })).status).toBe(200);
    expect((await post(`/api/items/${ids[0]}/note`, { text: "remove me" })).status).toBe(200);
    const body = store.idx.get(ids[0])!.sections.find((s) => s.heading === "Notes")!.body;
    const heads = [...body.matchAll(/^\*\*(\d{4}-\d\d-\d\d \d\d:\d\d) · (\S+)\*\*$/gm)];
    expect(heads.length).toBe(2);
    const r = await post(`/api/items/${ids[0]}/delnote`, { ts: heads[1][1], who: heads[1][2], body: "remove me" });
    expect(r.status).toBe(200);
    const after = store.idx.get(ids[0])!.sections.find((s) => s.heading === "Notes")!.body;
    expect(after).toContain("keep me");
    expect(after).not.toContain("remove me");
    // deleting a note that isn't there → 404-ish error, section untouched
    const r2 = await post(`/api/items/${ids[0]}/delnote`, { ts: "1999-01-01 00:00", who: "human" });
    expect(r2.status).not.toBe(200);
    expect(store.idx.get(ids[0])!.sections.find((s) => s.heading === "Notes")!.body).toContain("keep me");
  });
});

describe("review_unblocks: a dependency in review lets dependents start", () => {
  it("B can start once A is submitted; rejecting A flags B; off → B waits for done", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "A first" },
        { type: "task", title: "B builds on A", depends_on: ["#0"] },
      ],
      human,
    );
    const [a, b] = ids;
    await ops.approve(a);
    await ops.approve(b);
    expect(store.idx.get(b)!.blocked).toBe(true); // A not started

    const s1 = ctx.sessions.hello("agent-a");
    await ops.claim(a, s1);
    expect(store.idx.get(b)!.blocked).toBe(true); // A in progress still blocks
    await ops.submit(a, s1, { notes: "done", what: "task done", how: "ran the steps" });
    expect(store.idx.get(a)!.meta.status).toBe("in_review");

    // default (review_unblocks: true): B is ready and claimable now
    expect(store.idx.get(b)!.blocked).toBe(false);
    expect(ops.next(50).map((i) => i.meta.id)).toContain(b);
    const brief = await ops.brief(b);
    expect(brief.deps.find((d) => d.ref === a)).toMatchObject({ status: "in_review", pending: true });
    const s2 = ctx.sessions.hello("agent-b");
    await ops.claim(b, s2);
    expect(store.idx.get(b)!.meta.status).toBe("in_progress");

    // A is rejected → B started on top of it: inbox warning
    await ops.reject(a, "needs rework");
    expect((await ops.findings()).some((f) => f.kind === "started_on_open_dep" && f.item === b)).toBe(true);

    // review_unblocks: false → only done unblocks
    const { ids: more } = await store.createItems(
      [
        { type: "task", title: "C first" },
        { type: "task", title: "D after C", depends_on: ["#0"] },
      ],
      human,
    );
    const [c, d] = more;
    await ops.approve(c);
    await ops.approve(d);
    await ops.claim(c, s1);
    await ops.submit(c, s1, { what: "task done", how: "ran the steps" });
    expect(store.idx.get(d)!.blocked).toBe(false);
    wsr.ws.config.review_unblocks = false;
    store.idx.setReviewUnblocks(false);
    try {
      expect(store.idx.get(d)!.blocked).toBe(true);
      await expect(ops.claim(d, s2)).rejects.toThrow(/dependencies not done/);
    } finally {
      wsr.ws.config.review_unblocks = true;
      store.idx.setReviewUnblocks(true);
    }
  });
});

describe("review verdict idempotency (TE-0247)", () => {
  it("a repeated identical verdict writes no second event; a differing verdict records as a correction; a fresh submit can be reviewed again", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "idem review" }], human);
    const [id] = ids;
    await ops.approve(id);
    const worker = ctx.sessions.hello("idem-worker");
    const reviewer = ctx.sessions.hello("idem-reviewer");
    await ops.claim(id, worker);
    await ops.submit(id, worker, { what: "task done", how: "ran the steps" });
    expect(store.idx.get(id)!.meta.status).toBe("in_review");

    const { readAllEvents } = await import("../../core/events/log.js");
    const reviewEvents = async () =>
      (await readAllEvents(join(wsr.ws.plansDir, "events"))).events.filter(
        (e) => e.item === id && e.action === "review",
      );

    // the first verdict records one review event
    const r1 = await ops.review(id, reviewer, "ok", undefined, "verified the work");
    expect(r1.events.filter((e) => e.action === "review").length).toBe(1);
    expect((await reviewEvents()).length).toBe(1);

    // an identical repeat from the same session is a no-op — no event, no version bump
    const version = store.idx.get(id)!.meta.version;
    const r2 = await ops.review(id, reviewer, "ok", undefined, "verified the work");
    expect(r2.events).toEqual([]);
    expect((await reviewEvents()).length).toBe(1);
    expect(store.idx.get(id)!.meta.version).toBe(version);

    // a contradicting verdict records as a correction — latest stands (D-0138)
    const ask = { problem: "the work is not right", recommendation: "fix it and resubmit" };
    const r3 = await ops.review(id, reviewer, "issues", "changed my mind", "second thoughts", undefined, undefined, undefined, ask);
    expect(r3.events.some((e) => e.action === "review")).toBe(true);
    expect((await reviewEvents()).length).toBe(2);
    expect(store.idx.get(id)!.meta.ai_review?.verdict).toBe("issues");

    // a fresh submit clears the verdict — the item can be reviewed again
    // (the issues verdict already sent it back to in_progress with the claim)
    await ops.submit(id, worker, { what: "task done v2", how: "ran the steps again" });
    const r4 = await ops.review(id, reviewer, "issues", "still not right", "second pass", undefined, undefined, undefined, ask);
    expect(r4.events.some((e) => e.action === "review")).toBe(true);
    expect((await reviewEvents()).length).toBe(3);
  });

  it("a repeat that changes only findings records; empty strings compare equal to absent fields", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "idem findings" }], human);
    const [id] = ids;
    await ops.approve(id);
    const worker = ctx.sessions.hello("idem-findings-worker");
    const reviewer = ctx.sessions.hello("idem-findings-reviewer");
    await ops.claim(id, worker);
    await ops.submit(id, worker, { what: "task done", how: "ran the steps" });

    const findings = [{ text: "fix the parser", severity: "must" as const }];
    await ops.review(id, reviewer, "ok", undefined, "verified the work", undefined, undefined, findings);

    const { readAllEvents } = await import("../../core/events/log.js");
    const reviewEvents = async () =>
      (await readAllEvents(join(wsr.ws.plansDir, "events"))).events.filter(
        (e) => e.item === id && e.action === "review",
      );

    // empty strings land as absent fields — this is the same verdict
    const same = await ops.review(id, reviewer, "ok", "", "verified the work", undefined, "", findings);
    expect(same.events).toEqual([]);
    expect((await reviewEvents()).length).toBe(1);

    // a changed findings list is changed review content — it records
    const changed = await ops.review(id, reviewer, "ok", "", "verified the work", undefined, "", [
      { text: "fix the serializer", severity: "must" },
    ]);
    expect(changed.events.some((e) => e.action === "review")).toBe(true);
    expect((await reviewEvents()).length).toBe(2);
    expect(store.idx.get(id)!.meta.findings?.[0]?.text).toBe("fix the serializer");
  });
});

describe("accept waits for dependencies (TE-0194)", () => {
  it("B depends on A: accept refuses while A is open, --force lands it, auto-accept skips then takes it", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "Accept-order A" },
        { type: "task", title: "Accept-order B", depends_on: ["#0"] },
      ],
      human,
    );
    const [a, b] = ids;
    await ops.approve(a);
    await ops.approve(b);
    const worker = ctx.sessions.hello("ad-agent");
    const reviewer = ctx.sessions.hello("ad-reviewer");

    // review_unblocks unchanged: B claims and submits while A is in_review
    await ops.claim(a, worker);
    await ops.submit(a, worker, { what: "task done", how: "ran the steps" });
    expect(store.idx.get(a)!.meta.status).toBe("in_review");
    expect(store.idx.get(b)!.blocked).toBe(false);
    await ops.claim(b, worker);
    await ops.submit(b, worker, { what: "task done", how: "ran the steps" });
    await ops.review(b, reviewer, "ok", undefined, "verified the work");

    // te accept B → refused, names the open dependency, changes nothing
    await expect(ops.accept(b)).rejects.toThrow(new RegExp(`dependencies not done: ${a}`));
    const refused = await api(`/api/items/${b}/accept`, { method: "POST" });
    expect(refused.status).toBe(400);
    expect(store.idx.get(b)!.meta.status).toBe("in_review");

    // te status sees the wait
    const inbox = (await (await api("/api/inbox")).json()) as {
      accept_waiting: Array<{ id: string; deps: string[] }>;
    };
    expect(inbox.accept_waiting).toContainEqual({ id: b, deps: [a] });

    // auto-accept skips B while A is open; after A is done the next sweep takes it
    wsr.ws.config.autonomy = "solo";
    wsr.ws.config.auto_accept_after = "30m";
    try {
      const future = Date.now() + 3_600_000;
      expect(await ops.autoAccept(future)).not.toContain(b);
      expect(store.idx.get(b)!.meta.status).toBe("in_review");
      await ops.accept(a);
      expect(store.idx.get(a)!.meta.status).toBe("done");
      expect(await ops.autoAccept(future)).toContain(b);
      expect(store.idx.get(b)!.meta.status).toBe("done");
    } finally {
      wsr.ws.config.autonomy = "strict";
    }

    // te accept --force accepts over an open dependency
    const { ids: more } = await store.createItems(
      [
        { type: "task", title: "Accept-order C" },
        { type: "task", title: "Accept-order D", depends_on: ["#0"] },
      ],
      human,
    );
    const [c, d] = more;
    await ops.approve(c);
    await ops.approve(d);
    await ops.claim(c, worker);
    await ops.submit(c, worker, { what: "task done", how: "ran the steps" });
    await ops.claim(d, worker);
    await ops.submit(d, worker, { what: "task done", how: "ran the steps" });
    const forced = await api(`/api/items/${d}/accept`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ force: true }),
    });
    expect(forced.status).toBe(200);
    expect(store.idx.get(d)!.meta.status).toBe("done");
    expect(store.idx.get(c)!.meta.status).toBe("in_review");
  });

  it("a dropped dependency satisfies acceptance", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "Accept dropped dependency" },
        { type: "task", title: "Accept dependent of dropped", depends_on: ["#0"] },
      ],
      human,
    );
    const [dep, dependent] = ids;
    await ops.approve(dep);
    await ops.approve(dependent);
    const worker = ctx.sessions.hello("ad-drop-agent");

    await ops.claim(dep, worker);
    await ops.submit(dep, worker, { what: "dependency submitted", how: "ran the steps" });
    await ops.claim(dependent, worker);
    await ops.submit(dependent, worker, { what: "dependent done", how: "ran the steps" });
    expect(store.idx.get(dependent)!.meta.status).toBe("in_review");

    await ops.drop(dep, "superseded");
    expect(store.idx.get(dep)!.meta.status).toBe("dropped");
    expect(ops.acceptBlockedDeps(store.idx.get(dependent)!)).toEqual([]);
    await ops.accept(dependent);
    expect(store.idx.get(dependent)!.meta.status).toBe("done");
  });
});

describe("per-task unblocks_on (key tasks)", () => {
  it("a key task holds its dependents until accepted, even with review_unblocks on; and the reverse", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "Key foundation" },
        { type: "task", title: "Built on the key", depends_on: ["#0"] },
      ],
      human,
    );
    const [k, dep] = ids;
    await ops.approve(k);
    await ops.approve(dep);
    const r = await api(`/api/items/${k}/unblocks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ on: "done" }),
    });
    expect(r.status).toBe(200);
    expect(store.idx.get(k)!.meta.unblocks_on).toBe("done");

    const s = ctx.sessions.hello("key-agent");
    await ops.claim(k, s);
    await ops.submit(k, s, { what: "task done", how: "ran the steps" });
    expect(wsr.ws.config.review_unblocks).toBe(true);
    expect(store.idx.get(dep)!.blocked).toBe(true); // key task in review still blocks
    const brief = await ops.brief(dep);
    expect(brief.deps[0]).toMatchObject({ key: true, pending: false });
    await expect(ops.claim(dep, ctx.sessions.hello("other"))).rejects.toThrow(/dependencies not done/);

    await ops.accept(k);
    expect(store.idx.get(dep)!.blocked).toBe(false);

    // the reverse: workspace strict, one task opts in to unblocking at review
    wsr.ws.config.review_unblocks = false;
    store.idx.setReviewUnblocks(false);
    try {
      const { ids: more } = await store.createItems(
        [
          { type: "task", title: "Loose one" },
          { type: "task", title: "After loose", depends_on: ["#0"] },
        ],
        human,
      );
      await ops.approve(more[0]);
      await ops.approve(more[1]);
      await ops.setUnblocksOn(more[0], "review");
      await ops.claim(more[0], s);
      await ops.submit(more[0], s, { what: "task done", how: "ran the steps" });
      expect(store.idx.get(more[1])!.blocked).toBe(false);
      // back to default → strict workspace rule applies again
      await ops.setUnblocksOn(more[0], "default");
      expect(store.idx.get(more[0])!.meta.unblocks_on).toBeUndefined();
      expect(store.idx.get(more[1])!.blocked).toBe(true);
    } finally {
      wsr.ws.config.review_unblocks = true;
      store.idx.setReviewUnblocks(true);
    }
  });
});

describe("graph search", () => {
  it("q matches like the board; linked adds one step of neighbours", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "Zebra base" },
        { type: "task", title: "Zebra top", depends_on: ["#0"], domains: ["stripes"] },
        { type: "task", title: "Lion after", depends_on: ["#1"] },
      ],
      human,
    );
    const node = (id: string) => id.replace("-", "_");
    const g = async (qs: string) => (await (await api(`/api/graph?${qs}`)).json()) as { mermaid: string; count: number };

    const r = await g("q=zebra");
    expect(r.count).toBe(2);
    expect(r.mermaid).toContain(node(ids[0]));
    expect(r.mermaid).not.toContain(node(ids[2]));

    expect((await g("q=%23stripes")).count).toBe(1);
    expect((await g("domain=stripes")).mermaid).toContain(node(ids[1]));

    const linked = await g("q=zebra%20top&linked=1");
    expect(linked.count).toBe(1);
    for (const id of ids) expect(linked.mermaid).toContain(node(id)); // dep + dependent come along
    expect(linked.mermaid).toContain(`class ${node(ids[1])} searchHit`);
    expect(linked.mermaid).not.toContain(`class ${node(ids[0])} searchHit`);
    expect(linked.mermaid).not.toContain(`class ${node(ids[2])} searchHit`);
  });

  it("under=<epic> scopes the graph to the plan subtree — no ancestors or outside dependents", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "outer plan" },
        { type: "epic", title: "sub plan", parent: "#0" },
        { type: "task", title: "sub part", parent: "#1" },
        { type: "task", title: "outside dependent", depends_on: ["#2"] },
      ],
      human,
    );
    const node = (id: string) => id.replace("-", "_");
    const g = async (qs: string) => (await (await api(`/api/graph?${qs}`)).json()) as { mermaid: string; count: number };

    const r = await g(`under=${ids[1]}`);
    expect(r.count).toBe(2); // the sub-plan and its part — not the outer plan, not dependents
    expect(r.mermaid).toContain(node(ids[1]));
    expect(r.mermaid).toContain(node(ids[2]));
    expect(r.mermaid).not.toContain(node(ids[0]));
    expect(r.mermaid).not.toContain(node(ids[3]));
    // a bad id is a clean 404, not an empty chart
    expect((await api(`/api/graph?under=NOPE-1`)).status).toBe(404);
  });

  it("kinds names every shown node's kind — the ItemKindIcon vocabulary (TE-0276)", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "kind plan", tier: "light" },
        { type: "task", title: "kind task", parent: "#0", tier: "standard" },
        { type: "idea", title: "kind idea", tier: "heavy" },
        { type: "discussion", title: "kind chat" },
        { type: "feature", title: "kind feat" },
        { type: "bug", title: "kind bug" },
        { type: "task", title: "kind tagged", domains: ["bug"] },
      ],
      human,
    );
    const r = (await (await api(`/api/graph?under=${ids[0]}`)).json()) as {
      kinds: Record<string, string>;
      tiers: Record<string, string>;
      titles: Record<string, string>;
    };
    expect(r.kinds[ids[0]]).toBe("plan");
    expect(r.kinds[ids[1]]).toBe("task");
    expect(r.tiers[ids[0]]).toBe("light");
    expect(r.tiers[ids[1]]).toBe("standard");
    expect(r.titles[ids[0]]).toBe("kind plan");
    expect(r.titles[ids[1]]).toBe("kind task");
    // under= scopes to the plan subtree — the loose nodes need the wide graph
    const all = (await (await api("/api/graph?max=all")).json()) as {
      kinds: Record<string, string>;
      tiers: Record<string, string>;
      titles: Record<string, string>;
    };
    expect(all.kinds[ids[2]]).toBe("idea");
    expect(all.tiers[ids[2]]).toBe("heavy");
    expect(all.tiers[ids[3]]).toBeUndefined();
    expect(all.kinds[ids[3]]).toBe("discuss");
    expect(all.kinds[ids[4]]).toBe("feature");
    expect(all.kinds[ids[5]]).toBe("bug"); // type bug
    expect(all.kinds[ids[6]]).toBe("bug"); // a task tagged #bug
    expect(all.titles[ids[2]]).toBe("kind idea");
    expect(all.titles[ids[6]]).toBe("kind tagged");
  });

  it("/api/graph/data returns deterministic structured nodes and edges", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "structured data plan", tier: "light" },
        { type: "task", title: "structured data base", parent: "#0", tier: "standard" },
        { type: "task", title: "structured data top", parent: "#0", depends_on: ["#1"], tier: "heavy" },
        { type: "bug", title: "structured data problem", found_by: ["#1"] },
      ],
      human,
    );
    type Reply = {
      count: number;
      shown: number;
      hidden: number;
      highlight: string[];
      nodes: Array<{
        id: string;
        title: string;
        kind: string;
        status: string;
        tier?: string;
        parent?: string;
        plan_progress?: { done: number; total: number };
      }>;
      edges: Array<{ id: string; source: string; target: string; relation: string }>;
    };
    const g = async (qs: string) => (await (await api(`/api/graph/data?${qs}`)).json()) as Reply;

    const first = await g(`under=${ids[0]}`);
    const second = await g(`under=${ids[0]}`);
    expect(second).toEqual(first);
    expect(first.count).toBe(4);
    expect(first.shown).toBe(4);
    expect(first.hidden).toBe(0);

    const nodes = new Map(first.nodes.map((node) => [node.id, node]));
    expect(nodes.get(ids[0])).toMatchObject({
      title: "structured data plan",
      kind: "plan",
      status: "draft",
      tier: "light",
      plan_progress: { done: 0, total: 2 },
    });
    expect(nodes.get(ids[1])).toMatchObject({
      title: "structured data base",
      kind: "task",
      status: "draft",
      tier: "standard",
      parent: ids[0],
    });
    expect(nodes.get(ids[1])?.plan_progress).toBeUndefined();
    expect(nodes.get(ids[2])?.tier).toBe("heavy");
    expect(nodes.get(ids[3])?.kind).toBe("bug");

    expect(first.edges).toHaveLength(4);
    expect(first.edges).toEqual(
      expect.arrayContaining([
        { id: `depends_on:${ids[1]}->${ids[2]}`, source: ids[1], target: ids[2], relation: "depends_on" },
        { id: `parent:${ids[0]}->${ids[1]}`, source: ids[0], target: ids[1], relation: "parent" },
        { id: `parent:${ids[0]}->${ids[2]}`, source: ids[0], target: ids[2], relation: "parent" },
        { id: `found_by:${ids[1]}->${ids[3]}`, source: ids[1], target: ids[3], relation: "found_by" },
      ]),
    );
  });

  it("/api/graph/data follows filter, linked, root and depth like /api/graph", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "datafox base" },
        { type: "task", title: "datafox top", depends_on: ["#0"], domains: ["datafoxdom"] },
        { type: "task", title: "datalion after", depends_on: ["#1"] },
      ],
      human,
    );
    type Reply = {
      count: number;
      shown: number;
      hidden: number;
      highlight: string[];
      nodes: Array<{ id: string }>;
      edges: Array<{ source: string; target: string; relation: string }>;
    };
    const g = async (qs: string) => (await (await api(`/api/graph/data?${qs}`)).json()) as Reply;
    const nodeIds = (r: Reply) => new Set(r.nodes.map((node) => node.id));

    const filtered = await g("q=datafox");
    expect(filtered.count).toBe(2);
    expect(nodeIds(filtered)).toEqual(new Set([ids[0], ids[1]]));
    expect((await g("domain=datafoxdom")).count).toBe(1);

    const linked = await g("q=datafox%20top&linked=1");
    expect(linked.count).toBe(1);
    expect(nodeIds(linked)).toEqual(new Set(ids));
    expect(linked.highlight).toEqual([ids[1]]);
    expect(linked.edges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ source: ids[0], target: ids[1], relation: "depends_on" }),
        expect.objectContaining({ source: ids[1], target: ids[2], relation: "depends_on" }),
      ]),
    );

    const empty = await g("q=no-such-datafox&linked=1");
    expect(empty).toMatchObject({ count: 0, shown: 0, hidden: 0, highlight: [], nodes: [], edges: [] });

    const rootOnly = await g(`root=${ids[1]}&depth=0`);
    expect(nodeIds(rootOnly)).toEqual(new Set([ids[1]]));
    const oneStep = await g(`root=${ids[1]}&depth=1`);
    expect(nodeIds(oneStep)).toEqual(new Set(ids));
  });

  it("/api/graph/data folds hidden nodes with max and sends no synthetic node", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const children = Array.from({ length: 10 }, (_, n) => ({
      type: "task",
      title: `data cap part ${n + 1}`,
      parent: "#0",
    }));
    const { ids } = await store.createItems([{ type: "epic", title: "data cap plan" }, ...children], human);
    type Reply = {
      count: number;
      shown: number;
      hidden: number;
      nodes: Array<{ id: string }>;
    };
    const g = async (qs: string) => (await (await api(`/api/graph/data?${qs}`)).json()) as Reply;

    const capped = await g(`under=${ids[0]}&max=10`);
    expect(capped.count).toBe(11);
    expect(capped.shown).toBe(10);
    expect(capped.hidden).toBe(1);
    expect(capped.nodes).toHaveLength(10);
    expect(capped.nodes.some((node) => node.id === "more")).toBe(false);

    const all = await g(`under=${ids[0]}&max=all`);
    expect(all.shown).toBe(11);
    expect(all.hidden).toBe(0);
  });
});

describe("TE-0259 stranded question", () => {
  it("a ready item with an open question shows in the inbox, is answerable and stays ready", async () => {
    const inboxBefore = (await (await api("/api/inbox")).json()) as { questions: Array<{ id: string }> };
    expect(inboxBefore.questions.map((q) => q.id)).toContain("WS-0010");

    const res = await api(`/api/items/WS-0010/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "yes, widen" }),
    });
    expect(res.status).toBe(200);

    const brief = (await (await api("/api/items/WS-0010")).json()) as {
      item: { meta: { status: string; question?: unknown } };
    };
    expect(brief.item.meta.status).toBe("ready");
    expect(brief.item.meta.question).toBeUndefined();

    const inboxAfter = (await (await api("/api/inbox")).json()) as { questions: Array<{ id: string }> };
    expect(inboxAfter.questions.map((q) => q.id)).not.toContain("WS-0010");
  });
});

describe("change_answer", () => {
  it("revises the latest answer of an in-progress item in place", async () => {
    const post = (action: string, body: unknown) =>
      api(`/api/items/WS-0009/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    expect((await post("change_answer", { text: "too early" })).status).toBeGreaterThanOrEqual(400);
    expect((await post("answer", { text: "a" })).status).toBe(200);
    expect((await post("change_answer", { text: "b, after all" })).status).toBe(200);

    const brief = (await (await api("/api/items/WS-0009")).json()) as {
      item: { meta: { status: string }; sections: Array<{ heading: string; body: string }> };
      decisions: Array<{ meta: { id: string; title: string; version: number; question?: string; options?: string[] } }>;
    };
    expect(brief.item.meta.status).toBe("in_progress");
    const own = brief.decisions.filter((d) => d.meta.title.startsWith("b"));
    expect(own).toHaveLength(1);
    expect(own[0].meta.version).toBe(2);
    // the question and its options stay with the answer, also after a change
    expect(own[0].meta.question).toBe("which?");
    expect(own[0].meta.options).toEqual(["a", "b"]);
    expect(brief.decisions.some((d) => d.meta.title === "a")).toBe(false);
    const log = brief.item.sections.find((x) => x.heading === "Log")?.body ?? "";
    expect(log).toContain(`changed answer ${own[0].meta.id}: "a" → "b, after all"`);
  });
});

describe("plan tracking (epics)", () => {
  it("next skips epics, claim refuses them; approve on an epic approves its draft children", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "Plan P" },
        { type: "task", title: "P part 1", parent: "#0" },
        { type: "task", title: "P part 2", parent: "#0" },
        { type: "task", title: "P part 3", parent: "#0" },
        { type: "task", title: "P part 4", parent: "#0" },
      ],
      human,
    );
    const [epic, t1, t2, t3, t4] = ids;
    // one child already ready; approve on the epic approves the 3 draft
    // children too — each part's own draft status is the only gate
    await ops.approve(t4);
    await ops.approve(epic);
    for (const t of [t1, t2, t3, t4]) expect(store.idx.get(t)!.meta.status).toBe("ready");
    expect(store.idx.get(epic)!.meta.status).toBe("ready");
    expect(store.idx.planState(epic)).toBe("ready");
    // a ready part under it claims as usual — no plan gate left
    const s = ctx.sessions.hello("plan-agent");
    await ops.claim(t1, s);
    await ops.release(t1, s);
    // a ready epic is never offered to agents and can't be claimed
    expect(ops.next(50).map((i) => i.meta.id)).not.toContain(epic);
    await expect(ops.claim(epic, s)).rejects.toThrow(/epics are plans/);
    // the board JSON carries plan fields on epics
    const list = (await (await api("/api/items?type=epic")).json()) as Array<{
      id: string;
      plan_state?: string;
      plan_progress?: { done: number; total: number };
    }>;
    const row = list.find((i) => i.id === epic)!;
    expect(row.plan_state).toBe("ready"); // t1's release sent it back to ready — nothing in flight
    expect(row.plan_progress).toEqual({ done: 0, total: 4 });
    // the parts finish → the plan is done
    await ops.complete(t1);
    await ops.complete(t2);
    await ops.complete(t3);
    await ops.complete(t4);
    expect(store.idx.planState(epic)).toBe("done");
  });

  it("approve on an epic names the draft children it skips in the reply (TE-0555)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "Plan Q" },
        { type: "task", title: "Q ok", parent: "#0" },
        { type: "task", title: "Q refused", parent: "#0" },
      ],
      human,
    );
    const [epic, ok, bad] = ids;
    // a draft child no approve row admits — perform re-reads the file, so
    // the type change goes there; the cascade skips it, the epic still
    // approves, and the reply names the skip with the refusal
    const badPath = join(wsr.ws.plansDir, store.idx.get(bad)!.path);
    const badText = readFileSync(badPath, "utf8");
    writeFileSync(badPath, badText.replace("type: task", "type: rule"));
    const r = await ops.approve(epic, "P-0001").finally(() => {
      writeFileSync(badPath, badText);
    });
    expect(r.skipped_children).toEqual([
      { id: bad, reason: expect.stringContaining("cannot approve_plan") },
    ]);
    expect(store.idx.get(ok)!.meta.status).toBe("ready");
    expect(store.idx.get(bad)!.meta.status).toBe("draft");
    expect(store.idx.get(epic)!.meta.status).toBe("ready");
  });
});

describe("plan auto-done sweep", () => {
  it("a finished plan gets status=done — open problems and a hand-done sub-plan with open parts block", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "plan that finishes itself" }, // 0
        { type: "task", title: "part one", parent: "#0" }, // 1
        { type: "epic", title: "sub-plan", parent: "#0" }, // 2
        { type: "task", title: "sub part", parent: "#2" }, // 3
        { type: "bug", title: "problem on part one", found_by: ["#1"] }, // 4
      ],
      human,
    );
    const [plan, t1, sub, subT, bug] = ids;
    await ops.approve(plan);

    // part one done; the bug and the sub-plan's task are still open → not done
    await ops.complete(t1);
    await ops.complete(sub); // done by hand — its part is still open
    await ops.approve(subT);
    // no plan gate: the approved part claims straight away
    const agent = ctx.sessions.hello("pad-agent");
    await ops.claim(subT, agent);
    await ops.submit(subT, agent, { what: "part done", how: "ran the steps" }); // in_review — can bounce back
    expect(store.idx.planState(plan)).toBe("in_progress");
    expect(ops.autoCompletePlansDue()).not.toContain(plan);

    // problem resolved, review accepted → the whole tree is finished
    await ops.complete(bug);
    await ops.accept(subT);
    expect(store.idx.planState(plan)).toBe("done");
    // the hand-done sub-plan is already status=done — the parent is due
    // (other tests' finished plans may be due too — assert membership)
    expect(ops.autoCompletePlansDue()).toContain(plan);
    expect(await ops.autoCompletePlans()).toContain(plan);
    expect(store.idx.get(plan)!.meta.status).toBe("done");
    expect(store.idx.get(plan)!.meta.finished_at).toBeTruthy();

    // a stored done is a verdict — new idle work under it keeps the plan done
    const { ids: more } = await store.createItems([{ type: "task", title: "late part", parent: plan }], human);
    expect(store.idx.planState(plan)).toBe("done");
    expect(store.idx.get(plan)!.meta.status).toBe("done");

    // but a part in flight beats the verdict — the plan shows in_progress
    const late = await ctx.sessions.hello("pad-agent-late");
    await ops.approve(more[0]);
    await ops.claim(more[0], late);
    expect(store.idx.planState(plan)).toBe("in_progress");

    // plan_auto_done is daemon-only — an agent actor is refused
    await expect(
      store.perform(more[0], store.idx.get(more[0])!.meta.version, { kind: "agent", session: "x@test", machine: "test" }, {
        type: "plan_auto_done",
      }),
    ).rejects.toThrow(/daemon-only/);
  });
});

describe("plan problems list", () => {
  it("GET /api/items/:id/problems returns the chip's set — open first; non-epics get none", async () => {
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "plan with problems" }, // 0
        { type: "task", title: "part one", parent: "#0" }, // 1
        { type: "bug", title: "found on the part", found_by: ["#1"] }, // 2
        { type: "bug", title: "a bug part", parent: "#0" }, // 3
      ],
      human,
    );
    const [plan, part, found, bugPart] = ids;
    const res = await api(`/api/items/${plan}/problems`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.problems.map((p: { id: string }) => p.id)).toEqual([found, bugPart].sort());
    expect(body.problems.find((p: { id: string }) => p.id === found).title).toBe("found on the part");
    // non-epic → empty list; unknown id → 404
    const notPlan = await api(`/api/items/${part}/problems`);
    expect((await notPlan.json()).problems).toEqual([]);
    expect((await api(`/api/items/WS-9999/problems`)).status).toBe(404);
  });
});

describe("plans view grid data (TE-0620 / PG3)", () => {
  it("nodes carry the same found set as /problems, and loose carries only parentless unowned problems", async () => {
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "pg3 plan" }, // 0
        { type: "task", title: "pg3 part", parent: "#0" }, // 1
        { type: "bug", title: "pg3 found problem", found_by: ["#1"] }, // 2
        { type: "bug", title: "pg3 bug part", parent: "#0" }, // 3
        { type: "bug", title: "pg3 loose problem" }, // 4
        { type: "bug", title: "pg3 owned problem", found_by: ["#1"] }, // 5
      ],
      human,
    );
    const [plan, part, found, bugPart, loose, owned] = ids;

    const res = await api("/api/view/plans");
    expect(res.status).toBe(200);
    const data = await res.json();
    const walk = (nodes: Array<Record<string, unknown>>): Record<string, unknown> | undefined => {
      for (const n of nodes) {
        if (n.id === plan) return n;
        const hit = walk((n.children as Array<Record<string, unknown>> | undefined) ?? []);
        if (hit) return hit;
      }
      return undefined;
    };
    const node = walk(data.roots);
    expect(node).toBeDefined();
    expect(node!.found).toBeDefined();

    const problemRes = await api(`/api/items/${plan}/problems`);
    expect(problemRes.status).toBe(200);
    const problemBody = await problemRes.json();
    expect((node!.found as Array<{ id: string }>).map((p) => p.id)).toEqual(
      problemBody.problems.map((p: { id: string }) => p.id),
    );
    const foundRows = node!.found as Array<{ id: string; found_by?: string[] }>;
    expect(foundRows.map((p) => p.id).sort()).toEqual([found, bugPart, owned].sort());
    expect(foundRows.find((p) => p.id === found)?.found_by).toEqual([part]);

    const looseIds = (data.loose as Array<{ id: string }>).map((p) => p.id);
    expect(looseIds).toContain(loose);
    expect(looseIds).not.toContain(owned);
    expect(looseIds).not.toContain(bugPart);
  });
});

describe("autonomy: solo", () => {
  it("follow-ups land ready, ok reviews auto-accept after the delay; strict is unchanged", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "Base work" }], human);
    const [base] = ids;
    await ops.approve(base);
    const agent = ctx.sessions.hello("solo-agent");

    // strict (default): agent proposals stay drafts, nothing auto-accepts
    const strict = await ops.propose([{ title: "Strict fix", depends_on: [base] }], agent);
    expect(strict.ready).toEqual([]);
    expect(store.idx.get(strict.ids[0])!.meta.status).toBe("draft");

    wsr.ws.config.autonomy = "solo";
    wsr.ws.config.auto_accept_after = "30m";
    try {
      const p = await ops.propose(
        [
          { title: "Fix of base", depends_on: [base] },
          { title: "Free-standing idea", domains: ["meta"] },
          { type: "epic", title: "Big plan", depends_on: [base], domains: ["meta"] },
        ],
        agent,
      );
      const [fix, free, epic] = p.ids;
      expect(p.ready).toEqual([fix]);
      expect(store.idx.get(fix)!.meta.status).toBe("ready");
      expect(store.idx.get(free)!.meta.status).toBe("draft");
      expect(store.idx.get(epic)!.meta.status).toBe("draft");
      // a human's own proposal is never auto-approved
      const hp = await ops.propose([{ title: "Human fix", depends_on: [base] }], "human");
      expect(store.idx.get(hp.ids[0])!.meta.status).toBe("draft");

      // auto-accept: only after an ok review has aged past the delay
      await ops.claim(base, agent);
      await ops.submit(base, agent, { notes: "done", what: "task done", how: "ran the steps" });
      const reviewer = ctx.sessions.hello("solo-reviewer");
      expect(ops.autoAcceptDue()).not.toContain(base); // unreviewed
      await ops.review(base, reviewer, "issues", "broken", "goes back for fixes", undefined, undefined, undefined, { problem: "the change is not verified end to end", recommendation: "read the diff and accept or send it back", options: ["accept", "send back"] });
      expect(ops.autoAcceptDue(Date.now() + 3_600_000)).not.toContain(base);
      // the issues verdict sent it back to the holder — a resubmit returns it to review
      await ops.submit(base, agent, { what: "task done", how: "ran the steps" });
      await ops.review(base, reviewer, "ok", undefined, "verified the work");
      expect(ops.autoAcceptDue()).not.toContain(base); // too fresh
      // key tasks wait for the human
      await ops.setUnblocksOn(base, "done");
      expect(ops.autoAcceptDue(Date.now() + 3_600_000)).not.toContain(base);
      await ops.setUnblocksOn(base, "default");
      // the countdown reaches the UI: list + brief carry the deadline
      const listed = (await (await api(`/api/items?status=in_review`)).json()) as Array<{ id: string; auto_accept_at?: string }>;
      expect(listed.find((i) => i.id === base)?.auto_accept_at).toBeTruthy();
      expect((await ops.brief(base)).autoAcceptAt).toBeTruthy();
      // the human stops it for this submission
      expect((await api(`/api/items/${base}/stop-auto-accept`, { method: "POST" })).status).toBe(200);
      expect(ops.autoAcceptDue(Date.now() + 3_600_000)).not.toContain(base);
      // a resubmit re-arms it
      await ops.review(base, reviewer, "issues", "one more pass", "goes back for fixes", undefined, undefined, undefined, { problem: "the change is not verified end to end", recommendation: "read the diff and accept or send it back", options: ["accept", "send back"] });
      // the second send-back escalated the tier — a walkthrough is required now
      await ops.submit(base, agent, { what: "task done", how: "ran the steps", walkthrough: "fixed the red path end to end" });
      await ops.review(base, reviewer, "ok", undefined, "verified the work");
      expect(await ops.autoAccept(Date.now() + 3_600_000)).toContain(base);
      expect(store.idx.get(base)!.meta.status).toBe("done");

      // strict again: an aged ok review is left for the human
      wsr.ws.config.autonomy = "strict";
      expect(ops.autoAcceptDue(Date.now() + 3_600_000)).toEqual([]);
    } finally {
      wsr.ws.config.autonomy = "strict";
    }
  });

  it("needs_human ok reviews never auto-accept; the submitter's walkthrough lands in ## Walkthrough", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "Borderline work" }], human);
    const [id] = ids;
    await ops.approve(id);
    const agent = ctx.sessions.hello("nh-agent");
    const reviewer = ctx.sessions.hello("nh-reviewer");
    await ops.claim(id, agent);
    await ops.submit(id, agent, {
      notes: "acceptance checked",
      walkthrough: "Changed the counter reset path — the flag is set on FC restart.",
      what: "task done", how: "ran the steps",
    });
    // the walkthrough is appended to the item's ## Walkthrough section
    const wt = store.idx.get(id)!.sections.find((s) => s.heading.toLowerCase() === "walkthrough")?.body ?? "";
    expect(wt).toContain("Changed the counter reset path");
    wsr.ws.config.autonomy = "solo";
    wsr.ws.config.auto_accept_after = "30m";
    try {
      // "ok, but the human should decide" — flagged, never auto-accepted
      await ops.review(id, reviewer, "ok", "auth-adjacent change", "looks right, wants your eyes", true, undefined, undefined, { problem: "the change is not verified end to end", recommendation: "read the diff and accept or bounce it", options: ["accept", "bounce"] });
      const it = store.idx.get(id)!;
      expect(it.meta.ai_review?.needs_human).toBe(true);
      expect(ops.autoAcceptAt(it)).toBeUndefined();
      expect(ops.autoAcceptDue(Date.now() + 3_600_000)).not.toContain(id);
      const listed = (await (await api(`/api/items?status=in_review`)).json()) as Array<{
        id: string;
        auto_accept_at?: string;
      }>;
      expect(listed.find((i) => i.id === id)?.auto_accept_at).toBeUndefined();
      expect((await ops.brief(id)).autoAcceptAt).toBeUndefined();
      // a plain ok on a later submission auto-accepts again
      await ops.review(id, reviewer, "ok", "re-checked", "all good now");
      expect(ops.autoAcceptAt(store.idx.get(id)!)).toBeTruthy();
      expect(await ops.autoAccept(Date.now() + 3_600_000)).toContain(id);
      expect(store.idx.get(id)!.meta.status).toBe("done");
    } finally {
      wsr.ws.config.autonomy = "strict";
    }
  });

  it("auto_accept_rules pick the delay per item — never and needs_human stay with the human", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "light item", tier: "light" },
        { type: "task", title: "meta item", domains: ["meta"] },
        { type: "task", title: "plain item" },
        { type: "task", title: "nh item" },
      ],
      human,
    );
    const [light, meta, plain, nh] = ids;
    const agent = ctx.sessions.hello("rules-agent");
    const reviewer = ctx.sessions.hello("rules-reviewer");
    for (const id of ids) {
      await ops.approve(id);
      await ops.claim(id, agent);
      await ops.submit(id, agent, { what: "task done", how: "ran the steps" });
    }
    await ops.review(nh, reviewer, "ok", "borderline", "looks right, wants your eyes", true, undefined, undefined, { problem: "the change is not verified end to end", recommendation: "read the diff and accept or bounce it", options: ["accept", "bounce"] });
    for (const id of [light, meta, plain]) await ops.review(id, reviewer, "ok", undefined, "verified the work");

    wsr.ws.config.autonomy = "solo";
    wsr.ws.config.auto_accept_after = "30m";
    wsr.ws.config.auto_accept_rules = [
      { tier: "light", after: "5m" },
      { domains: ["meta"], after: "never" },
    ];
    try {
      // light → its own 5m delay; the item page names the rule and the time
      const at = ops.autoAcceptAt(store.idx.get(light)!)!;
      expect(at).toBeTruthy();
      const b = await ops.brief(light);
      expect(b.autoAcceptRule).toContain("rule #1");
      expect(b.autoAcceptRule).toContain("tier: light");
      const listed = (await (await api(`/api/items?status=in_review`)).json()) as Array<{ id: string; auto_accept_rule?: string }>;
      expect(listed.find((i) => i.id === light)?.auto_accept_rule).toContain("rule #1");
      // a never rule keeps the item in_review under every clock
      expect(ops.autoAcceptAt(store.idx.get(meta)!)).toBeUndefined();
      expect(ops.autoAcceptDue(Date.now() + 30 * 86_400_000)).not.toContain(meta);
      expect((await ops.brief(meta)).autoAcceptRule).toContain("never");
      // needs_human stays under every rule
      expect(ops.autoAcceptAt(store.idx.get(nh)!)).toBeUndefined();
      expect(ops.autoAcceptDue(Date.now() + 30 * 86_400_000)).not.toContain(nh);
      // no matching rule → the default auto_accept_after
      const plainAt = Date.parse(ops.autoAcceptAt(store.idx.get(plain)!)!);
      const plainRv = Date.parse(store.idx.get(plain)!.meta.ai_review!.reviewed_at);
      expect(plainAt - plainRv).toBe(30 * 60_000);
      // the light item accepts 5 minutes after its ok review, not 30
      const lightRv = Date.parse(store.idx.get(light)!.meta.ai_review!.reviewed_at);
      expect(ops.autoAcceptDue(lightRv + 4 * 60_000)).not.toContain(light);
      expect(await ops.autoAccept(lightRv + 6 * 60_000)).toContain(light);
      expect(store.idx.get(light)!.meta.status).toBe("done");
    } finally {
      wsr.ws.config.autonomy = "strict";
      wsr.ws.config.auto_accept_rules = [];
    }
  });

  it("solo never auto-approves a child of a draft plan — approving the plan releases it", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "known work" }, // 0
        { type: "epic", title: "still a draft plan" }, // 1
      ],
      human,
    );
    const [base, plan] = ids;
    await ops.approve(base);
    const agent = ctx.sessions.hello("solo-child-agent");
    wsr.ws.config.autonomy = "solo";
    try {
      // shaped like a follow-up (dep known) but parented under a draft plan —
      // plan approval gates the whole subtree, so it stays draft
      const p = await ops.propose(
        [
          { title: "child of draft plan", depends_on: [base], parent: plan, domains: ["teamengage"] },
          { title: "free follow-up", depends_on: [base], domains: ["teamengage"] },
        ],
        agent,
      );
      const [child, free] = p.ids;
      expect(store.idx.get(child)!.meta.status).toBe("draft");
      expect(store.idx.get(free)!.meta.status).toBe("ready");
      expect(p.ready).toEqual([free]);

      // approving the plan releases the child — the approve cascade reaches it
      await ops.approve(plan);
      expect(store.idx.get(child)!.meta.status).toBe("ready");
    } finally {
      wsr.ws.config.autonomy = "strict";
    }
  });
});

describe("auto_archive_after", () => {
  it("archives items done/dropped past the duration — starred and open items stay", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "old done" },
        { type: "task", title: "old dropped" },
        { type: "task", title: "starred done" },
        { type: "task", title: "still ready" },
      ],
      human,
    );
    const [doneId, droppedId, starredId, readyId] = ids;
    await ops.complete(doneId);
    await ops.drop(droppedId);
    await ops.complete(starredId);
    await ops.star(starredId, "yellow");
    await ops.approve(readyId);
    // terminal transitions stamp finished_at; a reopen clears it
    expect(store.idx.get(doneId)!.meta.finished_at).toBeTruthy();
    await ops.toDraft(doneId, "reopen by mistake");
    expect(store.idx.get(doneId)!.meta.finished_at).toBeUndefined();
    await ops.complete(doneId);

    // rule unset — nothing is ever due
    expect(ops.autoArchiveDue(Date.now() + 30 * 86_400_000)).toEqual([]);

    wsr.ws.config.auto_archive_after = "7d";
    try {
      const in8d = Date.now() + 8 * 86_400_000;
      // the shared fixture has older finished items too — assert membership
      const due = ops.autoArchiveDue(in8d);
      expect(due).toEqual(expect.arrayContaining([doneId, droppedId]));
      expect(due).not.toContain(starredId);
      expect(due).not.toContain(readyId);
      const got = await ops.autoArchive(in8d);
      expect(got).toEqual(expect.arrayContaining([doneId, droppedId]));
      expect(got).not.toContain(starredId);
      expect(store.idx.get(doneId)!.meta.archived).toBe(true);
      expect(store.idx.get(droppedId)!.meta.archived).toBe(true);
      expect(store.idx.get(starredId)!.meta.archived).toBeUndefined();
      expect(store.idx.get(readyId)!.meta.archived).toBeUndefined();
      // each archive is an event with actor daemon
      const { readAllEvents } = await import("../../core/events/log.js");
      const r = await readAllEvents(join(wsr.ws.plansDir, "events"));
      const ev = r.events.find((e) => e.item === doneId && e.action === "archive");
      expect(ev?.actor).toBe("daemon");
    } finally {
      delete wsr.ws.config.auto_archive_after;
    }
  });

  it("closing a finished plan archives its parts under the rule", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "epic", title: "finished plan" },
        { type: "task", title: "part one" },
        { type: "task", title: "part two" },
        { type: "epic", title: "open plan" },
        { type: "task", title: "open part" },
      ],
      human,
    );
    const [epic, p1, p2, epic2, p3] = ids;
    await ops.setParent(p1, epic);
    await ops.setParent(p2, epic);
    await ops.setParent(p3, epic2);
    await ops.complete(p1);
    await ops.drop(p2);

    wsr.ws.config.auto_archive_after = "7d";
    try {
      // all parts finished → the auto-done sweep archives them in the same
      // step; the epic stays visible
      await ops.autoCompletePlans();
      expect(store.idx.get(epic)!.meta.status).toBe("done");
      expect(store.idx.get(p1)!.meta.archived).toBe(true);
      expect(store.idx.get(p2)!.meta.archived).toBe(true);
      expect(store.idx.get(epic)!.meta.archived).toBeUndefined();
      // a plan with an open part finishes nothing and archives nothing
      expect(store.idx.get(p3)!.meta.archived).toBeUndefined();
      expect(store.idx.get(epic2)!.meta.status).not.toBe("done");
    } finally {
      delete wsr.ws.config.auto_archive_after;
    }
  });
});

describe("auto_release_after", () => {
  it("releases dead-session claims past the duration — live, review and other-machine claims stay", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "stuck work" },
        { type: "task", title: "live work" },
        { type: "task", title: "review work" },
        { type: "task", title: "other machine work" },
      ],
      human,
    );
    const [stuck, live, reviewId, other] = ids;
    for (const id of ids) await ops.approve(id);
    const deadAgent = ctx.sessions.hello("dead-agent");
    // a real pid keeps this session live at any clock reading — TE-0423's
    // early sweep reads holder death, not only claim staleness
    const liveAgent = ctx.sessions.hello("live-agent", { pid: process.pid });
    await ops.claim(stuck, deadAgent);
    await ops.claim(live, liveAgent);
    await ops.claim(reviewId, deadAgent);
    await ops.submit(reviewId, deadAgent, { what: "task done", how: "ran the steps" });
    // a claim held on another machine — written into the index like a pull does
    const now = new Date().toISOString();
    store.idx.setClaim({
      item: other,
      holder: "peer@otherbox#aa11",
      actor: "agent",
      machine: "otherbox",
      targets: [],
      claimed_at: now,
      last_seen: now,
    });
    ctx.sessions.disconnect(deadAgent.id);

    // TE-0207: the sweep defaults on (2h) — "0" is the disable
    wsr.ws.config.auto_release_after = "0";
    expect(ops.autoReleaseDue(Date.now() + 30 * 86_400_000)).toEqual([]);

    wsr.ws.config.auto_release_after = "24h";
    try {
      const later = Date.now() + 25 * 3_600_000;
      // TE-0207: a live holder does not protect a stale claim — keep this
      // one's last_seen fresh at the check instant so it stays
      const liveClaim = store.idx.claims.get(live)!;
      store.idx.setClaim({ ...liveClaim, last_seen: new Date(later - 3_600_000).toISOString() });
      const due = ops.autoReleaseDue(later);
      expect(due).toContain(stuck);
      expect(due).not.toContain(live); // live session and a fresh claim
      expect(due).not.toContain(reviewId); // in_review
      expect(due).not.toContain(other); // another machine's claim
      const got = await ops.autoRelease(later);
      expect(got.map((s) => s.id)).toContain(stuck);
      const st = store.idx.get(stuck)!;
      expect(st.meta.status).toBe("ready");
      expect(store.idx.claims.get(stuck)).toBeUndefined();
      // the item log and the event name the daemon
      const logSec = st.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
      expect(logSec).toMatch(/daemon released/);
      const { readAllEvents } = await import("../../core/events/log.js");
      const r = await readAllEvents(join(wsr.ws.plansDir, "events"));
      expect(r.events.find((e) => e.item === stuck && e.action === "release")?.actor).toBe("daemon");
      // the live and foreign claims are untouched
      expect(store.idx.claims.get(live)?.holder).toBe(liveAgent.id);
      expect(store.idx.claims.get(other)?.machine).toBe("otherbox");
      await ops.release(live, liveAgent);
      store.idx.setClaim(null, other);
    } finally {
      delete wsr.ws.config.auto_release_after;
    }
  });

  it("TE-0346: a dead non-submitter claim on an in-review item is swept — the submitter's claim stays", async () => {
    const { FakeClock } = await import("../../core/clock/clock.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    // one shared FakeClock for ops and the registry — the sweep bound is pinned
    const clock = new FakeClock("2026-11-29T00:00:00Z");
    const sessions = new SessionRegistry("test", undefined, clock);
    const ops = new WorkspaceOps(wsr, sessions, undefined, undefined, clock);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "submitted work" },
        { type: "task", title: "work with a foreign claim" },
      ],
      human,
    );
    const [mine, foreign] = ids;
    for (const id of ids) await ops.approve(id);
    const coder = sessions.hello("coder", { model: "swe-2-high" });
    await ops.claim(mine, coder);
    await ops.submit(mine, coder, { what: "task done", how: "ran the steps" });
    const reviewer = sessions.hello("reviewer", { model: "claude-sonnet" });
    await ops.claim(foreign, reviewer);
    await ops.submit(foreign, reviewer, { what: "task done", how: "ran the steps" });
    // D-0156: reviewer claims cannot arise by the normal flow — fabricate
    // one: a dead claim on an in-review item whose declared model is not
    // the submitter of the standing submission
    const base = new Date(clock.now()).toISOString();
    store.idx.setClaim({
      item: foreign,
      holder: "ghost@test#zz99",
      actor: "agent",
      machine: "test",
      targets: [],
      claimed_at: base,
      last_seen: base,
      model: "other-model",
    });
    // the submitter's claim ages the same way and its session dies too
    sessions.disconnect(coder.id);
    sessions.disconnect(reviewer.id);
    store.idx.setClaim({ ...store.idx.claims.get(mine)!, last_seen: base });
    wsr.ws.config.auto_release_after = "2h";
    try {
      clock.advance(2 * 60 * 60_000 + 1);
      const due = ops.autoReleaseDue();
      expect(due).toContain(foreign);
      expect(due).not.toContain(mine);
      const got = await ops.autoRelease();
      expect(got.map((s) => s.id)).toContain(foreign);
      expect(store.idx.claims.get(foreign)).toBeUndefined();
      // the submission keeps its claim and its status — only the lock went
      const st = store.idx.get(mine)!;
      expect(st.claim?.holder).toBe(coder.id);
      expect(st.meta.status).toBe("in_review");
      expect(store.idx.get(foreign)!.meta.status).toBe("in_review");
    } finally {
      delete wsr.ws.config.auto_release_after;
    }
  });

  it("TE-0346: an adopted claim carries the adopter's model — the in-review sweep keeps the submitter's claim", async () => {
    const { FakeClock } = await import("../../core/clock/clock.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const clock = new FakeClock("2026-11-29T00:00:00Z");
    const sessions = new SessionRegistry("test", undefined, clock);
    const ops = new WorkspaceOps(wsr, sessions, undefined, undefined, clock);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "adopted work" }], human);
    const [item] = ids;
    await ops.approve(item);
    // session A claims under model-x and dies
    const a = sessions.hello("coder", { model: "model-x" });
    await ops.claim(item, a);
    sessions.disconnect(a.id);
    // a new session of the same agent name under model-y adopts the claim
    const { session: b, resume } = await ops.hello(
      "coder",
      undefined,
      undefined,
      undefined,
      "model-y",
      item,
    );
    expect(resume.map((c) => c.item)).toEqual([item]);
    // the rebound claim declares the adopter's model, not the dead session's
    expect(store.idx.claims.get(item)?.model).toBe("model-y");
    await ops.submit(item, b, { what: "task done", how: "ran the steps" });
    sessions.disconnect(b.id);
    wsr.ws.config.auto_release_after = "2h";
    try {
      clock.advance(2 * 60 * 60_000 + 1);
      // claim.model (model-y) matches submitted_model — the submitter's
      // claim is not a dead foreign one, so the sweep leaves it alone
      expect(ops.autoReleaseDue()).toEqual([]);
      expect(await ops.autoRelease()).toEqual([]);
      expect(store.idx.claims.get(item)?.holder).toBe(b.id);
      expect(store.idx.get(item)!.meta.status).toBe("in_review");
    } finally {
      delete wsr.ws.config.auto_release_after;
    }
  });
});

describe("batch actions", () => {
  // dozens of store ops plus the batch calls — real work that needs more
  // than the default 30 s when the suite runs under parallel load
  it("accept all takes the ok-reviewed, approve takes a plan's drafts, archive takes finished — agents get FORBIDDEN", { timeout: 120_000 }, async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "ok one" },
        { type: "task", title: "ok two" },
        { type: "task", title: "ok three" },
        { type: "task", title: "bad review" },
        { type: "task", title: "nh review" },
        { type: "epic", title: "draft plan" },
        { type: "task", title: "draft part a" },
        { type: "task", title: "draft part b" },
        { type: "task", title: "fin a" },
        { type: "task", title: "fin b" },
      ],
      human,
    );
    const [ok1, ok2, ok3, bad, nh, epic, da, db, fa, fb] = ids;
    const agent = ctx.sessions.hello("batch-agent");
    const reviewer = ctx.sessions.hello("batch-reviewer");
    for (const id of [ok1, ok2, ok3, bad, nh]) {
      await ops.approve(id);
      await ops.claim(id, agent);
      await ops.submit(id, agent, { what: "task done", how: "ran the steps" });
    }
    await ops.review(ok1, reviewer, "ok", undefined, "verified the work");
    await ops.review(ok2, reviewer, "ok", undefined, "verified the work");
    await ops.review(ok3, reviewer, "ok", undefined, "verified the work");
    await ops.review(bad, reviewer, "issues", "broken", "goes back for fixes", undefined, undefined, undefined, { problem: "the change is not verified end to end", recommendation: "read the diff and accept or bounce it", options: ["accept", "bounce"] });
    await ops.review(nh, reviewer, "ok", "risky bit", "wants your eyes", true, undefined, undefined, { problem: "the change is not verified end to end", recommendation: "read the diff and accept or bounce it", options: ["accept", "bounce"] });
    await ops.setParent(da, epic);
    await ops.setParent(db, epic);
    await ops.complete(fa);
    await ops.complete(fb);

    const call = (body: unknown, headers: Record<string, string> = {}) =>
      api("/api/batch", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }).then((r) => r.json().then((j) => ({ status: r.status, j })));

    // an agent session identity on the batch route is refused
    expect((await call({ op: "accept", ids: [ok1] }, { "x-te-session": "agent-x" })).status).toBe(403);
    // a bad op is a usage error
    expect((await call({ op: "frotz", ids: [] })).status).toBe(400);

    // accept all in view: 3 ok go done, issues + needs_human are skipped
    const accept = await call({ op: "accept", ids: [ok1, ok2, ok3, bad, nh] });
    expect(accept.j.done.sort()).toEqual([ok1, ok2, ok3].sort());
    expect(accept.j.skipped.map((s: { id: string }) => s.id).sort()).toEqual([bad, nh].sort());
    expect(store.idx.get(ok1)!.meta.status).toBe("done");
    expect(store.idx.get(nh)!.meta.status).toBe("in_review");
    // each accepted item wrote its own accept event
    const { readAllEvents } = await import("../../core/events/log.js");
    const evs = (await readAllEvents(join(wsr.ws.plansDir, "events"))).events;
    for (const id of [ok1, ok2, ok3]) {
      expect(evs.some((e) => e.item === id && e.action === "accept")).toBe(true);
    }

    // approve all parts of the plan — server computes the draft children
    const approve = await call({ op: "approve", plan: epic });
    expect(approve.j.done.sort()).toEqual([da, db].sort());
    expect(store.idx.get(da)!.meta.status).toBe("ready");
    expect(store.idx.get(db)!.meta.status).toBe("ready");

    // archive finished — an unfinished id is skipped, not archived
    const archive = await call({ op: "archive", ids: [fa, fb, da] });
    expect(archive.j.done.sort()).toEqual([fa, fb].sort());
    expect(archive.j.skipped.map((s: { id: string }) => s.id)).toEqual([da]);
    expect(store.idx.get(fa)!.meta.archived).toBe(true);
    expect(store.idx.get(da)!.meta.archived).toBeUndefined();
  });

  // TE-0365: the advice page's ops — reject, drop and answer ({id, option}
  // pairs) — same human-only gate, plus the stale-advice skip
  it("reject, drop and answer are human-only; a stale advice is skipped and named", { timeout: 120_000 }, async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "to reject" },
        { type: "task", title: "to drop" },
        { type: "task", title: "to answer" },
        { type: "task", title: "stale advice" },
      ],
      human,
    );
    const [rj, dr, an, st] = ids;
    const agent = ctx.sessions.hello("batch2-agent");
    // reject needs in_review; answer needs an open question from the holder
    await ops.approve(rj);
    await ops.claim(rj, agent);
    await ops.submit(rj, agent, { what: "task done", how: "ran the steps" });
    await ops.approve(an);
    await ops.claim(an, agent);
    await ops.ask(an, agent, "which one?", ["a", "b"]);

    const call = (body: unknown, headers: Record<string, string> = {}) =>
      api("/api/batch", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      }).then((r) => r.json().then((j) => ({ status: r.status, j })));

    // each new op stays human-only — an agent session is refused
    for (const body of [
      { op: "reject", ids: [rj] },
      { op: "drop", ids: [dr] },
      { op: "answer", pairs: [{ id: an, option: "a" }] },
    ]) {
      expect((await call(body, { "x-te-session": "agent-x" })).status).toBe(403);
    }

    // answer refuses a call without pairs
    expect((await call({ op: "answer", ids: [an] })).status).toBe(400);

    // the pair's option becomes the answer; the question clears
    const ans = await call({ op: "answer", pairs: [{ id: an, option: "a" }] });
    expect(ans.j.done).toEqual([an]);
    expect(store.idx.get(an)!.meta.question).toBeUndefined();
    expect(store.idx.get(an)!.meta.status).toBe("in_progress");

    // drop and reject land like their single-item forms
    const drp = await call({ op: "drop", ids: [dr] });
    expect(drp.j.done).toEqual([dr]);
    expect(store.idx.get(dr)!.meta.status).toBe("dropped");
    const rej = await call({ op: "reject", ids: [rj] });
    expect(rej.j.done).toEqual([rj]);
    expect(store.idx.get(rj)!.meta.status).toBe("in_progress");

    // an advice record pinned to an older status/version is stale — the
    // batch for its action skips the item and names it
    const pinned = store.idx.get(st)!;
    mkdirSync(join(plans, "advice", "test"), { recursive: true });
    writeFileSync(
      join(plans, "advice", "test", `${st}.json`),
      JSON.stringify({
        item: st,
        action: "approve_plan",
        plain: "looks ready",
        reason: "small",
        risk: "low",
        by: "adv@test#1",
        machine: "test",
        at: "2026-11-29T00:00:00Z",
        status: pinned.meta.status,
        version: pinned.meta.version,
      }),
    );
    await ops.approve(st); // status and version move past the pin
    const skipped = await call({ op: "approve", ids: [st] });
    expect(skipped.j.done).toEqual([]);
    expect(skipped.j.skipped).toEqual([{ id: st, reason: expect.stringContaining("stale") }]);
    expect(store.idx.get(st)!.meta.status).toBe("ready");
    // a stale record for a different action never gates — drop still lands
    const d2 = await call({ op: "drop", ids: [st] });
    expect(d2.j.done).toEqual([st]);
    expect(store.idx.get(st)!.meta.status).toBe("dropped");
  });
});

describe("drop flags: agent asks, human decides", () => {
  it("flag → inbox → unflag keeps it; flag → drop drops it and clears the flag", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "stale idea" },
        { type: "task", title: "superseded work" },
      ],
      human,
    );
    const [keep, drop] = ids;
    const post = (path: string, body: unknown = {}) =>
      api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const flags = async () =>
      ((await (await api("/api/inbox")).json()) as { drop_flags: Array<{ id: string; by: string; reason?: string; status: string }> }).drop_flags;

    const agent = ctx.sessions.hello("flagger", { tier: "light" }); // any tier may flag
    await ops.flagDrop(keep, agent, "no longer needed");
    expect(store.idx.get(keep)!.meta.status).toBe("draft"); // advisory — status untouched
    expect(store.idx.get(keep)!.meta.drop_request?.by).toBe(agent.id);
    const f1 = await flags();
    expect(f1.map((f) => f.id)).toContain(keep);
    expect(f1.find((f) => f.id === keep)).toMatchObject({ reason: "no longer needed", status: "draft" });

    // humans can't flag, agents can't unflag
    await expect(ops.flagDrop(keep, "human" as never)).rejects.toThrow(/agent-only/);
    expect((await post(`/api/items/${keep}/unflag`)).status).toBe(200);
    expect(store.idx.get(keep)!.meta.drop_request).toBeUndefined();
    expect((await post(`/api/items/${keep}/unflag`)).status).toBeGreaterThanOrEqual(400); // nothing to dismiss

    // approve → ready, flag, drop: the flag is consumed by the drop
    await ops.approve(drop);
    await ops.flagDrop(drop, agent, "superseded by GL-other");
    const d = await post(`/api/items/${drop}/drop`, { reason: "superseded by GL-other" });
    expect(d.status).toBe(200);
    expect(store.idx.get(drop)!.meta).toMatchObject({ status: "dropped" });
    expect(store.idx.get(drop)!.meta.drop_request).toBeUndefined();
    expect((await flags()).map((f) => f.id)).not.toContain(drop);

    // flagging a claimed item doesn't interrupt it — the drop does the cleanup
    const { ids: cids } = await store.createItems([{ type: "task", title: "in-flight" }], human);
    await ops.approve(cids[0]);
    const worker = ctx.sessions.hello("worker");
    await ops.claim(cids[0], worker);
    await ops.flagDrop(cids[0], worker, "blocked forever");
    expect(store.idx.get(cids[0])!.meta.status).toBe("in_progress");
    expect(store.idx.claims.has(cids[0])).toBe(true);
    expect((await post(`/api/items/${cids[0]}/drop`, { reason: "blocked forever" })).status).toBe(200);
    expect(store.idx.claims.has(cids[0])).toBe(false);
  });
});

describe("deps: change depends_on after creation", () => {
  it("set, clear, and validation — missing / self / cycle refused", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "dep base" },
        { type: "task", title: "dep mid" },
        { type: "task", title: "dep leaf" },
      ],
      human,
    );
    const [base, mid, leaf] = ids;
    const post = (id: string, depends_on: string[]) =>
      api(`/api/items/${id}/deps`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ depends_on }),
      });

    expect((await post(mid, [base])).status).toBe(200);
    expect(store.idx.get(mid)!.meta.depends_on).toEqual([base]);
    expect((await post(leaf, [mid])).status).toBe(200);

    // closing a cycle: base may not wait on leaf (leaf → mid → base)
    const cyc = await post(base, [leaf]);
    expect(cyc.status).toBe(400);
    expect(await cyc.text()).toMatch(/cycle/);
    // self and missing
    expect((await post(base, [base])).status).toBe(400);
    expect((await post(base, ["WS-9999"])).status).toBe(404);
    expect((await post(base, ["not an id"])).status).toBe(400);
    // empty clears; a dropped dep satisfies dependents
    expect((await post(leaf, [])).status).toBe(200);
    expect(store.idx.get(leaf)!.meta.depends_on).toEqual([]);
    expect((await api(`/api/items/${base}/drop`, { method: "POST" })).status).toBe(200);
    expect(store.idx.get(mid)!.blocked).toBe(false); // dropped counts as done
  });
});

describe("editDraft: agent rewrites a draft", () => {
  it("fields + sections land on the item; drafts only, planner tier only", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "task", title: "edit me" },
        { type: "task", title: "edit target" },
        { type: "epic", title: "edit epic" },
      ],
      human,
    );
    const [id, dep, epic] = ids;
    const light = ctx.sessions.hello("lite", { tier: "light" });
    const planner = ctx.sessions.hello("plnr", { tier: "standard" });

    await expect(ops.editDraft(id, light, { reason: "x", title: "y" })).rejects.toThrow(/standard- or heavy/);
    await expect(ops.editDraft(id, planner, { title: "y" } as never)).rejects.toThrow(/reason/);

    await ops.editDraft(id, planner, {
      reason: "fuller spec",
      title: "edited title",
      summary: "New summary body.",
      acceptance: ["a1", "a2"],
      depends_on: [dep],
      parent: epic,
      tier: "heavy",
      domains: ["infra"],
      sections: { Approach: "Do it sideways." },
    });
    const it = store.idx.get(id)!;
    expect(it.meta).toMatchObject({
      title: "edited title",
      status: "draft",
      tier: "heavy",
      depends_on: [dep],
      parent: epic,
      domains: ["infra"],
    });
    const body = (h: string) => it.sections.find((s) => s.heading === h)?.body ?? "";
    expect(body("Summary")).toContain("New summary body.");
    expect(body("Acceptance")).toContain("- [ ] a1");
    expect(body("Acceptance")).toContain("- [ ] a2");
    expect(body("Approach")).toContain("Do it sideways.");
    expect(body("Log")).toMatch(/edited the draft \(.*\): fuller spec/);
    // protected sections are refused
    await expect(
      ops.editDraft(id, planner, { reason: "r", sections: { Notes: "forged" } }),
    ).rejects.toThrow(/managed by TeamEngage/);
    await expect(
      ops.editDraft(id, planner, { reason: "r", sections: { Artifacts: "forged" } }),
    ).rejects.toThrow(/managed by TeamEngage/);

    // clears: tier "" → cleared, parent "" → cleared, deps [] → cleared
    await ops.editDraft(id, planner, { reason: "undo", parent: null, depends_on: [], tier: null });
    const cleared = store.idx.get(id)!.meta;
    expect(cleared.parent).toBeUndefined();
    expect(cleared.depends_on).toEqual([]);
    expect(cleared.tier).toBeUndefined();

    // not a draft → refused even for a human
    await ops.approve(id);
    await expect(ops.editDraft(id, "human", { reason: "late", title: "no" })).rejects.toThrow(/draft/);
    // validation: self-dep / dangling / cycle
    await expect(ops.editDraft(id, planner, { reason: "r", depends_on: [id] })).rejects.toThrow(/itself/);
    await expect(ops.editDraft(id, planner, { reason: "r", depends_on: ["WS-9999"] })).rejects.toThrow(NotFoundError);
  });
});

describe("reject --release and dead-holder takeover", () => {
  it("reject --release frees the claim → ready; the next claim resumes", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "rejected for reassign" }], human);
    const [id] = ids;
    await ops.approve(id);
    const s1 = ctx.sessions.hello("coder-1");
    await ops.claim(id, s1);
    await ops.submit(id, s1, { what: "task done", how: "ran the steps" });

    const r = await api(`/api/items/${id}/reject`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "reassign it", release: true }),
    });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { meta: { status: string } }).meta.status).toBe("ready");
    expect(store.idx.get(id)!.claim).toBeUndefined();
    // the submission's branch survives → the next claim reports a resume
    const s2 = ctx.sessions.hello("coder-2");
    const c = await ops.claim(id, s2);
    expect(c.claim.holder).toBe(s2.id);
  });

  it("a dead holder's in_progress claim is takeable; a live one is not; finding surfaces", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "stranded work" }], human);
    const [id] = ids;
    await ops.approve(id);
    const s1 = ctx.sessions.hello("gone-agent");
    await ops.claim(id, s1);
    const s2 = ctx.sessions.hello("new-agent");
    // live holder: a second session can't steal it
    await expect(ops.claim(id, s2)).rejects.toThrow(/already claimed/);
    // the holder's session ends → dead_claim finding + takeover allowed
    ctx.sessions.disconnect(s1.id);
    expect((await ops.findings()).some((f) => f.kind === "dead_claim" && f.item === id)).toBe(true);
    const c = await ops.claim(id, s2);
    expect(c.claim.holder).toBe(s2.id);
    expect(store.idx.get(id)!.meta.status).toBe("in_progress");
    expect((await ops.findings()).some((f) => f.kind === "dead_claim" && f.item === id)).toBe(false);
  });
});

describe("idle-expired holder (TE-0165)", () => {
  it("an expired no-pid session's claim is takeable like a dead claim", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "idle holder work" }], human);
    const [id] = ids;
    await ops.approve(id);
    const s1 = ctx.sessions.hello("idle-agent");
    await ops.claim(id, s1);
    const s2 = ctx.sessions.hello("taker-agent");
    await expect(ops.claim(id, s2)).rejects.toThrow(/already claimed/);
    s1.last_seen = new Date(Date.now() - ctx.sessions.idleAfterMs - 1000).toISOString();
    const c = await ops.claim(id, s2);
    expect(c.claim.holder).toBe(s2.id);
  });
});

describe("attach/detach artifacts", () => {
  it("attach copies the file, writes the line and logs; detach removes only the line", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const agent = ctx.sessions.hello("art-agent");
    const root = join(home, "ws");
    writeFileSync(join(root, "shot.png"), Buffer.from([1, 2, 3, 4]));

    // on a ready item, no claim needed
    const r = await ops.attach("WS-0001", agent, { path: "shot.png", caption: "home" });
    expect(r).toMatchObject({ path: "_root/ws-0001-shot.png", copied: true, already: false });
    expect(existsSync(join(root, ".artifacts", "_root", "ws-0001-shot.png"))).toBe(true);
    const itemText = () => readFileSync(join(plans, store.idx.get("WS-0001")!.path), "utf8");
    expect(itemText()).toContain("- _root/ws-0001-shot.png — home");
    expect(itemText()).toContain("attached .artifacts/_root/ws-0001-shot.png");
    // second attach of the same path is a no-op
    expect((await ops.attach("WS-0001", agent, { path: "shot.png", caption: "home" })).already).toBe(true);
    // works on a draft too (WS-0003 is draft)
    await ops.attach("WS-0003", agent, { path: "shot.png", caption: "d" });
    expect(readFileSync(join(plans, store.idx.get("WS-0003")!.path), "utf8")).toContain("- _root/ws-0003-shot.png — d");

    // refusals: '..', missing file, bad type, oversized
    await expect(ops.attach("WS-0001", agent, { path: "../shot.png", caption: "x" })).rejects.toThrow(/\.\./);
    await expect(ops.attach("WS-0001", agent, { path: "nope.png", caption: "x" })).rejects.toThrow(/not found/);
    writeFileSync(join(root, "evil.exe"), "x");
    await expect(ops.attach("WS-0001", agent, { path: "evil.exe", caption: "x" })).rejects.toThrow(/not an allowed artifact type/);
    const big = join(root, "big.png");
    writeFileSync(big, Buffer.alloc(6 * 1024 * 1024, 0));
    await expect(ops.attach("WS-0001", agent, { path: "big.png", caption: "x" })).rejects.toThrow(/max_mb/);
    // name clash: different content under the same dest name
    writeFileSync(join(root, "shot.png"), Buffer.from([9, 9, 9]));
    await expect(ops.attach("WS-0001", agent, { path: "shot.png", caption: "x" })).rejects.toThrow(/different content/);

    // sensitive: !sensitive tag on the line + warning in the reply
    writeFileSync(join(root, "priv.png"), Buffer.from([5]));
    const s = await ops.attach("WS-0001", agent, { path: "priv.png", caption: "private", domains: ["ui"], sensitive: true });
    expect(s.warning).toMatch(/plans git repo/);
    expect(itemText()).toContain("- _root/ws-0001-priv.png — private #ui !sensitive");

    // detach removes the line, keeps the file
    const d = await ops.detach("WS-0001", agent, "_root/ws-0001-shot.png");
    expect(d.path).toBe("_root/ws-0001-shot.png");
    expect(itemText()).not.toContain("- _root/ws-0001-shot.png — home");
    expect(itemText()).toContain("detached .artifacts/_root/ws-0001-shot.png");
    expect(existsSync(join(root, ".artifacts", "_root", "ws-0001-shot.png"))).toBe(true);
    await expect(ops.detach("WS-0001", agent, "_root/ws-0001-shot.png")).rejects.toThrow(/no artifact/);
  });

  it("domains equal to the item's write no #tags (the line inherits); specific tags stay (TE-0170)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const agent = ctx.sessions.hello("art-domains");
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [{ type: "task", title: "artifact domains", domains: ["bug", "gpio"] }],
      human,
    );
    const [id] = ids;
    const root = join(home, "ws");
    const itemText = () => readFileSync(join(plans, store.idx.get(id)!.path), "utf8");
    const domainsOf = (p: string) =>
      store.idx.get(id)!.artifacts.find((x) => x.path === p)!.domains;

    // an echo of the item's domains (any order) writes no own #tags — the
    // line inherits the live item domains in parseArtifacts
    writeFileSync(join(root, "eq.png"), Buffer.from([1]));
    const eq = await ops.attach(id, agent, {
      path: "eq.png",
      caption: "same",
      domains: ["gpio", "bug"],
    });
    expect(itemText()).toContain(`- ${eq.path} — same\n`);
    expect(domainsOf(eq.path)).toEqual(["bug", "gpio"]);

    // artifact-specific tags are written as own #tags
    writeFileSync(join(root, "spec.png"), Buffer.from([2]));
    const sp = await ops.attach(id, agent, {
      path: "spec.png",
      caption: "specific",
      domains: ["ui"],
    });
    expect(itemText()).toContain(`- ${sp.path} — specific #ui\n`);
    expect(domainsOf(sp.path)).toEqual(["ui"]);
  });
});

describe("artifact file serving and lists", () => {
  it("serves files under .artifacts, refuses escapes, lists per item and workspace", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const agent = ctx.sessions.hello("art-serve");
    const root = join(home, "ws");
    writeFileSync(join(root, "a2.png"), Buffer.from([1, 2]));
    writeFileSync(join(root, "page.html"), "<html><body>mock</body></html>");
    writeFileSync(join(root, "icon.svg"), "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>");
    writeFileSync(join(root, "ui.png"), Buffer.from([3, 4]));
    await ops.attach("WS-0001", agent, { path: "a2.png", caption: "shot" });
    await ops.attach("WS-0001", agent, { path: "page.html", caption: "page" });
    await ops.attach("WS-0001", agent, { path: "icon.svg", caption: "icon" });
    await ops.attach("WS-0001", agent, { path: "ui.png", caption: "ui", domains: ["ui"], sensitive: false });

    const file = async (p: string) => api(`/api/artifacts/file?path=${encodeURIComponent(p)}`);
    const ok = await file("_root/ws-0001-a2.png");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/png");
    expect(ok.headers.get("content-security-policy")).toBeNull();
    // validators: an unchanged file revalidates to 304 with no body
    const etag = ok.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    expect(ok.headers.get("last-modified")).toBeTruthy();
    const cond = (h: Record<string, string>) =>
      fetch(`${daemon.url}/api/artifacts/file?path=${encodeURIComponent("_root/ws-0001-a2.png")}`, {
        headers: { authorization: `Bearer ${daemon.token}`, ...h },
      });
    const same = await cond({ "if-none-match": etag });
    expect(same.status).toBe(304);
    expect((await same.arrayBuffer()).byteLength).toBe(0);
    expect((await cond({ "if-modified-since": ok.headers.get("last-modified")! })).status).toBe(304);
    const imageAbs = join(root, ".artifacts", "_root", "ws-0001-a2.png");
    chmodSync(imageAbs, 0o000);
    try {
      const unreadable = await cond({ "if-none-match": etag });
      expect(unreadable.status).toBe(304);
      expect((await unreadable.arrayBuffer()).byteLength).toBe(0);
    } finally {
      chmodSync(imageAbs, 0o644);
    }
    // a changed file gets a new ETag and a full 200
    const { utimesSync } = await import("node:fs");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(root, ".artifacts", "_root", "ws-0001-a2.png"), later, later);
    const changed = await cond({ "if-none-match": etag });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
    const html = await file("_root/ws-0001-page.html");
    expect(html.status).toBe(200);
    expect(html.headers.get("content-security-policy")).toBe("sandbox");
    const svg = await file("_root/ws-0001-icon.svg");
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-security-policy")).toBe("sandbox");
    // .htm is not an allowed attach type — drop it into .artifacts/ directly
    // (name carries no item id, so artifacts import files it under no_item)
    writeFileSync(join(root, ".artifacts", "_root", "page.htm"), "<html><body>htm</body></html>");
    const htm = await file("_root/page.htm");
    expect(htm.status).toBe(200);
    expect(htm.headers.get("content-security-policy")).toBe("sandbox");
    // escapes: '..' and a symlink pointing outside are refused/404
    expect((await file("../workspace.yaml")).status).toBe(403);
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(plans, "workspace.yaml"), join(root, ".artifacts", "_root", "link.yaml"));
    expect((await file("_root/link.yaml")).status).toBe(403);
    expect((await file("_root/nope.png")).status).toBe(404);
    // no token → 401
    const bare = await fetch(`${daemon.url}/api/artifacts/file?path=_root/ws-0001-a2.png`);
    expect(bare.status).toBe(401);

    const list = (await (await api("/api/items/WS-0001/artifacts")).json()) as Array<{
      path: string;
      item: string;
      local: boolean;
      machine: string;
      attached_at?: string;
    }>;
    expect(list.map((a) => a.path)).toContain("_root/ws-0001-a2.png");
    expect(list.every((a) => a.item === "WS-0001")).toBe(true);
    const local = list.find((a) => a.path === "_root/ws-0001-a2.png")!;
    expect(local.local).toBe(true);
    expect(local.machine).toBe("test");
    expect(local.attached_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const all = (await (await api("/api/artifacts?domain=ui")).json()) as Array<{ path: string; domains: string[] }>;
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((a) => a.domains.includes("ui"))).toBe(true);
  });

  it("marks another host from the attach record and unknown for an older artifact line", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "Artifact provenance fixture" }], human);
    const artifact_file = join(plans, store.idx.get(ids[0])!.path);
    writeFileSync(
      artifact_file,
      `${readFileSync(artifact_file, "utf8")}\n## Artifacts\n` +
        "- harbor/rehearsal.html — harbor rehearsal report\n- harbor/old-report.html — old rehearsal report\n" +
        "\n## Log\n- 2026-12-01T00:00:00Z reviewer@harbor#aa attached .artifacts/harbor/rehearsal.html — harbor rehearsal report\n",
    );
    await store.idx.upsertFile(artifact_file);
    const list = (await (await api(`/api/items/${ids[0]}/artifacts`)).json()) as Array<{
      path: string;
      local: boolean;
      machine: string;
    }>;
    expect(list.find((artifact) => artifact.path === "harbor/rehearsal.html")).toMatchObject({
      local: false,
      machine: "harbor",
    });
    expect(list.find((artifact) => artifact.path === "harbor/old-report.html")).toMatchObject({
      local: false,
      machine: "unknown",
    });
  });
});

describe("interactive artifact approval (TE-0876)", () => {
  const INTERACTIVE_CSP =
    "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
    "img-src data:; font-src data:; connect-src 'none'; form-action 'none'";
  let artifactSeq = 0;

  const prepare = async (label: string): Promise<{ path: string; abs: string }> => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const agent = ctx.sessions.hello(`art-int-${label}`);
    const root = join(home, "ws");
    artifactSeq += 1;
    const name = `${label}-${artifactSeq}.html`;
    writeFileSync(
      join(root, name),
      "<!doctype html><html><body><h1>prototype</h1><script>console.log('prototype')</script></body></html>",
    );
    const attached = await ops.attach("WS-0001", agent, { path: name, caption: label });
    return { path: attached.path, abs: join(root, ".artifacts", attached.path) };
  };
  const fileUrl = (path: string, ws = "ws") =>
    `/api/artifacts/file?path=${encodeURIComponent(path)}&mode=interactive&ws=${ws}`;
  const stateUrl = (path: string, ws = "ws") =>
    `/api/artifacts/approval?path=${encodeURIComponent(path)}&ws=${ws}`;
  const approve = async (path: string, sha256?: string, headers: Record<string, string> = {}) =>
    api("/api/artifacts/approval", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ path, ...(sha256 ? { sha256 } : {}) }),
    });
  const gitStatus = () => execFileSync("git", ["status", "--porcelain"], { cwd: plans, encoding: "utf8" });

  it("approval is exact, machine-local and human-only; damaged records fail closed", async () => {
    const art = await prepare("trust");
    expect((await api(fileUrl(art.path))).headers.get("content-security-policy")).toBe("sandbox");

    const firstState = (await (await api(stateUrl(art.path))).json()) as { approved: boolean; sha256: string };
    expect(firstState.approved).toBe(false);
    expect(firstState.sha256).toMatch(/^[0-9a-f]{64}$/);

    const refused = await approve(art.path, firstState.sha256, { "x-te-session": "agent-approval-attempt" });
    expect(refused.status).toBe(403);
    expect(((await (await api(stateUrl(art.path))).json()) as { approved: boolean }).approved).toBe(false);

    const plansBefore = gitStatus();
    const approvedRes = await approve(art.path, firstState.sha256);
    expect(approvedRes.status).toBe(200);
    const approved = (await approvedRes.json()) as { approved: boolean; approved_at: string };
    expect(approved.approved).toBe(true);
    expect(approved.approved_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // the approval is a machine-local record: the shared plans repo does not change
    expect(gitStatus()).toBe(plansBefore);
    expect((await api(fileUrl(art.path))).headers.get("content-security-policy")).toBe(INTERACTIVE_CSP);

    // one changed byte withdraws the approval; restoring the exact bytes restores it
    const original = readFileSync(art.abs);
    const mutated = Buffer.from(original);
    mutated[0] = mutated[0] === 60 ? 62 : 60;
    writeFileSync(art.abs, mutated);
    expect((await api(fileUrl(art.path))).headers.get("content-security-policy")).toBe("sandbox");
    writeFileSync(art.abs, original);
    expect((await api(fileUrl(art.path))).headers.get("content-security-policy")).toBe(INTERACTIVE_CSP);

    // a damaged approval record is not trusted and the daemon keeps serving
    const trustDir = join(home, ".teamengage", "artifact-trust");
    const recordFile = readdirSync(trustDir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ name, text: readFileSync(join(trustDir, name), "utf8") }))
      .find((r) => r.text.includes(`"path": "${art.path}"`))?.name;
    expect(recordFile).toBeTruthy();
    writeFileSync(join(trustDir, recordFile!), "{not json");
    expect((await api(fileUrl(art.path))).headers.get("content-security-policy")).toBe("sandbox");
    expect((await api(stateUrl(art.path))).status).toBe(200);
    expect(((await (await api(stateUrl(art.path))).json()) as { approved: boolean }).approved).toBe(false);
    expect((await api("/api/items")).status).toBe(200);
  });

  it("the same path and bytes in another workspace are not approved", async () => {
    const art = await prepare("foreign");
    const firstState = (await (await api(stateUrl(art.path))).json()) as { sha256: string };
    expect((await approve(art.path, firstState.sha256)).status).toBe(200);
    expect((await api(fileUrl(art.path))).headers.get("content-security-policy")).toBe(INTERACTIVE_CSP);

    const root2 = join(home, "wsx-root");
    const plans2 = join(root2, ".teamengage");
    mkdirSync(join(plans2, "items", "WX"), { recursive: true });
    writeFileSync(
      join(plans2, "workspace.yaml"),
      "name: wsx\nprefix: WX\nresources:\n  self: { kind: git, path: . }\n",
    );
    execFileSync("git", ["init", "-b", "main"], { cwd: plans2 });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans2 });
    execFileSync("git", ["config", "user.name", "t"], { cwd: plans2 });
    const ws2 = resolveWorkspace(root2, { home });
    const store2 = new PlansStore(ws2, "test");
    await store2.init();
    ctx.workspaces.set("wsx", { ws: ws2, store: store2 });
    try {
      mkdirSync(join(root2, ".artifacts", "_root"), { recursive: true });
      writeFileSync(join(root2, ".artifacts", art.path), readFileSync(art.abs));
      expect((await api(fileUrl(art.path, "wsx"))).headers.get("content-security-policy")).toBe("sandbox");
      const foreignState = (await (await api(stateUrl(art.path, "wsx"))).json()) as { approved: boolean };
      expect(foreignState.approved).toBe(false);
    } finally {
      ctx.workspaces.delete("wsx");
    }
  });

  it("If-None-Match cannot reuse bytes across approval or a same-size same-mtime edit", async () => {
    const art = await prepare("cache");
    const url = fileUrl(art.path);
    const first = await api(url);
    expect(first.headers.get("content-security-policy")).toBe("sandbox");
    const sandboxTag = first.headers.get("etag")!;
    expect(sandboxTag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);

    const state = (await (await api(stateUrl(art.path))).json()) as { sha256: string };
    expect((await approve(art.path, state.sha256)).status).toBe(200);
    const policyRevalidation = await fetch(`${daemon.url}${url}`, {
      headers: { authorization: `Bearer ${daemon.token}`, "if-none-match": sandboxTag },
    });
    // approval alone changes the validator — a cached sandbox-policy response
    // cannot be reused for the interactive-policy answer
    expect(policyRevalidation.status).toBe(200);
    expect(policyRevalidation.headers.get("content-security-policy")).toBe(INTERACTIVE_CSP);
    const approvedTag = policyRevalidation.headers.get("etag")!;
    expect(approvedTag).not.toBe(sandboxTag);

    // change one byte but keep size and mtime exactly: the content sha256 in
    // the validator still forces a full reply under the downgraded policy
    const st = statSync(art.abs);
    const bytes = readFileSync(art.abs);
    bytes[0] = bytes[0] === 60 ? 62 : 60;
    writeFileSync(art.abs, bytes);
    utimesSync(art.abs, st.atime, st.mtime);
    const editRevalidation = await fetch(`${daemon.url}${url}`, {
      headers: { authorization: `Bearer ${daemon.token}`, "if-none-match": approvedTag },
    });
    expect(editRevalidation.status).toBe(200);
    expect(editRevalidation.headers.get("content-security-policy")).toBe("sandbox");
    expect(editRevalidation.headers.get("etag")).not.toBe(approvedTag);
  });
});

describe("artifacts import", () => {
  it("dry-run plans; --apply attaches and moves; reruns are no-ops", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const root = join(home, "ws");
    mkdirSync(join(root, ".artifacts"), { recursive: true });
    writeFileSync(join(root, ".artifacts", "ws0001-pic.png"), Buffer.from([1]));
    writeFileSync(join(root, ".artifacts", "zz9999-lost.png"), Buffer.from([2]));

    // dry run: plan only, nothing changes
    const dry = await ops.artifactsImport(false);
    expect(dry.move).toEqual(["ws0001-pic.png → _root/ws0001-pic.png"]);
    expect(dry.attach).toEqual(["WS-0001 _root/ws-0001-shot.png", "WS-0001 _root/ws0001-pic.png"]);
    expect(dry.no_item).toEqual(["_root/page.htm", "zz9999-lost.png"]);
    expect(dry.already).toContain("_root/ws-0001-priv.png"); // from the earlier attach suite
    expect(existsSync(join(root, ".artifacts", "ws0001-pic.png"))).toBe(true);

    // apply: the file moves and lands in ## Artifacts
    const done = await ops.artifactsImport(true);
    expect(done.applied).toBe(true);
    expect(existsSync(join(root, ".artifacts", "_root", "ws0001-pic.png"))).toBe(true);
    const text = readFileSync(join(plans, store.idx.get("WS-0001")!.path), "utf8");
    expect(text).toContain("- _root/ws0001-pic.png — ws0001-pic.png");
    expect(existsSync(join(root, ".artifacts", "zz9999-lost.png"))).toBe(true); // never deleted

    // second run: already attached, no new move
    const again = await ops.artifactsImport(true);
    expect(again.already).toContain("_root/ws0001-pic.png");
    expect(again.attach).toEqual([]);
  });
});

describe("propose domain tags", () => {
  it("a task always lands with a domain; fixes get #bug; ideas are exempt", { timeout: 120_000 }, async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const agent = ctx.sessions.hello("dom-agent");
    const domainsOf = async (id: string) => store.idx.get(id)!.meta.domains;

    // explicit domains win; a fix title still gains #bug on top
    const tagged = await ops.propose([{ title: "Fix telemetry drop", domains: ["telemetry"] }], agent);
    expect(await domainsOf(tagged.ids[0])).toEqual(["telemetry", "bug"]);

    // nothing given: the title is matched against the vocabulary (telemetry
    // was just added) and the inferred domain is applied
    const inferred = await ops.propose([{ title: "Improve telemetry charts" }], agent);
    expect(await domainsOf(inferred.ids[0])).toEqual(["telemetry"]);

    // a fix gets #bug even when inference found it nothing else
    const bare = await ops.propose([{ title: "Repair zzz wobble" }], agent);
    expect(await domainsOf(bare.ids[0])).toEqual(["bug"]);
    // type `bug` always carries the domain
    const bt = await ops.propose([{ type: "bug", title: "Zzz wobble" }], agent);
    expect(await domainsOf(bt.ids[0])).toEqual(["bug"]);

    // nothing given and nothing inferable → refused, no item created
    await expect(ops.propose([{ title: "Zzz qqq wobble" }], agent)).rejects.toThrow(/domain/);

    // ideas are exempt — an untagged source document is fine
    const idea = await ops.propose([{ type: "idea", title: "Zzz qqq wobble" }], agent);
    expect(await domainsOf(idea.ids[0])).toEqual([]);
  });
});

describe("idea fields in the item API (DE-0133)", () => {
  it("ideas return idea_state, idea_progress and idea_refs in list and item; other types do not", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "idea", title: "solo thought" },
        { type: "idea", title: "referenced thought" },
        { type: "task", title: "works on the referenced thought", relates: ["#1"] },
        { type: "task", title: "plain task" },
      ],
      human,
    );
    const [ideaSolo, ideaRefed, task, plain] = ids;
    const post = (path: string, body: unknown = {}) =>
      api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // GET /api/items — each idea row carries the derived fields
    const list = (await (await api("/api/items?type=idea")).json()) as Array<{
      id: string;
      idea_state?: string;
      idea_progress?: { done: number; total: number };
      idea_refs?: string[];
    }>;
    expect(list.find((i) => i.id === ideaSolo)).toMatchObject({
      idea_state: "ready",
      idea_progress: { done: 0, total: 0 },
      idea_refs: [],
    });
    // ready with an open referrer — the derived state tracks the referrer
    expect(list.find((i) => i.id === ideaRefed)).toMatchObject({
      idea_state: "ready",
      idea_progress: { done: 0, total: 1 },
      idea_refs: [task],
    });

    // the referrer finishing flips the derived state to done
    let row = (await (await api(`/api/items/${ideaRefed}`)).json()) as {
      item: { idea_state?: string; idea_progress?: { done: number; total: number }; idea_refs?: string[] };
    };
    expect(row.item.idea_state).toBe("ready");
    expect(row.item.idea_progress).toEqual({ done: 0, total: 1 });
    expect(row.item.idea_refs).toEqual([task]);
    expect((await post(`/api/items/${task}/complete`)).status).toBe(200);
    row = (await (await api(`/api/items/${ideaRefed}`)).json()) as typeof row;
    expect(row.item.idea_state).toBe("done");
    expect(row.item.idea_progress).toEqual({ done: 1, total: 1 });

    // items that are not ideas never carry the fields
    const tasks = (await (await api("/api/items?type=task")).json()) as Array<Record<string, unknown>>;
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks.some((i) => "idea_state" in i || "idea_progress" in i || "idea_refs" in i)).toBe(false);
    const plainBrief = (await (await api(`/api/items/${plain}`)).json()) as { item: Record<string, unknown> };
    expect("idea_state" in plainBrief.item).toBe(false);
    expect("idea_progress" in plainBrief.item).toBe(false);
    expect("idea_refs" in plainBrief.item).toBe(false);
  });

  it("idea drafts stay out of the inbox", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "idea", title: "inbox-free thought" }], human);
    const data = (await (await api("/api/inbox")).json()) as { drafts: string[] };
    expect(data.drafts).not.toContain(ids[0]);
  });
});
describe("session role at hello (GL-0323)", () => {
  it("/api/sessions lists live sessions with their role", async () => {
    ctx.sessions.hello("planner-1", { role: "planner" });
    ctx.sessions.hello("reviewer-1", { tier: "heavy", role: "reviewer" });
    ctx.sessions.hello("plain-1");
    const res = await api("/api/sessions");
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ id: string; role?: string; tier?: string }>;
    expect(list.find((s) => s.id.startsWith("planner-1@"))?.role).toBe("planner");
    expect(list.find((s) => s.id.startsWith("reviewer-1@"))?.role).toBe("reviewer");
    expect(list.find((s) => s.id.startsWith("reviewer-1@"))?.tier).toBe("heavy");
    expect("role" in (list.find((s) => s.id.startsWith("plain-1@")) ?? {})).toBe(false);
  });

  it("role picks next's pool: reviewer sees others' submissions, no role sees ready items", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "role-check" }], human);
    const [id] = ids;
    await ops.approve(id);
    const submitter = ctx.sessions.hello("doer", { role: "reviewer" });
    const reviewer = ctx.sessions.hello("watcher", { role: "reviewer" });
    await ops.claim(id, submitter);
    await ops.submit(id, submitter, { walkthrough: "did it", what: "task done", how: "ran the steps" });

    const reviewerNext = ops.next(50, undefined, reviewer).map((i) => i.meta.id);
    expect(reviewerNext).toContain(id); // someone else's submission

    // the submitting session itself never sees its own submission
    expect(ops.next(50, undefined, submitter).map((i) => i.meta.id)).not.toContain(id);
    // DE-0161: a second window of the same agent is the same model — hidden
    const selfReviewer = ctx.sessions.hello("doer", { role: "reviewer" });
    expect(ops.next(50, undefined, selfReviewer).map((i) => i.meta.id)).not.toContain(id);

    // DE-0161: declared models decide — a same-model reviewer is hidden,
    // a different-model reviewer sees the item
    const sameModel = ctx.sessions.hello("watcher", { role: "reviewer", model: "swe-2" });
    expect(ops.next(50, undefined, sameModel).map((i) => i.meta.id)).toContain(id); // submitter declared no model
    const subM = ctx.sessions.hello("doer-m", { role: "reviewer", model: "swe-2" });
    const { ids: ids2 } = await wsr.store.createItems([{ type: "task", title: "model-check" }], human);
    await ops.approve(ids2[0]);
    await ops.claim(ids2[0], subM);
    await ops.submit(ids2[0], subM, { walkthrough: "did it", what: "task done", how: "ran the steps" });
    expect(ops.next(50, undefined, sameModel).map((i) => i.meta.id)).not.toContain(ids2[0]);
    expect(ops.next(50, undefined, reviewer).map((i) => i.meta.id)).toContain(ids2[0]);

    // no role → the ready pool, unchanged
    const plainNext = ops.next(50, undefined, ctx.sessions.hello("plain")).map((i) => i.meta.id);
    expect(plainNext).not.toContain(id);
  });
});

describe("review_models: which model may review which tier (GL-0361)", () => {
  it("gates reviews by declared model and item tier; next hides what a model may not review", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "task", title: "heavy work", tier: "heavy" },
        { type: "task", title: "light work", tier: "light" },
        { type: "task", title: "baseline work", tier: "heavy" },
      ],
      human,
    );
    const [heavy, light, base] = ids;
    await ops.approve(heavy);
    await ops.approve(light);
    await ops.approve(base);
    const doer = ctx.sessions.hello("rm-doer", { model: "sonnet" });
    for (const [id, w] of [[heavy, "heavy work done"], [light, "light work done"], [base, "baseline work done"]] as const) {
      await ops.claim(id, doer);
      await ops.submit(id, doer, { what: w, how: "ran the steps", walkthrough: "did the work end to end" });
    }

    const quick = ctx.sessions.hello("rm-quick", { role: "reviewer", model: "haiku" });
    const deep = ctx.sessions.hello("rm-deep", { role: "reviewer", model: "opus" });
    const noModel = ctx.sessions.hello("rm-none", { role: "reviewer" });
    const sameModel = ctx.sessions.hello("rm-same", { role: "reviewer", model: "sonnet" });

    // unset review_models: the DE-0161 different-model rule only
    await ops.review(base, quick, "ok", undefined, "verified the work");
    expect(wsr.store.idx.get(base)!.meta.ai_review?.verdict).toBe("ok");

    wsr.ws.config.review_models = { deep: "opus", quick: "haiku", deep_from_tier: "heavy" };
    try {
      // rule 1: no declared model — refused
      await expect(ops.review(heavy, noModel, "ok", undefined, "verified the work")).rejects.toThrow(/declare a model/);
      // rule 2: same model as the submitter — refused
      await expect(ops.review(heavy, sameModel, "ok", undefined, "verified the work")).rejects.toThrow(/different model/);
      // rule 3: a heavy item needs the deep model — quick is refused, error names deep_from_tier
      await expect(ops.review(heavy, quick, "ok", undefined, "verified the work")).rejects.toThrow(/deep_from_tier/);
      // a light item takes the quick or the deep model
      await ops.review(light, quick, "ok", undefined, "verified the work");
      expect(wsr.store.idx.get(light)!.meta.ai_review?.reviewer_model).toBe("haiku");
      // the deep model reviews the heavy item
      await ops.review(heavy, deep, "ok", undefined, "verified the work");
      expect(wsr.store.idx.get(heavy)!.meta.ai_review?.reviewer_model).toBe("opus");

      // next: the quick reviewer sees the light item only; no model sees nothing
      expect(ops.next(50, undefined, quick).map((i) => i.meta.id)).not.toContain(heavy);
      expect(ops.next(50, undefined, noModel)).toHaveLength(0);
      // bounce follows the same gate
      await expect(
        ops.bounce(light, noModel, "bad", "broken work", undefined, {
          problem: "the submission is broken", recommendation: "send it back",
        }),
      ).rejects.toThrow(/declare a model/);
    } finally {
      wsr.ws.config.review_models = undefined;
    }
  });
});

describe("bounce compat routes through review (TE-0187)", () => {
  it("a bounce without ask_human refuses like a review issues; with it the verdict records", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Bounce gate" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    const reviewer = ctx.sessions.hello(`r-${id}`);
    await ops.claim(id, holder);
    await ops.submit(id, holder, { notes: "done", what: "did the work", how: "ran the steps" });
    // same refusal a review issues gets: the ask_human card is required
    await expect(ops.bounce(id, reviewer, "tests are red", "broken work")).rejects.toThrow(/ask_human/);
    await expect(
      ops.review(id, reviewer, "issues", "tests are red", "broken work"),
    ).rejects.toThrow(/ask_human/);
    // with the card the bounce records the issues verdict as before
    const r = await ops.bounce(id, reviewer, "tests are red", "broken work", undefined, {
      problem: "the submission is broken",
      recommendation: "send it back",
      options: ["send it back", "I will check"],
    });
    expect(r.meta.ai_review?.verdict).toBe("issues");
    expect(wsr.store.idx.get(id)!.meta.status).toBe("in_progress");
  });
});

describe("auto-accept follows the model rule (GL-0362)", () => {
  it("a review without reviewer_model never arms auto-accept; batch accept skips it", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "task", title: "old-reviewed heavy", tier: "heavy" },
        { type: "task", title: "well-reviewed heavy", tier: "heavy" },
      ],
      human,
    );
    const [old, fresh] = ids;
    await ops.approve(old);
    await ops.approve(fresh);
    const doer = ctx.sessions.hello("aa-doer", { model: "sonnet" });
    for (const id of [old, fresh]) {
      await ops.claim(id, doer);
      await ops.submit(id, doer, { what: "work done", how: "ran the steps", walkthrough: "did the work end to end" });
    }

    // an ok review recorded before review_models existed — no reviewer_model
    const oldRev = ctx.sessions.hello("aa-old", { role: "reviewer" });
    await ops.review(old, oldRev, "ok", undefined, "verified the work");
    expect(wsr.store.idx.get(old)!.meta.ai_review?.reviewer_model).toBeUndefined();

    wsr.ws.config.autonomy = "solo";
    wsr.ws.config.review_models = { deep: "opus", quick: "haiku", deep_from_tier: "heavy" };
    try {
      const itOld = ops.index.get(old)!;
      expect(ops.autoAcceptAt(itOld)).toBeUndefined();
      expect(ops.autoAcceptRuleLabel(itOld)).toContain("waits for you");
      expect(ops.autoAcceptDue(Date.now() + 3_600_000)).not.toContain(old);

      // a compliant deep-model review arms the delay
      const deep = ctx.sessions.hello("aa-deep", { role: "reviewer", model: "opus" });
      await ops.review(fresh, deep, "ok", undefined, "verified the work");
      const itFresh = ops.index.get(fresh)!;
      expect(ops.autoAcceptAt(itFresh)).toBeTruthy();
      expect(ops.autoAcceptDue(Date.now() + 3_600_000)).toContain(fresh);

      // batch accept applies the same test and reports the skip
      const res = await ops.batch("accept", { ids: [old, fresh] });
      expect(res.done).toEqual([fresh]);
      expect(res.skipped).toEqual([{ id: old, reason: "no review by a different model" }]);
      expect(wsr.store.idx.get(fresh)!.meta.status).toBe("done");
    } finally {
      wsr.ws.config.review_models = undefined;
      wsr.ws.config.autonomy = "strict";
    }
  });
});


describe("shared lessons per domain (GL-0322)", () => {
  it("GET /api/lessons lists lines per domain; delete removes one — agents get FORBIDDEN", async () => {
    mkdirSync(join(plans, "lessons"), { recursive: true });
    writeFileSync(
      join(plans, "lessons", "simulation.md"),
      "# lessons — #simulation\n\n- 2026-11-14 a@x#1 — first lesson\n- 2026-11-15 b@x#2 — second lesson\n",
    );

    const res = await api("/api/lessons");
    expect(res.status).toBe(200);
    const list = (await res.json()) as Record<string, string[]>;
    expect(list["simulation"]).toHaveLength(2);

    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      api(path, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });

    // an agent session may not delete a lesson
    expect(
      (await post("/api/lessons/delete", { domain: "simulation", line: 1 }, { "x-te-session": "t" }))
        .status,
    ).toBe(403);

    // the human deletes one line; the rest stays
    expect((await post("/api/lessons/delete", { domain: "simulation", line: 1 })).status).toBe(200);
    const after = (await (await api("/api/lessons")).json()) as Record<string, string[]>;
    expect(after["simulation"]).toEqual(["2026-11-15 b@x#2 — second lesson"]);
    expect((await post("/api/lessons/delete", { domain: "simulation", line: 9 })).status).toBe(404);
  });

  it("dispatch: status is open, on/off/max_issues/filter are human-only and validated (GL-0328, TE-0203)", async () => {
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      api("/api/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    expect((await post({ enabled: true }, { "x-te-session": "agent-x" })).status).toBe(403);
    expect((await post({ max_issues: 0 })).status).toBe(400);
    expect((await post({ filter: "SE-01*:done" })).status).toBe(400);

    const on = (await (await post({ enabled: true, max_issues: 4, filter: "se-01xx:inreview" })).json()) as {
      enabled: boolean;
      max_issues: number;
      filter: string;
      online_issues: number;
      matched: unknown[];
      running: unknown[];
    };
    expect(on.enabled).toBe(true);
    expect(on.max_issues).toBe(4);
    expect(on.filter).toBe("se-01xx:inreview");
    expect(typeof on.online_issues).toBe("number");
    expect(Array.isArray(on.matched)).toBe(true);
    expect(Array.isArray(on.running)).toBe(true);

    const off = (await (await post({ enabled: false, filter: "" })).json()) as { enabled: boolean; filter: string };
    expect(off.enabled).toBe(false);
    expect(off.filter).toBe("");
    const status = (await (await api("/api/dispatch")).json()) as {
      enabled: boolean;
      agents: unknown[];
      events: unknown[];
    };
    expect(status.enabled).toBe(false); // fixture workspace.yaml has no dispatch:
    expect(status.events).toEqual([]);
  });

  it("dispatch matched preview shows per-candidate admission reasons (TE-0208)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, undefined, home);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "task", title: "admit-ok" },
        { type: "task", title: "admit-blocked" },
      ],
      human,
    );
    const [okId, blockedId] = ids;
    await ops.approve(okId);
    await ops.approve(blockedId);
    const it = wsr.store.idx.get(blockedId)!;
    await wsr.store.perform(
      blockedId,
      it.meta.version,
      { kind: "daemon", session: "daemon", machine: "test" },
      { type: "dispatch_block", reason: "two failed dispatch runs" },
    );
    const prev = wsr.ws.config.dispatch;
    wsr.ws.config.dispatch = {
      enabled: true,
      agents: [{ role: "coder", command: "sleep 30" }],
    } as typeof prev;
    // the Dispatcher snapshots its filter at construction — match-all needs an explicit "*"
    ctx.dispatchers.get("ws")!.update({ filter: "*" });
    try {
      const status = (await (await api("/api/dispatch")).json()) as {
        matched: Array<{ id: string; mode: string; admission?: { ok: boolean; reasons: string[] } }>;
      };
      const ok = status.matched.find((c) => c.id === okId);
      const blocked = status.matched.find((c) => c.id === blockedId);
      expect(ok?.admission?.ok).toBe(true);
      expect(ok?.admission?.reasons.length).toBeGreaterThan(0);
      expect(blocked?.admission?.ok).toBe(false);
      expect(blocked?.admission?.reasons.join(" ")).toContain("dispatch_blocked");
    } finally {
      wsr.ws.config.dispatch = prev;
    }
  });

  it("item dispatch push accepts the Send-to-team now field and unpush clears the flag (TEO-0025)", async () => {
    const wsr = ctx.workspaces.get("ws")!;
    const { ids } = await wsr.store.createItems(
      [{ type: "task", title: "send-team-push" }],
      { kind: "human", session: "human", machine: "test" },
    );
    const itemId = ids[0];
    const ops = new WorkspaceOps(wsr, ctx.sessions, undefined, home);
    await ops.approve(itemId);
    const post = (action: "dispatch_push" | "dispatch_unpush", body?: unknown, headers: Record<string, string> = {}) =>
      api(`/api/items/${encodeURIComponent(itemId)}/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      });

    expect((await post("dispatch_push", {}, { "x-te-session": "agent-x" })).status).toBe(403);
    expect((await post("dispatch_push", { now: "yes" })).status).toBe(400);

    const refused = await post("dispatch_push", { now: true });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { message?: string }).message ?? "").toContain("cannot start now");
    expect(wsr.store.idx.get(itemId)!.meta.dispatch_push).toBeUndefined();

    expect((await post("dispatch_push", { now: false })).status).toBe(200);
    expect(wsr.store.idx.get(itemId)!.meta.dispatch_push).toBeDefined();
    expect((await post("dispatch_unpush", {})).status).toBe(200);
    expect(wsr.store.idx.get(itemId)!.meta.dispatch_push).toBeUndefined();
  });

  it("dispatch forced levers: pause/block/unblock/reset work for the human, 403 for agents (TE-0209)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, undefined, home);
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      api("/api/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const agent = { "x-te-session": "agent-x" };
    for (const body of [
      { pause: { reason: "x" } },
      { resume: true },
      { block: { id: "WS-0001", reason: "x" } },
      { unblock: { id: "WS-0001" } },
      { reset: { id: "WS-0001" } },
      { stop: { id: "WS-0001" } },
      { seat_reset: "M-0001" },
    ]) {
      expect((await post(body, agent)).status).toBe(403);
    }

    // pause shows the reason on status; resume lifts it
    const paused = (await (await post({ pause: { reason: "maintenance" } })).json()) as {
      paused: string | null;
      why_idle: string | null;
    };
    expect(paused.paused).toBe("maintenance");
    expect(paused.why_idle).toBe("paused: maintenance");
    const resumed = (await (await post({ resume: true })).json()) as { paused: string | null };
    expect(resumed.paused).toBeNull();

    // block persists dispatch_blocked with the reason in the item Log
    const { ids } = await wsr.store.createItems(
      [{ type: "task", title: "lever-item" }],
      { kind: "human", session: "human", machine: "test" },
    );
    const itemId = ids[0];
    await ops.approve(itemId);
    expect((await post({ block: { id: itemId } })).status).toBe(400);
    expect((await post({ block: { id: itemId, reason: "env broken" } })).status).toBe(200);
    expect(wsr.store.idx.get(itemId)!.meta.dispatch_blocked?.reason).toBe("env broken");
    let logBody =
      wsr.store.idx.get(itemId)!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logBody).toContain("blocked dispatch");
    // unblock clears the flag
    expect((await post({ unblock: { id: itemId } })).status).toBe(200);
    expect(wsr.store.idx.get(itemId)!.meta.dispatch_blocked).toBeUndefined();
    // reset writes its Log line and answers 200
    expect((await post({ reset: { id: itemId } })).status).toBe(200);
    logBody =
      wsr.store.idx.get(itemId)!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logBody).toContain("reset dispatch state");
    expect((await post({ reset: { id: "WS-9999" } })).status).toBe(404);
    expect((await post({ unblock: { id: itemId } })).status).toBe(400);
    // TE-0230: stop — same shape as the other levers; 400 on bad spec/release, 404 with no running child
    expect((await post({ stop: "x" })).status).toBe(400);
    expect((await post({ stop: { id: itemId, release: "yes" } })).status).toBe(400);
    expect((await post({ stop: { id: "WS-9999" } })).status).toBe(404);
    expect((await post({ stop: { id: itemId } })).status).toBe(404);

    // TE-0691: seat_reset takes a mandate id — 400 on a non-string, 404 on
    // an unknown mandate, 200 clears the live mandate's seat memory
    expect((await post({ seat_reset: 5 })).status).toBe(400);
    expect((await post({ seat_reset: "" })).status).toBe(400);
    expect((await post({ seat_reset: "M-9999" })).status).toBe(404);
    const m = ops.mandatePropose(
      { request: "watch the desk", scope: "ws-*", powers: ["answer"] },
      { session: "test", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    expect((await post({ seat_reset: m.id })).status).toBe(200);
    ops.mandateEnd(m.id, "test done");
  });

  it("dispatch runtime state persists — a new Dispatcher on the same home reloads it (TE-0223)", async () => {
    const post = (body: unknown) =>
      api("/api/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const res = await post({
      enabled: true,
      max_issues: 5,
      filter: "ws-*",
      pause: { reason: "maintenance" },
    });
    expect(res.status).toBe(200);
    try {
      // a restarted dispatcher reads <home>/dispatch/ws.json — all four
      // values come back, not the workspace.yaml defaults
      const { Dispatcher } = await import("../dispatch/dispatch.js");
      const d2 = new Dispatcher(ctx.workspaces.get("ws")!, ctx.sessions, home);
      const st = d2.status() as {
        enabled: boolean;
        max_issues: number;
        filter: string;
        paused: string | null;
      };
      expect(st.enabled).toBe(true);
      expect(st.max_issues).toBe(5);
      expect(st.filter).toBe("ws-*");
      expect(st.paused).toBe("maintenance");
    } finally {
      // restore the fixture dispatcher (and its state file) for later tests
      await post({ enabled: false, filter: "", pause: false });
    }
  });

  it("dispatch log tail: human-only, tails the newest run log, 404 on none (TE-0229)", async () => {
    const runDir = join(home, "runs", "ws");
    mkdirSync(runDir, { recursive: true });
    const hundred = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`);
    // work-100 must lose to the newer review-200 — a plain name compare
    // would pick 'work' over 'review' and hide the current run (TE-0229)
    writeFileSync(join(runDir, "dispatch-WS-0777-work-100.log"), "stale\n");
    writeFileSync(join(runDir, "dispatch-WS-0777-review-200.log"), `${hundred.join("\n")}\n`);
    try {
      // an agent session never reads the log
      expect(
        (await api("/api/dispatch/log?id=WS-0777&lines=5", { headers: { "x-te-session": "a" } }))
          .status,
      ).toBe(403);

      // the newest file for the item wins, and lines= cuts the tail
      const res = await api("/api/dispatch/log?id=WS-0777&lines=5");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { id: string; file: string; lines: string[] };
      expect(body.id).toBe("WS-0777");
      expect(body.file).toBe("dispatch-WS-0777-review-200.log");
      expect(body.lines).toEqual(hundred.slice(-5));

      // no lines= → the 80-line default
      const dflt = (await (await api("/api/dispatch/log?id=WS-0777")).json()) as {
        lines: string[];
      };
      expect(dflt.lines).toEqual(hundred.slice(-80));

      // validation and the empty case
      expect((await api("/api/dispatch/log")).status).toBe(400);
      expect((await api("/api/dispatch/log?id=WS-0777&lines=0")).status).toBe(400);
      expect((await api("/api/dispatch/log?id=WS-0777&lines=nope")).status).toBe(400);
      // a prefix id must not match a longer item's logs (exact id segment)
      expect((await api("/api/dispatch/log?id=WS")).status).toBe(404);
      expect((await api("/api/dispatch/log?id=WS-9999")).status).toBe(404);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("dispatch log tail resolves a steward run's log by its run id (TE-0691)", async () => {
    const runDir = join(home, "runs", "ws");
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "steward-steward-M-0001-seat-1-100.log"), "first run\n");
    writeFileSync(join(runDir, "steward-steward-M-0001-seat-2-200.log"), "second run\nnewest\n");
    try {
      const res = await api("/api/dispatch/log?id=steward-M-0001-seat-2&lines=10");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { id: string; file: string; lines: string[] };
      expect(body.file).toBe("steward-steward-M-0001-seat-2-200.log");
      expect(body.lines).toEqual(["second run", "newest"]);
      // the earlier run's log resolves by its own run id
      expect((await api("/api/dispatch/log?id=steward-M-0001-seat-1")).status).toBe(200);
      expect((await api("/api/dispatch/log?id=steward-M-9999-seat-1")).status).toBe(404);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it("sessions list each live session's held items (GL-0329)", async () => {
    const sessions = (await (await api("/api/sessions")).json()) as Array<{
      id: string;
      holding: string[];
    }>;
    expect(Array.isArray(sessions)).toBe(true);
    // a live session holding a claim reports it; none in this fixture → []
    for (const s of sessions) expect(Array.isArray(s.holding)).toBe(true);
  });

  it("/api/sessions?ws= scopes the team page to one workspace (TE-0503)", async () => {
    // a second registered workspace — its yaml name differs from the key
    // on purpose: the stamp and the filter both read ws.name
    const root2 = join(home, "ws2root");
    const plans2 = join(root2, ".teamengage");
    mkdirSync(join(plans2, "items", "WK"), { recursive: true });
    writeFileSync(join(plans2, "workspace.yaml"), "name: second\nprefix: WK\n");
    execFileSync("git", ["init", "-b", "main"], { cwd: plans2 });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans2 });
    execFileSync("git", ["config", "user.name", "t"], { cwd: plans2 });
    writeFileSync(join(plans2, "items", "WK", "WK-0001.md"), item("WK-0001", "ready"));
    execFileSync("git", ["add", "-A"], { cwd: plans2 });
    execFileSync("git", ["commit", "-m", "init"], { cwd: plans2 });
    const ws2 = resolveWorkspace(root2, { home });
    const store2 = new PlansStore(ws2, "test");
    await store2.init();
    ctx.workspaces.set("ws2", { ws: ws2, store: store2 });
    try {
      const a = (await new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions).hello("team-a")).session;
      const b = (await new WorkspaceOps(ctx.workspaces.get("ws2")!, ctx.sessions).hello("team-b")).session;
      // hello stamps the workspace name on the shared session record
      expect(a.workspace).toBe("ws");
      expect(b.workspace).toBe("second");
      const all = (await (await api("/api/sessions")).json()) as Array<{ id: string }>;
      expect(all.map((s) => s.id)).toContain(a.id);
      expect(all.map((s) => s.id)).toContain(b.id);
      const one = (await (await api("/api/sessions?ws=ws")).json()) as Array<{ id: string }>;
      expect(one.map((s) => s.id)).toContain(a.id);
      expect(one.map((s) => s.id)).not.toContain(b.id);
      // the picker sends the registry key — the match still lands on the name
      const two = (await (await api("/api/sessions?ws=ws2")).json()) as Array<{ id: string }>;
      expect(two.map((s) => s.id)).toContain(b.id);
      expect(two.map((s) => s.id)).not.toContain(a.id);
      expect((await api("/api/sessions?ws=nope")).status).toBe(404);
    } finally {
      ctx.workspaces.delete("ws2");
    }
  });

  it("/api/sessions holding lists in_progress claims only — an in_review claim stays parked", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions, undefined, home);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "task", title: "hold-work" },
        { type: "task", title: "hold-review" },
      ],
      human,
    );
    const [workId, reviewId] = ids;
    await ops.approve(workId);
    await ops.approve(reviewId);
    const worker = ctx.sessions.hello("hold-worker");
    const submitter = ctx.sessions.hello("hold-submitter");
    await ops.claim(workId, worker);
    await ops.claim(reviewId, submitter);
    await ops.submit(reviewId, submitter, {
      summary: "submitted",
      what: "task done",
      how: "ran the steps",
    });
    try {
      const sessions = (await (await api("/api/sessions")).json()) as Array<{
        id: string;
        holding: string[];
      }>;
      expect(sessions.find((s) => s.id === worker.id)?.holding).toEqual([workId]);
      expect(sessions.find((s) => s.id === submitter.id)?.holding).toEqual([]);
    } finally {
      await ops.release(workId, worker, "test done");
      await ops.withdraw(reviewId, submitter);
      await ops.release(reviewId, submitter, "test done");
      ctx.sessions.disconnect(worker.id);
      ctx.sessions.disconnect(submitter.id);
    }
  });

  it("ops.lessonsFor merges the item's domains newest-first, capped at 10", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    writeFileSync(
      join(plans, "lessons", "mavlink.md"),
      "# lessons — #mavlink\n\n- 2026-11-16 c@x#3 — newest of all\n- 2026-11-10 d@x#4 — older\n",
    );
    const ls = await ops.lessonsFor(["simulation", "mavlink"]);
    expect(ls[0]).toContain("[#mavlink] 2026-11-16");
    expect(ls.length).toBe(3);
  });
});

describe("feature item and feature page (GL-0331)", () => {
  it("propose makes a feature, a plan names it, claim refuses it, the view rolls up", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };

    // a feature plus a plan naming it plus two parts, one batch (#-refs)
    const { ids } = await store.createItems(
      [
        { type: "feature", title: "Mesh failover", domains: ["teamengage"] },
        { type: "epic", title: "Failover plan", feature: "#0", domains: ["teamengage"] },
        { type: "task", title: "part one", parent: "#1", domains: ["teamengage"] },
        { type: "task", title: "part two", parent: "#1", domains: ["teamengage"] },
      ],
      human,
    );
    const [feat, plan, p1] = ids;
    const f = store.idx.get(feat)!;
    expect(f.meta.type).toBe("feature");
    expect(f.feature_plans).toEqual([plan]);
    expect(f.feature_progress).toEqual({ done: 0, total: 2 });
    expect(await ops.featureStatus(f)).toBe("planned");

    // never claimed — approve it first so the type check (not the draft
    // gate) is what refuses, same as an approved idea
    await ops.approve(feat);
    const s = ctx.sessions.hello("coder-x");
    await expect(ops.claim(feat, s)).rejects.toThrow(/features are deliveries/);

    // finish one part → in_progress; the plan's progress lands on the view.
    // TE-0754: the plan gates its subtree — approve it first; the cascade
    // releases both draft parts
    await ops.approve(plan);
    await ops.claim(p1, s);
    await ops.submit(p1, s, { walkthrough: "did it", what: "task done", how: "ran the steps" });
    await ops.accept(p1, human);
    const view = await ops.featureView(store.idx.get(feat)!);
    expect(view.status).toBe("in_progress");
    expect(view.progress).toEqual({ done: 1, total: 2 });
    expect(view.plans[0]).toMatchObject({ id: plan, done: 1, total: 2 });

    // the board's feature filter sees it through /api/items
    const res = await api("/api/items?type=feature&ws=ws");
    const rows = (await res.json()) as Array<{ id: string; feature_status: string }>;
    expect(rows.find((r) => r.id === feat)?.feature_status).toBe("in_progress");
  });

  it("refuses a feature on a non-plan and a parent on a feature", async () => {
    const wsr = ctx.workspaces.get("ws")!;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "feature", title: "F2", domains: ["teamengage"] },
        { type: "task", title: "p", domains: ["teamengage"] },
      ],
      human,
    );
    const [feat, task] = ids;
    // a task may not name a feature — only a plan does
    await expect(
      wsr.store.createItems([{ type: "task", title: "x", feature: feat, domains: ["teamengage"] }], human),
    ).rejects.toThrow(/only a plan/);
    // a task may not be named as a feature either
    await expect(
      wsr.store.createItems([{ type: "epic", title: "e", feature: task, domains: ["teamengage"] }], human),
    ).rejects.toThrow(/does not name a feature/);
    // a feature is flat — never inside a plan
    await expect(
      wsr.store.createItems([{ type: "feature", title: "x", parent: task, domains: ["teamengage"] }], human),
    ).rejects.toThrow(/may not have a parent/);
  });

  it("propose refuses work-order fields on a feature — the error names the rule", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    // a feature is a delivery record (DESIGN §15): Summary + Simple, never
    // a work order — depends_on/touches/acceptance/checks are refused
    const drafts = [
      { type: "feature", title: "f", depends_on: ["WS-0001"], domains: ["teamengage"] },
      { type: "feature", title: "f", touches: ["self: src/**"], domains: ["teamengage"] },
      { type: "feature", title: "f", acceptance: ["it works"], domains: ["teamengage"] },
      {
        type: "feature",
        title: "f",
        checks: [{ name: "c", repo: "self", run: "true" }],
        domains: ["teamengage"],
      },
    ];
    for (const draft of drafts) {
      await expect(wsr.store.createItems([draft], human)).rejects.toThrow(
        /delivery record, not a work order/,
      );
      await expect(ops.propose([draft], "human")).rejects.toThrow(/delivery record, not a work order/);
    }
    // relates and found_by stay legal — they are references, not a work order
    const { ids } = await wsr.store.createItems(
      [{ type: "feature", title: "ok feature", relates: ["WS-0001"], domains: ["teamengage"] }],
      human,
    );
    expect(ids).toHaveLength(1);
  });

  it("an old-shape feature file (work-order sections) still loads", async () => {
    const wsr = ctx.workspaces.get("ws")!;
    const p = join(plans, "items", "WS", "WS-0098.md");
    writeFileSync(
      p,
      `---\nid: WS-0098\ntype: feature\ntitle: Old feature\nstatus: draft\nversion: 1\ndepends_on: [WS-0001]\n---\n\n## Summary\nwritten before the delivery-record rule\n\n## Acceptance\n- [ ] legacy item\n\n## Checks\n- name: legacy\n  repo: self\n  run: "true"\n`,
    );
    try {
      await wsr.store.init();
      const it = wsr.store.idx.get("WS-0098")!;
      expect(it.meta.type).toBe("feature");
      expect(it.meta.depends_on).toEqual(["WS-0001"]);
      expect(it.sections.find((s) => s.heading === "Acceptance")?.body).toContain("legacy item");
      expect(it.checks.map((c) => c.name)).toContain("legacy");
    } finally {
      rmSync(p);
      await wsr.store.init();
    }
  });

  it("autonomy: solo never auto-approves a feature", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "known work" }], human);
    const [base] = ids;
    await ops.approve(base);
    const agent = ctx.sessions.hello("solo-feat-agent");
    wsr.ws.config.autonomy = "solo";
    try {
      // even shaped like a follow-up (bug domain + found_by of known work)
      // a feature lands draft — the human approves delivery records
      const p = await ops.propose(
        [{ type: "feature", title: "feat", domains: ["bug"], found_by: [base] }],
        agent,
      );
      expect(p.ready).toEqual([]);
      expect(store.idx.get(p.ids[0])!.meta.status).toBe("draft");
      // a light-authored feature: an ok vet still leaves it for the human
      const lite = ctx.sessions.hello("lite-feat", { tier: "light" });
      const lp = await ops.propose(
        [{ type: "feature", title: "lite feat", domains: ["teamengage"] }],
        lite,
      );
      const heavy = ctx.sessions.hello("heavy-feat", { tier: "heavy" });
      const v = await ops.vet(lp.ids[0], heavy, "ok");
      expect(v.approved).toBe(false);
      expect(store.idx.get(lp.ids[0])!.meta.status).toBe("draft");
    } finally {
      wsr.ws.config.autonomy = "strict";
    }
  });

  it("an existing epic names a feature — set, clear, and the type rules hold", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const store = wsr.store;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [
        { type: "feature", title: "Named later", domains: ["teamengage"] },
        { type: "epic", title: "existing plan", domains: ["teamengage"] },
        { type: "task", title: "not a plan", domains: ["teamengage"] },
        { type: "epic", title: "draft plan", domains: ["teamengage"] },
      ],
      human,
    );
    const [feat, epic, task, draftEpic] = ids;
    const post = (id: string, body: unknown) =>
      api(`/api/items/${id}/feature?ws=ws`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // set: the epic names the feature and the feature page lists the epic
    expect((await post(epic, { feature: feat })).status).toBe(200);
    expect(store.idx.get(epic)!.meta.feature).toBe(feat);
    expect(store.idx.get(feat)!.feature_plans).toEqual([epic]);

    // a non-epic cannot name a feature — the error names the rule
    const bad1 = await post(task, { feature: feat });
    expect(bad1.status).toBe(400);
    expect(await bad1.text()).toContain("only a plan (epic) names a feature");

    // an epic cannot name a non-feature item — the error names the rule
    const bad2 = await post(epic, { feature: task });
    expect(bad2.status).toBe(400);
    expect(await bad2.text()).toContain("does not name a feature item");

    // clear: the edge and the roll-up go away
    expect((await post(epic, { feature: null })).status).toBe(200);
    expect(store.idx.get(epic)!.meta.feature).toBeUndefined();
    expect(store.idx.get(feat)!.feature_plans ?? []).toEqual([]);

    // planner edit: set and clear feature on a draft epic
    const planner = ctx.sessions.hello("plnr-feat", { tier: "standard" });
    await ops.editDraft(draftEpic, planner, { reason: "name it", feature: feat });
    expect(store.idx.get(draftEpic)!.meta.feature).toBe(feat);
    await ops.editDraft(draftEpic, planner, { reason: "unnamed", feature: null });
    expect(store.idx.get(draftEpic)!.meta.feature).toBeUndefined();
    // a draft task still cannot name a feature through edit
    await expect(
      ops.editDraft(task, planner, { reason: "r", feature: feat }),
    ).rejects.toThrow(/only a plan \(epic\) names a feature/);
  });
});

describe("## Checks (GL-0348)", () => {
  it("propose writes the section, brief lists the checks, validate reports bad ones", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await ops.propose(
      [
        {
          type: "task",
          title: "Checks feature",
          domains: ["teamengage"],
          touches: ["self: src/a.ts"],
          checks: [
            { name: "good", repo: "self", run: "npm test", timeout: 60, expect_exit: 0 },
            { name: "no-run", repo: "self" },
            { name: "far-repo", repo: "elsewhere", run: "true" },
            { name: "good", repo: "self", run: "npm run typecheck" },
          ],
        },
      ],
      "human",
    );
    const [id] = ids;

    // 1. the item file carries the ## Checks section
    const path = join(plans, "items", "WS", `${id}.md`);
    const text = readFileSync(path, "utf8");
    expect(text).toContain("## Checks");
    expect(text).toContain("- name: good");

    // 2. the item API (brief) returns the list
    const b = await ops.brief(id);
    expect(b.checks).toHaveLength(4);
    expect(b.checks[0]).toEqual({ name: "good", repo: "self", run: "npm test", timeout: 60, expect_exit: 0 });

    // 3. findings: no run, repo outside Touches (this item has no Touches line), duplicate
    const findings = await ops.findings();
    const mine = findings.filter((f) => f.item === id && f.kind === "check");
    expect(mine.some((f) => f.message.includes("check 'no-run' has no run"))).toBe(true);
    expect(mine.some((f) => f.message.includes("names repo 'elsewhere' outside Touches"))).toBe(true);
    expect(mine.some((f) => f.message.includes("duplicate check name 'good'"))).toBe(true);

    // 4. a task with no ## Checks loads as before and adds no findings
    const clean = await ops.propose([{ type: "task", title: "No checks here", domains: ["teamengage"] }], human);
    const cleanFindings = (await ops.findings()).filter((f) => f.item === clean.ids[0] && f.kind === "check");
    expect(cleanFindings).toHaveLength(0);
  });
});

describe("ask_human decision card (GL-0344)", () => {
  const AH = { problem: "the change is not verified end to end", recommendation: "read the diff and accept or bounce it", options: ["accept", "bounce"] };

  const submitted = async (ops: InstanceType<typeof WorkspaceOps>, title: string) => {
    const wsr = ctx.workspaces.get("ws")!;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`holder-${id}`);
    await ops.claim(id, holder);
    // what/how via spread: required where the GL-0343 gate is active, ignored otherwise
    await ops.submit(id, holder, { notes: "done", ...({ what: "task done", how: "ran the steps" } as Record<string, string>) });
    return id;
  };

  it("a needs_human or issues review without ask_human is refused with USAGE", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const ops = new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions);
    const reviewer = ctx.sessions.hello("r-344");
    const a = await submitted(ops, "Card check A");
    const b = await submitted(ops, "Card check B");
    await expect(ops.review(a, reviewer, "ok", "n", "s", true)).rejects.toMatchObject({ code: "USAGE" });
    await expect(ops.review(b, reviewer, "issues", "n", "goes back for fixes")).rejects.toMatchObject({ code: "USAGE" });
    // with the card both go through
    await ops.review(a, reviewer, "ok", "n", "s", true, undefined, undefined, AH);
    await ops.review(b, reviewer, "issues", "n", "goes back for fixes", undefined, undefined, undefined, AH);
  });

  it("an ok review summary warns only past the limit + 30% slack (TE-0177)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const ops = new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions);
    const reviewer = ctx.sessions.hello("r-344b");
    const a = await submitted(ops, "Summary inside slack");
    const inside = Array.from({ length: 32 }, (_, i) => `w${i}`).join(" ");
    const ok = await ops.review(a, reviewer, "ok", undefined, inside);
    expect(ok.warnings).toEqual([]);
    const b = await submitted(ops, "Summary over slack");
    const long = Array.from({ length: 33 }, (_, i) => `w${i}`).join(" ");
    const r = await ops.review(b, reviewer, "ok", undefined, long);
    expect(r.warnings).toEqual(["summary is 33 words — max 25 (+30% slack: 32)"]);
    expect(r.meta.ai_review?.summary).toBe(long);
  });

  it("ask_human lands on ai_review and the item API returns it", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const ops = new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions);
    const reviewer = ctx.sessions.hello("r-344c");
    const id = await submitted(ops, "Card stored");
    await ops.review(id, reviewer, "issues", "broken bit", "goes back for fixes", undefined, undefined, undefined, AH);
    const stored = ctx.workspaces.get("ws")!.store.idx.get(id)!.meta.ai_review;
    expect(stored?.ask_human).toEqual(AH);
    const body = (await (await api(`/api/items/${id}`)).json()) as { item: { meta: { ai_review?: { ask_human?: unknown } } } };
    expect(body.item.meta.ai_review?.ask_human).toEqual(AH);
  });

  it("ask with context stores it apart from the question", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const ops = new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions);
    const wsr = ctx.workspaces.get("ws")!;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Ask context" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`holder-${id}`);
    await ops.claim(id, holder);
    await ops.ask(id, holder, "keep the old path or take the new one?", undefined, undefined, "long detail: the new path drops the lock but changes the retry shape, see src/x.ts");
    const q = wsr.store.idx.get(id)!.meta.question!;
    expect(q.text).toBe("keep the old path or take the new one?");
    expect(q.context).toContain("long detail");
    // a 53-word question stands and warns (TE-0177, past the 30% slack) —
    // fresh item, the first one's question is still open
    const { ids: ids2 } = await wsr.store.createItems([{ type: "task", title: "Long question" }], human);
    await ops.approve(ids2[0]);
    await ops.claim(ids2[0], holder);
    const long = await ops.ask(ids2[0], holder, Array.from({ length: 53 }, (_, i) => `w${i}`).join(" "));
    expect(long.warnings).toEqual(["question is 53 words — max 40 (+30% slack: 52)"]);
  });

  it("a review record made before ask_human loads with no error", async () => {
    const { AiReview } = await import("../../core/model/item.js");
    const old = {
      verdict: "ok",
      reviewed_by: "agent@m#abcd",
      reviewed_at: "2026-01-01T00:00:00Z",
      summary: "looked fine",
    };
    expect(AiReview.parse(old).verdict).toBe("ok");
    expect(AiReview.parse(old).ask_human).toBeUndefined();
  });
});

describe("For the human — what/how on submit (GL-0343)", () => {
  it("submit writes the summary under ## For the human; no walkthrough is fine on a standard task (TE-0178)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Two short lines" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    // no walkthrough at all — accepted on a standard task
    await ops.submit(id, holder, {
      commits: ["repo@abc1234"],
      summary: "the counter now resets on FC restart — the reset call moved into the restart path",
    });
    const it = wsr.store.idx.get(id)!;
    const sec = it.sections.find((s) => s.heading.toLowerCase() === "for the human");
    expect(sec?.body).toContain("- summary: the counter now resets on FC restart — the reset call moved into the restart path");
    expect(it.meta.status).toBe("in_review");
  });

  it("an old-style submit (what/how/notes) folds into the summary line for one release", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Old style" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    await ops.submit(id, holder, {
      notes: "done",
      what: "the counter now resets on FC restart",
      how: "moved the reset call into the restart path and ran the tests",
    });
    const it = wsr.store.idx.get(id)!;
    const sec = it.sections.find((s) => s.heading.toLowerCase() === "for the human");
    expect(sec?.body).toContain("- summary: the counter now resets on FC restart; moved the reset call into the restart path and ran the tests; done");
    expect(it.meta.status).toBe("in_review");
  });

  it("a what of 53 words submits and warns past the 30% slack (TE-0177)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Long what" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    const long = Array.from({ length: 53 }, (_, i) => `w${i}`).join(" ");
    const r = await ops.submit(id, holder, { what: long, how: "ran the steps" });
    expect(r.meta.status).toBe("in_review");
    expect(r.warnings).toEqual([
      "summary is 56 words — max 25 (+30% slack: 32)",
      "what is 53 words — max 40 (+30% slack: 52)",
      "no commits listed — name the commit(s) the work made",
    ]);
  });

  it("a submit with no summary text at all still fails (TE-0178)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "No what" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    await expect(
      ops.submit(id, holder, {}),
    ).rejects.toThrow(/summary is required/);
  });

  it("tests auto-fill from te verify results when the submit leaves them out (TE-0178)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [{ type: "task", title: "Verify fill", checks: [{ name: "unit tests", run: "true" }] }],
      human,
    );
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    await ops.verifyResult(id, { check: "unit tests", exit_code: 0, passed: true, commit: "abc123def456" }, holder);
    const r = await ops.submit(id, holder, {
      commits: ["repo@abc1234"],
      summary: "the counter now resets on FC restart",
    });
    expect(r.meta.status).toBe("in_review");
    const it = wsr.store.idx.get(id)!;
    const ev = it.sections.find((s) => s.heading.toLowerCase() === "evidence")?.body ?? "";
    expect(ev).toContain("unit tests passed @abc123def4");
  });

  it("a heavy-tier submit without a walkthrough fails with a clear message (TE-0178)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Heavy work", tier: "heavy" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    await expect(
      ops.submit(id, holder, { commits: ["repo@abc1234"], summary: "deep change done" }),
    ).rejects.toThrow(/walkthrough is required on heavy tasks/);
    // with the walkthrough it submits
    const r = await ops.submit(id, holder, {
      commits: ["repo@abc1234"],
      summary: "deep change done",
      walkthrough: "the retry path now owns the timer — start there",
    });
    expect(r.meta.status).toBe("in_review");
  });

  it("a review needs only verdict and summary; findings render a numbered list (TE-0178)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Review shape" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    const reviewer = ctx.sessions.hello(`r-${id}`);
    await ops.claim(id, holder);
    await ops.submit(id, holder, { commits: ["repo@abc1234"], summary: "work done" });
    await ops.review(id, reviewer, "ok", undefined, "verified the work");
    expect(wsr.store.idx.get(id)!.meta.ai_review?.verdict).toBe("ok");
    // a findings review writes the numbered list into ## Review
    await ops.withdraw(id, holder);
    await ops.submit(id, holder, { commits: ["repo@abc1234"], summary: "work done again" });
    const reviewer2 = ctx.sessions.hello(`r2-${id}`);
    await ops.review(
      id,
      reviewer2,
      "issues",
      undefined,
      "two problems stay open",
      undefined,
      undefined,
      [
        { text: "the retry timer is not stopped", where: "src/retry.ts:41", severity: "must" },
        { text: "naming is off", severity: "should" },
      ],
      { problem: "two problems stay open", recommendation: "send it back" },
    );
    const review = wsr.store.idx.get(id)!.sections.find((s) => s.heading.toLowerCase() === "review")?.body ?? "";
    expect(review).toContain("two problems stay open");
    expect(review).toContain("1. [must] the retry timer is not stopped (src/retry.ts:41)");
    expect(review).toContain("2. [should] naming is off");
  });

  it("an old-style review (report + note) still succeeds and renders (TE-0178)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Old review" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    const reviewer = ctx.sessions.hello(`r-${id}`);
    await ops.claim(id, holder);
    await ops.submit(id, holder, { commits: ["repo@abc1234"], summary: "work done" });
    await ops.review(
      id,
      reviewer,
      "ok",
      "traced acceptance 1 to code",
      "the work holds up",
      undefined,
      "Verdict: OK.\n\nBottom line: You can accept it.",
    );
    const review = wsr.store.idx.get(id)!.sections.find((s) => s.heading.toLowerCase() === "review")?.body ?? "";
    // DE-0252: the report's lines become numbered findings, not the old block
    expect(review).toContain("1. [report] Verdict: OK.");
    expect(review).toContain("2. [report] Bottom line: You can accept it.");
    expect(review).not.toContain("Technical note:");
    // and the note shows exactly once — as a findings item
    expect(review).toContain("3. [note] traced acceptance 1 to code");
    expect(review.split("traced acceptance 1 to code").length - 1).toBe(1);
  });

  it("an old item with only a walkthrough loads with no error", async () => {
    const wsr = ctx.workspaces.get("ws")!;
    // an item written before what/how existed — the sections just carry ## Walkthrough
    const p = join(plans, "items", "WS", "WS-0099.md");
    writeFileSync(
      p,
      item("WS-0099", "done", "", "## Walkthrough\ndid it the old way\n"),
    );
    await wsr.store.init();
    const it = wsr.store.idx.get("WS-0099")!;
    expect(it.meta.status).toBe("done");
    expect(it.sections.find((s) => s.heading.toLowerCase() === "walkthrough")?.body).toContain("old way");
  });
});

describe("review card actions are real (TE-0176)", () => {
  const submitted = async (ops: InstanceType<typeof WorkspaceOps>, title: string) => {
    const wsr = ctx.workspaces.get("ws")!;
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    await ops.submit(id, holder, { notes: "done", what: "did the work", how: "ran the steps" });
    return { id, holder };
  };

  it("the decide route is gone; send_back moves the item, writes no D-record", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const { id } = await submitted(ops, "Real buttons");

    const gone = await api(`/api/items/${id}/decide`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "accept it" }),
    });
    expect(gone.status).toBe(404);

    // send back on a live holder: in_progress, claim kept, no decision file
    const { readdirSync, existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const decisionDir = join(wsr.ws.plansDir, "decisions");
    const decisionFiles = () =>
      existsSync(decisionDir) ? readdirSync(decisionDir).filter((f) => f.startsWith("D-")) : [];
    const beforeSendBack = decisionFiles();
    const res = await api(`/api/items/${id}/send_back`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "tests are red" }),
    });
    expect(res.status).toBe(200);
    expect(wsr.store.idx.get(id)!.meta.status).toBe("in_progress");
    expect(wsr.store.idx.claims.get(id)).toBeTruthy();
    expect(wsr.store.idx.get(id)!.meta.ai_review?.verdict).toBe("issues");
    expect(wsr.store.idx.get(id)!.meta.ai_review?.needs_human).toBeUndefined();
    expect(decisionFiles()).toEqual(beforeSendBack);

    // the human's send-back resets the AI cap: an agent issues verdict still sends back
    const holder2 = wsr.store.idx.claims.get(id)!.holder;
    await ops.submit(id, { ...ctx.sessions.get(holder2)! }, { what: "fixed", how: "patched" });
    const reviewer = ctx.sessions.hello("r-176");
    const r = await ops.review(id, reviewer, "issues", "still red", "goes back for fixes", undefined, undefined, undefined, { problem: "tests are red", recommendation: "send it back", options: ["send back", "keep"] });
    expect(r.meta.status).toBe("in_progress");
  });

  it("send_back on a dead holder releases the claim to ready", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const { id, holder } = await submitted(ops, "Dead holder card");
    ctx.sessions.disconnect(holder.id);
    const res = await api(`/api/items/${id}/send_back`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "holder gone" }),
    });
    expect(res.status).toBe(200);
    expect(wsr.store.idx.get(id)!.meta.status).toBe("ready");
    expect(wsr.store.idx.claims.get(id)).toBeUndefined();
  });

  it("hold parks a claimed review: claim released, item held", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const { id } = await submitted(ops, "Park the card");
    const res = await api(`/api/items/${id}/hold`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "next week" }),
    });
    expect(res.status).toBe(200);
    expect(wsr.store.idx.get(id)!.meta.status).toBe("hold");
    expect(wsr.store.idx.claims.get(id)).toBeUndefined();
  });

  it("the Accept button moves an in_review item to done and writes no D-record (DE-0249)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const { id } = await submitted(ops, "Accept through the card");
    const decisionDir = join(wsr.ws.plansDir, "decisions");
    const { readdirSync, existsSync } = await import("node:fs");
    const decisionFiles = () =>
      existsSync(decisionDir) ? readdirSync(decisionDir).filter((f) => f.startsWith("D-")) : [];
    const before = decisionFiles();
    const res = await api(`/api/items/${id}/accept`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(wsr.store.idx.get(id)!.meta.status).toBe("done");
    expect(decisionFiles()).toEqual(before);
  });

  it("Create follow-up: POST /api/propose with found_by lands a draft that names the item (DE-0249)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const { id } = await submitted(ops, "Follow-up source");
    const res = await api("/api/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: [
          {
            title: "Fix the red tests the review found",
            found_by: [id],
            domains: ["teamengage"],
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const created = (await res.json()) as { ids: string[] };
    expect(created.ids).toHaveLength(1);
    const followUp = wsr.store.idx.get(created.ids[0])!;
    expect(followUp.meta.status).toBe("draft");
    expect(followUp.meta.found_by).toContain(id);
  });

  it("followup-hints: default title names the source; suggested domains merge its own with inferred (TE-0250)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    // a keyword in the vocabulary so the title infers a domain the source lacks
    await ops.defineDomain("wobble-watch", { keywords: ["wobble"] });
    const { ids } = await wsr.store.createItems(
      [{ type: "task", title: "Telemetry wobble", domains: ["telemetry"], summary: "The wobble comes back" }],
      human,
    );
    const src = ids[0];
    const res = await api(`/api/items/${src}/followup-hints`);
    expect(res.status).toBe(200);
    const hints = (await res.json()) as { title: string; domains: string[] };
    expect(hints.title).toContain(src);
    expect(hints.title).toContain("Telemetry wobble");
    expect(hints.domains).toContain("telemetry"); // the source item's own
    expect(hints.domains).toContain("wobble-watch"); // text-inferred

    // the values the user edited land on the draft exactly as sent
    const edited = await api("/api/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: [{ title: "Renamed follow-up", found_by: [src], domains: ["custom-tag"] }],
      }),
    });
    expect(edited.status).toBe(200);
    const { ids: newIds } = (await edited.json()) as { ids: string[] };
    expect(wsr.store.idx.get(newIds[0])!.meta.domains).toEqual(["custom-tag"]);

    // every domain cleared and nothing inferable — the server stays the
    // final guard: refused, no draft
    const before = wsr.store.idx.items.size;
    const refused = await api("/api/propose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        items: [{ title: "Zzz qqq untaggable", found_by: [src], domains: [] }],
      }),
    });
    expect(refused.status).toBe(400);
    expect(wsr.store.idx.items.size).toBe(before);
  });

  it("review-card-picks lists legacy card decisions; domain_decisions excludes them", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "task", title: "Card pick source", domains: ["teamengage"] },
        { type: "task", title: "Sibling same domain", domains: ["teamengage"] },
      ],
      human,
    );
    const [src, sib] = ids;
    // the legacy shape: a decide-route pick wrote `picked "…" → D-N` on the item
    await ops.recordDecision(src, "accept it", { text: "tests are red" } as never);
    const picks = (await (await api("/api/decisions/review-card-picks")).json()) as Array<{ id: string; item: string; title: string }>;
    const pick = picks.find((p) => p.title === "accept it");
    expect(pick).toBeTruthy();
    expect(pick!.item).toBe(src);
    // the same-domain sibling's brief must not carry it as a domain rule
    const brief = await ops.brief(sib);
    expect(brief.domain_decisions.some((d) => d.id === pick!.id)).toBe(false);
    // but the source item keeps the record on its own decisions list
    const own = (await (await api(`/api/items/${src}`)).json()) as { decisions: Array<{ meta: { id: string } }> };
    expect(own.decisions.some((d) => d.meta.id === pick!.id)).toBe(true);
  });
});

describe("unprocessed decisions in the inbox (TE-0164)", () => {
  it("a pick lists under decisions; an agent cannot process; a human's process removes it", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Needs follow-up" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    await ops.submit(id, holder, { notes: "done", what: "fixed it", how: "ran the steps" });
    // a pick decision — the promote path still creates these (record_decision)
    await ops.recordDecision(id, "create follow-up task", { text: "two checks open" } as never);

    const inbox = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string; item: string; title: string }>;
    };
    const d = inbox.decisions.find((x) => x.item === id && x.title === "create follow-up task");
    expect(d).toBeTruthy();

    const refused = await api(`/api/decisions/${d!.id}/process`, {
      method: "POST",
      headers: { "x-te-session": "some-agent" },
    });
    expect(refused.status).toBe(403);

    const ok = await api(`/api/decisions/${d!.id}/process`, { method: "POST" });
    expect(ok.status).toBe(200);
    const inbox2 = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string }>;
    };
    expect(inbox2.decisions.some((x) => x.id === d!.id)).toBe(false);
  });

  it("accepting the item settles the decision — a closed item lists nothing (TE-0777)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Close me" }], human);
    const [id] = ids;
    await ops.approve(id);
    const holder = ctx.sessions.hello(`h-${id}`);
    await ops.claim(id, holder);
    await ops.submit(id, holder, { notes: "done", what: "fixed it", how: "ran the steps" });
    await ops.recordDecision(id, "create follow-up task");
    const before = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string; item: string }>;
    };
    const d = before.decisions.find((x) => x.item === id);
    expect(d).toBeTruthy();
    await api(`/api/items/${id}/accept`, { method: "POST" });
    // item done — the decision settles by derivation; no file is written
    const after = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string; item: string }>;
    };
    expect(after.decisions.some((x) => x.id === d!.id)).toBe(false);
    const own = (await (await api(`/api/items/${id}`)).json()) as {
      decisions: Array<{ meta: { id: string; processed?: unknown } }>;
    };
    const kept = own.decisions.find((x) => x.meta.id === d!.id);
    expect(kept).toBeTruthy();
    expect(kept!.meta.processed).toBeFalsy();
  });

  it("decisions on dropped and archived items settle; an open item's still lists (TE-0777)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "task", title: "Drop me" },
        { type: "task", title: "Archive me" },
        { type: "task", title: "Open me" },
      ],
      human,
    );
    const [dropId, archId, openId] = ids;
    for (const id of ids) await ops.approve(id);
    for (const id of ids) await ops.recordDecision(id, "widen Touches, fix now");
    await ops.drop(dropId, "not needed");
    await ops.archive(archId, "superseded");
    const inbox = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string; item: string }>;
    };
    expect(inbox.decisions.some((x) => x.item === dropId)).toBe(false);
    expect(inbox.decisions.some((x) => x.item === archId)).toBe(false);
    expect(inbox.decisions.some((x) => x.item === openId)).toBe(true);
  });

  it("orphans: an outside-work pick clears when an item references it; a work pick clears on later action", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems(
      [
        { type: "task", title: "Ext pick" },
        { type: "task", title: "Work pick" },
      ],
      human,
    );
    const [extId, workId] = ids;
    await ops.approve(extId);
    await ops.approve(workId);
    const h1 = ctx.sessions.hello(`h-${extId}`);
    const h2 = ctx.sessions.hello(`h-${workId}`);
    await ops.claim(extId, h1);
    await ops.claim(workId, h2);
    for (const [id, text] of [
      [extId, "create follow-up task"],
      [workId, "widen Touches, fix now"],
    ] as const) {
      await ops.recordDecision(id, text);
    }
    const inbox1 = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string; item: string }>;
    };
    expect(inbox1.decisions.some((x) => x.item === extId)).toBe(true);
    expect(inbox1.decisions.some((x) => x.item === workId)).toBe(true);

    // inside-work pick: the holder submits → executed
    await ops.submit(workId, h2, { notes: "x", what: "did it", how: "steps" });
    // outside-work pick: a new item references the decision's item → executed
    await wsr.store.createItems(
      [{ type: "task", title: "the follow-up", relates: [extId] }],
      human,
    );
    const inbox2 = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string; item: string }>;
    };
    expect(inbox2.decisions.some((x) => x.item === extId)).toBe(false);
    expect(inbox2.decisions.some((x) => x.item === workId)).toBe(false);
  });

  it("a decision whose item is gone still processes — the flag lands on the D-record (TE-0831)", async () => {
    const { WorkspaceOps } = await import("./ops.js");
    const wsr = ctx.workspaces.get("ws")!;
    const ops = new WorkspaceOps(wsr, ctx.sessions);
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await wsr.store.createItems([{ type: "task", title: "Item that leaves" }], human);
    const [id] = ids;
    await ops.approve(id);
    await ops.recordDecision(id, "create follow-up task");
    const inbox1 = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string; item: string }>;
    };
    const d = inbox1.decisions.find((x) => x.item === id);
    expect(d).toBeTruthy();

    // the item leaves the workspace — the D-record stays behind
    await ops.deleteItem(id, "moved to another workspace");

    const ok = await api(`/api/decisions/${d!.id}/process`, { method: "POST" });
    expect(ok.status).toBe(200);
    const inbox2 = (await (await api("/api/inbox")).json()) as {
      decisions: Array<{ id: string }>;
    };
    expect(inbox2.decisions.some((x) => x.id === d!.id)).toBe(false);
    const file = readFileSync(join(wsr.ws.plansDir, "decisions", `${d!.id}.md`), "utf8");
    expect(file).toMatch(/^processed: /m);
  });
});

describe("POST /api/dispatch/discover — te discover (TE-0219)", () => {
  it("reattaches an orphan over a real /proc scan — session live, claim adopted, old token answers again", async () => {
    // a second workspace so the shared fixture items stay untouched
    const root = join(home, "ws2");
    const plans2 = join(root, ".teamengage");
    mkdirSync(join(plans2, "items", "WS"), { recursive: true });
    writeFileSync(
      join(plans2, "workspace.yaml"),
      "name: ws2\nprefix: WS\nresources:\n  self: { kind: git, path: . }\n",
    );
    writeFileSync(join(plans2, "items", "WS", "WS-1000.md"), item("WS-1000", "ready"));
    execFileSync("git", ["init", "-b", "main"], { cwd: plans2 });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans2 });
    execFileSync("git", ["config", "user.name", "t"], { cwd: plans2 });
    execFileSync("git", ["add", "-A"], { cwd: plans2 });
    execFileSync("git", ["commit", "-m", "init"], { cwd: plans2 });
    const ws2 = resolveWorkspace(root, { home });
    const store2 = new PlansStore(ws2, "test");
    await store2.init();
    const wsr2 = { ws: ws2, store: store2 };
    ctx.workspaces.set("ws2", wsr2);
    const { Dispatcher } = await import("../dispatch/dispatch.js");
    const d2 = new Dispatcher(wsr2, ctx.sessions, home);
    ctx.dispatchers!.set("ws2", d2);
    const child = spawn("bash", ["-c", "sleep 60"], {
      env: {
        ...process.env,
        TE_ITEM: "WS-1000",
        TE_MODE: "work",
        TE_ROLE: "coder",
        TE_SESSION: "tok-e2e-discover",
      },
    });
    ownAgentPids.add(child.pid!);
    try {
      const ops2 = new WorkspaceOps(wsr2, ctx.sessions, undefined, home);
      // the orphan's old session held WS-1000 and vanished with the restart
      const gone = ctx.sessions.hello("devin");
      await ops2.claim("WS-1000", gone);
      ctx.sessions.disconnect(gone.id);

      // agents never discover — the marker header is refused
      const forbidden = await api("/api/dispatch/discover?ws=ws2", {
        method: "POST",
        headers: { "x-te-session": "tok-e2e-discover", "content-type": "application/json" },
        body: "{}",
      });
      expect(forbidden.status).toBe(403);

      const res = await api("/api/dispatch/discover?ws=ws2", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(200);
      const report = (await res.json()) as {
        reattached: Array<{ pid: number; id: string; session: string; claim: string; token: boolean }>;
      };
      const hit = report.reattached.find((r) => r.id === "WS-1000");
      expect(hit).toMatchObject({ pid: child.pid, claim: "adopted", token: true });
      expect(ops2.index.get("WS-1000")!.claim!.holder).toBe(hit!.session);
      expect(ctx.sessions.get(hit!.session)?.pid).toBe(child.pid);
      expect(ctx.sessions.isLive(hit!.session)).toBe(true);

      // the recovered token answers without a new hello — not NO_SESSION
      const log = await fetch(`${daemon.url}/agent/log/WS-1000`, {
        method: "POST",
        headers: { "x-te-session": "tok-e2e-discover", "content-type": "application/json" },
        body: JSON.stringify({ note: "still alive" }),
      });
      expect(log.status).toBe(200);
      // and the rediscovered pid counts in dispatch
      expect(d2.status().online_issues).toBe(1);
    } finally {
      child.kill();
      ownAgentPids.delete(child.pid!);
      ctx.workspaces.delete("ws2");
      ctx.dispatchers!.delete("ws2");
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("mail — the human tells a running agent, the agent acks (TE-0285)", () => {
  const agent = async (name: string) => {
    const h = await fetch(`${daemon.url}/agent/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: name }),
    });
    const token = /^token (\S+)/m.exec(await h.text())?.[1];
    expect(token).toBeDefined();
    return token!;
  };
  const acall = (method: "GET" | "POST", path: string, token: string, body?: unknown) =>
    fetch(`${daemon.url}/agent${path}`, {
      method,
      headers: { "x-te-session": token, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const tell = (id: string, body: unknown) =>
    api(`/api/items/${id}/tell`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const briefOf = async (id: string) =>
    (await (await api(`/api/items/${id}`)).json()) as { messages: Array<Record<string, unknown>> };
  const holderOf = async (id: string) =>
    ((await (await api("/api/claims")).json()) as Array<{ item: string; holder: string }>).find(
      (c) => c.item === id,
    )?.holder;

  it("te tell queues a message for the holder; mail delivers it once; only the target session acks", async () => {
    const t = await agent("mail-holder");
    expect((await acall("POST", "/claim/WS-0020", t)).status).toBe(200);
    const holder = await holderOf("WS-0020");
    expect(holder).toContain("mail-holder");

    const res = await tell("WS-0020", { text: "check the antenna plug" });
    expect(res.status).toBe(200);
    const m = (await res.json()) as {
      id: string;
      item: string;
      state: string;
      session?: string;
      from: string;
      priority: string;
    };
    expect(m.id).toMatch(/^M-\d+$/);
    expect(m).toMatchObject({
      item: "WS-0020",
      state: "queued",
      from: "human",
      priority: "normal",
      session: holder,
    });

    // the holder picks it up exactly once — marked delivered with the caller's via
    const mail1 = await acall("GET", "/mail?via=reply", t);
    expect(mail1.status).toBe(200);
    expect(await mail1.text()).toContain(m.id);
    const brief = await briefOf("WS-0020");
    expect(brief.messages.find((x) => x.id === m.id)).toMatchObject({
      state: "delivered",
      delivered_via: "reply",
      delivered_to: holder,
    });
    expect(await (await acall("GET", "/mail", t)).text()).toContain("no mail");

    // another session may not ack it — the holder's ack lands
    const other = await agent("mail-other");
    expect((await acall("POST", `/ack/${m.id}`, other, { reply: "not mine" })).status).toBe(403);
    const ack = await acall("POST", `/ack/${m.id}`, t, { reply: "plugged in — green" });
    expect(ack.status).toBe(200);
    expect(await ack.text()).toContain(`acked ${m.id}`);
    const brief2 = await briefOf("WS-0020");
    expect(brief2.messages.find((x) => x.id === m.id)).toMatchObject({
      state: "acked",
      ack_text: "plugged in — green",
    });
  });

  it("agent tell without relay is refused; with relay the record reads 'relayed by <session> for the human'", async () => {
    const t = await agent("mail-desk");
    expect((await acall("POST", "/tell/WS-0022", t, { text: "move faster" })).status).toBe(403);
    const res = await acall("POST", "/tell/WS-0022", t, {
      text: "check the camera feed",
      relay: "the human saw the torch flash",
    });
    expect(res.status).toBe(200);
    const brief = await briefOf("WS-0022");
    const m = brief.messages.at(-1)!;
    expect(m).toMatchObject({ item: "WS-0022", state: "queued", text: "check the camera feed" });
    expect(String(m.from)).toMatch(/^relayed by mail-desk@test#\w+ for the human$/);
  });

  it("a message to an unclaimed item waits, then goes to the next session that claims it", async () => {
    const res = await tell("WS-0021", { text: "hello future claimer" });
    const m = (await res.json()) as { id: string; state: string; session?: string };
    expect(m.state).toBe("queued");
    expect(m.session).toBeUndefined();

    const t = await agent("mail-late");
    expect(await (await acall("GET", "/mail", t)).text()).not.toContain(m.id);
    const claim = await acall("POST", "/claim/WS-0021", t);
    expect(claim.status).toBe(200);
    // TE-0286 (T2): the claim reply itself hands the message over — a later
    // mail poll finds it already delivered (via=reply), not queued again
    expect(await claim.text()).toContain(m.id);
    expect(await (await acall("GET", "/mail", t)).text()).toContain("no mail");
    const brief = await briefOf("WS-0021");
    expect(brief.messages.find((x) => x.id === m.id)).toMatchObject({
      state: "delivered",
      delivered_via: "reply",
    });
  });

  it("a safety word in the text makes the message urgent unless the sender sets normal", async () => {
    const urgent = (await (
      await tell("WS-0021", { text: "stop what you are doing" })
    ).json()) as { priority: string };
    expect(urgent.priority).toBe("urgent");
    const forced = (await (
      await tell("WS-0021", { text: "stop after this step", priority: "normal" })
    ).json()) as { priority: string };
    expect(forced.priority).toBe("normal");
  });

  it("a delivered message outlives its session — the next holder can ack it and open mail is redelivered", async () => {
    const t1 = await agent("mail-first");
    expect((await acall("POST", "/claim/WS-0023", t1)).status).toBe(200);
    const m1 = (await (await tell("WS-0023", { text: "first ping" })).json()) as { id: string };
    const m2 = (await (await tell("WS-0023", { text: "second ping" })).json()) as { id: string };
    expect(await (await acall("GET", "/mail?via=reply", t1)).text()).toContain(m1.id);

    // the first holder lets go without answering — the messages must not strand
    expect((await acall("POST", "/release/WS-0023", t1, { note: "moving on" })).status).toBe(200);
    const t2 = await agent("mail-second");
    const claim2 = await acall("POST", "/claim/WS-0023", t2);
    expect(claim2.status).toBe(200);
    // TE-0286 (T2): the claim reply redelivers the open mail to the new holder
    const claimText = await claim2.text();
    expect(claimText).toContain(m1.id);
    expect(claimText).toContain(m2.id);

    // the current holder answers a delivered record even before polling mail
    expect((await acall("POST", `/ack/${m1.id}`, t2, { reply: "took over" })).status).toBe(200);

    const holder = await holderOf("WS-0023");
    const brief = await briefOf("WS-0023");
    expect(brief.messages.find((x) => x.id === m2.id)).toMatchObject({
      state: "delivered",
      delivered_to: holder,
    });
    // once redelivered to this session a poll is quiet, and its ack lands
    expect(await (await acall("GET", "/mail", t2)).text()).toContain("no mail");
    expect((await acall("POST", `/ack/${m2.id}`, t2, { reply: "done" })).status).toBe(200);
  });

  it("GET /api/sessions serves each held item's recent thread — queued, delivered and acked (TE-0674)", async () => {
    const store = ctx.workspaces.get("ws")!.store;
    const { ids } = await store.createItems(
      [{ type: "task", title: "thread check" }],
      { kind: "human", session: "human", machine: "test" },
    );
    const id = ids[0];
    expect((await api(`/api/items/${id}/approve`, { method: "POST" })).status).toBe(200);
    const t = await agent("thread-holder");
    expect((await acall("POST", `/claim/${id}`, t)).status).toBe(200);

    const threadOf = async () => {
      const ss = (await (await api("/api/sessions")).json()) as Array<{
        agent: string;
        mail: number;
        mail_items: Array<{ id: string; state: string }>;
        threads: Record<string, Array<Record<string, unknown>>>;
      }>;
      return ss.find((s) => s.agent === "thread-holder")!;
    };

    // told but the holder has not called the daemon — the thread shows it queued
    const q = (await (await tell(id, { text: "first, still queued" })).json()) as { id: string };
    let s = await threadOf();
    expect(s.threads[id]?.find((m) => m.id === q.id)).toMatchObject({
      state: "queued",
      text: "first, still queued",
    });
    // mail_items still counts it as unacked mail
    expect(s.mail_items.map((m) => m.id)).toContain(q.id);

    // a second message is delivered by the mail poll, then acked with a reply
    const d = (await (await tell(id, { text: "second, answered" })).json()) as { id: string };
    await acall("GET", "/mail?via=reply", t);
    expect((await acall("POST", `/ack/${d.id}`, t, { reply: "done — all green" })).status).toBe(200);

    s = await threadOf();
    const thread = s.threads[id]!;
    expect(thread.find((m) => m.id === q.id)).toMatchObject({
      state: "delivered",
      delivered_to: expect.any(String),
    });
    expect(thread.find((m) => m.id === d.id)).toMatchObject({
      state: "acked",
      ack_text: "done — all green",
      acked_at: expect.any(String),
    });
    // mail_items and the mail count keep their unacked-only meaning: q stays,
    // the acked d drops out
    expect(s.mail).toBe(1);
    expect(s.mail_items.map((m) => m.id)).toEqual([q.id]);
  });
});

describe("touch_overlap: hold — a ready item on paths an in-flight claim holds (TE-0344)", () => {
  it("next holds it, an agent claim is refused with the holder id, the human claim passes, and it frees when the holder leaves in progress", async () => {
    // a second workspace with the setting — the shared fixture keeps warn
    const root = join(home, "ws-hold");
    const plansH = join(root, ".teamengage");
    mkdirSync(join(plansH, "items", "WS"), { recursive: true });
    writeFileSync(
      join(plansH, "workspace.yaml"),
      "name: ws-hold\nprefix: WS\ntouch_overlap: hold\nresources:\n  self: { kind: git, path: . }\n",
    );
    writeFileSync(
      join(plansH, "items", "WS", "WS-0001.md"),
      item("WS-0001", "ready", "", "**Touches:** self: src/a.ts\n"),
    );
    writeFileSync(
      join(plansH, "items", "WS", "WS-0002.md"),
      item("WS-0002", "ready", "", "**Touches:** self: src/a.ts\n"),
    );
    writeFileSync(
      join(plansH, "items", "WS", "WS-0003.md"),
      item("WS-0003", "ready", "", "**Touches:** self: src/b.ts\n"),
    );
    execFileSync("git", ["init", "-b", "main"], { cwd: plansH });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: plansH });
    execFileSync("git", ["config", "user.name", "t"], { cwd: plansH });
    execFileSync("git", ["add", "-A"], { cwd: plansH });
    execFileSync("git", ["commit", "-m", "init"], { cwd: plansH });
    const wsH = resolveWorkspace(root, { home });
    const storeH = new PlansStore(wsH, "test");
    await storeH.init();
    const opsH = new WorkspaceOps({ ws: wsH, store: storeH }, ctx.sessions, undefined, home);

    const holder = ctx.sessions.hello("holder");
    const asker = ctx.sessions.hello("asker");
    // before any claim both items are offered — the warning is the only effect
    expect((await opsH.next(50)).map((i) => i.meta.id)).toContain("WS-0002");
    await opsH.claim("WS-0001", holder);

    // WS-0002 sits on the same paths — next holds it; WS-0003's paths are free
    const ids = (await opsH.next(50)).map((i) => i.meta.id);
    expect(ids).not.toContain("WS-0002");
    expect(ids).toContain("WS-0003");
    // an agent claim of the held item is refused and names the holder
    await expect(opsH.claim("WS-0002", asker)).rejects.toThrow(/WS-0001/);
    await expect(opsH.claim("WS-0002", asker)).rejects.toThrow(/holder@test/);
    // the human may still claim it
    await opsH.humanClaim("WS-0002");
    await opsH.release("WS-0002", "human");

    // the hold stands while the in-flight claim lives
    expect((await opsH.next(50)).map((i) => i.meta.id)).not.toContain("WS-0002");
    // the holder releases → WS-0001 leaves in progress and WS-0002 frees
    await opsH.release("WS-0001", holder);
    expect((await opsH.next(50)).map((i) => i.meta.id)).toContain("WS-0002");
    // a fresh claim holds it again — the submit path frees it the same way
    await opsH.claim("WS-0001", holder);
    expect((await opsH.next(50)).map((i) => i.meta.id)).not.toContain("WS-0002");
    // the holder submits → WS-0001 leaves in progress and WS-0002 frees
    await opsH.submit("WS-0001", holder, { what: "task done", how: "ran the steps" });
    expect((await opsH.next(50)).map((i) => i.meta.id)).toContain("WS-0002");
    await expect(opsH.claim("WS-0002", asker)).resolves.toBeDefined();
  });
});

describe("POST /api/daemon/restart — soft restart keeps agents (TE-0410)", () => {
  const realDeps = { ...daemonRestartDeps };
  afterEach(() => {
    Object.assign(daemonRestartDeps, realDeps);
    vi.restoreAllMocks();
  });

  const restartPost = (headers: Record<string, string> = {}) =>
    api("/api/daemon/restart", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: "{}",
    });

  it("is human-only — an agent session is refused", async () => {
    const res = await restartPost({ "x-te-session": "tok-an-agent" });
    expect(res.status).toBe(403);
  });

  it("soft restart: 403 for agents, 409 with the reason outside the unit, schedules the main-pid kill under it", async () => {
    // outside systemd — GET reports not restartable and POST refuses
    daemonRestartDeps.invocationId = () => undefined;
    const state = (await (await api("/api/daemon")).json()) as { restartable: boolean; reason?: string };
    expect(state.restartable).toBe(false);
    expect(state.reason).toMatch(/systemd/);
    const refused = await restartPost();
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { message: string }).message).toMatch(/teamengaged service/);

    // under systemd but not the unit's main process — refuses and says why
    daemonRestartDeps.invocationId = () => "inv-test";
    daemonRestartDeps.mainPid = async () => 424242;
    const foreign = await restartPost();
    expect(foreign.status).toBe(409);
    expect(((await foreign.json()) as { message: string }).message).toMatch(/not the teamengaged service's main process/);

    // the unit's main pid — answers ok and schedules the detached kill
    daemonRestartDeps.mainPid = async () => process.pid;
    const kill = vi.fn();
    daemonRestartDeps.scheduleKill = kill;
    const res = await restartPost();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; unit: string; pid: number };
    expect(body).toMatchObject({ ok: true, unit: "teamengaged", pid: process.pid });
    expect(kill).toHaveBeenCalledWith("teamengaged");
    // the scheduled line signals only the unit's main pid — the agents
    // survive because the move below carried them out of the cgroup
    expect(softKillLine("teamengaged")).toContain("kill --kill-whom=main -s KILL teamengaged");
  });

  it("the agent cohort leaves the unit's cgroup before the kill fires", async () => {
    // a main-pid kill alone does not save the agents: KillMode=control-group
    // empties the cgroup on the unit stop. StartTransientUnit PIDs moves
    // them into a fresh scope first — pin the busctl call that does it
    const args = softKillScopeArgs("te-agents-1.scope", [111, 222]);
    expect(args).toContain("StartTransientUnit");
    expect(args).toEqual(expect.arrayContaining(["PIDs", "au", "2", "111", "222"]));
    expect(args).toContain("te-agents-1.scope");
    // the cohort scan is the daemon's own cgroup minus its main pid —
    // real /proc reads (the vitest daemon lives in a cgroup like any process)
    const pids = await daemonRestartDeps.cohortPids();
    expect(pids).not.toContain(process.pid);
    expect(pids.every((p) => Number.isInteger(p) && p > 0)).toBe(true);
  });

  it("refuses the restart when the cohort cannot move out of the cgroup", async () => {
    // the agents' survival is the whole contract: no move, no restart —
    // scheduleKill arms the detached killer only after the cohort is out
    daemonRestartDeps.invocationId = () => "inv-test";
    daemonRestartDeps.mainPid = async () => process.pid;
    daemonRestartDeps.scheduleKill = async () => {
      throw new Error("busctl: StartTransientUnit failed");
    };
    const res = await restartPost();
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toMatch(
      /could not move the agent processes out of the teamengaged cgroup/,
    );
  });

  it("the boot scan runs discoverOrphans on every dispatcher at start", async () => {
    const app2 = Fastify();
    const d = ctx.dispatchers!.get("ws")!;
    const spy = vi.spyOn(d, "discoverOrphans");
    try {
      registerApiRoutes(app2, ctx);
      // the scan is deferred past route registration — two ticks sees it
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      await app2.close();
    }
  });
});

describe("GET /api/metrics?since= — the scorecard window (TE-0291)", () => {
  it("windows the event-derived totals and echoes the window", async () => {
    const wsEntry = ctx.workspaces.get("ws")!;
    const old = "2020-01-15T00:00:00.000Z";
    // two claims plus a submit/accept far outside any window, one fresh
    // claim inside — distinct item ids keep the counts unambiguous next to
    // the events other suites leave in the shared log
    await wsEntry.store.logEvent({ ts: old, actor: "oldtimer@m#1", item: "WS-9900", action: "claim" });
    await wsEntry.store.logEvent({ ts: old, actor: "oldtimer@m#1", item: "WS-9900", action: "claim" });
    await wsEntry.store.logEvent({ ts: old, actor: "oldtimer@m#1", item: "WS-9900", action: "submit" });
    await wsEntry.store.logEvent({ ts: old, actor: "human", item: "WS-9900", action: "accept" });
    await wsEntry.store.logEvent({ actor: "fresh@m#1", item: "WS-9901", action: "claim" });

    const { readAllEvents } = await import("../../core/events/log.js");
    const all = (await readAllEvents(join(wsEntry.ws.plansDir, "events"))).events;
    const weekMs = 7 * 24 * 3600 * 1000;
    const count = (events: typeof all, actions: string[]) =>
      events.filter((e) => actions.includes(e.action)).length;
    const countRecent = (events: typeof all, actions: string[]) =>
      events.filter((e) => actions.includes(e.action) && Date.parse(e.ts) >= Date.now() - weekMs).length;

    const full = (await (await api("/api/metrics")).json()) as {
      totals: { claims: number; done: number };
      since?: string;
    };
    expect(full.totals.claims).toBe(count(all, ["claim"]));
    expect(full.totals.done).toBe(count(all, ["accept", "complete"]));
    expect(full.since).toBeUndefined();

    const week = (await (await api("/api/metrics?since=7d")).json()) as {
      totals: { claims: number; done: number };
      since?: string;
    };
    expect(week.totals.claims).toBe(countRecent(all, ["claim"]));
    expect(week.totals.done).toBe(countRecent(all, ["accept", "complete"]));
    // the injected old events really sit outside the window
    expect(week.totals.claims).toBeLessThan(full.totals.claims);
    expect(week.totals.done).toBeLessThan(full.totals.done);
    // the echoed window lands about 7 days back
    expect(Math.abs(Date.parse(week.since!) - (Date.now() - weekMs))).toBeLessThan(60_000);
  });

  it("accepts an ISO timestamp and refuses a bad value", async () => {
    const iso = (await (await api("/api/metrics?since=2020-01-01T00:00:00Z")).json()) as {
      totals: { claims: number };
      since?: string;
    };
    const full = (await (await api("/api/metrics")).json()) as { totals: { claims: number } };
    expect(iso.since).toBe("2020-01-01T00:00:00.000Z");
    expect(iso.totals.claims).toBe(full.totals.claims);

    const bad = await api("/api/metrics?since=banana");
    expect(bad.status).toBe(400);
  });
});

describe("focus lifecycle ops (TE-0630)", () => {
  const postFocus = (id: string, body: unknown) =>
    api(`/api/items/${id}/focus`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const metaOf = async (id: string) =>
    ((await (await api(`/api/items/${id}`)).json()) as {
      item: { meta: Record<string, unknown> };
    }).item.meta;
  const human = { kind: "human" as const, session: "human", machine: "test" };
  const newTask = async (title: string) => {
    const store = ctx.workspaces.get("ws")!.store;
    const { ids } = await store.createItems([{ type: "task", title }], human);
    return ids[0];
  };

  it("start moves a draft to doing and finish moves it to done", async () => {
    const id = await newTask("focus finish");
    expect((await postFocus(id, { op: "start" })).status).toBe(200);
    expect((await metaOf(id)).status).toBe("in_progress");
    expect((await postFocus(id, { op: "finish" })).status).toBe(200);
    expect((await metaOf(id)).status).toBe("done");
  });

  it("park returns the item to ready and marks it started", async () => {
    const id = await newTask("focus park");
    expect((await postFocus(id, { op: "start" })).status).toBe(200);
    expect((await postFocus(id, { op: "park" })).status).toBe(200);
    const meta = await metaOf(id);
    expect(meta.status).toBe("ready");
    expect(meta.started).toBe(true);
  });

  it("wait stores for and moves the item to waiting", async () => {
    const id = await newTask("focus wait");
    expect((await postFocus(id, { op: "start" })).status).toBe(200);
    expect((await postFocus(id, { op: "wait", for: "Sara" })).status).toBe(200);
    const meta = await metaOf(id);
    expect(meta.status).toBe("waiting");
    expect(meta.for).toBe("Sara");
    expect((meta.question as { text?: string } | undefined)?.text).toBe("waiting on Sara");
  });

  it("a failed wait move restores the previous for value", async () => {
    const id = await newTask("focus wait rollback");
    const store = ctx.workspaces.get("ws")!.store;
    expect((await postFocus(id, { op: "start" })).status).toBe(200);
    const spy = vi.spyOn(store, "perform").mockRejectedValueOnce(new Error("boom"));
    try {
      expect((await postFocus(id, { op: "wait", for: "Sara" })).status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    const meta = await metaOf(id);
    expect(meta.status).toBe("in_progress");
    expect(meta.for).toBeUndefined();
  });
});

describe("GET /api/mandates/preview — what a scope selects (TE-0681)", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };
  const preview = async (scope: string) => {
    const res = await api(`/api/mandates/preview?scope=${encodeURIComponent(scope)}`);
    expect(res.status).toBe(200);
    return (await res.json()) as {
      scope: string;
      count: number;
      ids: string[];
      waiting_human: number;
      dispatch_filter?: string;
      warnings: Array<{
        kind: string;
        id?: string;
        suggestion?: string;
        model?: string;
        roles?: string[];
        uncovered?: number;
      }>;
    };
  };
  const newPlan = async (title: string) => {
    const store = ctx.workspaces.get("ws")!.store;
    const { ids } = await store.createItems(
      [
        { type: "epic", title },
        { type: "task", title: `${title} child a`, parent: "#0" },
        { type: "task", title: `${title} child b`, parent: "#0" },
      ],
      human,
    );
    return ids as [string, string, string];
  };

  it("plan:<epic> returns the children's count and ids", async () => {
    const [epic, a, b] = await newPlan("preview plan scope");
    const pv = await preview(`plan:${epic}`);
    expect(pv.scope).toBe(`plan:${epic}`);
    expect(pv.count).toBe(2);
    expect([...pv.ids].sort()).toEqual([a, b].sort());
    // the epic itself is a container — plan: scopes its children, not it
    expect(pv.ids).not.toContain(epic);
  });

  it("a bare epic id gets the plan: hint in the preview", async () => {
    const [epic] = await newPlan("preview bare epic");
    const pv = await preview(epic);
    // the bare id covers only the epic node itself
    expect(pv.count).toBe(1);
    expect(pv.ids).toEqual([epic]);
    expect(pv.warnings).toContainEqual({
      kind: "bare_epic",
      id: epic,
      suggestion: `plan:${epic}`,
    });
    // the plan: form of the same scope does not warn
    const planned = await preview(`plan:${epic}`);
    expect(planned.warnings.map((w) => w.kind)).not.toContain("bare_epic");
  });

  it("the same-model steward warning reads backup coder commands too (TEO-0005)", async () => {
    const machineDir = join(home, ".teamengage");
    const machineFile = join(machineDir, "machine.yaml");
    mkdirSync(machineDir, { recursive: true });
    const prior = existsSync(machineFile) ? readFileSync(machineFile, "utf8") : undefined;
    writeFileSync(
      machineFile,
      "name: test\nrun:\n" +
        '  steward: claude -p --model steward-model\n' +
        "  coder:\n" +
        '    - command: devin -p --model coder-one\n' +
        "      tier: heavy\n" +
        '    - command: claude -p --model steward-model\n' +
        "      tier: heavy\n" +
        '  reviewer: claude -p --model reviewer-one\n',
    );
    try {
      const pv = await preview("WS-0001");
      expect(pv.warnings).toContainEqual({ kind: "same_model", model: "steward-model", roles: ["coder"] });
    } finally {
      if (prior === undefined) rmSync(machineFile, { force: true });
      else writeFileSync(machineFile, prior);
    }
  });
});
