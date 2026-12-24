import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { MandateBook } from "../src/daemon/mandate/mandates.js";
import {
  matchesDispatchFilter,
  parseDispatchFilter,
  type RunItem,
} from "../src/core/dispatch/selector.js";

/**
 * TEO-0008 — fixed stewards end to end: daemon startup creates the three
 * slots once, amend changes scope always and powers only on custom, and
 * every change lands in the mandate's own history.
 */

let home: string;
let plans: string;
let store: PlansStore;
let daemon: DaemonHandle;

interface HistoryWire {
  field: string;
  old_value: unknown;
  new_value: unknown;
  actor: { session: string; machine: string };
  at: string;
}

interface MandateWire {
  id: string;
  fixed?: string;
  request: string;
  scope: string;
  powers: string[];
  state: string;
  history?: HistoryWire[];
}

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

function seedLegacyMandate(id: string, scope: string): void {
  mkdirSync(join(plans, "mandates"), { recursive: true });
  writeFileSync(
    join(plans, "mandates", `${id}.json`),
    `${JSON.stringify(
      {
        id,
        request: "one-off work",
        scope,
        powers: ["approve"],
        state: "active",
        created_by: { session: "test", machine: "test" },
        created_at: "2026-12-01T00:00:00.000Z",
        confirmed_at: "2026-12-01T00:00:00.000Z",
      },
      null,
      2,
    )}\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-fixed-steward-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage]\n");
  for (const [id, status] of [
    ["WS-0001", "ready"],
    ["WS-0002", "ready"],
    ["WS-0003", "in_review"],
    ["WS-0004", "ready"],
  ] as const)
    writeFileSync(join(plans, "items", "WS", `${id}.md`), itemText(id, status));

  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
  ] as const)
    execFileSync("git", [...args], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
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

const errText = async (res: Response) => {
  const j = (await res.json()) as { error?: string; message?: string };
  return `${j.error ?? ""} ${j.message ?? ""}`;
};

async function fixedMandates(): Promise<MandateWire[]> {
  const body = (await (await get("/api/mandates")).json()) as { mandates: MandateWire[] };
  return body.mandates.filter((m) => m.fixed !== undefined);
}

async function fixedSlot(slot: string): Promise<MandateWire> {
  const m = (await fixedMandates()).find((x) => x.fixed === slot);
  expect(m, `fixed steward ${slot}`).toBeDefined();
  return m!;
}

async function showMandate(id: string): Promise<MandateWire> {
  const res = await get(`/api/mandates/${id}`);
  expect(res.status).toBe(200);
  return (await res.json()) as MandateWire;
}

interface AmendWire {
  mandate: MandateWire;
  moves?: Array<{ item: string; from: string; to: string; message: string }>;
  refusals?: Array<{ item: string; steward: string; message: string }>;
  dry_run?: boolean;
}

async function amendScope(slot: string, scope: string, dryRun = false): Promise<AmendWire> {
  const m = await fixedSlot(slot);
  const res = await post(`/api/mandates/${m.id}/amend`, {
    scope,
    ...(dryRun ? { dry_run: true } : {}),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as AmendWire;
}

async function resetFixedScopes(): Promise<void> {
  for (const slot of ["light", "full", "custom"]) {
    const m = await fixedSlot(slot);
    if (m.scope !== "") await amendScope(slot, "");
  }
}

/** Sweep the whole index with the mandate match: one fixed owner at most. */
async function expectFixedScopesExclusive(): Promise<void> {
  const itemsById = new Map<string, RunItem>();
  for (const x of store.idx.items.values()) {
    const meta = x.meta;
    itemsById.set(meta.id.toUpperCase(), {
      id: meta.id,
      status: meta.status,
      title: meta.title,
      parent: meta.parent,
      domains: meta.domains,
    });
  }
  const fixed = await fixedMandates();
  for (const [key, item] of itemsById) {
    const owners: string[] = [];
    for (const m of fixed) {
      if (!m.scope.trim()) continue;
      if (matchesDispatchFilter(parseDispatchFilter(m.scope), item, "work", itemsById)) {
        owners.push(`${m.fixed}:${key}`);
      }
    }
    expect(owners.length, `${key} owners: ${owners.join(", ")}`).toBeLessThanOrEqual(1);
  }
}

describe("fixed steward records (TEO-0008)", () => {
  it("daemon start creates the light, full and custom slots once, active and off", async () => {
    const fixed = await fixedMandates();
    expect(fixed.map((m) => m.fixed).sort()).toEqual(["custom", "full", "light"]);
    for (const m of fixed) {
      expect(m.state).toBe("active");
      expect(m.scope).toBe("");
      expect(m.history ?? []).toEqual([]);
    }
    expect((await fixedSlot("light")).powers).toEqual(["answer", "approve"]);
    expect((await fixedSlot("full")).powers).toEqual(["answer", "approve", "accept"]);
    expect((await fixedSlot("custom")).powers).toEqual(["answer"]);

    // startup is idempotent — reading the routes again must not mint more slots
    expect((await fixedMandates()).length).toBe(3);
  });

  it("a second fixed steward for one slot is refused with a reason naming the slot", () => {
    const book = new MandateBook(plans, store.clock);
    expect(() =>
      book.createFixed("LIGHT", { session: "test", machine: "test" }),
    ).toThrow(/light/);
    expect((book.list().filter((m) => m.fixed === "light"))).toHaveLength(1);
  });

  it("amend changes a fixed steward's scope, accepts an empty scope, and records both in history", async () => {
    const light = await fixedSlot("light");
    const res = await post(`/api/mandates/${light.id}/amend`, { scope: "WS-0001" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { mandate: MandateWire };
    expect(body.mandate.scope).toBe("WS-0001");

    let shown = await showMandate(light.id);
    expect(shown.history?.length).toBe(1);
    const scopeEntry = shown.history![0];
    expect(scopeEntry.field).toBe("scope");
    expect(scopeEntry.old_value).toBe("");
    expect(scopeEntry.new_value).toBe("WS-0001");
    expect(scopeEntry.actor.session).toBe("human");
    expect(Number.isFinite(Date.parse(scopeEntry.at))).toBe(true);

    const empty = await post(`/api/mandates/${light.id}/amend`, { scope: "" });
    expect(empty.status).toBe(200);
    shown = await showMandate(light.id);
    expect(shown.scope).toBe("");
    expect(shown.history?.length).toBe(2);
    expect(shown.history![1].new_value).toBe("");
  });

  it("an unparsable scope is refused with the parser error and writes nothing", async () => {
    const light = await fixedSlot("light");
    const before = (await showMandate(light.id)).history?.length ?? 0;
    const res = await post(`/api/mandates/${light.id}/amend`, { scope: "WS-0001:bogus" });
    expect(res.status).toBe(400);
    expect(await errText(res)).toContain("unknown dispatch status");
    const shown = await showMandate(light.id);
    expect(shown.scope).toBe("");
    expect(shown.history?.length ?? 0).toBe(before);
  });

  it("amend of powers is refused on light and full, and accepted on custom", async () => {
    for (const slot of ["light", "full"]) {
      const m = await fixedSlot(slot);
      const res = await post(`/api/mandates/${m.id}/amend`, { powers: ["accept"] });
      expect(res.status).toBe(403);
      expect(await errText(res)).toContain(slot);
      expect((await showMandate(m.id)).powers).toEqual(m.powers);
    }

    const custom = await fixedSlot("custom");
    const res = await post(`/api/mandates/${custom.id}/amend`, {
      powers: ["Approve", "accept"],
    });
    expect(res.status).toBe(200);
    const shown = await showMandate(custom.id);
    expect(shown.powers).toEqual(["approve", "accept"]);
    const entry = shown.history?.find((h) => h.field === "powers");
    expect(entry).toBeDefined();
    expect(entry!.old_value).toEqual(["answer"]);
    expect(entry!.new_value).toEqual(["approve", "accept"]);
  });

  it("custom powers still refuse drop, delete, rollback and push", async () => {
    const custom = await fixedSlot("custom");
    const before = (await showMandate(custom.id)).history?.length ?? 0;
    for (const power of ["drop", "delete", "rollback", "push"]) {
      const res = await post(`/api/mandates/${custom.id}/amend`, { powers: ["answer", power] });
      expect(res.status).toBe(400);
      expect(await errText(res)).toContain("never grantable");
    }
    const shown = await showMandate(custom.id);
    expect(shown.powers).toEqual(["approve", "accept"]);
    expect(shown.history?.length ?? 0).toBe(before);
  });

  it("an agent session cannot amend, and a one-off mandate cannot be amended", async () => {
    const light = await fixedSlot("light");
    const agent = await post(`/api/mandates/${light.id}/amend`, { scope: "WS-0001" }, {
      "x-te-session": "agent@box#1234",
    });
    expect(agent.status).toBe(403);
    expect(await errText(agent)).toContain("human-only");

    seedLegacyMandate("M-0004", "WS-0001");
    const res = await post("/api/mandates/M-0004/amend", { scope: "" });
    expect(res.status).toBe(403);
    expect(await errText(res)).toContain("not a fixed steward");
  });

  describe("exclusive scope amend (TEO-0009)", () => {
    beforeEach(async () => {
      await resetFixedScopes();
    });

    it("moves an explicitly named item, excludes it on the old steward, and writes both histories", async () => {
      await amendScope("light", "*:ready");
      const lightBefore = await fixedSlot("light");
      const fullBefore = await fixedSlot("full");

      const body = await amendScope("full", "WS-0001");
      expect(body.moves?.map((m) => m.message)).toContain("moved WS-0001 from light to full");
      expect((await fixedSlot("light")).scope).toBe("*:ready, -WS-0001");
      expect((await fixedSlot("full")).scope).toBe("WS-0001");

      const lightAfter = await showMandate(lightBefore.id);
      const fullAfter = await showMandate(fullBefore.id);
      expect(lightAfter.history?.length).toBe((lightBefore.history?.length ?? 0) + 1);
      expect(fullAfter.history?.length).toBe((fullBefore.history?.length ?? 0) + 1);
      expect(lightAfter.history?.at(-1)?.old_value).toBe("*:ready");
      expect(lightAfter.history?.at(-1)?.new_value).toBe("*:ready, -WS-0001");
      expect(fullAfter.history?.at(-1)?.old_value).toBe("");
      expect(fullAfter.history?.at(-1)?.new_value).toBe("WS-0001");
      await expectFixedScopesExclusive();
    });

    it("refuses a pattern that covers items another fixed steward covers, naming each item and steward", async () => {
      await amendScope("light", "*:ready");
      const lightBefore = await fixedSlot("light");
      const fullBefore = await fixedSlot("full");

      const res = await post(`/api/mandates/${fullBefore.id}/amend`, { scope: "WS-*:ready" });
      expect(res.status).toBe(400);
      const text = await errText(res);
      for (const id of ["WS-0001", "WS-0002", "WS-0004"]) {
        expect(text).toContain(id);
        expect(text).toContain("light");
      }
      expect((await showMandate(lightBefore.id)).scope).toBe(lightBefore.scope);
      expect((await showMandate(fullBefore.id)).scope).toBe(fullBefore.scope);
      expect((await showMandate(lightBefore.id)).history?.length).toBe(lightBefore.history?.length ?? 0);
      expect((await showMandate(fullBefore.id)).history?.length).toBe(fullBefore.history?.length ?? 0);
    });

    it("removes the matching exclusion when the explicit id leaves the other steward", async () => {
      await amendScope("light", "*:ready");
      await amendScope("full", "WS-0001");
      const lightBefore = await fixedSlot("light");
      const fullBefore = await fixedSlot("full");

      await amendScope("full", "");
      expect((await fixedSlot("light")).scope).toBe("*:ready");
      expect((await fixedSlot("full")).scope).toBe("");
      const lightAfter = await showMandate(lightBefore.id);
      const fullAfter = await showMandate(fullBefore.id);
      expect(lightAfter.history?.length).toBe((lightBefore.history?.length ?? 0) + 1);
      expect(fullAfter.history?.length).toBe((fullBefore.history?.length ?? 0) + 1);
      await expectFixedScopesExclusive();
    });

    it("moves one item twice, then turns off each holder in reverse order", async () => {
      await amendScope("light", "*:ready");
      await amendScope("full", "WS-0001");
      await amendScope("custom", "WS-0001");
      expect((await fixedSlot("light")).scope).toBe("*:ready, -WS-0001");
      expect((await fixedSlot("full")).scope).toBe("WS-0001, -WS-0001");
      expect((await fixedSlot("custom")).scope).toBe("WS-0001");

      const customOff = await amendScope("custom", "");
      expect(customOff.moves?.map((m) => m.message)).toContain("moved WS-0001 from custom to full");
      expect((await fixedSlot("light")).scope).toBe("*:ready, -WS-0001");
      expect((await fixedSlot("full")).scope).toBe("WS-0001");
      expect((await fixedSlot("custom")).scope).toBe("");
      await expectFixedScopesExclusive();

      const fullOff = await amendScope("full", "");
      expect(fullOff.moves?.map((m) => m.message)).toContain("moved WS-0001 from full to light");
      expect((await fixedSlot("light")).scope).toBe("*:ready");
      expect((await fixedSlot("full")).scope).toBe("");
      expect((await fixedSlot("custom")).scope).toBe("");
      await expectFixedScopesExclusive();
    });

    it("turns off a steward that no longer holds the item, then releases it to the pattern owner", async () => {
      await amendScope("light", "*:ready");
      await amendScope("full", "WS-0001");
      await amendScope("custom", "WS-0001");

      await amendScope("full", "");
      expect((await fixedSlot("light")).scope).toBe("*:ready, -WS-0001");
      expect((await fixedSlot("full")).scope).toBe("");
      expect((await fixedSlot("custom")).scope).toBe("WS-0001");
      await expectFixedScopesExclusive();

      const customOff = await amendScope("custom", "");
      expect(customOff.moves?.map((m) => m.message)).toContain("moved WS-0001 from custom to light");
      expect((await fixedSlot("light")).scope).toBe("*:ready");
      expect((await fixedSlot("full")).scope).toBe("");
      expect((await fixedSlot("custom")).scope).toBe("");
      await expectFixedScopesExclusive();
    });

    it("changes the current holder to another item while the previous exact owner takes the released item back", async () => {
      await amendScope("light", "*:ready");
      await amendScope("full", "WS-0001");
      await amendScope("custom", "WS-0001");

      const changed = await amendScope("custom", "WS-0002");
      expect(changed.moves?.map((m) => m.message)).toEqual(
        expect.arrayContaining(["moved WS-0002 from light to custom", "moved WS-0001 from custom to full"]),
      );
      expect((await fixedSlot("light")).scope).toBe("*:ready, -WS-0001, -WS-0002");
      expect((await fixedSlot("full")).scope).toBe("WS-0001");
      expect((await fixedSlot("custom")).scope).toBe("WS-0002");
      await expectFixedScopesExclusive();
    });

    it("dry_run reports a move without writing scope or history", async () => {
      await amendScope("light", "*:ready");
      const lightBefore = await fixedSlot("light");
      const fullBefore = await fixedSlot("full");

      const body = await amendScope("full", "WS-0001", true);
      expect(body.dry_run).toBe(true);
      expect(body.moves?.map((m) => m.message)).toContain("moved WS-0001 from light to full");
      expect(body.mandate.scope).toBe("WS-0001");
      expect((await showMandate(lightBefore.id)).scope).toBe(lightBefore.scope);
      expect((await showMandate(fullBefore.id)).scope).toBe(fullBefore.scope);
      expect((await showMandate(lightBefore.id)).history?.length).toBe(lightBefore.history?.length ?? 0);
      expect((await showMandate(fullBefore.id)).history?.length).toBe(fullBefore.history?.length ?? 0);
    });

    it("dry_run reports pattern refusals without writing scope or history", async () => {
      await amendScope("light", "*:ready");
      const lightBefore = await fixedSlot("light");
      const fullBefore = await fixedSlot("full");

      const body = await amendScope("full", "WS-*:ready", true);
      expect(body.dry_run).toBe(true);
      expect(body.refusals?.map((r) => r.item)).toEqual(
        expect.arrayContaining(["WS-0001", "WS-0002", "WS-0004"]),
      );
      expect(body.refusals?.every((r) => r.steward === "light")).toBe(true);
      expect((await showMandate(lightBefore.id)).scope).toBe(lightBefore.scope);
      expect((await showMandate(fullBefore.id)).scope).toBe(fullBefore.scope);
      expect((await showMandate(lightBefore.id)).history?.length).toBe(lightBefore.history?.length ?? 0);
      expect((await showMandate(fullBefore.id)).history?.length).toBe(fullBefore.history?.length ?? 0);
    });
  });
});
