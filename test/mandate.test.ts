import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { mandateAmendCmd, mandateListCmd, mandateShowCmd } from "../src/cli/commands/mandate.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";

/**
 * TE-0593 (DC4) — mandates end to end: propose is inert until the human
 * confirms, every powered human-seat action carrying the id is checked
 * against state/powers/scope and counted, a budget stop ends the mandate
 * and posts its one inbox line, and every use writes 'under M-NNNN' into
 * the item's Log.
 */

let home: string;
let root: string;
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

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-mandate-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage]\n",
  );
  writeFileSync(join(plans, "items", "WS", "WS-0701.md"), itemText("WS-0701", "draft"));
  writeFileSync(join(plans, "items", "WS", "WS-0702.md"), itemText("WS-0702", "draft"));
  writeFileSync(join(plans, "items", "WS", "WS-0703.md"), itemText("WS-0703", "ready"));
  writeFileSync(join(plans, "items", "WS", "WS-0704.md"), itemText("WS-0704", "in_review"));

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

const errText = async (res: Response) => {
  const j = (await res.json()) as { error?: string; message?: string };
  return `${j.error ?? ""} ${j.message ?? ""}`;
};

async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const origOut = process.stdout.write;
  let text = "";
  process.stdout.write = ((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { code: await fn(), text };
  } finally {
    process.stdout.write = origOut;
  }
}

async function captureStderr(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const origErr = process.stderr.write;
  let text = "";
  process.stderr.write = ((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await fn(), text };
  } finally {
    process.stderr.write = origErr;
  }
}

/** CLI human levers must see no agent token here — the test runner itself may run inside one. */
async function withoutAgentSession<T>(fn: () => Promise<T>): Promise<T> {
  const token = process.env.TE_SESSION;
  delete process.env.TE_SESSION;
  try {
    return await fn();
  } finally {
    if (token !== undefined) process.env.TE_SESSION = token;
  }
}

function seedLegacyMandate(
  id: string,
  input: {
    request: string;
    scope: string;
    powers: string[];
    state?: "proposed" | "active";
    budget?: Record<string, number>;
    stop?: Record<string, number>;
    escalate?: string[];
  },
): void {
  const state = input.state ?? "active";
  mkdirSync(join(plans, "mandates"), { recursive: true });
  writeFileSync(
    join(plans, "mandates", `${id}.json`),
    `${JSON.stringify(
      {
        id,
        request: input.request,
        scope: input.scope,
        powers: input.powers,
        ...(input.budget ? { budget: input.budget } : {}),
        ...(input.stop ? { stop: input.stop } : {}),
        ...(input.escalate ? { escalate: input.escalate } : {}),
        state,
        created_by: { session: "test", machine: "test" },
        created_at: "2026-12-01T00:00:00.000Z",
        ...(state === "active" ? { confirmed_at: "2026-12-01T00:00:00.000Z" } : {}),
      },
      null,
      2,
    )}\n`,
  );
}

async function fixedMandateId(slot: string): Promise<string> {
  const body = (await (await get("/api/mandates")).json()) as {
    mandates: Array<{ id: string; fixed?: string }>;
  };
  const found = body.mandates.find((m) => m.fixed === slot);
  if (!found) throw new Error(`fixed steward ${slot} missing`);
  return found.id;
}

describe("mandates (TE-0593)", () => {
  it("refuses a new one-off mandate with the fixed-steward message", async () => {
    for (const powers of [["approve"], ["drop"]]) {
      const res = await post("/api/mandates", {
        request: "try",
        scope: "*",
        powers,
      });
      expect(res.status).toBe(400);
      const err = await errText(res);
      expect(err).toContain("one-off mandates are legacy");
      expect(err).toContain("light, full or custom");
    }
  });

  it("a proposed mandate is unusable until the human confirms; confirm is human-only", async () => {
    seedLegacyMandate("M-0004", {
      request: "approve the flux drafts",
      scope: "WS-0701 WS-0703",
      powers: ["approve", "hold"],
      state: "proposed",
      budget: { max_runs: 2 },
    });
    const mandate = { id: "M-0004" };

    // an agent session header cannot confirm — the human's lever only
    const agentConfirm = await post(`/api/mandates/${mandate.id}/confirm`, {}, {
      "x-te-session": "agent@box#1234",
    });
    expect(agentConfirm.status).toBe(403);

    // but the mandate id already names it in refusals
    const early = await post("/api/items/WS-0701/approve", { mandate: mandate.id });
    expect(early.status).toBe(403);
    const earlyErr = await errText(early);
    expect(earlyErr).toContain(mandate.id);
    expect(earlyErr).toContain("proposed");

    const confirm = await post(`/api/mandates/${mandate.id}/confirm`, {});
    expect(confirm.status).toBe(200);
    expect(((await confirm.json()) as { mandate: { state: string } }).mandate.state).toBe("active");
  });

  it("refuses a power the mandate does not grant and an item outside its scope", async () => {
    // accept is not in M-0004's powers — the refusal names the mandate
    const noPower = await post("/api/items/WS-0704/accept", { mandate: "M-0004" });
    expect(noPower.status).toBe(403);
    const noPowerErr = await errText(noPower);
    expect(noPowerErr).toContain("M-0004");
    expect(noPowerErr).toContain("accept");

    // WS-0702 is outside scope 'WS-0701 WS-0703'
    const outOfScope = await post("/api/items/WS-0702/approve", { mandate: "M-0004" });
    expect(outOfScope.status).toBe(403);
    const scopeErr = await errText(outOfScope);
    expect(scopeErr).toContain("M-0004");
    expect(scopeErr).toContain("scope");

    // a mandate id on an action no mandate powers is refused outright
    const unpowered = await post("/api/items/WS-0702/drop", { mandate: "M-0004" });
    expect(unpowered.status).toBe(403);
    const unpoweredErr = await errText(unpowered);
    expect(unpoweredErr).toContain("M-0004");
    expect(unpoweredErr).toContain("drop");
  });

  it("runs powered actions under the mandate, logs 'under M-NNNN', and the budget stop ends it with one inbox line", async () => {
    const approve = await post("/api/items/WS-0701/approve", { mandate: "M-0004" });
    expect(approve.status).toBe(200);
    expect(((await approve.json()) as { meta: { status: string } }).meta.status).toBe("ready");

    const hold = await post("/api/items/WS-0703/hold", { mandate: "M-0004", reason: "wait" });
    expect(hold.status).toBe(200);
    expect(((await hold.json()) as { meta: { status: string } }).meta.status).toBe("hold");

    // max_runs 2 is spent — the mandate ended on the second use
    const show = (await (await get("/api/mandates/M-0004")).json()) as {
      state: string;
      runs: number;
      notice?: string;
      ended_reason?: string;
    };
    expect(show.state).toBe("ended");
    expect(show.runs).toBe(2);
    expect(show.ended_reason).toContain("max_runs");
    expect(show.notice).toContain("M-0004");

    // the item log carries the 'under M-NNNN' line for each use
    const log = readFileSync(join(plans, "items", "WS", "WS-0701.md"), "utf8");
    expect(log).toContain("under M-0004");
    const holdLog = readFileSync(join(plans, "items", "WS", "WS-0703.md"), "utf8");
    expect(holdLog).toContain("under M-0004");

    // one inbox line — the notice — until the human acks it
    const inbox = async () =>
      ((await (await get("/api/inbox")).json()) as {
        mandates?: Array<{ id: string; notice?: string; state: string }>;
      }).mandates ?? [];
    let mandates = await inbox();
    expect(mandates.map((m) => m.id)).toEqual(["M-0004"]);
    expect(mandates[0].notice).toContain("M-0004");

    // an ended mandate refuses further use, naming itself and the budget stop
    const after = await post("/api/items/WS-0701/hold", { mandate: "M-0004" });
    expect(after.status).toBe(403);
    const afterErr = await errText(after);
    expect(afterErr).toContain("M-0004");
    expect(afterErr).toContain("ended");

    const ack = await post("/api/mandates/M-0004/ack", {});
    expect(ack.status).toBe(200);
    mandates = await inbox();
    expect(mandates).toEqual([]);
  });

  it("a max_hours cap crossed before the action refuses it, ends the mandate and posts the inbox line", async () => {
    seedLegacyMandate("M-0005", {
      request: "approve the last draft within the hour",
      scope: "WS-0702",
      powers: ["approve"],
      state: "proposed",
      budget: { max_hours: 1 },
    });
    const mandate = { id: "M-0005" };
    expect((await post(`/api/mandates/${mandate.id}/confirm`, {})).status).toBe(200);

    // age the mandate past its cap — the record file is the truth the
    // kernel reads on every check, so writing it back is the clock moving
    const file = join(plans, "mandates", "M-0005.json");
    const rec = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    rec.confirmed_at = new Date(Date.now() - 2 * 3_600_000).toISOString();
    writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`);

    const res = await post("/api/items/WS-0702/approve", { mandate: "M-0005" });
    expect(res.status).toBe(403);
    const err = await errText(res);
    expect(err).toContain("M-0005");
    expect(err).toContain("max_hours");

    // the action never ran — no use counted, the item still draft
    const show = (await (await get("/api/mandates/M-0005")).json()) as {
      state: string;
      runs: number;
      ended_reason?: string;
      notice?: string;
    };
    expect(show.state).toBe("ended");
    expect(show.runs).toBe(0);
    expect(show.ended_reason).toContain("max_hours");
    expect(show.notice).toContain("M-0005");
    expect(readFileSync(join(plans, "items", "WS", "WS-0702.md"), "utf8")).toContain(
      "status: draft",
    );

    const inbox = async () =>
      ((await (await get("/api/inbox")).json()) as {
        mandates?: Array<{ id: string; notice?: string; state: string }>;
      }).mandates ?? [];
    expect((await inbox()).map((m) => m.id)).toContain("M-0005");
    expect((await post("/api/mandates/M-0005/ack", {})).status).toBe(200);
  });

  it("a use's reported cost feeds max_cost — the cap ends the mandate and the next use is refused", async () => {
    seedLegacyMandate("M-0006", {
      request: "hold things while the budget lasts",
      scope: "WS-0701 WS-0702",
      powers: ["hold"],
      state: "proposed",
      budget: { max_cost: 5 },
    });
    const mandate = { id: "M-0006" };
    expect((await post(`/api/mandates/${mandate.id}/confirm`, {})).status).toBe(200);

    // a use under the cap keeps the mandate active and banks its cost
    const under = await post("/api/items/WS-0702/hold", {
      mandate: "M-0006",
      reason: "cheap",
      cost: 3,
    });
    expect(under.status).toBe(200);
    let show = (await (await get("/api/mandates/M-0006")).json()) as {
      state: string;
      cost: number;
      runs: number;
    };
    expect(show.state).toBe("active");
    expect(show.cost).toBe(3);
    expect(show.runs).toBe(1);

    // the use that crosses the cap lands, then ends the mandate on the write
    const over = await post("/api/items/WS-0701/hold", {
      mandate: "M-0006",
      reason: "dear",
      cost: 4,
    });
    expect(over.status).toBe(200);
    show = (await (await get("/api/mandates/M-0006")).json()) as typeof show & {
      ended_reason?: string;
      notice?: string;
    };
    expect(show.state).toBe("ended");
    expect(show.cost).toBe(7);
    expect(show.ended_reason).toContain("max_cost");
    expect(show.notice).toContain("M-0006");

    // the next use is refused before it runs, naming the mandate
    const refused = await post("/api/items/WS-0701/hold", { mandate: "M-0006" });
    expect(refused.status).toBe(403);
    const err = await errText(refused);
    expect(err).toContain("M-0006");
    expect(err).toContain("ended");

    expect((await post("/api/mandates/M-0006/ack", {})).status).toBe(200);
  });

  it("te mandate show lists escalate, max_hours and no_progress in its text output", async () => {
    seedLegacyMandate("M-0007", {
      request: "show every limit it carries",
      scope: "*",
      powers: ["approve", "hold"],
      budget: { max_hours: 3 },
      stop: { no_progress: 2 },
      escalate: ["hold"],
    });
    const mandate = { id: "M-0007" };

    const { code, text } = await captureStdout(() => mandateShowCmd([mandate.id], home));
    expect(code).toBe(0);
    expect(text).toContain(mandate.id);
    expect(text).toContain("escalate: hold");
    expect(text).toContain("hours≤3");
    expect(text).toContain("no_progress≤2");
  });

  it("an existing one-off mandate loads as legacy and the human can end it", async () => {
    seedLegacyMandate("M-0008", {
      request: "a legacy mandate that predates the fixed stewards",
      scope: "WS-0701",
      powers: ["approve"],
    });
    const file = join(plans, "mandates", "M-0008.json");
    const before = readFileSync(file, "utf8");

    const list = (await (await get("/api/mandates")).json()) as {
      mandates: Array<{ id: string; fixed?: string; legacy?: boolean }>;
    };
    const row = list.mandates.find((m) => m.id === "M-0008");
    expect(row?.legacy).toBe(true);
    for (const fixed of list.mandates.filter((m) => m.fixed !== undefined)) {
      expect(fixed.legacy).toBe(false);
    }

    const show = (await (await get("/api/mandates/M-0008")).json()) as {
      state: string;
      legacy?: boolean;
    };
    expect(show.state).toBe("active");
    expect(show.legacy).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(before);

    const ended = await post("/api/mandates/M-0008/end", { reason: "retired" });
    expect(ended.status).toBe(200);
    expect(((await ended.json()) as { mandate: { state: string } }).mandate.state).toBe("ended");
  });

  it("te mandate list marks the fixed stewards with their slots", async () => {
    const { code, text } = await captureStdout(() => mandateListCmd([], home));
    expect(code).toBe(0);
    for (const slot of ["light", "full", "custom"]) {
      expect(text).toContain(`slot: ${slot}`);
    }
  });

  it("te mandate amend converts a slot's case and prints the exclusive move", async () => {
    const lightId = await fixedMandateId("light");
    const fullId = await fixedMandateId("full");
    try {
      const first = await captureStdout(() =>
        withoutAgentSession(() => mandateAmendCmd(["light", "--scope", "WS-0701"], home)),
      );
      expect(first.code).toBe(0);
      expect(first.text).toContain(`${lightId} amended`);

      const moved = await captureStdout(() =>
        withoutAgentSession(() => mandateAmendCmd(["FULL", "--scope", "WS-0701"], home)),
      );
      expect(moved.code).toBe(0);
      expect(moved.text).toContain(`${fullId} amended`);
      expect(moved.text).toContain("moved WS-0701 from light to full");
      expect(moved.text).toContain("written:");
    } finally {
      await post(`/api/mandates/${fullId}/amend`, { scope: "" });
      await post(`/api/mandates/${lightId}/amend`, { scope: "" });
    }
  });

  it("te mandate amend prints the exclusive-filter refusal", async () => {
    const lightId = await fixedMandateId("light");
    try {
      const set = await post(`/api/mandates/${lightId}/amend`, { scope: "*" });
      expect(set.status).toBe(200);

      const refused = await captureStderr(() =>
        withoutAgentSession(() => mandateAmendCmd(["full", "--scope", "WS-*"], home)),
      );
      expect(refused.code).toBe(2);
      expect(refused.text).toContain("te mandate amend: mandate amend refused");
      expect(refused.text).toContain("covered by light");
    } finally {
      await post(`/api/mandates/${lightId}/amend`, { scope: "" });
    }
  });
});
