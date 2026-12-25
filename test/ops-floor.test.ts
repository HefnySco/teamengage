import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/ops-floor.js is a plain ES module (no types) — vitest imports it as-is
import { derive, dispatchMood, feed, goneChair, goneFailEvents, isReviewerSession, OFFICE_GONE_MS, OFFICE_LEFT_MS, planDocSpots, sessionKind, seatLoad, seatMood, seatReviewing, sweepGone, verdictMarks, teamTab, DESK_SORTS, deskRows, deskSort, stewardRun, stewardRunHistory, fixedStewardRows, fixedStewardState, fixedStewardActiveCount, fixedStewardSummary, fixedStewardStrip, stewardDeskModel, stewardPowerChips, stewardRecentActions, stewardPile, stewardApplyMessage, stewardAmendRefusals, stewardRefusalGroups, FIXED_STEWARD_SLOTS, openBatch, batchCounts, batchEndRules, batchMemberMap, batchBadgeModel } from "../web/ops-floor.js";
import { filterHasId, filterWithId, filterWithoutId, sendTeamModel, sendTeamUndo, sendTeamVisible } from "../web/item-actions.js";
import { UI_STRINGS } from "../web/i18n.js";

const here = dirname(fileURLToPath(import.meta.url));

const session = (over: Record<string, unknown>) => ({
  id: "devin@desktop#41c2",
  agent: "devin",
  machine: "desktop",
  role: "coder",
  label: undefined,
  connected_at: "2026-11-24T09:00:00.000Z",
  last_seen: "2026-11-24T09:10:00.000Z",
  holding: [],
  ...over,
});

const emptyDispatch = { running: [], matched: [], events: [] };
const emptyInbox = { questions: [], reviews: [] };

describe("ops-floor module", () => {
  it("exports derive and feed and imports nothing from preact or the DOM", () => {
    expect(typeof derive).toBe("function");
    expect(typeof feed).toBe("function");
    const source = readFileSync(join(here, "../web/ops-floor.js"), "utf8");
    expect(source).not.toMatch(/from\s+["']preact/);
    expect(source).not.toMatch(/require\(["']preact/);
    for (const dom of ["document", "window", "HTMLElement"]) {
      expect(source).not.toMatch(new RegExp(`\\b${dom}\\b`));
    }
  });
});

describe("derive", () => {
  it("seats a card for each item in a session's holding", () => {
    const s = session({ label: "GL-0214", holding: ["GL-0214"] });
    const { seats } = derive([s], emptyDispatch, emptyInbox);
    expect(seats.get(s.id)).toEqual([{ id: "GL-0214", mode: "work" }]);
  });

  it("gives a reviewer session a card from dispatch.running although its holding is empty", () => {
    const s = session({ id: "claude-review@desktop#77d1", role: "reviewer", label: "GL-0213" });
    const dispatch = { ...emptyDispatch, running: [{ id: "GL-0213", mode: "review", role: "reviewer" }] };
    const { seats } = derive([s], dispatch, emptyInbox);
    expect(seats.get(s.id)).toEqual([{ id: "GL-0213", mode: "review" }]);
  });

  it("puts a waiting item on the human's desk, not on the session's desk", () => {
    const s = session({ id: "devin@laptop#09ae", label: "WC-0118" });
    const dispatch = { ...emptyDispatch, running: [{ id: "WC-0118", mode: "work", role: "coder" }] };
    const inbox = { ...emptyInbox, questions: [{ id: "WC-0118", question: { text: "Which tile server?" } }] };
    const { seats, you } = derive([s], dispatch, inbox);
    expect(seats.get(s.id)).toEqual([]);
    expect(you).toEqual([
      {
        id: "WC-0118",
        mode: "ask",
        label: "question",
        title: "Which tile server?",
        question: { text: "Which tile server?" },
      },
    ]);
  });

  it("attaches the full question — text, context, options — on an ask entry (TE-0231)", () => {
    const inbox = {
      ...emptyInbox,
      questions: [
        {
          id: "TE-0231",
          question: {
            text: "Which storage engine?",
            context: "the ledger outgrew the json file",
            options: ["sqlite", "jsonl"],
          },
        },
      ],
    };
    const { you } = derive([], emptyDispatch, inbox);
    expect(you[0].question).toEqual({
      text: "Which storage engine?",
      context: "the ledger outgrew the json file",
      options: ["sqlite", "jsonl"],
    });
  });

  it("attaches blocked dep ids from accept_waiting on accept entries (TE-0231)", () => {
    const inbox = {
      ...emptyInbox,
      reviews: ["TE-0231", "TE-0232"],
      accept_waiting: [{ id: "TE-0231", deps: ["TE-0224", "TE-0226"] }],
    };
    const { you } = derive([], emptyDispatch, inbox);
    expect(you).toEqual([
      {
        id: "TE-0231",
        mode: "accept",
        label: "accept",
        title: "in review — waits for your accept",
        deps: ["TE-0224", "TE-0226"],
      },
      {
        id: "TE-0232",
        mode: "accept",
        label: "accept",
        title: "in review — waits for your accept",
        deps: [],
      },
    ]);
  });

  it("seats a running review only on the reviewer session — stale coder sessions with the same label get nothing (TE-0321)", () => {
    const stale1 = session({ id: "devin@desktop#aa01", label: "TE-0317", holding: [] });
    const stale2 = session({ id: "devin@desktop#aa02", label: "TE-0317", holding: [] });
    const reviewer = session({ id: "claude-review@desktop#bb01", role: "reviewer", label: "TE-0317", holding: [] });
    const dispatch = {
      ...emptyDispatch,
      running: [{ id: "TE-0317", mode: "review", role: "reviewer", started_at: "2026-11-29T09:00:00.000Z" }],
    };
    const { seats } = derive([stale1, stale2, reviewer], dispatch, emptyInbox);
    expect(seats.get(stale1.id)).toEqual([]);
    expect(seats.get(stale2.id)).toEqual([]);
    expect(seats.get(reviewer.id)).toEqual([
      { id: "TE-0317", mode: "review", started_at: "2026-11-29T09:00:00.000Z" },
    ]);
  });

  it("seats a running work entry only on coder-kind sessions (TE-0321)", () => {
    const coder = session({ id: "devin@desktop#cc01", label: "TE-0321", holding: [] });
    const reviewer = session({ id: "claude-review@desktop#cc02", role: "reviewer", label: "TE-0321", holding: [] });
    const dispatch = {
      ...emptyDispatch,
      running: [{ id: "TE-0321", mode: "work", role: "coder" }],
    };
    const { seats } = derive([coder, reviewer], dispatch, emptyInbox);
    expect(seats.get(coder.id)).toEqual([{ id: "TE-0321", mode: "work" }]);
    expect(seats.get(reviewer.id)).toEqual([]);
  });

  it("seats a running entry only on the session its session_id names — two same-label reviewers share no card (TE-0003)", () => {
    const a = session({ id: "rev-a@m#1", role: "reviewer", label: "TE-0850", holding: [] });
    const b = session({ id: "rev-b@m#2", role: "reviewer", label: "TE-0850", holding: [] });
    const dispatch = {
      ...emptyDispatch,
      running: [{ id: "TE-0850", mode: "review", role: "reviewer", session_id: "rev-b@m#2" }],
    };
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      const { seats } = derive(order, dispatch, emptyInbox);
      expect(seats.get("rev-a@m#1") ?? []).toEqual([]);
      expect(seats.get("rev-b@m#2")).toEqual([{ id: "TE-0850", mode: "review" }]);
    }
  });

  it("two matching sessions and no session_id seat the card on exactly one desk (TE-0003)", () => {
    const a = session({ id: "rev-a@m#1", role: "reviewer", label: "TE-0850", holding: [] });
    const b = session({ id: "rev-b@m#2", role: "reviewer", label: "TE-0850", holding: [] });
    const dispatch = {
      ...emptyDispatch,
      running: [{ id: "TE-0850", mode: "review", role: "reviewer" }],
    };
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      const { seats } = derive(order, dispatch, emptyInbox);
      const desks = [...seats.values()].filter((docs) => docs.some((d) => d.id === "TE-0850"));
      expect(desks).toHaveLength(1);
    }
  });

  it("a session holding the claim keeps the only desk when another session matches the label (TE-0003)", () => {
    const holder = session({ id: "dev@m#1", label: "OTHER", holding: ["TE-0850"] });
    const other = session({ id: "dev@m#2", label: "TE-0850", holding: [] });
    const dispatch = {
      ...emptyDispatch,
      running: [{ id: "TE-0850", mode: "work", role: "coder" }],
    };
    const { seats } = derive([holder, other], dispatch, emptyInbox);
    expect(seats.get(holder.id)).toEqual([{ id: "TE-0850", mode: "work" }]);
    expect(seats.get(other.id)).toEqual([]);
  });

  it("keeps a waiting item off a desk even when holding lists it", () => {
    const s = session({ label: "WC-0118", holding: ["WC-0118"] });
    const inbox = { ...emptyInbox, questions: [{ id: "WC-0118", question: {} }] };
    const { seats, you } = derive([s], emptyDispatch, inbox);
    expect(seats.get(s.id)).toEqual([]);
    expect(you.map((d) => d.id)).toEqual(["WC-0118"]);
  });

  it("places an item once — matched wins over the human's review pile", () => {
    const dispatch = {
      ...emptyDispatch,
      matched: [{ id: "SE-0009", mode: "review", title: "Strategy cycle import" }],
    };
    const inbox = { ...emptyInbox, reviews: ["SE-0009"] };
    const { queue, you, placed } = derive([], dispatch, inbox);
    expect(queue.map((d) => d.id)).toEqual(["SE-0009"]);
    expect(you).toEqual([]);
    expect([...placed].filter((id) => id === "SE-0009")).toHaveLength(1);
  });

  it("passes started_at, has_log and last_line from dispatch.running onto the seat card (TE-0229)", () => {
    const s = session({ label: "TE-0229" });
    const dispatch = {
      ...emptyDispatch,
      running: [
        {
          id: "TE-0229",
          mode: "work",
          started_at: "2026-11-25T09:05:00.000Z",
          has_log: true,
          last_line: "writing the log drawer",
        },
      ],
    };
    const { seats } = derive([s], dispatch, emptyInbox);
    expect(seats.get(s.id)).toEqual([
      {
        id: "TE-0229",
        mode: "work",
        started_at: "2026-11-25T09:05:00.000Z",
        has_log: true,
        last_line: "writing the log drawer",
      },
    ]);
  });

  it("an off dispatcher owns no queue — matched entries never wear live cards (TE-0504)", () => {
    const dispatch = {
      ...emptyDispatch,
      enabled: false,
      matched: [
        { id: "TD-0001", mode: "work" },
        { id: "TD-0002", mode: "work" },
      ],
    };
    const { queue, placed } = derive([], dispatch, emptyInbox);
    expect(queue).toEqual([]);
    // nothing queued means nothing placed — a question on the same item
    // still lands on the human's desk while dispatch is off
    expect([...placed].some((id) => id === "TD-0001")).toBe(false);
  });

  it("keeps the admission verdict on a matched queue entry (TE-0224)", () => {
    const dispatch = {
      ...emptyDispatch,
      matched: [
        {
          id: "TE-0224",
          mode: "work",
          title: "show refusal reasons",
          admission: { ok: false, reasons: ["max_attempts", "dispatch_blocked"] },
        },
      ],
    };
    const { queue } = derive([], dispatch, emptyInbox);
    expect(queue[0].admission).toEqual({
      ok: false,
      reasons: ["max_attempts", "dispatch_blocked"],
    });
  });
});

describe("planDocSpots (TE-0003)", () => {
  const MEM = 60_000;
  const card = (id: string, x: number, y: number, loc = "dev") => ({ id, x, y, loc });
  const kinds = (plan: ReturnType<typeof planDocSpots>) => plan.cards.map((a) => a.kind);

  it("two renders with the same data and two cards of one task id start no flight", () => {
    const first = planDocSpots(new Map(), [card("TE-1", 0, 0, "dev"), card("TE-1", 500, 0, "rev")], [], 1000, MEM);
    // the first card owns the spot; the second owns nothing
    expect(first.next.get("TE-1")).toMatchObject({ x: 0, y: 0, loc: "dev" });
    const second = planDocSpots(first.next, [card("TE-1", 0, 0, "dev"), card("TE-1", 500, 0, "rev")], [], 2000, MEM);
    expect(kinds(second)).toEqual(["none", "none"]);
    expect(second.counterFlies).toEqual([]);
    expect(second.vanishes).toEqual([]);
  });

  it("a card still flies one time when its task moves from the dispatch queue to a desk", () => {
    const prev = new Map([["TE-1", { x: 10, y: 10, loc: "front", hidden: true, node: {}, at: 1 }]]);
    const plan = planDocSpots(prev, [card("TE-1", 200, 50, "seatA")], [], 2, MEM);
    expect(kinds(plan)).toEqual(["fly"]);
    expect(plan.cards[0].from).toMatchObject({ x: 10, y: 10, loc: "front", hidden: true });
  });

  it("a card still flies one time when its task moves from one desk to a different desk", () => {
    const prev = new Map([["TE-1", { x: 0, y: 0, loc: "dev", node: {}, at: 1 }]]);
    const plan = planDocSpots(prev, [card("TE-1", 400, 0, "rev")], [], 2, MEM);
    expect(kinds(plan)).toEqual(["fly"]);
  });

  it("a card that moves inside one tray slides instead of flying", () => {
    const prev = new Map([["TE-1", { x: 0, y: 0, loc: "dev", node: {}, at: 1 }]]);
    const plan = planDocSpots(prev, [card("TE-1", 30, 4, "dev")], [], 2, MEM);
    expect(kinds(plan)).toEqual(["slide"]);
  });
});

describe("dispatchMood (TE-0239)", () => {
  const dsp = (over: Record<string, unknown>) => ({
    enabled: true,
    paused: null,
    online_issues: 0,
    max_issues: 3,
    ...over,
  });

  it("is off whenever the dispatcher is disabled, whatever the rest says", () => {
    expect(dispatchMood({ enabled: false }, 0)).toBe("off");
    expect(dispatchMood({ enabled: false, paused: "freeze", online_issues: 3, max_issues: 3 }, 4)).toBe("off");
    expect(dispatchMood(undefined, 0)).toBe("off");
  });

  it("is paused when paused holds a value — an empty string still counts", () => {
    expect(dispatchMood(dsp({ paused: "deploy freeze", online_issues: 1 }), 1)).toBe("paused");
    expect(dispatchMood(dsp({ paused: "" }), 0)).toBe("paused");
  });

  it("is idle when nothing is online and the queue is empty — why_idle is its reason", () => {
    expect(dispatchMood(dsp(), 0)).toBe("idle");
    expect(dispatchMood(dsp({ why_idle: "no_match" }), 0)).toBe("idle");
    expect(dispatchMood(dsp({ why_idle: "no_agents" }), 0)).toBe("idle");
  });

  it("is steady under two-thirds — and while matched work waits for a live slot", () => {
    expect(dispatchMood(dsp({ online_issues: 1 }), 0)).toBe("steady");
    expect(dispatchMood(dsp({ online_issues: 1 }), 2)).toBe("steady");
    // nothing live yet but the queue is not empty — not idle, still calm
    expect(dispatchMood(dsp(), 2)).toBe("steady");
  });

  it("is busy at two-thirds of capacity and maxed at full", () => {
    expect(dispatchMood(dsp({ online_issues: 2 }), 0)).toBe("busy");
    expect(dispatchMood(dsp({ online_issues: 2 }), 4)).toBe("busy");
    expect(dispatchMood(dsp({ online_issues: 3 }), 0)).toBe("maxed");
    expect(dispatchMood(dsp({ online_issues: 5 }), 0)).toBe("maxed");
  });

  it("falls back to max_sessions when max_issues is absent, and never divides by zero", () => {
    expect(dispatchMood(dsp({ max_issues: undefined, max_sessions: 2, online_issues: 2 }), 0)).toBe("maxed");
    expect(dispatchMood(dsp({ max_issues: 0, online_issues: 0 }), 0)).toBe("idle");
  });
});

describe("seatLoad (TE-0240)", () => {
  it("reads an empty holding as free standby", () => {
    expect(seatLoad([])).toBe("free");
    expect(seatLoad(undefined)).toBe("free");
  });

  it("reads one light-tier item as light", () => {
    expect(seatLoad(["light"])).toBe("light");
    expect(seatLoad([{ tier: "light" }])).toBe("light");
  });

  it("reads standard-tier work as steady", () => {
    expect(seatLoad(["standard"])).toBe("steady");
    expect(seatLoad([{ tier: "standard" }])).toBe("steady");
  });

  it("reads a heavy tier — or two-plus items — as heavy", () => {
    expect(seatLoad(["heavy"])).toBe("heavy");
    expect(seatLoad(["light", "standard"])).toBe("heavy");
    expect(seatLoad(["light", "light"])).toBe("heavy");
    expect(seatLoad([{ tier: "light" }, { tier: "heavy" }])).toBe("heavy");
  });

  it("reads an unknown or missing tier as standard", () => {
    expect(seatLoad([undefined])).toBe("steady");
    expect(seatLoad([{ tier: undefined }])).toBe("steady");
    expect(seatLoad(["weird"])).toBe("steady");
  });
});

describe("seatMood (TE-0240)", () => {
  it("wears no mood on a gone or fading seat, whatever the tray held", () => {
    expect(seatMood("coder", true, false, ["heavy"])).toBe(null);
    expect(seatMood("coder", false, true, ["heavy", "light"])).toBe(null);
    expect(seatMood("coder", true, false, [])).toBe(null);
  });

  it("wears no mood on planner, ops and reviewer seats", () => {
    for (const kind of ["planner", "ops", "reviewer"]) {
      expect(seatMood(kind, false, false, ["heavy"])).toBe(null);
    }
  });

  it("keeps the mood on a live coder seat — quiet still composes on top", () => {
    expect(seatMood("coder", false, false, [])).toBe("free");
    expect(seatMood("coder", false, false, ["heavy"])).toBe("heavy");
  });
});

describe("mood styles compose with presence (TE-0240)", () => {
  it("guards every mood motion or opacity rule against of-quiet, of-gone and of-vanish", () => {
    const css = readFileSync(join(here, "../web/teamengage.css"), "utf8");
    const moodRules = css.match(/\.of-seat\.of-mood-[^{]+\{[^}]*\}/g) ?? [];
    const motion = moodRules.filter((r) => /animation|opacity|filter/.test(r));
    expect(motion.length).toBeGreaterThan(0);
    for (const rule of motion) {
      expect(rule).toContain(":not(.of-quiet)");
      expect(rule).toContain(":not(.of-gone)");
      expect(rule).toContain(":not(.of-vanish)");
    }
  });
});

describe("seat card layout (TE-0464)", () => {
  it("the desk card never overlaps the projector disc", () => {
    const css = readFileSync(join(here, "../web/teamengage.css"), "utf8");
    const card = /\.of-deskcard\s*\{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(card).not.toMatch(/margin-top:\s*-\d/);
  });

  it("tray chips grow to fill the tray width — fan trays keep the overlap", () => {
    const css = readFileSync(join(here, "../web/teamengage.css"), "utf8");
    expect(css).toMatch(/\.of-tray:not\(\.of-fan\) \.of-docwrap\s*\{[^}]*flex:\s*1/);
    // the fan overlap margins still apply inside fan trays only
    expect(css).toMatch(/\.of-tray\.of-fan \.of-doc\s*\{\s*margin-left:\s*-\d/);
  });
});

describe("team summary tiles", () => {
  it("keeps the pipeline and health tiles in one wrapping row", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    const start = app.indexOf("const TeamSummary =");
    const end = app.indexOf("const Team =", start);
    const summary = app.slice(start, end);
    expect((summary.match(/<div class="sum-tiles"/g) ?? [])).toHaveLength(1);
    expect(summary.indexOf("${tiles.map(")).toBeLessThan(summary.indexOf("${health.map("));
    expect(summary).not.toContain('class="sum-tiles sum-health"');
  });
});

describe("seat agent chip layout (TE-0596)", () => {
  it("puts the model chip on a second row after the agent and machine row", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    const start = app.indexOf("const Seat =");
    const end = app.indexOf("// a room's floor log", start);
    const seat = app.slice(start, end);
    const who = /<div class="of-who">[\s\S]*?<\/div>/.exec(seat)?.[0] ?? "";
    expect(who).toContain("of-nm");
    expect(who).toContain("of-lb");
    expect(who).toContain("text-bg-info");
    expect(who).not.toContain("of-model");
    expect(seat).toContain('<div class="of-modelrow"><span class="of-model">');
  });

  it("keeps long names, the mail badge and the model chip inside the card", () => {
    const css = readFileSync(join(here, "../web/teamengage.css"), "utf8");
    expect(css).toMatch(/\.of-modelrow\s*\{[^}]*justify-content:\s*flex-end/);
    expect(css).toMatch(/\.of-modelrow \.of-model\s*\{[^}]*max-width:\s*100%[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.of-who \.of-nm\s*\{[^}]*min-width:\s*0[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.of-who \.badge\s*\{[^}]*flex:\s*none/);
  });
});

describe("seatReviewing (TE-0241)", () => {
  it("is true only for a reviewer seat holding a review-mode card", () => {
    expect(seatReviewing("reviewer", [{ id: "GL-1", mode: "review" }])).toBe(true);
    expect(seatReviewing("reviewer", [{ id: "GL-1", mode: "work" }])).toBe(false);
    expect(seatReviewing("reviewer", [])).toBe(false);
    expect(seatReviewing("reviewer", undefined)).toBe(false);
  });

  it("is never true on coder, planner or ops seats", () => {
    for (const kind of ["coder", "planner", "ops"]) {
      expect(seatReviewing(kind, [{ id: "GL-1", mode: "review" }])).toBe(false);
    }
  });
});

describe("verdictMarks (TE-0241)", () => {
  const now = Date.parse("2026-11-25T12:00:00.000Z");
  const ev = (over: Record<string, unknown>) => ({
    ts: "2026-11-25T11:59:58.000Z",
    actor: "claude-review@desktop#77d1",
    session: "claude-review@desktop#77d1",
    item: "GL-0213",
    action: "review",
    note: "ok",
    ...over,
  });

  it("marks the reviewing session ok or issues off the note prefix", () => {
    const m = verdictMarks([ev({}), ev({ note: "issues: restart counter" })], now);
    expect(m.get("claude-review@desktop#77d1")).toEqual({ ok: false, at: Date.parse("2026-11-25T11:59:58.000Z") });
    const ok = verdictMarks([ev({ note: "ok: looks right" })], now);
    expect(ok.get("claude-review@desktop#77d1")?.ok).toBe(true);
  });

  it("keeps only events inside the window and the newest one per session", () => {
    const older = ev({ ts: "2026-11-25T11:59:56.000Z", note: "issues" });
    const fresh = ev({ ts: "2026-11-25T11:59:59.000Z", note: "ok" });
    const m = verdictMarks([older, fresh], now);
    expect(m.get("claude-review@desktop#77d1")?.ok).toBe(true);
    const old = verdictMarks([ev({ ts: "2026-11-25T11:59:40.000Z" })], now);
    expect(old.size).toBe(0);
  });

  it("ignores non-review actions, a human send-back and sessions it cannot name", () => {
    const m = verdictMarks(
      [
        ev({ action: "submit" }),
        ev({ actor: "human", session: undefined }),
        ev({ actor: undefined, session: undefined }),
        ev({ ts: "not a date" }),
      ],
      now,
    );
    expect(m.size).toBe(0);
  });
});

describe("feed", () => {
  it("routes lines to rev, you or dev and sorts oldest first", () => {
    const dispatchEvents = [
      { kind: "dispatch_start", at: "2026-11-24T09:06:00.000Z", data: { id: "WC-0118", mode: "work", role: "coder" } },
    ];
    const historyEvents = [
      { ts: "2026-11-24T09:10:00.000Z", actor: "human", session: "human", item: "GL-0212", action: "accept", from: "in_review", to: "done" },
      { ts: "2026-11-24T09:00:00.000Z", actor: "devin-review@desktop#11aa", session: "devin-review@desktop#11aa", item: "GL-0212", action: "review", note: "ok: tests pass" },
    ];
    const sessions = [session({ id: "devin-review@desktop#11aa", role: "reviewer" })];
    const lines = feed(dispatchEvents, historyEvents, sessions);
    expect(lines.map((l) => [l.id, l.room])).toEqual([
      ["GL-0212", "rev"],
      ["WC-0118", "dev"],
      ["GL-0212", "you"],
    ]);
    expect(lines.map((l) => l.at)).toEqual([...lines.map((l) => l.at)].sort());
    expect(lines[0].note).toBe("ok");
    expect(lines[2].note).toBe("→ done");
  });

  it("routes a reviewer-role dispatch event to rev", () => {
    const dispatchEvents = [
      { kind: "dispatch_start", at: "2026-11-24T09:03:00.000Z", data: { id: "GL-0213", mode: "review", role: "reviewer" } },
    ];
    const lines = feed(dispatchEvents, [], []);
    expect(lines).toEqual([
      { at: "2026-11-24T09:03:00.000Z", kind: "dispatch_start", id: "GL-0213", mode: "review", room: "rev", role: "reviewer" },
    ]);
  });

  it("carries the resolved kind on each line — a planner stays in room dev (TE-0233)", () => {
    const sessions = [
      session({ id: "planner-1@m#1", role: "planner", agent: "planner-1" }),
      session({ id: "ops-1@m#2", role: undefined, agent: "ops-1" }),
    ];
    const historyEvents = [
      { ts: "2026-11-24T09:00:00.000Z", actor: "planner-1@m#1", session: "planner-1@m#1", item: "TE-0233", action: "log", note: "drafting" },
      { ts: "2026-11-24T09:01:00.000Z", actor: "ops-1@m#2", session: "ops-1@m#2", item: "TE-0233", action: "log", note: "deploying" },
      { ts: "2026-11-24T09:02:00.000Z", actor: "human", session: "human", item: "TE-0233", action: "accept", from: "in_review", to: "done" },
    ];
    const lines = feed([], historyEvents, sessions);
    expect(lines.map((l) => [l.room, l.role])).toEqual([
      ["dev", "planner"],
      ["dev", "ops"],
      ["you", undefined],
    ]);
  });
});

describe("isReviewerSession", () => {
  it("lets a set role decide", () => {
    expect(isReviewerSession(session({ role: "reviewer" }))).toBe(true);
    expect(isReviewerSession(session({ role: "coder", agent: "lens-review", label: "review" }))).toBe(false);
  });

  it("counts a session with no role as a reviewer by its label or agent name", () => {
    expect(isReviewerSession(session({ role: undefined, agent: "lens-quick-review", label: "review" }))).toBe(true);
    expect(isReviewerSession(session({ role: undefined, agent: "claude", label: "review" }))).toBe(true);
    expect(isReviewerSession(session({ role: undefined, agent: "lens-deep-review", label: "GL-0212" }))).toBe(true);
    expect(isReviewerSession(session({ role: undefined, agent: "forge", label: "GL-0212" }))).toBe(false);
    expect(isReviewerSession(undefined)).toBe(false);
  });

  it("puts the history events of a role-less reviewer in room rev", () => {
    const sessions = [session({ id: "lens-quick-review@m#1", role: undefined, agent: "lens-quick-review", label: "review" })];
    const lines = feed([], [{ ts: "2026-11-24T09:00:00.000Z", actor: "lens-quick-review@m#1", session: "lens-quick-review@m#1", item: "GL-0212", action: "log", note: "read the diff" }], sessions);
    expect(lines[0].room).toBe("rev");
  });
});

describe("goneChair (TE-0635)", () => {
  const GONE = Date.parse("2026-12-07T10:00:00.000Z");
  const fail = (id: string, at: string) => ({
    kind: "dispatch_fail",
    at,
    data: { id, role: "coder", failures: 1, error: "exit 1" },
  });

  it("a session that left clean keeps no chair — it fades after the fly beat", () => {
    expect(goneChair(session({ holding: [] }), [], GONE)).toBe(null);
    expect(
      goneChair(
        session({ holding: [] }),
        [{ kind: "dispatch_start", at: "2026-12-07T09:59:00.000Z", data: { id: "GL-0001" } }],
        GONE,
      ),
    ).toBe(null);
  });

  it("a session that left holding a claim keeps its chair until the claim clears", () => {
    const s = session({ holding: ["GL-0100", "GL-0101"] });
    // still claimed by this session — the chair stays, naming what it holds
    expect(goneChair(s, [], GONE, () => ({ holder: s.id }))).toEqual({
      why: "holding",
      ids: ["GL-0100", "GL-0101"],
    });
    // the claim was released — the item is known and carries no claim of ours
    expect(goneChair(s, [], GONE, () => null)).toBe(null);
    expect(goneChair(s, [], GONE, () => ({ holder: "other@machine#9999" }))).toBe(null);
    // a claim the item list cannot see cannot be verified — the watch stays
    expect(goneChair(s, [], GONE, () => undefined)).toEqual({
      why: "holding",
      ids: ["GL-0100", "GL-0101"],
    });
    // no claimOf at all — every held id counts as still held
    expect(goneChair(s, [], GONE)).toEqual({ why: "holding", ids: ["GL-0100", "GL-0101"] });
  });

  it("a session whose dispatch run failed keeps its chair as 'run failed'", () => {
    const s = session({ label: "GL-0200", holding: [] });
    // the fail lands a beat after the session's last poll — inside the window
    expect(goneChair(s, [fail("GL-0200", "2026-12-07T10:00:05.000Z")], GONE)).toEqual({ why: "dispatch_fail" });
    expect(goneChair(s, [fail("GL-0200", "2026-12-07T09:59:45.000Z")], GONE)).toEqual({ why: "dispatch_fail" });
    // a fail for another item does not count
    expect(goneChair(s, [fail("GL-9999", "2026-12-07T10:00:05.000Z")], GONE)).toBe(null);
    // an old fail belongs to an earlier run of the same item
    expect(goneChair(s, [fail("GL-0200", "2026-12-07T09:00:00.000Z")], GONE)).toBe(null);
    // a fail this much later belongs to a newer run
    expect(goneChair(s, [fail("GL-0200", "2026-12-07T10:05:00.000Z")], GONE)).toBe(null);
    // a session with no label has no run to fail
    expect(goneChair(session({ label: undefined, holding: [] }), [fail("GL-0200", "2026-12-07T10:00:05.000Z")], GONE)).toBe(null);
    // a held claim outranks a failed run — the chair names the orphan claim
    const h = session({ label: "GL-0200", holding: ["GL-0200"] });
    expect(goneChair(h, [fail("GL-0200", "2026-12-07T10:00:05.000Z")], GONE)).toEqual({
      why: "holding",
      ids: ["GL-0200"],
    });
  });

  it("the seat shows a real age, a held claim and a failed run — never '0d'", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    const start = app.indexOf("const Seat =");
    const end = app.indexOf("// a room's floor log", start);
    const seat = app.slice(start, end);
    // gone is an epoch ms — ago() needs an ISO string or it prints '0d'
    expect(seat).toContain("ago(new Date(gone).toISOString())");
    expect(seat).not.toMatch(/ago\(gone\)/);
    expect(seat).toContain("left holding");
    expect(seat).toContain("run failed");
  });
});

describe("sweepGone (TE-0635)", () => {
  const T0 = Date.parse("2026-12-07T10:00:00.000Z");
  const LEFT = OFFICE_LEFT_MS;
  const GONE = OFFICE_GONE_MS;

  it("a clean departure fades once the fly beat passes — driven by the clock, not events", () => {
    const known = new Map();
    const s = session({ id: "devin@m#1", holding: [] });
    sweepGone(known, [s], [], undefined, T0);
    // the session is gone — the chair's clock starts at this poll
    const first = sweepGone(known, [], [], undefined, T0 + 1000);
    expect(first.changed).toBe(true);
    expect(known.get(s.id).gone).toBe(T0 + 1000);
    // inside the beat the chair stays
    let r = sweepGone(known, [], [], undefined, T0 + 1000 + LEFT - 1);
    expect(known.get(s.id).fading).toBe(false);
    expect(r.fading).toEqual([]);
    // past it the chair starts its vanish — no event needed, the sweep clock drives it
    r = sweepGone(known, [], [], undefined, T0 + 1000 + LEFT + 1);
    expect(r.fading).toEqual([s.id]);
    expect(known.get(s.id).fading).toBe(true);
    expect(r.changed).toBe(true);
  });

  it("a held claim keeps the chair for the long bound, then fades", () => {
    const known = new Map();
    const s = session({ id: "devin@m#2", holding: ["GL-0100"] });
    const claimOf = () => ({ holder: s.id });
    sweepGone(known, [s], [], claimOf, T0);
    sweepGone(known, [], [], claimOf, T0 + 1000);
    // past the short beat the kept chair stays and names what it holds
    let r = sweepGone(known, [], [], claimOf, T0 + 1000 + LEFT + 1);
    expect(known.get(s.id).fading).toBe(false);
    expect(r.fading).toEqual([]);
    expect(known.get(s.id).keep).toEqual({ why: "holding", ids: ["GL-0100"] });
    // the long bound passes — the chair fades
    r = sweepGone(known, [], [], claimOf, T0 + 1000 + GONE + 1);
    expect(r.fading).toEqual([s.id]);
    expect(known.get(s.id).fading).toBe(true);
  });

  it("a released claim drops the kept chair to the short rule at the next poll", () => {
    const known = new Map();
    const s = session({ id: "devin@m#3", holding: ["GL-0100"] });
    sweepGone(known, [s], [], () => ({ holder: s.id }), T0);
    sweepGone(known, [], [], () => ({ holder: s.id }), T0 + 1000);
    // the claim is released — the next sweep re-reads it and the chair fades
    const r = sweepGone(known, [], [], () => null, T0 + 1000 + LEFT + 1);
    expect(known.get(s.id).keep).toBe(null);
    expect(r.fading).toEqual([s.id]);
  });

  it("a dispatch_fail evicted from the daemon window still keeps the chair", () => {
    const known = new Map();
    const failLog = new Map();
    const s = session({ id: "devin@m#4", label: "GL-0200", holding: [] });
    const events = [
      { kind: "dispatch_fail", at: "2026-12-07T10:00:05.000Z", data: { id: "GL-0200" } },
    ];
    // the fail lands while the session is still live — the log remembers it
    sweepGone(known, [s], events, undefined, T0, failLog);
    // the session leaves and later polls see an empty window — the remembered fail still counts
    sweepGone(known, [], [], undefined, T0 + 1000, failLog);
    const e = known.get(s.id);
    expect(e.keep).toEqual({ why: "dispatch_fail" });
    // the kept chair holds for the long bound, not the fly beat
    const r = sweepGone(known, [], [], undefined, T0 + 1000 + LEFT + 1, failLog);
    expect(known.get(s.id).fading).toBe(false);
    expect(r.fading).toEqual([]);
  });

  it("a session that comes back live resets its chair state", () => {
    const known = new Map();
    const s = session({ id: "devin@m#5", holding: [] });
    sweepGone(known, [s], [], undefined, T0);
    sweepGone(known, [], [], undefined, T0 + 1000);
    sweepGone(known, [s], [], undefined, T0 + 2000);
    const e = known.get(s.id);
    expect(e.gone).toBe(0);
    expect(e.fading).toBe(false);
    expect(e.keep).toBe(null);
  });

  it("the floor wires the sweep to a timer and the remembered fail log", () => {
    const app = readFileSync(join(here, "../web/app.js"), "utf8");
    const start = app.indexOf("const OpsFloor =");
    const end = app.indexOf("// FLIP after every commit", start);
    const floor = app.slice(start, end);
    expect(floor).toContain("sweepGone(");
    expect(floor).toContain("OFFICE_CHECK_MS");
    expect(floor).toContain("failLog");
  });
});

describe("goneFailEvents (TE-0635)", () => {
  it("remembers the newest dispatch_fail per run label across window evictions", () => {
    const failLog = new Map();
    const fail = (id: string, at: string) => ({
      kind: "dispatch_fail",
      at,
      data: { id },
    });
    goneFailEvents(failLog, [fail("GL-0001", "2026-12-07T10:00:00.000Z"), { kind: "dispatch_start", at: "x", data: { id: "GL-0002" } }]);
    // the window evicted the fail — the log still returns it
    const events = goneFailEvents(failLog, [{ kind: "dispatch_start", at: "y", data: { id: "GL-0003" } }]);
    expect(events).toHaveLength(1);
    expect(events[0].data.id).toBe("GL-0001");
    // a newer fail for the same label replaces the old one
    goneFailEvents(failLog, [fail("GL-0001", "2026-12-07T11:00:00.000Z")]);
    const again = goneFailEvents(failLog, []);
    expect(again).toHaveLength(1);
    expect(again[0].at).toBe("2026-12-07T11:00:00.000Z");
  });
});

describe("sessionKind (TE-0233)", () => {
  it("lets a set role decide", () => {
    expect(sessionKind(session({ role: "reviewer" }))).toBe("reviewer");
    expect(sessionKind(session({ role: "planner" }))).toBe("planner");
    expect(sessionKind(session({ role: "ops" }))).toBe("ops");
    expect(sessionKind(session({ role: "coder", agent: "planner-1", label: "plan" }))).toBe("coder");
  });

  it("falls back to label, then agent, when no role is set", () => {
    expect(sessionKind(session({ role: undefined, label: "plan", agent: "claude" }))).toBe("planner");
    expect(sessionKind(session({ role: undefined, label: "TE-0233", agent: "planner-1" }))).toBe("planner");
    expect(sessionKind(session({ role: undefined, label: "ops", agent: "devin" }))).toBe("ops");
    expect(sessionKind(session({ role: undefined, label: "TE-0233", agent: "ops-runner" }))).toBe("ops");
    expect(sessionKind(session({ role: undefined, label: "review", agent: "claude" }))).toBe("reviewer");
    expect(sessionKind(session({ role: undefined, agent: "lens-quick-review", label: "GL-0212" }))).toBe("reviewer");
  });

  it("reads plain agents and words like devops as coders", () => {
    expect(sessionKind(session({ role: undefined, agent: "devops", label: "GL-0212" }))).toBe("coder");
    expect(sessionKind(session({ role: undefined, agent: "forge", label: "GL-0212" }))).toBe("coder");
    expect(sessionKind(undefined)).toBe("coder");
  });
});

// TE-0690 — the My desk tab's pure row/tab/scope logic
describe("teamTab (TE-0690 / TEO-0024)", () => {
  it("opens the desk and the stewards tab only on their exact names", () => {
    expect(teamTab("desk")).toBe("desk");
    expect(teamTab("stewards")).toBe("stewards");
    expect(teamTab("floor")).toBe("floor");
    expect(teamTab(null)).toBe("floor");
    expect(teamTab(undefined)).toBe("floor");
    expect(teamTab("Desk")).toBe("floor");
    expect(teamTab("Stewards")).toBe("floor");
  });
});

describe("fixed steward desks (TEO-0011)", () => {
  const mandateRow = (slot: string, over: Record<string, unknown> = {}) => ({
    id: `M-${slot}`,
    fixed: slot,
    state: "active",
    scope: "",
    powers: [],
    ...over,
  });
  const dispatchRow = (slot: string, over: Record<string, unknown> = {}) => ({
    id: `M-${slot}`,
    slot,
    state: "active",
    scope: "WS-0001",
    powers: ["answer"],
    off: false,
    run: null,
    ...over,
  });

  it("always returns the light, full and custom slots in order, with the dispatch row's run", () => {
    const rows = fixedStewardRows(
      [mandateRow("custom", { id: "M-old", scope: "WS-0002" })],
      [dispatchRow("custom", { id: "M-live", run: { id: "run-1", items: ["WS-0002"], pid: 1, started_at: "2026-12-23T10:00:00.000Z" } })],
    );
    expect(rows.map((row) => row.slot)).toEqual(FIXED_STEWARD_SLOTS);
    expect(rows.map((row) => row.slot)).toEqual(["light", "full", "custom"]);
    expect(rows[2].id).toBe("M-live");
    expect(rows[2].run?.id).toBe("run-1");
    expect(rows[0].off).toBe(true);
    expect(fixedStewardActiveCount(rows)).toBe(1);
  });

  it("counts the pile from the preview count and shows only five slabs before +N", () => {
    const pile = stewardPile({ count: 8, ids: ["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005", "WS-0006", "WS-0007", "WS-0008"] });
    expect(pile.count).toBe(8);
    expect(pile.ids).toEqual(["WS-0001", "WS-0002", "WS-0003", "WS-0004", "WS-0005"]);
    expect(pile.more).toBe(3);
    expect(stewardPile({ count: 2, ids: ["WS-0001", "WS-0002"] }).more).toBe(0);
    expect(stewardPile(null).count).toBe(0);
  });

  it("derives working for light, reviewing for full and idle off for custom", () => {
    const items = [
      { id: "WS-0001", status: "waiting" },
      { id: "WS-0002", status: "in_review" },
    ];
    const isReview = (status: string | undefined) => status === "in_review";
    const light = dispatchRow("light", { scope: "WS-0001", run: { id: "r-light", items: ["WS-0001"], pid: 1, started_at: "2026-12-23T10:00:00.000Z" } });
    const full = dispatchRow("full", { scope: "WS-0002", run: { id: "r-full", items: ["WS-0002"], pid: 2, started_at: "2026-12-23T10:00:00.000Z" } });
    const custom = dispatchRow("custom", { scope: "", off: true });
    expect(fixedStewardState(light, items, isReview)).toBe("working");
    expect(fixedStewardState(full, items, isReview)).toBe("reviewing");
    expect(fixedStewardState(custom, items, isReview)).toBe("idle");
    expect(fixedStewardState({ ...light, state: "paused" }, items, isReview)).toBe("idle");
  });

  it("keeps the amend move sentence verbatim and falls back when no item moved", () => {
    const result = {
      moves: [
        { item: "TE-0890", from: "light", to: "full", message: "moved TE-0890 from light to full" },
        { item: "TE-0891", from: "custom", to: "full", message: "moved TE-0891 from custom to full" },
      ],
    };
    expect(stewardApplyMessage(result, "filter applied")).toBe("moved TE-0890 from light to full; moved TE-0891 from custom to full");
    expect(stewardApplyMessage({ moves: [] }, "filter applied")).toBe("filter applied");
  });

  it("reads the refusal item list out of the API client's error text", () => {
    const body = {
      error: "VALIDATION",
      message: "mandate amend refused — TE-0890 is covered by light",
      details: {
        refusals: [
          { item: "TE-0890", steward: "light", message: "TE-0890 is covered by light" },
          { item: "TE-0891", steward: "custom", message: "TE-0891 is covered by custom" },
        ],
      },
    };
    const err = new Error(`400 ${JSON.stringify(body)}`);
    expect(stewardAmendRefusals(err).map((row) => row.item)).toEqual(["TE-0890", "TE-0891"]);
    expect(stewardAmendRefusals(new Error("400 plain failure"))).toEqual([]);
  });

  it("groups amend refusals by steward and keeps only capped example ids", () => {
    const refusals = [
      { item: "SE-0001", steward: "full" },
      { item: "SE-0002", steward: "full" },
      { item: "SE-0003", steward: "full" },
      { item: "SE-0004", steward: "full" },
      { item: "SE-0001", steward: "full" },
      { item: "SE-0001", steward: "light" },
    ];
    expect(stewardRefusalGroups(refusals, 2)).toEqual({
      total: 4,
      groups: [
        { steward: "full", count: 4, examples: ["SE-0001", "SE-0002"], more: 2 },
        { steward: "light", count: 1, examples: ["SE-0001"], more: 0 },
      ],
    });
    expect(stewardRefusalGroups([], 2)).toEqual({ total: 0, groups: [] });
  });

  it("keeps the mandate audit fields when the live dispatch row wins", () => {
    const history = [{ field: "scope", old_value: "", new_value: "WS-0001", actor: { session: "human", machine: "test" }, at: "2026-12-24T09:00:00.000Z" }];
    const rows = fixedStewardRows(
      [mandateRow("light", { history })],
      [dispatchRow("light", { id: "M-live" })],
    );
    expect(rows[0].id).toBe("M-live");
    expect(rows[0].history).toEqual(history);
  });

  it("derives the floor strip states in desk order", () => {
    const items = [{ id: "WS-0002", status: "in_review" }];
    const isReview = (status: string | undefined) => status === "in_review";
    const run = (items: string[]) => ({ id: "run-1", items, pid: 1, started_at: "2026-12-24T10:00:00.000Z" });
    const strip = fixedStewardStrip(
      [
        dispatchRow("custom", { scope: "", off: true }),
        dispatchRow("light", { state: "paused" }),
        dispatchRow("full", { scope: "WS-0002", run: run(["WS-0002"]) }),
      ],
      items,
      isReview,
    );
    expect(strip).toEqual([
      { slot: "light", state: "paused", items: 0 },
      { slot: "full", state: "reviewing", items: 1 },
      { slot: "custom", state: "off", items: 0 },
    ]);
  });

  it("gives off and pause precedence over a live run and reads no run as standby", () => {
    const run = { id: "run-1", items: ["WS-0001"], pid: 1, started_at: "2026-12-24T10:00:00.000Z" };
    const precedence = fixedStewardStrip(
      [
        dispatchRow("light", { state: "paused", scope: "WS-0001", run }),
        dispatchRow("full", { scope: "", off: true, run }),
        dispatchRow("custom", { scope: "WS-0001", run }),
      ],
      [],
      () => false,
    );
    expect(precedence.map((part) => part.state)).toEqual(["paused", "off", "working"]);
    const standby = fixedStewardStrip([dispatchRow("light", { scope: "WS-0001", run: null })], [], () => false);
    expect(standby[0].state).toBe("standby");
  });

  it("marks every light and full power chip locked and leaves the custom chips editable", () => {
    const powers = ["approve", "answer", "accept"];
    const light = stewardPowerChips(dispatchRow("light", { powers: ["answer", "approve"] }), powers);
    expect(light).toEqual([
      { power: "approve", granted: true, locked: true },
      { power: "answer", granted: true, locked: true },
      { power: "accept", granted: false, locked: true },
    ]);
    const custom = stewardPowerChips(dispatchRow("custom", { powers: ["answer"] }), powers);
    expect(custom.every((chip) => !chip.locked)).toBe(true);
    expect(custom.map((chip) => chip.granted)).toEqual([false, true, false]);
  });

  it("builds the desk data: current, empty scope, powers, recent actions and run history", () => {
    const row = dispatchRow("custom", {
      id: "M-custom",
      scope: "",
      off: true,
      powers: ["answer"],
      run: null,
    });
    const events = [
      { kind: "steward_start", at: "2026-12-24T10:00:00.000Z", data: { mandate: "M-custom", run: "steward-M-custom-seat-1", log: "/runs/test/steward-1.log" } },
      { kind: "steward_exit", at: "2026-12-24T10:01:00.000Z", data: { run: "steward-M-custom-seat-1", code: 0 } },
      { kind: "steward_start", at: "2026-12-24T11:00:00.000Z", data: { mandate: "M-custom", run: "steward-M-custom-seat-2", log: "/runs/test/steward-2.log" } },
    ];
    const decisions = [
      { at: "2026-12-24T11:02:00.000Z", item: "WS-0002", mandate: "M-custom", decision: "answer", run: "steward-M-custom-seat-2" },
      { at: "2026-12-24T10:02:00.000Z", item: "WS-0001", mandate: "M-custom", decision: "approve", run: "steward-M-custom-seat-1" },
      { at: "2026-12-24T10:03:00.000Z", item: "WS-0003", mandate: "M-light", decision: "answer", run: "steward-M-light-seat-1" },
    ];
    const desk = stewardDeskModel(row, [], () => false, events, decisions, ["answer", "approve"]);
    expect(desk.current).toBeNull();
    expect(desk.scopeEmpty).toBe(true);
    expect(desk.state).toBe("off");
    expect(desk.powers.map((chip) => chip.power)).toEqual(["answer", "approve"]);
    expect(desk.actions.map((action) => action.item)).toEqual(["WS-0002", "WS-0001"]);
    expect(desk.runs.map((run) => run.run)).toEqual(["steward-M-custom-seat-2", "steward-M-custom-seat-1"]);
    expect(desk.runs[0].state).toBe("live");
    expect(desk.runs[1].state).toBe("exited");
    expect(desk.runs[1].decisions).toBe(1);
  });

  it("keeps the newest steward run first and caps the run history", () => {
    const events = [
      { kind: "steward_start", at: "2026-12-24T09:00:00.000Z", data: { mandate: "M-light", run: "run-1" } },
      { kind: "steward_exit", at: "2026-12-24T09:05:00.000Z", data: { run: "run-1", code: 0 } },
      { kind: "steward_start", at: "2026-12-24T10:00:00.000Z", data: { mandate: "M-light", run: "run-2" } },
      { kind: "steward_start", at: "2026-12-24T11:00:00.000Z", data: { mandate: "M-light", run: "run-3" } },
    ];
    const history = stewardRunHistory(events, "M-light", [], 2);
    expect(history.map((run) => run.run)).toEqual(["run-3", "run-2"]);
    expect(stewardRun(events, "M-light", [])?.run).toBe("run-3");
    expect(stewardRunHistory(events, "M-other", [], 2)).toEqual([]);
  });

  it("filters recent actions to their mandate and caps them", () => {
    const decisions = [1, 2, 3, 4].map((n) => ({ item: `WS-000${n}`, mandate: n === 3 ? "M-other" : "M-custom" }));
    expect(stewardRecentActions(decisions, "M-custom", 2).map((row) => row.item)).toEqual(["WS-0001", "WS-0002"]);
    expect(stewardRecentActions(decisions, "M-custom", 0)).toEqual([]);
  });
});

describe("fixedStewardSummary (TEO-0023)", () => {
  const row = (slot: string, over: Record<string, unknown> = {}) => ({
    id: `M-${slot}`,
    slot,
    state: "active",
    scope: "WS-0001",
    powers: [],
    off: false,
    run: null,
    ...over,
  });
  const run = (items: string[]) => ({ id: `run-${items.length}`, items, pid: 1, started_at: "2026-12-24T10:00:00.000Z" });
  const isReview = (status: string | undefined) => status === "in_review";

  it("puts a working steward first and carries the example's three states", () => {
    const summary = fixedStewardSummary(
      [
        row("light"),
        row("full", { scope: "", off: true }),
        row("custom", { run: run(["WS-0001", "WS-0002", "WS-0003"]) }),
      ],
      [],
      isReview,
    );
    expect(summary).toEqual([
      { slot: "custom", state: "working", items: 3 },
      { slot: "light", state: "standby", items: 0 },
      { slot: "full", state: "off", items: 0 },
    ]);
  });

  it("keeps reviewing, paused and off as separate states", () => {
    const items = [{ id: "WS-0002", status: "in_review" }];
    const summary = fixedStewardSummary(
      [
        row("light", { state: "paused" }),
        row("full", { scope: "WS-0002", run: run(["WS-0002"]) }),
        row("custom", { scope: "", off: true, run: run(["WS-0001"]) }),
      ],
      items,
      isReview,
    );
    expect(summary).toEqual([
      { slot: "full", state: "reviewing", items: 1 },
      { slot: "light", state: "paused", items: 0 },
      { slot: "custom", state: "off", items: 1 },
    ]);
  });

  it("never admits a one-off mandate row into the summary", () => {
    const summary = fixedStewardSummary(
      [
        row("light"),
        { id: "M-legacy", state: "active", scope: "*", powers: [], run: run(["WS-0001"]) },
      ],
      [],
      isReview,
    );
    expect(summary.map((part) => part.slot)).toEqual(["light", "full", "custom"]);
    expect(summary.some((part) => part.slot === undefined)).toBe(false);
  });
});

describe("deskRows (TE-0690)", () => {
  const items = [
    { id: "GL-0001", title: "q1", claim: { holder: "devin@desktop#9" }, created: "2026-12-01T08:00:00.000Z" },
    { id: "GL-0002", title: "ok review", ai_review: { verdict: "ok" }, updated: "2026-12-01T09:00:00.000Z" },
    { id: "GL-0003", title: "bad review", ai_review: { verdict: "issues" }, updated: "2026-12-01T10:00:00.000Z" },
  ];
  const you = [
    { id: "GL-0001", mode: "ask", question: { asked_at: "2026-12-01T08:30:00.000Z" } },
    { id: "GL-0002", mode: "accept", deps: [] },
    { id: "GL-0003", mode: "accept", deps: ["GL-0004"] },
  ];

  it("kinds, titles, ages, blocks and advice", () => {
    const rows = deskRows(you, items, [{ id: "GL-0001", option: "ship it" }], () => undefined);
    expect(rows.map((r) => r.kind)).toEqual(["question", "review_ok", "review_issues"]);
    expect(rows[0].title).toBe("q1");
    expect(rows[0].at).toBe("2026-12-01T08:30:00.000Z");
    expect(rows[0].blocks).toBe("devin");
    expect(rows[0].advice).toBe("ship it");
    expect(rows[1].at).toBe("2026-12-01T09:00:00.000Z");
    expect(rows[1].deps).toEqual([]);
    expect(rows[2].deps).toEqual(["GL-0004"]);
    // a human-held claim blocks nobody; advice rides asks only
    const human = deskRows([{ id: "GL-0001", mode: "ask", question: {} }], [{ ...items[0], claim: { holder: "human" } }], [], undefined);
    expect(human[0].blocks).toBeUndefined();
    expect(rows[1].advice).toBeUndefined();
  });

  it("marks the id a live mandate covers", () => {
    const rows = deskRows(you, items, [], (id) => (id === "GL-0002" ? "M-1" : undefined));
    expect(rows[1].coveredBy).toBe("M-1");
    expect(rows[0].coveredBy).toBeUndefined();
  });
});

describe("deskSort (TE-0690)", () => {
  const rows = [
    { id: "B", kind: "review_ok", at: "2026-12-01T09:00:00.000Z" },
    { id: "C", kind: "question", at: "2026-12-01T07:00:00.000Z" }, // unblocked question → last group
    { id: "A", kind: "question", blocks: "devin", at: "2026-12-01T10:00:00.000Z" },
    { id: "D", kind: "review_issues", at: "2026-12-01T08:00:00.000Z" },
  ];

  it("impact: blocking questions, then review-ok accepts, then the rest — oldest first in each", () => {
    expect(deskSort(rows, "impact").map((r) => r.id)).toEqual(["A", "B", "C", "D"]);
  });

  it("oldest: age alone, and the input array is not touched", () => {
    const copy = [...rows];
    expect(deskSort(rows, "oldest").map((r) => r.id)).toEqual(["C", "D", "B", "A"]);
    expect(rows).toEqual(copy);
    expect(DESK_SORTS).toEqual(["impact", "oldest"]);
  });
});

describe("stewardRun (TE-0691)", () => {
  const start = (mandate, run, at) => ({ kind: "steward_start", at, data: { mandate, run, log: `/runs/test/steward-${run}-1.log` } });
  const exit = (run, at, code = 0) => ({ kind: "steward_exit", at, data: { run, code } });
  const decision = (run, item = "WS-0001") => ({ item, run, decision: "approve" });

  it("live while a steward_start has no steward_exit for its run", () => {
    const run = stewardRun([start("M-0001", "steward-M-0001-seat-1", "2026-12-10T10:00:00.000Z")], "M-0001", []);
    expect(run.state).toBe("live");
    expect(run.run).toBe("steward-M-0001-seat-1");
    expect(run.started_at).toBe("2026-12-10T10:00:00.000Z");
    expect(run.decisions).toBe(0);
    expect(run.log).toContain("steward-steward-M-0001-seat-1");
  });

  it("exited with its decision count — only decisions posted under that run id count", () => {
    const events = [
      start("M-0001", "steward-M-0001-seat-1", "2026-12-10T10:00:00.000Z"),
      exit("steward-M-0001-seat-1", "2026-12-10T10:01:00.000Z"),
    ];
    const decisions = [
      decision("steward-M-0001-seat-1"),
      decision("steward-M-0001-seat-1", "WS-0002"),
      decision("steward-M-0001-seat-9"), // an earlier run's decision does not count
      decision("steward-M-0002-seat-1"), // another mandate's run
    ];
    const run = stewardRun(events, "M-0001", decisions);
    expect(run.state).toBe("exited");
    expect(run.ended_at).toBe("2026-12-10T10:01:00.000Z");
    expect(run.code).toBe(0);
    expect(run.decisions).toBe(2);
  });

  it("exited with no decisions — the card's warning case", () => {
    const events = [
      start("M-0001", "steward-M-0001-seat-1", "2026-12-10T10:00:00.000Z"),
      exit("steward-M-0001-seat-1", "2026-12-10T10:00:14.000Z"),
    ];
    const run = stewardRun(events, "M-0001", []);
    expect(run.state).toBe("exited");
    expect(run.decisions).toBe(0);
  });

  it("a spawn failure closes the run instead of leaving it live", () => {
    const events = [
      start("M-0001", "steward-M-0001-seat-1", "2026-12-10T10:00:00.000Z"),
      { kind: "steward_fail", at: "2026-12-10T10:00:02.000Z", data: { run: "steward-M-0001-seat-1", error: "spawn missing" } },
    ];
    const run = stewardRun(events, "M-0001", []);
    expect(run.state).toBe("exited");
    expect(run.code).toBeNull();
    expect(run.error).toBe("spawn missing");
  });

  it("the newest start wins; an older run's exit does not close it", () => {
    const events = [
      start("M-0001", "steward-M-0001-seat-1", "2026-12-10T10:00:00.000Z"),
      exit("steward-M-0001-seat-1", "2026-12-10T10:01:00.000Z"),
      start("M-0001", "steward-M-0001-seat-2", "2026-12-10T11:00:00.000Z"),
    ];
    const run = stewardRun(events, "M-0001", []);
    expect(run.state).toBe("live");
    expect(run.run).toBe("steward-M-0001-seat-2");
  });

  it("ignores other mandates' runs and answers undefined without a start", () => {
    const events = [
      start("M-0002", "steward-M-0002-seat-1", "2026-12-10T10:00:00.000Z"),
      exit("steward-M-0002-seat-1", "2026-12-10T10:01:00.000Z"),
    ];
    expect(stewardRun(events, "M-0001", [])).toBeUndefined();
    expect(stewardRun(undefined, "M-0001", undefined)).toBeUndefined();
    expect(stewardRun([], "M-0001", undefined)).toBeUndefined();
  });
});

describe("batch strip model (TEO-0021)", () => {
  const batch = {
    id: "B-0007",
    state: "open",
    members: [
      { id: "TEO-0001", kind: "seed", reason: "the board proof", depth: 0 },
      { id: "teo-0002", kind: "seed", reason: "the strip proof", depth: 0 },
      { id: "TEO-0003", kind: "grown", reason: "fix the badge", source: "TEO-0001", depth: 1 },
    ],
    held: [{ id: "TEO-0004", reason: "depth limit" }],
    end_rules: {
      until: "2026-03-04T06:00:00.000Z",
      on_empty: true,
      max_failures: 3,
      max_questions: 2,
    },
  };

  it("picks the open batch only — proposed and closed records are not the night run", () => {
    expect(openBatch([{ id: "B-0006", state: "closed" }, batch, { id: "B-0008", state: "proposed" }])).toBe(batch);
    expect(openBatch([{ id: "B-0006", state: "closed" }])).toBeUndefined();
  });

  it("counts seed and grown members and the held list separately", () => {
    expect(batchCounts(batch)).toEqual({ seeds: 2, grown: 1, held: 1, total: 3 });
    expect(batchCounts(undefined)).toEqual({ seeds: 0, grown: 0, held: 0, total: 0 });
  });

  it("keeps every end rule as a display descriptor", () => {
    expect(batchEndRules(batch.end_rules)).toEqual([
      { kind: "until", at: "2026-03-04T06:00:00.000Z" },
      { kind: "empty", close: true },
      { kind: "failures", n: 3 },
      { kind: "questions", n: 2 },
    ]);
    expect(batchEndRules({ on_empty: false })).toEqual([{ kind: "empty", close: false }]);
  });

  it("keys the member map case-insensitively and keeps the grown source for the badge hover", () => {
    const members = batchMemberMap(batch);
    expect(members.get("TEO-0002")?.reason).toBe("the strip proof");
    const badge = batchBadgeModel(members.get("TEO-0003"), batch);
    expect(badge).toMatchObject({
      kind: "grown",
      batch: "B-0007",
      reason: "fix the badge",
      source: "TEO-0001",
      depth: 1,
    });
    expect(batchBadgeModel(undefined, batch)).toBeUndefined();
  });
});

describe("send to team model (TEO-0025)", () => {
  const batch = {
    id: "B-0009",
    state: "open",
    members: [{ id: "TEO-0100", kind: "seed", reason: "the night proof", depth: 0 }],
  };

  it("reads only positive id tokens as dispatch-filter membership", () => {
    expect(filterHasId("TEO-0100, TEO-0101:ready", "TEO-0100")).toBe(true);
    expect(filterHasId("teo-0100:ready", "TEO-0100")).toBe(true);
    expect(filterHasId("-TEO-0100 #ops plan: TEO-0100", "TEO-0100")).toBe(false);
    expect(filterWithId("#ops", "TEO-0100")).toBe("#ops, TEO-0100");
    expect(filterWithoutId("#ops, TEO-0100:ready, TEO-0101", "TEO-0100")).toBe("#ops, TEO-0101");
  });

  it("shows queued once and its undo for a pushed item", () => {
    const model = sendTeamModel({
      id: "TEO-0100",
      dispatchPush: { at: "2026-03-04T10:00:00.000Z" },
      filter: "",
      batch: undefined,
    });
    expect(model.state.kind).toBe("once");
    expect(model.state.text).toBe("queued once");
    expect(UI_STRINGS.sendTeamStateOnce.en).toBe(model.state.text);
    expect(sendTeamUndo(model.state)).toEqual({ kind: "once", action: "unpush" });
    expect(model.choices.find((choice) => choice.kind === "once")).toMatchObject({ active: true, disabled: true });
  });

  it("shows in scope and its undo for a filter member", () => {
    const model = sendTeamModel({
      id: "TEO-0100",
      dispatchPush: undefined,
      filter: "#ops, TEO-0100:ready",
      batch: undefined,
    });
    expect(model.state.kind).toBe("scope");
    expect(model.state.text).toBe("in scope");
    expect(UI_STRINGS.sendTeamStateScope.en).toBe(model.state.text);
    expect(sendTeamUndo(model.state)).toEqual({ kind: "scope", action: "remove_scope" });
    expect(model.choices.find((choice) => choice.kind === "scope")).toMatchObject({ active: true, disabled: true });
  });

  it("shows the batch id and its undo for an open-batch member", () => {
    const model = sendTeamModel({
      id: "TEO-0100",
      dispatchPush: undefined,
      filter: "",
      batch,
    });
    expect(model.state.kind).toBe("batch");
    expect(model.state.text).toBe("in batch B-0009");
    expect(UI_STRINGS.sendTeamStateBatch.en.replace("{batch}", "B-0009")).toBe(model.state.text);
    expect(sendTeamUndo(model.state)).toEqual({ kind: "batch", action: "remove_batch", batch: "B-0009" });
    expect(model.choices.find((choice) => choice.kind === "batch")).toMatchObject({ active: true, disabled: true });
  });

  it("prefers the one-shot state, then the batch, when more than one fact is present", () => {
    const pushed = sendTeamModel({ id: "TEO-0100", dispatchPush: { at: "now" }, filter: "TEO-0100", batch });
    expect(pushed.state.kind).toBe("once");
    const batched = sendTeamModel({ id: "TEO-0100", filter: "TEO-0100", batch });
    expect(batched.state.kind).toBe("batch");
  });

  it("marks a finished filter member for one-click cleanup and disables new choices", () => {
    const model = sendTeamModel({
      id: "TEO-0100",
      filter: "TEO-0100",
      batch: undefined,
      terminal: true,
      canSend: false,
    });
    expect(model.state.kind).toBe("scope");
    expect(model.state.cleanup).toBe(true);
    expect(sendTeamUndo(model.state)).toEqual({ kind: "scope", action: "remove_scope" });
    expect(model.choices.every((choice) => choice.disabled)).toBe(true);
    expect(sendTeamVisible(model)).toBe(true);
    expect(filterHasId(filterWithoutId("TEO-0100", "TEO-0100"), "TEO-0100")).toBe(false);
  });

  it("hides an unsent item whose phase cannot send, and disables the batch choice without an open batch", () => {
    const model = sendTeamModel({ id: "TEO-0100", filter: "", batch: undefined, canSend: false });
    expect(model.state.kind).toBe("none");
    expect(sendTeamVisible(model)).toBe(false);
    expect(model.choices.find((choice) => choice.kind === "batch")).toMatchObject({ disabled: true, reason: "unavailable" });
    const sendable = sendTeamModel({ id: "TEO-0100", filter: "", batch: undefined, canSend: true });
    expect(sendable.choices.find((choice) => choice.kind === "batch")).toMatchObject({ disabled: true, reason: "missing" });
    const blocked = sendTeamModel({ id: "TEO-0100", filter: "", batch: undefined, canSend: true, onceBlocked: true });
    expect(blocked.choices.find((choice) => choice.kind === "once")).toMatchObject({ disabled: true, reason: "unavailable" });
  });
});
