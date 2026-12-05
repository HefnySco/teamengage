import { describe, it, expect, vi } from "vitest";

// TE-0556 — the generic view screens' row furniture, status chips,
// finished toggle and is: grammar. web/views/common.js imports
// ../app.js for its components, and app.js renders into the DOM at
// import time — the mock keeps the real htm binding so the components
// still produce inspectable vnodes, and stubs the api/nav surface.
vi.mock("../web/app.js", async () => {
  const { h } = await import("preact");
  const htm = (await import("htm")).default;
  return {
    api: vi.fn(),
    post: vi.fn(),
    nav: vi.fn(),
    html: htm.bind(h),
    DomainTags: () => null,
    StarBtn: () => null,
    TrashIcon: () => null,
  };
});

import { setPackData } from "../web/pack.js";
import {
  isFinishedRow,
  matchViewQuery,
  quietColumns,
  rowActionSet,
  valueEntries,
  rowStatuses,
  StatusChips,
} from "../web/views/common.js";

// the smallest pack payload the helpers read: phases order the finished
// test, status flags feed is:stuck, type flags feed the row actions
setPackData({
  primary: "alpha",
  packs: {
    alpha: {
      name: "alpha",
      phases: ["draft", "ready", "in_progress", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft" },
        { id: "ready", phase: "ready" },
        { id: "hold", phase: "ready", flag: "pauses" },
        { id: "active", phase: "in_progress" },
        { id: "achieved", phase: "done", terminal: true },
        { id: "dropped", phase: "closed", terminal: true },
      ],
      types: [
        { id: "plan", container: true, claimable: true },
        { id: "task", claimable: true },
        { id: "note", source: true },
      ],
    },
  },
  kernel: { finding_states: [] },
});

const NOW = Date.now();
const hoursAgo = (h: number) => new Date(NOW - h * 3600 * 1000).toISOString();

describe("matchViewQuery is:stuck (TE-0556)", () => {
  it("a fresh open row is not stuck", () => {
    expect(matchViewQuery({ id: "T-1", status: "ready", type: "task" }, "is:stuck")).toBe(false);
  });

  it("a row on a pausing status is stuck", () => {
    expect(matchViewQuery({ id: "T-1", status: "hold", type: "task" }, "is:stuck")).toBe(true);
  });

  it("a row past max attempts is stuck", () => {
    const row = { id: "T-1", status: "active", type: "task", attempts: 3 };
    expect(matchViewQuery(row, "is:stuck", { maxAttempts: 3 })).toBe(true);
    expect(matchViewQuery(row, "is:stuck", { maxAttempts: 4 })).toBe(false);
  });

  it("a stale claim is stuck, a fresh claim is not", () => {
    const stale = {
      id: "T-1",
      status: "active",
      type: "task",
      claim: { holder: "a@h#s", last_seen: hoursAgo(25) },
    };
    const fresh = {
      id: "T-2",
      status: "active",
      type: "task",
      claim: { holder: "a@h#s", last_seen: new Date(NOW).toISOString() },
    };
    expect(matchViewQuery(stale, "is:stuck")).toBe(true);
    expect(matchViewQuery(fresh, "is:stuck")).toBe(false);
  });

  it("a conflicted claim does not count as stale", () => {
    const row = {
      id: "T-1",
      status: "active",
      type: "task",
      claim: { holder: "a@h#s", last_seen: hoursAgo(48), conflicted: true },
    };
    expect(matchViewQuery(row, "is:stuck")).toBe(false);
  });

  it("terminal and archived rows are never stuck", () => {
    const stale = { holder: "a@h#s", last_seen: hoursAgo(48) };
    expect(matchViewQuery({ id: "T-1", status: "achieved", type: "task", claim: stale }, "is:stuck")).toBe(false);
    expect(matchViewQuery({ id: "T-2", status: "active", type: "task", archived: true, claim: stale }, "is:stuck")).toBe(false);
  });

  it("an unknown is: flag stays ignored like the old grammar", () => {
    expect(matchViewQuery({ id: "T-1", status: "ready", type: "task" }, "is:bogus")).toBe(true);
  });

  it("is:stuck combines with the other grammar words", () => {
    const stuck = { id: "T-1", status: "hold", type: "task", title: "fix the gate" };
    const other = { id: "T-2", status: "hold", type: "task", title: "unrelated" };
    expect(matchViewQuery(stuck, "is:stuck gate")).toBe(true);
    expect(matchViewQuery(other, "is:stuck gate")).toBe(false);
  });
});

describe("rowStatuses and isFinishedRow (TE-0556)", () => {
  it("rowStatuses orders by the pack's status list, unknowns last", () => {
    const rows = [
      { id: "a", status: "active" },
      { id: "b", status: "draft" },
      { id: "c", status: "ready" },
      { id: "d", status: "weird" },
      { id: "e" },
    ];
    expect(rowStatuses(rows)).toEqual(["draft", "ready", "active", "weird"]);
  });

  it("isFinishedRow marks terminal statuses and the closed-phase rows", () => {
    expect(isFinishedRow({ id: "a", status: "ready" })).toBe(false);
    expect(isFinishedRow({ id: "b", status: "achieved" })).toBe(true);
    expect(isFinishedRow({ id: "c", status: "dropped" })).toBe(true);
    expect(isFinishedRow({ id: "d", status: "active" })).toBe(false);
  });
});

describe("StatusChips (TE-0556)", () => {
  // htm vnodes: walk children, read props — no DOM needed
  type VNode = { type?: unknown; props?: { children?: unknown; [k: string]: unknown } };
  const flat = (node: unknown): VNode[] =>
    (Array.isArray(node) ? node : [node]).flatMap((n) =>
      n && typeof n === "object" && "props" in (n as object)
        ? [n as VNode, ...flat((n as VNode).props?.children)]
        : [],
    );

  it("renders one chip per status, selected ones primary", () => {
    const v = StatusChips({
      statuses: ["ready", "active"],
      selected: new Set(["ready"]),
      onToggle: () => {},
    }) as VNode;
    const buttons = flat(v).filter((n) => n.type === "button");
    expect(buttons).toHaveLength(2);
    const byTitle = Object.fromEntries(
      buttons.map((b) => [b.props?.title, b.props?.class as string]),
    );
    expect(byTitle.ready).toContain("btn-primary");
    expect(byTitle.active).toContain("btn-outline-secondary");
    expect(buttons[0]?.props?.onClick).toBeTypeOf("function");
  });
});

describe("rowActionSet (TE-0556)", () => {
  const approveOk = { action: "approve", ok: true };
  const approveNo = { action: "approve", ok: false, reason: "not a draft" };
  const starOk = { action: "star", ok: true };
  const unstarOk = { action: "unstar", ok: true };

  it("a draft row offers approve only when the kernel admits it", () => {
    const draft = { id: "T-1", type: "task", status: "draft" };
    expect(rowActionSet(draft, [approveOk]).approve?.action).toBe("approve");
    expect(rowActionSet(draft, [approveNo, starOk]).approve).toBeUndefined();
    expect(rowActionSet(draft, []).approve).toBeUndefined();
    // a non-draft row never offers the single approve
    const live = { id: "T-2", type: "task", status: "active" };
    expect(rowActionSet(live, [approveOk]).approve).toBeUndefined();
  });

  it("a plan row with draft parts offers approve-all-draft-parts and graph", () => {
    const plan = {
      id: "P-1",
      type: "plan",
      status: "active",
      plan_state: "in_progress",
      draft_children: ["T-9", "T-8"],
      children: [{ id: "T-9", status: "draft" }, { id: "T-8", status: "draft" }, { id: "T-7", status: "active" }],
    };
    const acts = rowActionSet(plan, []);
    expect(acts.approveParts?.ids).toEqual(["T-9", "T-8"]);
    expect(acts.graph).toBe(true);
    expect(acts.approve).toBeUndefined();
    // a draft-phase row is not a plan — no batch approve, no parts list
    const draftPlan = { ...plan, status: "draft" };
    expect(rowActionSet(draftPlan, [approveOk]).approveParts).toBeUndefined();
    // no draft parts, no batch button — even on a container
    const clean = { ...plan, draft_children: [], children: [{ id: "T-7", status: "active" }] };
    expect(rowActionSet(clean, []).approveParts).toBeUndefined();
  });

  it("draft_children falls back to the children list when the index omits it", () => {
    const plan = {
      id: "P-1",
      type: "plan",
      status: "active",
      children: [{ id: "T-9", status: "draft" }, { id: "T-7", status: "active" }],
    };
    expect(rowActionSet(plan, []).approveParts?.ids).toEqual(["T-9"]);
  });

  it("graph shows on container types and plan_state rows only", () => {
    expect(rowActionSet({ id: "a", type: "plan", status: "active" }, []).graph).toBe(true);
    expect(rowActionSet({ id: "b", type: "task", status: "active", plan_state: "ready" }, []).graph).toBe(true);
    expect(rowActionSet({ id: "c", type: "task", status: "active" }, []).graph).toBe(false);
    expect(rowActionSet({ id: "d", type: "note", status: "active" }, []).graph).toBe(false);
  });

  it("star shows only where the kernel admits star or unstar", () => {
    const row = { id: "T-1", type: "task", status: "active" };
    expect(rowActionSet(row, [starOk]).star).toBe(true);
    expect(rowActionSet(row, [unstarOk]).star).toBe(true);
    expect(rowActionSet(row, [{ action: "star", ok: false }]).star).toBe(false);
    expect(rowActionSet(row, [{ action: "claim", ok: true }]).star).toBe(false);
    expect(rowActionSet(row, null).star).toBe(false);
  });

  it("delete shows on unclaimed rows only", () => {
    const row = { id: "T-1", type: "task", status: "active" };
    expect(rowActionSet(row, []).remove).toBe(true);
    expect(rowActionSet({ ...row, claim: { holder: "a@h#s" } }, []).remove).toBe(false);
  });

  it("delete hides on finished and archived rows — they are history", () => {
    expect(rowActionSet({ id: "T-1", type: "task", status: "achieved" }, []).remove).toBe(false);
    expect(rowActionSet({ id: "T-2", type: "task", status: "dropped" }, []).remove).toBe(false);
    expect(rowActionSet({ id: "T-3", type: "task", status: "active", archived: true }, []).remove).toBe(false);
  });
});

describe("quiet columns on the generic tree", () => {
  const rows = [
    { id: "T-1", values: { project: "p", tier: null, owner: "ann" } },
    { id: "T-2", values: { project: "p", tier: "", owner: "bob" } },
    { id: "T-3", values: { project: "p", tier: [], owner: null } },
  ];

  it("a column with one value on every row, or no value at all, is quiet", () => {
    expect([...quietColumns(rows)].sort()).toEqual(["project", "tier"]);
  });

  it("one row keeps all its columns", () => {
    expect(quietColumns(rows.slice(0, 1)).size).toBe(0);
  });

  it("valueEntries drops quiet and empty values only when given the quiet set", () => {
    const quiet = quietColumns(rows);
    expect(valueEntries(rows[0], quiet)).toEqual([["owner", "ann"]]);
    expect(valueEntries(rows[2], quiet)).toEqual([]);
    expect(valueEntries(rows[0]).map(([k]) => k)).toEqual(["project", "tier", "owner"]);
  });
});
