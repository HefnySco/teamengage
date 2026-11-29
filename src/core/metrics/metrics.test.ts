import { describe, it, expect } from "vitest";
import { deriveMetrics, rollUp, median, agentName, agentKind, agentModel, deriveReviewers, deriveLessonNudges, deriveAdviceTrust } from "./metrics.js";
import type { Event } from "../model/event.js";

const ev = (
  ts: string,
  action: string,
  item: string,
  actor = "devin@dt#aa",
  extra: Partial<Event> = {},
): Event => ({ ts, machine: "dt", actor, item, action, ...extra }) as Event;

describe("deriveMetrics", () => {
  it("counts claims, submits, bounces, handoffs and done", () => {
    const events = [
      ev("2026-11-01T00:00:00Z", "claim", "GL-1"),
      ev("2026-11-01T01:00:00Z", "submit", "GL-1"),
      ev("2026-11-01T02:00:00Z", "bounce", "GL-1", "reviewer@dt#bb"),
      ev("2026-11-01T03:00:00Z", "submit", "GL-1"),
      ev("2026-11-01T05:00:00Z", "accept", "GL-1", "human", { to: "done" }),
      ev("2026-11-01T06:00:00Z", "handoff", "GL-2"),
    ];
    const per = deriveMetrics(events);
    const m = per.get("GL-1")!;
    expect(m.claims).toBe(1);
    expect(m.review_rounds).toBe(2); // an item with two submits = two review rounds
    expect(m.bounces).toBe(1);
    expect(m.done).toBe(1);
    expect(m.worker).toBe("devin");
    expect(m.claim_to_submit_ms).toHaveLength(2);
    expect(m.claim_to_submit_ms[0]).toBe(3_600_000);
    expect(m.submit_to_accept_ms[0]).toBe(2 * 3_600_000);
    expect(per.get("GL-2")!.handoffs).toBe(1);
  });

  it("measures claim→submit per round from the last claim", () => {
    const events = [
      ev("2026-11-01T00:00:00Z", "claim", "GL-1"),
      ev("2026-11-01T01:00:00Z", "release", "GL-1"),
      ev("2026-11-02T00:00:00Z", "claim", "GL-1"),
      ev("2026-11-02T02:00:00Z", "submit", "GL-1"),
      ev("2026-11-02T06:00:00Z", "accept", "GL-1", "human", { to: "done" }),
    ];
    const m = deriveMetrics(events).get("GL-1")!;
    expect(m.claim_to_submit_ms).toEqual([2 * 3_600_000]); // second claim → submit
    expect(m.claim_to_accept_ms).toEqual([6 * 3_600_000]);
  });

  it("ignores human/daemon actors for the worker credit", () => {
    const events = [
      ev("2026-11-01T00:00:00Z", "submit", "GL-1", "daemon"),
      ev("2026-11-01T01:00:00Z", "accept", "GL-1", "daemon", { to: "done" }),
    ];
    const m = deriveMetrics(events).get("GL-1")!;
    expect(m.worker).toBeUndefined();
    expect(m.done).toBe(1);
  });
});

describe("rollUp / median / agentName", () => {
  it("aggregates counts, medians and bounce rate", () => {
    const per = deriveMetrics([
      ev("2026-11-01T00:00:00Z", "submit", "A"),
      ev("2026-11-01T01:00:00Z", "submit", "A"),
      ev("2026-11-01T02:00:00Z", "bounce", "A", "rev@dt#x"),
      ev("2026-11-01T03:00:00Z", "submit", "B"),
      ev("2026-11-01T04:00:00Z", "accept", "B", "human", { to: "done" }),
    ]);
    const r = rollUp([...per.values()]);
    expect(r.items).toBe(2);
    expect(r.review_rounds).toBe(3);
    expect(r.bounces).toBe(1);
    expect(r.bounce_rate).toBeCloseTo(1 / 3);
    expect(r.done).toBe(1);
  });

  it("sums reported cost over an item's submits", () => {
    const per = deriveMetrics([
      ev("2026-11-01T00:00:00Z", "submit", "A", "devin@dt#aa", {
        data: { cost: { model: "x", tokens_in: 100, tokens_out: 10, usd: 0.01 } },
      }),
      ev("2026-11-01T01:00:00Z", "submit", "A", "devin@dt#aa", {
        data: { cost: { tokens_in: 50, usd: 0.005 } },
      }),
      ev("2026-11-01T02:00:00Z", "submit", "B"), // no cost — contributes zeros
    ]);
    const a = per.get("A")!;
    expect(a.tokens_in).toBe(150);
    expect(a.tokens_out).toBe(10);
    expect(a.usd).toBeCloseTo(0.015);
    const r = rollUp([...per.values()]);
    expect(r.tokens_in).toBe(150);
    expect(r.tokens_out).toBe(10);
    expect(r.usd).toBeCloseTo(0.015);
  });

  it("median of even and odd lists", () => {
    expect(median([1, 3, 5])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeUndefined();
  });

  it("agentName strips machine and session, skips human/daemon", () => {
    expect(agentName("devin-desktop@mhefnyDT#1419")).toBe("devin-desktop");
    expect(agentName("claude")).toBe("claude");
    expect(agentName("human")).toBeUndefined();
    expect(agentName("daemon")).toBeUndefined();
  });
});

describe("agentKind (GL-0364)", () => {
  it("per-task names roll up to the kind prefix", () => {
    expect(agentKind("devin-sl0005")).toBe("devin");
    expect(agentKind("devin-fix-de0040")).toBe("devin");
    expect(agentKind("devin_sub-sl0015")).toBe("devin");
  });

  it("compares in lowercase — Forge and forge are one", () => {
    expect(agentKind("Forge")).toBe("forge");
    expect(agentKind("forge")).toBe("forge");
  });

  it("agent_kinds patterns win over the prefix fallback, first match wins", () => {
    const kinds = { devin: ["devin*"], forge: ["forge*", "devin-forge-*"] };
    // first match wins: devin* matches before forge's devin-forge-*
    expect(agentKind("devin-forge-mv0018", kinds)).toBe("devin");
    expect(agentKind("Forge-mv0018", kinds)).toBe("forge");
    // forge first → devin-forge-* counts as forge, not devin
    const forgeFirst = { forge: ["forge*", "devin-forge-*"], devin: ["devin*"] };
    expect(agentKind("devin-forge-mv0018", forgeFirst)).toBe("forge");
    expect(agentKind("devin-sl0005", forgeFirst)).toBe("devin");
  });

  it("a name with no separator keeps itself", () => {
    expect(agentKind("devin")).toBe("devin");
  });
});

describe("deriveLessonNudges (TE-0198)", () => {
  it("counts submits after a failed attempt, and the ones followed by a same-session lesson", () => {
    const events = [
      // easy submit — no attempts, not counted
      ev("2026-11-01T01:00:00Z", "submit", "GL-1", "devin@dt#a1"),
      // hard submit — issues verdict before it
      ev("2026-11-01T02:00:00Z", "review", "GL-2", "rev@dt#r1", { note: "issues: broken" }),
      ev("2026-11-01T03:00:00Z", "submit", "GL-2", "devin@dt#a2"),
      // hard submit — handoff before it; same actor leaves a lesson after
      ev("2026-11-01T04:00:00Z", "handoff", "GL-3", "devin@dt#a3"),
      ev("2026-11-01T05:00:00Z", "submit", "GL-3", "devin@dt#a3"),
      ev("2026-11-01T06:00:00Z", "lesson", "", "devin@dt#a3"),
      // a different actor's repo_context does not count for GL-2's submit
      ev("2026-11-01T07:00:00Z", "repo_context", "", "other@dt#o1"),
      // a lesson BEFORE a submit does not count
      ev("2026-11-01T08:00:00Z", "lesson", "", "devin@dt#a4"),
      ev("2026-11-01T09:00:00Z", "bounce", "GL-4", "rev@dt#r1"),
      ev("2026-11-01T10:00:00Z", "submit", "GL-4", "devin@dt#a4"),
    ];
    expect(deriveLessonNudges(events)).toEqual({ hard_submits: 3, lessons_left: 1 });
  });
});

describe("agentModel (metrics fallback)", () => {
  const models = {
    haiku: ["lens-quick*"],
    opus: ["*opus*", "lens-deep*"],
    "claude-sonnet-5-5": ["forge*", "claude*", "lens*"],
    "swe-2-high": ["devin*"],
  };

  it("maps a name to its model, first match wins, lowercase", () => {
    expect(agentModel("lens-quick-review", models)).toBe("haiku");
    expect(agentModel("Lens-Deep-Review", models)).toBe("opus");
    expect(agentModel("claude-an-opus", models)).toBe("opus"); // *opus* beats claude*
    expect(agentModel("forge", models)).toBe("claude-sonnet-5-5");
    expect(agentModel("devin-sl0005", models)).toBe("swe-2-high");
    expect(agentModel("atlas", models)).toBeUndefined();
    expect(agentModel("devin")).toBeUndefined(); // no map configured
  });
});

describe("model scorecard + reviewer table (GL-0365)", () => {
  it("falls back to agent_models on the actor name when the event has no model", () => {
    const models = { "swe-2-high": ["devin*"], haiku: ["lens-quick*"] };
    const events = [
      ev("2026-11-01T00:00:00Z", "submit", "GL-1", "devin@dt#aa"), // no data.model → swe-2-high
      ev("2026-11-01T01:00:00Z", "submit", "GL-2", "atlas@dt#bb"), // unmapped → unknown
      ev("2026-11-01T02:00:00Z", "submit", "GL-3", "devin@dt#cc", { data: { model: "glm-5.3-max" } }), // declared wins
      ev("2026-11-01T03:00:00Z", "review", "GL-1", "lens-quick-review@dt#dd", { note: "ok" }),
    ];
    const per = deriveMetrics(events, models);
    expect([...per.get("GL-1")!.models]).toEqual(["swe-2-high"]);
    expect([...per.get("GL-2")!.models]).toEqual(["unknown"]);
    expect([...per.get("GL-3")!.models]).toEqual(["glm-5.3-max"]);
    const rows = deriveReviewers(events, models);
    expect(rows.find((r) => r.model === "haiku")).toMatchObject({ ok: 1 });
    expect(rows.find((r) => r.model === "unknown")).toBeUndefined();
  });

  it("buckets items by submit model; a submit with no model lands in unknown", () => {
    const events = [
      ev("2026-11-01T00:00:00Z", "claim", "GL-1"),
      ev("2026-11-01T01:00:00Z", "submit", "GL-1", "devin@dt#aa", { data: { model: "opus" } }),
      ev("2026-11-01T00:00:00Z", "claim", "GL-2"),
      ev("2026-11-01T01:00:00Z", "submit", "GL-2"),
    ];
    const per = deriveMetrics(events);
    expect([...per.get("GL-1")!.models]).toEqual(["opus"]);
    expect([...per.get("GL-2")!.models]).toEqual(["unknown"]);
  });

  it("an ok review the human rejects counts as one wrong ok for that model", () => {
    const events = [
      ev("2026-11-01T00:00:00Z", "submit", "GL-1"),
      ev("2026-11-01T01:00:00Z", "review", "GL-1", "rev@dt#bb", { note: "ok", data: { model: "sonnet" } }),
      ev("2026-11-01T02:00:00Z", "reject", "GL-1", "human"),
      ev("2026-11-01T03:00:00Z", "submit", "GL-1"),
      ev("2026-11-01T04:00:00Z", "review", "GL-1", "rev@dt#bb", { note: "issues: broken", data: { model: "sonnet" } }),
      // a review without a model lands in unknown
      ev("2026-11-01T00:00:00Z", "submit", "GL-2"),
      ev("2026-11-01T01:00:00Z", "review", "GL-2", "rev@dt#cc", { note: "ok" }),
      ev("2026-11-01T02:00:00Z", "accept", "GL-2", "human"),
    ];
    const rows = deriveReviewers(events);
    const sonnet = rows.find((r) => r.model === "sonnet")!;
    expect(sonnet).toMatchObject({ ok: 1, issues: 1, wrong_ok: 1 });
    const unknown = rows.find((r) => r.model === "unknown")!;
    expect(unknown).toMatchObject({ ok: 1, issues: 0, wrong_ok: 0 });
  });

  it("keeps the item ids behind each count for drill-down", () => {
    const events = [
      ev("2026-11-01T00:00:00Z", "submit", "GL-1"),
      ev("2026-11-01T01:00:00Z", "review", "GL-1", "rev@dt#bb", { note: "ok", data: { model: "sonnet" } }),
      ev("2026-11-01T02:00:00Z", "reject", "GL-1", "human"),
      ev("2026-11-01T00:00:00Z", "submit", "GL-2"),
      ev("2026-11-01T01:00:00Z", "bounce", "GL-2", "rev@dt#bb", { data: { model: "sonnet" } }),
      // two ok verdicts on the same item count once in the item list
      ev("2026-11-01T00:00:00Z", "submit", "GL-3"),
      ev("2026-11-01T01:00:00Z", "review", "GL-3", "rev@dt#bb", { note: "ok", data: { model: "sonnet" } }),
      ev("2026-11-01T02:00:00Z", "review", "GL-3", "rev@dt#bb", { note: "ok", data: { model: "sonnet" } }),
    ];
    const sonnet = deriveReviewers(events).find((r) => r.model === "sonnet")!;
    expect(sonnet).toMatchObject({ ok: 3, issues: 1, wrong_ok: 1 });
    expect(sonnet.ok_items).toEqual(["GL-1", "GL-3"]);
    expect(sonnet.issues_items).toEqual(["GL-2"]);
    expect(sonnet.wrong_ok_items).toEqual(["GL-1"]);
    // the verdict events behind the counts — one row per verdict, items repeat
    expect(sonnet.ok_events).toEqual([
      { item: "GL-1", ts: "2026-11-01T01:00:00Z", actor: "rev@dt#bb" },
      { item: "GL-3", ts: "2026-11-01T01:00:00Z", actor: "rev@dt#bb" },
      { item: "GL-3", ts: "2026-11-01T02:00:00Z", actor: "rev@dt#bb" },
    ]);
    expect(sonnet.issues_events).toEqual([{ item: "GL-2", ts: "2026-11-01T01:00:00Z", actor: "rev@dt#bb" }]);
    expect(sonnet.wrong_ok_events).toEqual([{ item: "GL-1", ts: "2026-11-01T02:00:00Z", actor: "rev@dt#bb" }]);
  });
});

import { deriveProtocol } from "./metrics.js";
import type { SessionProtocolUsage } from "./protocol.js";

const usage = (over: Partial<SessionProtocolUsage> = {}): SessionProtocolUsage => ({
  agent: "devin",
  calls: 0,
  chars_in: 0,
  chars_out: 0,
  tools: {},
  ...over,
});

describe("deriveProtocol (TE-0358)", () => {
  it("sums calls and chars per item, rolls up by role and kind, picks top 3 tools", () => {
    const events = [
      ev("2026-11-01T00:00:00Z", "submit", "GL-1", "devin@dt#aa", {
        data: {
          protocol: usage({
            agent: "devin",
            role: "coder",
            calls: 4,
            chars_in: 400,
            chars_out: 4000,
            tools_list_chars: 600,
            tools: {
              brief: { calls: 1, chars_in: 50, chars_out: 3000 },
              claim: { calls: 1, chars_in: 50, chars_out: 500 },
              log: { calls: 1, chars_in: 150, chars_out: 300 },
              hello: { calls: 1, chars_in: 150, chars_out: 200 },
              "tools/list": { calls: 1, chars_in: 0, chars_out: 600 },
            },
          }),
        },
      }),
      ev("2026-11-01T01:00:00Z", "protocol", "GL-1", "devin@dt#aa", {
        data: {
          protocol: usage({
            agent: "devin",
            role: "coder",
            calls: 2,
            chars_in: 100,
            chars_out: 400,
            tools: {
              submit: { calls: 1, chars_in: 60, chars_out: 300 },
              bye: { calls: 1, chars_in: 40, chars_out: 100 },
            },
          }),
        },
      }),
      // a reviewer on the same item — its role bucket stays separate
      ev("2026-11-01T02:00:00Z", "review", "GL-1", "claude@dt#bb", {
        data: {
          protocol: usage({
            agent: "claude",
            role: "reviewer",
            calls: 3,
            chars_in: 90,
            chars_out: 510,
            tools: {
              brief: { calls: 1, chars_in: 30, chars_out: 300 },
              review: { calls: 1, chars_in: 50, chars_out: 200 },
              query: { calls: 1, chars_in: 10, chars_out: 10 },
            },
          }),
        },
      }),
      // an itemless bye still counts into the role/kind rows, not the items
      ev("2026-11-01T03:00:00Z", "protocol", "", "devin@dt#aa", {
        data: {
          protocol: usage({
            agent: "devin",
            role: "coder",
            calls: 1,
            chars_in: 20,
            chars_out: 80,
            tools: { next: { calls: 1, chars_in: 20, chars_out: 80 } },
          }),
        },
      }),
    ];
    const p = deriveProtocol(events);
    const item = p.items.get("GL-1")!;
    expect(item.calls).toBe(9);
    expect(item.chars).toBe(400 + 4000 + 600 + 100 + 400 + 90 + 510);
    expect(item.tokens).toBe(Math.round(item.chars / 4));
    expect(item.tools.brief).toEqual({ calls: 2, chars_in: 80, chars_out: 3300 });
    expect(item.sessions).toEqual(["claude", "devin"]);

    const coder = p.roles.find((r) => r.key === "coder")!;
    expect(coder.calls).toBe(7); // 4 + 2 + the itemless 1
    expect(coder.items).toEqual([{ id: "GL-1", calls: 6 }]); // only its own events
    expect(coder.top_tools.map((t) => t.tool)).toEqual(["brief", "tools/list", "claim"]);
    const reviewer = p.roles.find((r) => r.key === "reviewer")!;
    expect(reviewer.calls).toBe(3);

    const kind = p.kinds.find((r) => r.key === "devin")!;
    expect(kind.calls).toBe(7);
    expect(p.kinds.find((r) => r.key === "claude")!.calls).toBe(3);
    expect(p.totals.calls).toBe(10);
    expect(p.totals.tokens).toBe(Math.round(p.totals.chars / 4));
  });

  it("ignores events without a protocol snapshot and buckets role-less usage as unset", () => {
    const events = [
      ev("2026-11-01T00:00:00Z", "submit", "GL-1"),
      ev("2026-11-01T01:00:00Z", "handoff", "GL-1", "devin@dt#aa", {
        data: { protocol: usage({ calls: 2, chars_in: 10, chars_out: 20 }) },
      }),
    ];
    const p = deriveProtocol(events);
    expect(p.roles[0].key).toBe("unset");
    expect(p.items.get("GL-1")!.calls).toBe(2);
  });
});

describe("deriveAdviceTrust (TE-0368)", () => {
  const outcome = (
    ts: string,
    item: string,
    o: "followed" | "overridden",
    advice: { action: string; item_type?: string; tier?: string; project?: string; risk?: string; applied?: string },
  ): Event =>
    ev(ts, "advice_outcome", item, "human", {
      data: {
        advice: {
          action: advice.action,
          applied: advice.applied ?? advice.action,
          outcome: o,
          risk: advice.risk ?? "low",
          item_type: advice.item_type ?? "task",
          tier: advice.tier ?? "standard",
          project: advice.project ?? "",
        },
      },
    });

  it("counts followed and overridden per advice type and keeps the current run", () => {
    const events = [
      outcome("2026-11-01T00:00:00Z", "GL-1", "followed", { action: "accept" }),
      outcome("2026-11-01T01:00:00Z", "GL-2", "followed", { action: "accept" }),
      outcome("2026-11-01T02:00:00Z", "GL-3", "overridden", { action: "accept", applied: "reject" }),
      outcome("2026-11-01T03:00:00Z", "GL-4", "followed", { action: "accept" }),
      outcome("2026-11-01T04:00:00Z", "GL-5", "overridden", { action: "drop", applied: "hold" }),
      ev("2026-11-01T05:00:00Z", "accept", "GL-6", "human"), // no advice — neither
      ev("2026-11-01T06:00:00Z", "advise", "GL-7", "advisor@dt#aa"), // the write, not an outcome
    ];
    const rows = deriveAdviceTrust(events);
    expect(rows).toHaveLength(2);
    const accept = rows.find((r) => r.action === "accept")!;
    expect(accept).toMatchObject({
      item_type: "task",
      tier: "standard",
      project: "",
      risk: "low",
      followed: 3,
      overridden: 1,
      run: 1, // the override broke the streak, one followed since
    });
    const drop = rows.find((r) => r.action === "drop")!;
    expect(drop).toMatchObject({ followed: 0, overridden: 1, run: 0 });
  });

  it("splits rows on every part of the tuple — same action, different risk or project", () => {
    const events = [
      outcome("2026-11-01T00:00:00Z", "GL-1", "followed", { action: "accept", risk: "low" }),
      outcome("2026-11-01T01:00:00Z", "GL-2", "followed", { action: "accept", risk: "high" }),
      outcome("2026-11-01T02:00:00Z", "GL-3", "followed", { action: "accept", project: "web" }),
      outcome("2026-11-01T03:00:00Z", "GL-4", "followed", { action: "accept", tier: "heavy" }),
      outcome("2026-11-01T04:00:00Z", "GL-5", "followed", { action: "accept", item_type: "epic" }),
    ];
    const rows = deriveAdviceTrust(events);
    expect(rows).toHaveLength(5);
    for (const r of rows) expect(r.followed).toBe(1);
  });

  it("the run survives in log order across other advice types", () => {
    const events = [
      outcome("2026-11-01T00:00:00Z", "GL-1", "followed", { action: "accept" }),
      outcome("2026-11-01T01:00:00Z", "GL-2", "overridden", { action: "drop", applied: "keep" }),
      outcome("2026-11-01T02:00:00Z", "GL-3", "followed", { action: "accept" }),
    ];
    const accept = deriveAdviceTrust(events).find((r) => r.action === "accept")!;
    expect(accept).toMatchObject({ followed: 2, overridden: 0, run: 2 });
  });
});
