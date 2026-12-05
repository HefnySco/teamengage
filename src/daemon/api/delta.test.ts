import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { resolvePackPath } from "../../core/pack/load.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus, registerEventRoutes } from "./events.js";
import { registerApiRoutes } from "./api.js";

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;
let store: PlansStore;

const post = (path: string, body: unknown = {}) =>
  api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const version = () => store.changes.current;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-delta-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(root, "packs", "teamengage"), { recursive: true });
  // folder_sets come from the pack — same fixture trick as folders.test.ts
  const packText = readFileSync(resolvePackPath("teamengage"), "utf8").replace(
    /^(?:#[^\n]*\n)*folder_sets:\n(?:[ \t]+[^\n]*\n|\n)*/m,
    "",
  );
  writeFileSync(
    join(root, "packs", "teamengage", "pack.yaml"),
    `${packText}\nfolder_sets:\n  - id: work\n    accepts: [task, idea]\n    show: [ui, docs]\n`,
  );
  // TE-0579: the pack's plans view names screens/plans.js — the fixture
  // pack folder must carry it or pack load refuses the missing screen
  mkdirSync(join(root, "packs", "teamengage", "screens"), { recursive: true });
  copyFileSync(
    join(dirname(resolvePackPath("teamengage")), "screens", "plans.js"),
    join(root, "packs", "teamengage", "screens", "plans.js"),
  );
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, ops, apps]\nresources:\n  self: { kind: git, path: . }\n",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
  await store.init();
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  // the same envelope main.ts stamps on every published event (LC1)
  store.onEvent = (ev, _meta, delta) =>
    ctx.bus.publish(ev, {
      ws: "ws",
      version: delta?.version ?? store.changes.current,
      ids: delta?.ids ?? (ev.item ? [ev.item] : []),
    });

  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerEventRoutes(app, ctx.bus);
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

describe("LC1 workspace version and deltas (TE-0566)", () => {
  it("a star answers {version, items, removed} and ?since= returns only that item", async () => {
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "star me" }], human);
    const id = ids[0];
    const before = version();

    const res = await post(`/api/items/${id}/star`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      version: number;
      items: Array<{ id: string }>;
      removed: string[];
    };
    expect(body.version).toBeGreaterThan(before);
    expect(body.items.map((i) => i.id)).toEqual([id]);
    expect(body.removed).toEqual([]);

    const delta = (await (await api(`/api/items?since=${before}`)).json()) as {
      version: number;
      changed: Array<{ id: string }>;
      removed: string[];
    };
    expect(delta.version).toBe(body.version);
    expect(delta.changed.map((i) => i.id)).toEqual([id]);
    expect(delta.removed).toEqual([]);
  });

  it("moving 3 plans into a folder returns those items and a new version", async () => {
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems(
      [0, 1, 2].map((n) => ({ type: "task" as const, title: `move me ${n}` })),
      human,
    );
    expect(ids).toHaveLength(3);
    const before = version();

    const mk = await post("/api/folders/mkdir", { set: "work", name: "Delta" });
    expect(mk.status).toBe(200);
    const folder = (await mk.json()) as { id: string };

    const mv = await post("/api/folders/mv", { ids, to: folder.id });
    expect(mv.status).toBe(200);
    const body = (await mv.json()) as {
      version: number;
      items: Array<{ id: string }>;
      removed: string[];
    };
    expect(body.version).toBeGreaterThan(before);
    expect(body.items.map((i) => i.id).sort()).toEqual([...ids].sort());
    expect(body.removed).toEqual([]);

    const delta = (await (await api(`/api/items?since=${before}`)).json()) as {
      changed: Array<{ id: string }>;
    };
    // the move is one write — the window may also hold the mkdir's own
    // version bump, but every changed row is one of the moved plans
    expect(delta.changed.map((i) => i.id).sort()).toEqual([...ids].sort());
  });

  it("a since the log cannot reach answers full:true", async () => {
    const res = await api("/api/items?since=999999");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { full?: boolean; version: number };
    expect(body.full).toBe(true);
    expect(body.version).toBe(version());
  });

  it("every SSE event carries ws, version and ids", async () => {
    const human = { kind: "human" as const, session: "human", machine: "test" };
    const { ids } = await store.createItems([{ type: "task", title: "sse me" }], human);
    const id = ids[0];

    const stream = await fetch(`${daemon.url}/events`, {
      headers: { authorization: `Bearer ${daemon.token}`, accept: "text/event-stream" },
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const nextData = async (): Promise<Record<string, unknown>> => {
      for (;;) {
        const nl = buf.indexOf("\n\n");
        if (nl >= 0) {
          const frame = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          const line = frame.split("\n").find((l) => l.startsWith("data: "));
          if (line) return JSON.parse(line.slice(6)) as Record<string, unknown>;
        }
        const { done, value } = await reader.read();
        if (done) throw new Error("events stream closed");
        buf += decoder.decode(value, { stream: true });
      }
    };

    await post(`/api/items/${id}/star`);
    const ev = await nextData();
    expect(ev.ws).toBe("ws");
    expect(typeof ev.version).toBe("number");
    expect(ev.ids).toEqual([id]);
    await reader.cancel();
  });
});
