import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../../core/config/config.js";
import { PlansStore } from "../store/store.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { EventBus } from "./events.js";
import { registerApiRoutes } from "./api.js";
import { startDaemon, type DaemonHandle } from "../server/server.js";
import type { DaemonCtx } from "../server/context.js";

/**
 * TE-0709 — overlapping mandates warn instead of silently sharing item
 * events: POST /api/mandates succeeds but its reply names the active
 * mandate it overlaps, and the confirm preview warns the same way so the
 * Delegate card shows it before the human confirms.
 */

let home: string;
let plans: string;
let daemon: DaemonHandle;

const itemText = (id: string, status: string) => `---
id: ${id}
type: task
title: ${id} title
status: ${status}
version: 1
---

## Summary
${id} summary.

## Acceptance
- [ ] it works
`;

const post = (path: string, body: unknown) =>
  fetch(`${daemon.url}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
const get = (path: string) =>
  fetch(`${daemon.url}${path}`, { headers: { authorization: `Bearer ${daemon.token}` } });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mandate-overlap-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage]\n");
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), itemText("WS-0001", "ready"));
  writeFileSync(join(plans, "items", "WS", "WS-0002.md"), itemText("WS-0002", "ready"));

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

describe("mandate scope overlap warnings (TE-0709)", () => {
  it("POST of a mandate whose scope overlaps an active one succeeds and warns with the other mandate id", async () => {
    const first = await post("/api/mandates", {
      request: "watch everything",
      scope: "*",
      powers: ["accept"],
    });
    expect(first.status).toBe(200);
    const m1 = ((await first.json()) as { mandate: { id: string } }).mandate;
    expect(m1.id).toBe("M-0001");
    expect((await post(`/api/mandates/${m1.id}/confirm`, {})).status).toBe(200);

    const res = await post("/api/mandates", {
      request: "watch the one item",
      scope: "WS-0001",
      powers: ["accept"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mandate: { id: string; state: string };
      warnings?: Array<{ kind: string; id?: string }>;
    };
    // the proposal lands — the human can still create the mandate
    expect(body.mandate.id).toBe("M-0002");
    expect(body.mandate.state).toBe("proposed");
    expect(body.warnings).toContainEqual({ kind: "overlap", id: "M-0001" });
  });

  it("the preview warns before confirm only about active mandates — a proposed one does not warn", async () => {
    // M-0001 '*' is active; M-0002 'WS-0001' is still proposed
    const pv = (await (
      await get(`/api/mandates/preview?scope=${encodeURIComponent("WS-0001 WS-0002")}`)
    ).json()) as { warnings: Array<{ kind: string; id?: string }> };
    expect(pv.warnings.filter((w) => w.kind === "overlap").map((w) => w.id)).toEqual(["M-0001"]);

    // confirm M-0002 — the same scope now overlaps two active mandates
    expect((await post("/api/mandates/M-0002/confirm", {})).status).toBe(200);
    const pv2 = (await (
      await get(`/api/mandates/preview?scope=${encodeURIComponent("WS-0001")}`)
    ).json()) as { warnings: Array<{ kind: string; id?: string }> };
    expect(
      pv2.warnings
        .filter((w) => w.kind === "overlap")
        .map((w) => w.id)
        .sort(),
    ).toEqual(["M-0001", "M-0002"]);
  });

  it("a scope no active mandate shares an item with warns about nothing", async () => {
    // WS-9999 is not an item — no mandate's covered set can share it
    const res = await post("/api/mandates", {
      request: "watch nothing real",
      scope: "WS-9999",
      powers: ["accept"],
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { warnings?: unknown[] };
    expect(body.warnings ?? []).toEqual([]);
    const pv = (await (
      await get(`/api/mandates/preview?scope=${encodeURIComponent("WS-9999")}`)
    ).json()) as { warnings: Array<{ kind: string }> };
    expect(pv.warnings.map((w) => w.kind)).not.toContain("overlap");
  });
});
