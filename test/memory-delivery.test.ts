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
import { appendLesson, TEAM_LESSON_DOMAIN } from "../src/core/files/lessons.js";
import {
  MEMORY_BLOCK_MAX_CHARS,
  MEMORY_BLOCK_MAX_LINES,
} from "../src/core/index/context.js";

/**
 * TE-0584 / MM2: hello, start and the rules tool carry a `memory:` block —
 * the approved preferences and facts whose audience reaches the session's
 * declared role, model (or agent_models family) and agent kind. An empty
 * audience reaches every session; the block is capped at 12 lines and
 * 1500 characters with one `N more — GET /agent/memory` line past it, and
 * GET /agent/memory prints the full matching list. A workspace with no
 * memories prints no block at all.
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
): Promise<string> {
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
  return plans;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-memdelivery-"));
  ctx = {
    home,
    machine: "test",
    workspaces: new Map(),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };

  // ws: curated memories — a planner/opus preference, a reviewer
  // preference, a devin-family preference, an empty-audience fact, and a
  // plain domain lesson that must stay out of the block
  const plans = await addWorkspace(
    "ws",
    "WM",
    'agent_models: {"swe-2": ["devin*"]}\nagent_kinds: {devin: ["devin*"]}\n',
  );
  await appendLesson(
    plans,
    TEAM_LESSON_DOMAIN,
    "seed@test#1",
    "Prefer short STE commit messages",
    "2026-12-01T00:00:00Z",
    { machine: "test" },
    { kind: "preference", audience: { roles: ["planner"], models: ["opus"] } },
  );
  await appendLesson(
    plans,
    TEAM_LESSON_DOMAIN,
    "seed@test#2",
    "Reviewers check the style block",
    "2026-12-03T00:00:00Z",
    { machine: "test" },
    { kind: "preference", audience: { roles: ["reviewer"] } },
  );
  await appendLesson(
    plans,
    TEAM_LESSON_DOMAIN,
    "seed@test#3",
    "Devin sessions write snake_case names",
    "2026-12-04T00:00:00Z",
    { machine: "test" },
    { kind: "preference", audience: { models: ["swe-2"] } },
  );
  await appendLesson(
    plans,
    TEAM_LESSON_DOMAIN,
    "seed@test#4",
    "The build host is rpi5.local",
    "2026-12-02T00:00:00Z",
    { machine: "test" },
    { kind: "fact" },
  );
  await appendLesson(
    plans,
    "dom",
    "seed@test#5",
    "a plain domain lesson stays in the brief",
    "2026-12-02T00:00:00Z",
    { machine: "test" },
  );

  // empty: no lessons at all — the hello reply must not grow a block
  await addWorkspace("empty", "WE");

  // big: enough long memories to pass both block limits
  const bigPlans = await addWorkspace("big", "WB");
  for (let i = 0; i < 20; i++) {
    await appendLesson(
      bigPlans,
      TEAM_LESSON_DOMAIN,
      `seed@test#${10 + i}`,
      `fact number ${i} ${"x".repeat(160)}`,
      `2026-12-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`,
      { machine: "test" },
      { kind: "fact" },
    );
  }

  daemon = await startDaemon({
    home,
    register: (app) => registerAgentRoutes(app, ctx),
  });
}, 60_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("memory delivery at session start (TE-0584)", () => {
  it("a planner session on claude-opus-5-5 gets the planner/opus preference; a devin coder does not", async () => {
    const planner = await hello({
      agent: "plan-bot",
      role: "planner",
      model: "claude-opus-5-5",
      workspace: "ws",
    });
    const block = memoryBlock(planner.text);
    expect(block.length).toBeGreaterThan(0);
    expect(block.join("\n")).toContain("preference: Prefer short STE commit messages");
    expect(block.join("\n")).toContain("fact: The build host is rpi5.local");
    expect(block.join("\n")).not.toContain("Reviewers check the style block");
    expect(block.join("\n")).not.toContain("snake_case");
    expect(block.join("\n")).not.toContain("plain domain lesson");

    const coder = await hello({ agent: "devin-coder", role: "coder", workspace: "ws" });
    const coderBlock = memoryBlock(coder.text).join("\n");
    expect(coderBlock).toContain("fact: The build host is rpi5.local");
    // no declared model — the agent_models family swe-2 still reaches it
    expect(coderBlock).toContain("preference: Devin sessions write snake_case names");
    expect(coderBlock).not.toContain("Prefer short STE commit messages");
    expect(coderBlock).not.toContain("Reviewers check the style block");
  });

  it("an empty audience reaches every session", async () => {
    const ops = await hello({ agent: "ops-bot", role: "ops", workspace: "ws" });
    const block = memoryBlock(ops.text).join("\n");
    expect(block).toContain("fact: The build host is rpi5.local");
    expect(block).not.toContain("Prefer short STE commit messages");
  });

  it("start carries the same block", async () => {
    const { token } = await hello({ agent: "starter", role: "coder", workspace: "ws" });
    const r = await call("POST", "/agent/start", {
      token,
      body: { agent: "starter", item: "WM-0001" },
    });
    expect(r.status).toBe(200);
    expect(memoryBlock(r.text).join("\n")).toContain("fact: The build host is rpi5.local");
  });

  it("the block never passes 12 lines or 1500 characters; the overflow line names GET /agent/memory", async () => {
    const { token, text } = await hello({ agent: "big-reader", workspace: "big" });
    const block = memoryBlock(text);
    expect(block.length).toBeGreaterThan(0);
    expect(block.length).toBeLessThanOrEqual(MEMORY_BLOCK_MAX_LINES);
    expect(block.join("\n").length).toBeLessThanOrEqual(MEMORY_BLOCK_MAX_CHARS);
    expect(block.at(-1)).toMatch(/^\d+ more — GET \/agent\/memory$/);

    // GET /agent/memory prints the full matching list — no cap
    const full = await call("GET", "/agent/memory", { token });
    expect(full.status).toBe(200);
    expect(full.text.match(/- fact: fact number/g)).toHaveLength(20);
    expect(full.text).not.toContain("more — GET /agent/memory");
  });

  it("GET /agent/memory honours the role/model query over the session identity", async () => {
    const { token } = await hello({ agent: "query-reader", role: "coder", workspace: "ws" });
    const r = await call("GET", "/agent/memory?role=planner&model=claude-opus-5-5", { token });
    expect(r.status).toBe(200);
    expect(r.text).toContain("preference: Prefer short STE commit messages");
    expect(r.text).not.toContain("Reviewers check the style block");
  });

  it("a workspace with no memories prints no memory: block", async () => {
    const { text } = await hello({ agent: "quiet", role: "coder", workspace: "empty" });
    expect(text).not.toContain("memory:");
    expect(text).not.toContain("more — GET /agent/memory");
  });

  it("GET /agent/rules/memory prints the memory topic", async () => {
    const { token } = await hello({ agent: "rules-reader", workspace: "ws" });
    const r = await call("GET", "/agent/rules/memory", { token });
    expect(r.status).toBe(200);
    expect(r.text).toContain("MEMORY — the team's approved preferences and facts");
    expect(r.text).toContain("remember");
  });
});
