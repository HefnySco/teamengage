import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import { registerApiRoutes } from "./api.js";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import type { DaemonCtx } from "../server/context.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus } from "./events.js";
import { Dispatcher } from "../dispatch/dispatch.js";
import { dispatchCmd } from "../../cli/commands/dispatch.js";

let home: string;
let daemon: DaemonHandle;
let ctx: DaemonCtx;

const item = (id: string, submittedModel: string) => `---
id: ${id}
type: task
title: ${id}
status: in_review
submitted_model: ${submittedModel}
version: 1
---

## Summary
${id}
`;

beforeAll(async () => {
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-reviewer-selection-"));
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "machine.yaml"),
    `name: test\nrun:\n  coder: "true --model gemini-3-pro"\n  reviewer:\n    - "true --model swe-2-high"\n    - "true --model swe-2-max"\n`,
  );
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\ndispatch:\n  enabled: false\n  filter: "*"\n  max_issues: 2\n`,
  );
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001", "swe-2-flash-medium"));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), item("WS-0002", "swe-2-flash-medium"));
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const sessions = new SessionRegistry("test");
  for (const [index, id] of ["WS-0001", "WS-0002"].entries()) {
    const at = new Date().toISOString();
    store.index.setClaim({
      item: id,
      holder: `author@test#sel${index}`,
      machine: "test",
      claimed_at: at,
      last_seen: at,
      targets: [],
    });
  }
  const dispatcher = new Dispatcher({ ws, store }, sessions, home);
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions,
    bus: new EventBus(),
    dispatchers: new Map([["ws", dispatcher]]),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

const api = (path: string, init: RequestInit = {}) =>
  fetch(`${daemon.url}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
  });

describe("reviewer selection API and CLI (TE-0873)", () => {
  it("lists one grouped inbox entry, refuses agents and stewards, and applies the te command answer", async () => {
    const inbox = (await (await api("/api/inbox")).json()) as {
      reviewer_conflicts?: Array<{
        id: string;
        coder_model?: string;
        item_ids: string[];
        reviewers: Array<{ reason: string }>;
      }>;
    };
    expect(inbox.reviewer_conflicts).toHaveLength(1);
    const conflict = inbox.reviewer_conflicts![0];
    expect(conflict.item_ids).toEqual(["WS-0001", "WS-0002"]);
    expect(conflict.coder_model).toBe("swe-2-flash-medium");
    expect(conflict.reviewers).toHaveLength(2);
    expect(conflict.reviewers.every((reviewer) => reviewer.reason.includes("same model family"))).toBe(true);

    const listed = (await (await api("/api/dispatch/reviewer-conflicts")).json()) as {
      reviewer_conflicts: Array<{ id: string }>;
    };
    expect(listed.reviewer_conflicts.map((entry) => entry.id)).toEqual([conflict.id]);

    const post = (body: unknown, headers: Record<string, string> = {}) =>
      api("/api/dispatch/reviewer-selection", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    for (const session of ["coder@test#aaaa", "steward@test#bbbb"]) {
      expect((await post({ entry: conflict.id, choice: "r1" }, { "x-te-session": session })).status).toBe(403);
    }
    expect((await post({ entry: conflict.id, choice: "r9" })).status).toBe(400);

    const chunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await dispatchCmd(["reviewer-conflicts"], home)).toBe(0);
      const listOut = chunks.join("");
      expect(listOut).toContain(conflict.id);
      expect(listOut).toContain("WS-0001, WS-0002");
      expect(listOut).toContain("coder model swe-2-flash-medium");
      chunks.length = 0;
      expect(await dispatchCmd(["reviewer-select", conflict.id, "R1"], home)).toBe(0);
      expect(chunks.join("")).toContain("selected for 2 item(s): WS-0001, WS-0002");
    } finally {
      process.stdout.write = originalWrite;
    }

    const store = ctx.workspaces.get("ws")!.store;
    for (const id of ["WS-0001", "WS-0002"]) {
      expect(store.idx.get(id)?.meta.reviewer_selection).toMatchObject({
        kind: "agent",
        agent: "true",
        session_agent: "true-review",
        model: "swe-2-high",
        by: "human",
      });
    }
    const after = (await (await api("/api/inbox")).json()) as { reviewer_conflicts?: unknown[] };
    expect(after.reviewer_conflicts).toEqual([]);
  });
});
