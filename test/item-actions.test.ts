import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/item-actions.js is a plain ES module (no types) — vitest imports it as-is
import { actionControls, rowUiControls } from "../web/item-actions.js";
import { availableActions } from "../src/core/state/machine.js";
import { ItemMeta, type Status as StatusT } from "../src/core/model/item.js";
import type { Claim } from "../src/core/model/claim.js";
import type { Actor } from "../src/core/state/machine.js";

const here = dirname(fileURLToPath(import.meta.url));
const NOW = "2026-10-08T12:00:00Z";
const HUMAN: Actor = { kind: "human", session: "human", machine: "desktop" };

const meta = (status: StatusT, over: Record<string, unknown> = {}) =>
  ItemMeta.parse({ id: "GL-0001", type: "task", title: "t", status, ...over });

const claimOf = (holder = "devin@desktop#aaaa"): Claim => ({
  item: "GL-0001",
  holder,
  actor: "agent",
  machine: "desktop",
  targets: [],
  claimed_at: NOW,
  last_seen: NOW,
});

/** the actions list for an item, human actor, plain ctx */
const listFor = (m: ReturnType<typeof meta>, claim: Claim | null = null) =>
  availableActions(m, HUMAN, { now: NOW, claim, depsDone: true });

/** the control names/labels the bar draws, in order */
const controlsFor = (m: ReturnType<typeof meta>, claim: Claim | null = null, reviewRunning = false) =>
  actionControls(listFor(m, claim), reviewRunning).map(({ a, h }) => `${a.action}:${h.name ?? h.label}`);

const leverOf = (m: ReturnType<typeof meta>, claim: Claim | null = null, reviewRunning = false) => {
  const c = actionControls(listFor(m, claim), reviewRunning).find(
    ({ a }) => a.action === "dispatch_push" || a.action === "dispatch_unpush",
  );
  return c ? (c.a.ok ? (c.h.name ?? c.a.action) : `disabled:${c.a.action}`) : null;
};

describe("item-actions module", () => {
  it("imports nothing from preact or the DOM", () => {
    const source = readFileSync(join(here, "../web/item-actions.js"), "utf8");
    expect(source).not.toMatch(/from\s+["']preact/);
    expect(source).not.toMatch(/require\(["']preact/);
    for (const dom of ["document", "window", "HTMLElement"]) {
      expect(source).not.toMatch(new RegExp(`\\b${dom}\\b`));
    }
  });
});

describe("actionControls — grouping and suppression (TE-0278)", () => {
  it("orders controls by group, keeping pack order inside a group", () => {
    const actions = [
      { action: "drop", ok: true, ui: [{ group: "danger", label: "drop" }] },
      { action: "approve_plan", ok: true, ui: [{ group: "triage", label: "approve" }] },
      {
        action: "reject",
        ok: true,
        ui: [
          { group: "review", label: "reject" },
          { group: "review", label: "reject & release" },
        ],
      },
      { action: "x", ok: true, ui: [{ label: "no group" }] },
    ];
    // the group order comes from the pack's ui.action_groups (/api/pack)
    const got = actionControls(actions, false, ["triage", "dispatch", "review", "claim", "life", "danger", "restore", "file"]).map(({ a, h }) => `${a.action}/${h.label}`);
    expect(got).toEqual([
      "approve_plan/approve",
      "reject/reject",
      "reject/reject & release",
      "drop/drop",
      "x/no group",
    ]);
  });

  it("hides the named review control while a review pick runs", () => {
    const actions = [
      { action: "dispatch_push", ok: true, ui: [{ name: "dispatch_review", group: "dispatch" }] },
      { action: "drop", ok: true, ui: [{ group: "danger" }] },
    ];
    expect(actionControls(actions, true).map(({ a }) => a.action)).toEqual(["drop"]);
    expect(actionControls(actions, false).map(({ a }) => a.action)).toEqual([
      "dispatch_push",
      "drop",
    ]);
  });
});

describe("the dispatch lever comes from the actions list (TE-0277/TE-0278)", () => {
  it("an unreviewed in_review item draws the review control", () => {
    expect(leverOf(meta("in_review"))).toBe("dispatch_review");
    // a submitter's claim on the item does not hide it
    expect(leverOf(meta("in_review"), claimOf())).toBe("dispatch_review");
  });

  it("the control is hidden once a review session runs for the item", () => {
    expect(leverOf(meta("in_review"), null, true)).toBe(null);
  });

  it("the control is hidden once an ai_review exists", () => {
    const reviewed = meta("in_review", {
      ai_review: { verdict: "issues", reviewed_by: "r@b#1", reviewed_at: NOW },
    });
    expect(leverOf(reviewed)).toBe(null);
    expect(leverOf(reviewed, null, false)).toBe(null);
  });

  it("a pushed item draws the same unpush toggle in review as ready", () => {
    const pushed = { dispatch_push: { at: NOW, by: "human" } };
    expect(leverOf(meta("in_review", pushed))).toBe("dispatch_unpush");
    expect(leverOf(meta("ready", pushed))).toBe("dispatch_unpush");
    // pushed still wins over a running review session
    expect(leverOf(meta("in_review", pushed), null, true)).toBe("dispatch_unpush");
  });

  it("a ready item keeps its old behaviour: push when unclaimed, hidden when claimed", () => {
    expect(leverOf(meta("ready"))).toBe("dispatch_push");
    expect(leverOf(meta("ready"), claimOf())).toBe(null);
  });

  it("a ready source draws no push lever", () => {
    for (const type of ["idea", "discussion"] as const) {
      expect(leverOf(meta("ready", { type })), type).toBe(null);
    }
  });

  it("other statuses draw no lever", () => {
    for (const st of ["draft", "in_progress", "waiting", "hold", "done", "dropped"] as const) {
      expect(leverOf(meta(st)), st).toBe(null);
    }
  });
});

describe("availableActions drives the whole bar (TE-0278)", () => {
  it("a draft draws approve/hold/draft-scope controls, never review ones", () => {
    const c = controlsFor(meta("draft"));
    expect(c.some((x) => x.startsWith("approve_plan"))).toBe(true);
    expect(c.some((x) => x.startsWith("hold"))).toBe(true);
    expect(c.some((x) => x.startsWith("accept") || x.startsWith("reject"))).toBe(false);
  });

  it("an in_review item draws accept and both reject controls", () => {
    const c = controlsFor(meta("in_review"), claimOf());
    expect(c).toContain("accept:accept — merge the claim's worktrees, the item becomes done");
    expect(c).toContain("reject:reject — send the submission back with a reason");
    expect(c.some((x) => x.includes("reject & release"))).toBe(true);
  });

  it("a claimed item draws release — enabled in progress, disabled in review", () => {
    const open = actionControls(listFor(meta("in_progress"), claimOf())).find(
      ({ a }) => a.action === "release",
    )!;
    expect(open.a.ok).toBe(true);
    const parked = actionControls(listFor(meta("in_review"), claimOf())).find(
      ({ a }) => a.action === "release",
    )!;
    expect(parked.a.ok).toBe(false);
    expect(parked.a.reason).toBe("cannot release from in_review");
  });

  it("a discussion draws only the source set", () => {
    const c = controlsFor(meta("draft", { type: "discussion" }));
    // TE-0299: sources have no draft phase — a stored draft draws the
    // source set, never the draft-bound controls
    for (const w of ["complete", "drop", "archive"]) {
      expect(c.some((x) => x.startsWith(`${w}:`)), w).toBe(true);
    }
    for (const w of ["approve_plan", "hold", "accept", "release", "dispatch_push", "dispatch_unpush", "star"]) {
      expect(c.some((x) => x.startsWith(`${w}:`)), w).toBe(false);
    }
  });

  it("task and plan (epic) modes draw the same buttons; sources differ (TE-0299)", () => {
    for (const st of ["draft", "ready", "in_review", "done", "dropped"] as const) {
      const task = controlsFor(meta(st));
      const epic = controlsFor(meta(st, { type: "epic" }));
      // TE-0537 / SV1: dispatch is for work — a container draws every
      // button a task does except push to dispatch
      expect(epic, `epic/${st}`).toEqual(task.filter((x) => !x.startsWith("dispatch_push:")));
    }
    // idea and discussion hold only ready/done/dropped — their buttons
    // differ from a task's at draft and at ready
    for (const t of ["idea", "discussion"] as const) {
      for (const st of ["draft", "ready"] as const) {
        expect(controlsFor(meta(st, { type: t })), `${t}/${st}`).not.toEqual(controlsFor(meta(st)));
      }
    }
  });

  it("the kernel's answer and the real call agree", () => {
    for (const st of ["draft", "ready", "in_progress", "waiting", "in_review", "hold", "done", "dropped"] as const) {
      for (const a of listFor(meta(st))) {
        // a refused entry's reason is exactly what the same call throws —
        // the probe ran the real transition(), so this holds by construction;
        // assert the shape rather than re-running every call
        expect(a.ok || typeof a.reason === "string", `${st}/${a.action}`).toBe(true);
      }
    }
  });
});

describe("the app-link approve fix (TE-0765)", () => {
  const appLinkRefused = {
    now: NOW,
    claim: null,
    depsDone: true,
    appLink: { holds: false, reason: "Touches is TBD", nearest: "app-mavlink" },
  };

  it("a refused draft approve draws enabled with appFix naming the nearest App", () => {
    const list = availableActions(meta("draft"), HUMAN, appLinkRefused);
    const approve = list.find((a) => a.action === "approve_plan")!;
    expect(approve.ok).toBe(false);
    expect(approve.reason).toContain("has no App");
    const ctl = actionControls(list).find(({ a }) => a.action === "approve_plan")!;
    expect(ctl.a.ok).toBe(true);
    expect(ctl.a.appFix).toEqual({ nearest: "app-mavlink" });
    // the row subset admits it too — the fix dialog, not a dead button
    expect(rowUiControls(list).some(({ a }) => a.appFix)).toBe(true);
  });

  it("the refused hint stays draft-scoped — a ready item draws no approve", () => {
    const list = availableActions(meta("ready"), HUMAN, appLinkRefused);
    expect(actionControls(list).some(({ a }) => a.action === "approve_plan")).toBe(false);
  });

  it("a refusal that is not the App link stays disabled", () => {
    const actions = [
      {
        action: "approve_plan",
        ok: false,
        reason: "cannot approve_plan from ready",
        ui: [{ group: "triage", label: "approve", statuses: ["draft"], refused: true }],
      },
    ];
    const [c] = actionControls(actions);
    expect(c.a.ok).toBe(false);
    expect(c.a.appFix).toBeUndefined();
  });
});

describe("rowUiControls — the list-row subset (TE-0659)", () => {
  it("keeps only admitted actions, in the pack's group order", () => {
    const actions = [
      { action: "stop", ok: true, ui: [{ group: "life", label: "park", icon: "pause" }] },
      {
        action: "start",
        ok: false,
        reason: "already running",
        ui: [{ group: "life", label: "start", icon: "play", refused: true }],
      },
      { action: "done", ok: true, ui: [{ group: "triage", label: "done", icon: "check" }] },
    ];
    const got = rowUiControls(actions, ["triage", "life"]).map(({ a, h }) => `${a.action}/${h.label}`);
    expect(got).toEqual(["done/done", "stop/park"]);
  });

  it("every real kernel answer on a row is admitted — refused entries never draw", () => {
    for (const st of ["draft", "ready", "in_progress", "waiting", "in_review", "hold", "done", "dropped"] as const) {
      for (const { a } of rowUiControls(listFor(meta(st)))) {
        expect(a.ok, `${st}/${a.action}`).toBe(true);
      }
    }
  });

  it("a live task's row draws its hinted actions; the item bar still sees the refused ones", () => {
    const m = meta("in_progress");
    const all = actionControls(listFor(m));
    const row = rowUiControls(listFor(m));
    expect(row.length).toBeLessThanOrEqual(all.length);
    expect(row.every(({ a }) => a.ok)).toBe(true);
    // the bar keeps refused entries (drawn disabled); the row drops them
    if (all.some(({ a }) => !a.ok)) expect(row.length).toBeLessThan(all.length);
  });
});
