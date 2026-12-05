import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import {
  appendLesson,
  recordPendingLesson,
  TEAM_LESSON_DOMAIN,
} from "../src/core/files/lessons.js";

/**
 * TE-0586 / MM4: `memory_from:` names entries of `links:` whose approved
 * memories join this workspace's `memory:` block, marked `@<link name>`.
 * The read is read-only — a pending memory in the linked workspace is
 * never delivered, a local memory with the same text wins, and a link
 * path that does not resolve prints one warning line at hello.
 */

let home: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;

const url = (p: string) => `${daemon.url}${p}`;

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(url(path), {
    method,
    headers: { ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

async function hello(body: Record<string, unknown>): Promise<{ token: string; text: string }> {
  const r = await call("POST", "/agent/hello", { body });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return { token: token!, text: r.text };
}

/** The `memory:` block lines of a reply — [] when it carries none. */
function memoryBlock(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === "memory:");
  if (start < 0) return [];
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith("  - ") || /^\d+ more — GET \/agent\/memory$/.test(l)) {
      out.push(l);
    } else {
      break;
    }
  }
  return out;
}

function item(id: string) {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${id}\n`;
}

async function addWorkspace(
  key: string,
  prefix: string,
  extraYaml = "",
): Promise<{ root: string; plans: string }> {
  const root = join(home, key);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ${key}\nprefix: ${prefix}\npacks: [teamengage]\n${extraYaml}`,
  );
  writeFileSync(join(plans, "items", prefix, `${prefix}-0001.md`), item(`${prefix}-0001`));
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ctx.workspaces.set(key, { ws, store });
  return { root, plans };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-memlinked-"));
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };

  // home: the linked workspace — an approved preference, an approved fact,
  // a pending memory that must stay invisible, and a fact whose text
  // duplicates a local memory in ws
  const homeWs = await addWorkspace("home", "HM");
  await appendLesson(
    homeWs.plans,
    TEAM_LESSON_DOMAIN,
    "seed@test#1",
    "Discuss a reported design problem before editing code",
    "2026-12-01T00:00:00Z",
    { machine: "test" },
    { kind: "preference" },
  );
  await appendLesson(
    homeWs.plans,
    TEAM_LESSON_DOMAIN,
    "seed@test#2",
    "The build host is rpi5.local",
    "2026-12-02T00:00:00Z",
    { machine: "test" },
    { kind: "fact" },
  );
  await appendLesson(
    homeWs.plans,
    TEAM_LESSON_DOMAIN,
    "seed@test#3",
    "Shared rule text",
    "2026-12-03T00:00:00Z",
    { machine: "test" },
    { kind: "fact" },
  );
  await recordPendingLesson(homeWs.plans, {
    domain: TEAM_LESSON_DOMAIN,
    text: "a pending memory never ships",
    by: "seed@test#9",
    at: "2026-12-04T00:00:00Z",
  });

  // ws: reads home's memories through memory_from, and carries the same
  // "Shared rule text" locally — the local copy must win
  await addWorkspace(
    "ws",
    "WL",
    `links:\n  home: ${homeWs.root}\nmemory_from: [home]\n`,
  );
  const wsPlans = join(home, "ws", ".teamengage");
  await appendLesson(
    wsPlans,
    TEAM_LESSON_DOMAIN,
    "seed@test#1",
    "Shared rule text",
    "2026-12-05T00:00:00Z",
    { machine: "test" },
    { kind: "fact" },
  );

  // broken: memory_from names a link path that is not a workspace
  await addWorkspace(
    "broken",
    "WB",
    "links:\n  ghost: /nonexistent/teamengage-ghost\nmemory_from: [ghost]\n",
  );

  daemon = await startDaemon({
    home,
    register: (app) => registerAgentRoutes(app, ctx),
  });
}, 60_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("memories from a linked workspace (TE-0586)", () => {
  it("a session gets the linked workspace's approved memories, marked @home", async () => {
    const { text } = await hello({ agent: "reader", role: "coder", workspace: "ws" });
    const block = memoryBlock(text).join("\n");
    expect(block).toContain("preference: Discuss a reported design problem before editing code (@home)");
    expect(block).toContain("fact: The build host is rpi5.local (@home)");
    // GET /agent/memory lists the same linked memories in full
    const { token } = await hello({ agent: "lister", role: "coder", workspace: "ws" });
    const full = await call("GET", "/agent/memory", { token });
    expect(full.text).toContain("(@home)");
  });

  it("a pending memory in the linked workspace is not delivered", async () => {
    const { text } = await hello({ agent: "pending-check", workspace: "ws" });
    expect(text).not.toContain("a pending memory never ships");
  });

  it("a missing link path gives one warning line at hello and no error", async () => {
    const { text } = await hello({ agent: "broken-reader", workspace: "broken" });
    const warns = text.split("\n").filter((l) => l.startsWith("warning:"));
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("ghost");
    expect(text).toContain("session");
  });

  it("the same text in both workspaces is printed once, from the local workspace", async () => {
    const { text } = await hello({ agent: "dup-check", workspace: "ws" });
    const block = memoryBlock(text);
    const hits = block.filter((l) => l.includes("Shared rule text"));
    expect(hits).toHaveLength(1);
    expect(hits[0]).not.toContain("@home");
  });
});
