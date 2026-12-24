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
 * events: a new one-off mandate is refused, while legacy mandate records
 * still feed the confirm preview so the Delegate card shows the overlap
 * before the human confirms.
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

function seedLegacyMandate(
  id: string,
  input: { request: string; scope: string; powers: string[]; state: "proposed" | "active" },
): void {
  mkdirSync(join(plans, "mandates"), { recursive: true });
  writeFileSync(
    join(plans, "mandates", `${id}.json`),
    `${JSON.stringify(
      {
        id,
        request: input.request,
        scope: input.scope,
        powers: input.powers,
        state: input.state,
        created_by: { session: "test", machine: "test" },
        created_at: "2026-12-01T00:00:00.000Z",
        ...(input.state === "active" ? { confirmed_at: "2026-12-01T00:00:00.000Z" } : {}),
      },
      null,
      2,
    )}\n`,
  );
}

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
  it("POST of a one-off mandate is refused, even when its scope overlaps an active one", async () => {
    seedLegacyMandate("M-0004", {
      request: "watch everything",
      scope: "*",
      powers: ["accept"],
      state: "active",
    });
    seedLegacyMandate("M-0005", {
      request: "watch the one item",
      scope: "WS-0001",
      powers: ["accept"],
      state: "proposed",
    });

    const res = await post("/api/mandates", {
      request: "watch the one item",
      scope: "WS-0001",
      powers: ["accept"],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { message?: string };
    expect(body.message).toContain("one-off mandates are legacy");
    expect(body.message).toContain("light, full or custom");
  });

  it("the preview warns before confirm only about active mandates — a proposed one does not warn", async () => {
    // M-0004 '*' is active; M-0005 'WS-0001' is still proposed
    const pv = (await (
      await get(`/api/mandates/preview?scope=${encodeURIComponent("WS-0001 WS-0002")}`)
    ).json()) as { warnings: Array<{ kind: string; id?: string }> };
    expect(pv.warnings.filter((w) => w.kind === "overlap").map((w) => w.id)).toEqual(["M-0004"]);

    // confirm M-0005 — the same scope now overlaps two active mandates
    expect((await post("/api/mandates/M-0005/confirm", {})).status).toBe(200);
    const pv2 = (await (
      await get(`/api/mandates/preview?scope=${encodeURIComponent("WS-0001")}`)
    ).json()) as { warnings: Array<{ kind: string; id?: string }> };
    expect(
      pv2.warnings
        .filter((w) => w.kind === "overlap")
        .map((w) => w.id)
        .sort(),
    ).toEqual(["M-0004", "M-0005"]);
  });

  it("a scope no active mandate shares an item with warns about nothing", async () => {
    // WS-9999 is not an item — no mandate's covered set can share it
    const pv = (await (
      await get(`/api/mandates/preview?scope=${encodeURIComponent("WS-9999")}`)
    ).json()) as { warnings: Array<{ kind: string }> };
    expect(pv.warnings.map((w) => w.kind)).not.toContain("overlap");
  });
});
