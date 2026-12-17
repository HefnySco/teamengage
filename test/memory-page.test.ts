import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus, registerEventRoutes } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { memoryCmd } from "../src/cli/commands/memory.js";
import { appendLesson, pendingLessons, readLessons } from "../src/core/files/lessons.js";
import { UI_STRINGS } from "../web/i18n.js";
import { liveSelection } from "../web/memory.js";

/**
 * TE-0776: pending lesson proposals leave the inbox — one card counts them
 * and links to the new #/memory page, which sorts by repeats then date and
 * settles a checked set through the TE-0427 batch ops. /api/inbox/counts
 * reports the card as a single row.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
// the human UI token — /api/inbox, /api/inbox/counts, /api/memory, /api/batch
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

async function hello(agent: string): Promise<string> {
  const r = await call("POST", "/agent/hello", { body: { agent } });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: unknown) => {
    lines.push(String(s));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((s: unknown) => {
    lines.push(String(s));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await fn(), text: lines.join("\n") };
  } finally {
    process.stdout.write = origWrite;
    process.stderr.write = origErr;
  }
}

const ops = () => {
  const wsr = ctx.workspaces.get("ws")!;
  return new WorkspaceOps(wsr, ctx.sessions, wsr.links, ctx.home);
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-memory-page-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // the lesson domain exists because items carry it (knownDomains rule)
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001", "ready", "domains: [test]\n"));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), item("WS-0002", "ready", "domains: [test]\n"));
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

describe("pending lessons as one inbox card (TE-0776)", () => {
  it("/api/inbox/counts counts the proposals as one row; /api/memory lists them with repeats and sources", async () => {
    const offerer = ctx.sessions.hello("mem-offerer");
    const r1 = await ops().lesson(offerer, "test", "kill the stale daemon before a rebuild", "WS-0001");
    await ops().lesson(offerer, "test", "run typecheck before submit", "WS-0002");
    await ops().lesson(offerer, "test", "a third candidate worth keeping");
    expect((await pendingLessons(plans)).length).toBe(3);

    // a near-duplicate on another source folds into the first proposal —
    // repeats and sources are what the Memory page sorts and shows
    const twin = ctx.sessions.hello("mem-twin");
    const merged = await ops().lesson(twin, "test", "kill the stale daemon before rebuilding", "WS-0002");
    const pending = await pendingLessons(plans);
    expect(pending).toHaveLength(3);
    const first = pending.find((p) => p.n === (r1 as { pending?: number }).pending) ?? pending[0];
    expect(first.repeats).toBe(1);
    expect(first.sources).toContain("WS-0002");
    void merged;

    const counts = (await (await api("/api/inbox/counts")).json()) as Record<string, number>;
    expect(counts.pending_lessons).toBe(1);

    const inbox = (await (await api("/api/inbox")).json()) as { pending_lessons: Array<{ n: number }> };
    expect(inbox.pending_lessons).toHaveLength(3);

    const mem = (await (await api("/api/memory")).json()) as {
      pending: Array<{ n: number; domain: string; repeats?: number; sources?: string[]; source?: string }>;
      records: unknown[];
    };
    const view = mem.pending.find((p) => p.n === first.n);
    expect(view?.domain).toBe("test");
    expect(view?.repeats).toBe(1);
    expect(view?.sources).toContain("WS-0002");
  });

  it("the TE-0427 batch ops settle a checked set — human-only", async () => {
    const before = (await pendingLessons(plans)).map((p) => p.n);
    expect(before.length).toBe(3);

    // an agent session may not run the batch — the Memory page's buttons
    // are the human's
    const agent = await hello("mem-agent");
    const refused = await api("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json", [SESSION_HEADER]: agent },
      body: JSON.stringify({ op: "lesson_accept", ids: ["lesson:1"] }),
    });
    expect(refused.status).toBe(403);

    const accepted = (await (
      await api("/api/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "lesson_accept", ids: [`lesson:${before[0]}`] }),
      })
    ).json()) as { done: string[]; skipped: unknown[] };
    expect(accepted.done).toEqual([`lesson:${before[0]}`]);
    expect((await readLessons(plans, "test")).length).toBe(1);

    const dropped = (await (
      await api("/api/batch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "lesson_drop", ids: [`lesson:${before[2]}`] }),
      })
    ).json()) as { done: string[] };
    expect(dropped.done).toEqual([`lesson:${before[2]}`]);
    expect((await pendingLessons(plans)).map((p) => p.n)).toEqual([before[1]]);

    // one proposal left — still one card; none left — no card
    let counts = (await (await api("/api/inbox/counts")).json()) as Record<string, number>;
    expect(counts.pending_lessons).toBe(1);
    await api("/api/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "lesson_drop", ids: [`lesson:${before[1]}`] }),
    });
    counts = (await (await api("/api/inbox/counts")).json()) as Record<string, number>;
    expect(counts.pending_lessons).toBe(0);
  });
});

describe("the web sources (TE-0776)", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const app = readFileSync(join(here, "..", "web", "app.js"), "utf8");
  const inboxStart = app.indexOf("const Inbox = ");
  const inbox = app.slice(inboxStart, app.indexOf("// ---- Board", inboxStart));

  it("the inbox renders one lessons card that links to #/memory — no per-lesson rows", () => {
    expect(inbox).toContain('key="lessons-card"');
    expect(inbox).toContain("#/memory");
    expect(inbox).toContain("lessons wait");
    expect(inbox).not.toContain("/api/lessons/pending/");
    // the card counts once in the inbox totals
    expect(app).toContain("(data.pending_lessons?.length ? 1 : 0)");
  });

  it("the Memory route lists pending proposals sorted by repeats then date and batches through /api/batch", () => {
    expect(app).toContain("const Memory = ");
    expect(app).toContain("memory: Memory");
    expect(app).toContain('useApi("/api/memory"');
    expect(app).toContain("(b.repeats ?? 0) - (a.repeats ?? 0)");
    for (const op of ["lesson_accept", "lesson_drop", "lesson_merge"]) {
      expect(app).toContain(`"${op}"`);
    }
    expect(app).toContain('post("/api/batch"');
    // the nav label has a UI string
    expect(UI_STRINGS.memory?.en).toBe("memory");
  });

  it("each pending proposal row shows its #domain:n id before the proposal text (TE-0823)", () => {
    const memStart = app.indexOf("const Memory = ");
    const mem = app.slice(memStart, app.indexOf("const routes = ", memStart));
    const rows = mem.slice(mem.indexOf("shown.map((x)"));
    expect(rows).toContain('>#${x.domain}:${x.n}</span>');
    expect(rows.indexOf(">#${x.domain}:${x.n}</span>")).toBeLessThan(rows.indexOf("${x.text}"));
  });

  it("the id column fits its content, so a long #domain:n never runs over the text", () => {
    const memStart = app.indexOf("const Memory = ");
    const mem = app.slice(memStart, app.indexOf("const routes = ", memStart));
    expect(mem).toContain('<div class="mem-list">${shown.map((x)');
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "web", "teamengage.css"), "utf8");
    expect(css).toMatch(/\.mem-list \{[^}]*grid-template-columns: 1rem max-content /);
    expect(css).toMatch(/\.mem-list \.adv-li \{[^}]*grid-template-columns: subgrid/);
  });

  it("a refetch keeps checks on rows that still exist and drops settled ones (TE-0810)", () => {
    // the page wires the pure helper into its data effect — no blanket wipe
    const memStart = app.indexOf("const Memory = ");
    const mem = app.slice(memStart, app.indexOf("const routes = ", memStart));
    expect(mem).toContain("liveSelection(s, data.pending)");
    expect(mem).not.toContain("useEffect(() => setSel({})");

    const pending = [{ n: 1 }, { n: 2 }, { n: 3 }];
    // checks on 1 and 2 survive a refetch where all three rows remain
    const sel = { 1: true, 2: true };
    expect(liveSelection(sel, pending)).toEqual(sel);
    // proposal 2 settled — its check drops, 1 keeps its own
    expect(liveSelection(sel, [{ n: 1 }, { n: 3 }])).toEqual({ 1: true });
    // every checked proposal settled — the selection empties
    expect(liveSelection(sel, [])).toEqual({});
    // a refetch that changes nothing returns the same object (no re-render)
    expect(liveSelection(sel, pending)).toBe(sel);
    // a first load or an empty store never throws
    expect(liveSelection(undefined, pending)).toEqual({});
    expect(liveSelection(sel, undefined)).toEqual({});
  });
});

describe("stored lesson text with internal em-dashes (TEO-0002)", () => {
  const full = "Before submit, run git show — declare it — keep the reason";

  beforeAll(async () => {
    await appendLesson(plans, "test", "seed@test#1", full, "2026-12-17T00:00:00Z", {
      machine: "test",
    });
  });

  it("GET /api/memory and te memory list return the full text", async () => {
    const mem = (await (await api("/api/memory")).json()) as {
      records: Array<{ id: string; text: string }>;
    };
    expect(mem.records.some((r) => r.text === full)).toBe(true);

    const { code, text } = await capture(() => memoryCmd(["list"], home));
    expect(code).toBe(0);
    expect(text).toContain(full);
  });

  it("remember's duplicate check and merge similarity read the full text", async () => {
    const session = ctx.sessions.hello("mem-emdash");
    await expect(ops().remember(session, { text: full, domain: "test" })).rejects.toThrow(
      "duplicate of #test:2",
    );
    // only the after-last-dash fragment — under the old read this merged or
    // duplicated; the full text is too different to merge, so it queues
    const r = (await ops().remember(session, { text: "keep the reason", domain: "test" })) as {
      pending?: number;
      merged?: string;
    };
    expect(r.pending).toBeDefined();
    expect(r.merged).toBeUndefined();
  });
});
