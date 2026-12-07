import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { cpSync, mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus, registerEventRoutes } from "./events.js";
import { registerApiRoutes } from "./api.js";

/**
 * TE-0631: POST /api/focus/remember against the real Focus demo pack —
 * the note file lands under notes/ with `about` naming the closed item,
 * the item's `remembered` list gains the note id, and each side's brief
 * payload carries the linked_from group the detail page renders. Two
 * saves fired together must both land — the metaPatch reads the item's
 * meta inside the write queue.
 */

let home: string;
let wsRoot: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

const here = dirname(fileURLToPath(import.meta.url));
const demoFocus = join(here, "..", "..", "..", "demos", "focus");

function post(path: string, body: unknown) {
  return api(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function noteFileFor(id: string): { file: string; meta: Record<string, unknown> } {
  const dir = join(wsRoot, "notes");
  const file = readdirSync(dir).find((f) => f.startsWith(`${id}.`));
  expect(file, `notes/${id}.*.md exists`).toBeTruthy();
  const text = readFileSync(join(dir, file!), "utf8");
  const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
  const meta: Record<string, unknown> = {};
  for (const line of fm.split("\n")) {
    const m = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (m) meta[m[1]] = m[2].replace(/^"|"$/g, "");
  }
  return { file: join(dir, file!), meta };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-focus-remember-"));
  wsRoot = join(home, "focus-ws");
  cpSync(demoFocus, wsRoot, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: wsRoot });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: wsRoot });
  execFileSync("git", ["config", "user.name", "t"], { cwd: wsRoot });
  execFileSync("git", ["add", "-A"], { cwd: wsRoot });
  execFileSync("git", ["commit", "-m", "init"], { cwd: wsRoot });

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
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("POST /api/focus/remember (TE-0631)", () => {
  it("rejects an empty answer and a missing item", async () => {
    expect((await post("/api/focus/remember", { item: "ITM-0001", text: "   " })).status).toBe(400);
    expect((await post("/api/focus/remember", { text: "no item" })).status).toBe(400);
  });

  it("writes the note with about, links the item, and both detail payloads carry the reverse facet", async () => {
    const res = await post("/api/focus/remember", {
      item: "ITM-0001",
      text: "renewal quote needs the legal clause checked",
    });
    expect(res.status).toBe(200);
    const saved = (await res.json()) as { id: string; item: string };
    expect(saved.item).toBe("ITM-0001");
    expect(saved.id).toMatch(/^NOT-\d+$/);

    // the note file: frontmatter about names the closed item, body holds the text
    const { file, meta } = noteFileFor(saved.id);
    expect(meta.about).toBe("ITM-0001");
    expect(readFileSync(file, "utf8")).toContain("renewal quote needs the legal clause checked");

    // the item side: remembered gains the note id, and the detail payload's
    // linked_from.notes group — what the item page renders — names the note
    const itemBrief = (await (await api("/api/items/ITM-0001")).json()) as {
      item: { meta: Record<string, unknown> };
      linked_from?: Record<string, { refs: Array<{ id: string }> }>;
    };
    expect(itemBrief.item.meta.remembered).toContain(saved.id);
    expect(itemBrief.linked_from?.notes?.refs.map((r) => r.id)).toContain(saved.id);

    // the note side: linked_from.about — what the note page renders — names the item
    const noteBrief = (await (await api(`/api/items/${saved.id}`)).json()) as {
      item: { meta: Record<string, unknown> };
      linked_from?: Record<string, { refs: Array<{ id: string }> }>;
    };
    expect(noteBrief.item.meta.about).toBe("ITM-0001");
    expect(noteBrief.linked_from?.about?.refs.map((r) => r.id)).toContain("ITM-0001");
  });

  it("two saves close together both land in remembered — no dropped id", async () => {
    const [a, b] = await Promise.all([
      post("/api/focus/remember", { item: "ITM-0002", text: "first note" }),
      post("/api/focus/remember", { item: "ITM-0002", text: "second note" }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    const [ra, rb] = (await Promise.all([a.json(), b.json()])) as Array<{ id: string }>;
    const brief = (await (await api("/api/items/ITM-0002")).json()) as {
      item: { meta: Record<string, unknown> };
    };
    const remembered = (brief.item.meta.remembered as string[]) ?? [];
    expect(remembered).toEqual(expect.arrayContaining([ra.id, rb.id]));
    expect(remembered).toHaveLength(2);
  });
});
