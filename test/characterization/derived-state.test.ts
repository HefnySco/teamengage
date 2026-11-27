/**
 * Characterization: derived state in src/core/index/index.ts and
 * src/core/index/feature.ts (TE-0263).
 * One fixture graph; every derived field on every indexed item is recorded,
 * plus the pure rules (depSatisfied, ideaStateOf) and the featureQuality
 * roll-up over a synthetic item set — current behavior, bugs included.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Index,
  depSatisfied,
  ideaStateOf,
  discussionStateOf,
  isProblemItem,
  type IndexedItem,
} from "../../src/core/index/index.js";
import { featureQuality } from "../../src/core/index/feature.js";
import { compareIds } from "../../src/core/address/refs.js";
import { ItemMeta, type Status } from "../../src/core/model/item.js";

let dir: string;
let plans: string;

function item(id: string, fields: Record<string, string> = {}) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  const meta = { type: "task", title: `"${id}"`, status: "ready", version: "1", ...fields };
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\n${Object.entries({ id, ...meta })
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n")}\n---\n\n## Summary\nx\n`,
  );
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "te-chidx-"));
  plans = join(dir, ".teamengage");

  // a plan with running parts, a blocked part and a sub-plan
  item("EP-0001", { type: "epic", status: "ready", feature: "FT-0001" });
  item("EP-0002", { parent: "EP-0001", status: "done" });
  item("EP-0003", { parent: "EP-0001", status: "in_progress" });
  item("EP-0004", { parent: "EP-0001", depends_on: "[EP-0003]" }); // blocked
  item("EP-0005", { type: "epic", parent: "EP-0001" });
  item("EP-0006", { parent: "EP-0005", status: "done" });
  item("EP-0007", { parent: "EP-0005", status: "waiting" });

  // a held plan pauses its subtree
  item("EP-0010", { type: "epic", status: "hold" });
  item("EP-0011", { parent: "EP-0010", status: "ready" });
  item("EP-0012", { type: "epic", parent: "EP-0010", status: "hold" });
  item("EP-0013", { parent: "EP-0012", status: "ready" });

  // a finished plan, a hand-done plan reopened by a part, a dropped plan
  item("EP-0020", { type: "epic", status: "ready" });
  item("EP-0021", { parent: "EP-0020", status: "done" });
  item("EP-0022", { parent: "EP-0020", status: "dropped" });
  item("EP-0030", { type: "epic", status: "done" });
  item("EP-0031", { parent: "EP-0030", status: "done" });
  item("EP-0032", { parent: "EP-0030", status: "in_review" }); // back in flight
  item("EP-0040", { type: "epic", status: "dropped" });
  item("EP-0041", { parent: "EP-0040", status: "ready" });

  // problem items: open, done and dropped, on a part and on the plan
  item("BG-0001", { type: "bug", status: "ready", found_by: "[EP-0003]" });
  item("BG-0002", { type: "bug", status: "done", found_by: "[EP-0001]" });
  item("BG-0003", { type: "bug", status: "dropped", found_by: "[EP-0002]" });
  item("BG-0004", { domains: "[bug]", status: "ready", found_by: "[EP-0001]" }); // problem by domain
  item("BG-0005", { status: "ready", found_by: "[EP-0003]" }); // not a problem item
  item("BG-0006", { type: "bug", status: "in_progress", parent: "EP-0020" }); // problem as a part

  // ideas: none / done / mixed / epic referrers
  item("ID-0001", { type: "idea", status: "ready" });
  item("ID-0002", { type: "idea", status: "ready" });
  item("ID-0003", { type: "idea", status: "draft" });
  item("ID-0004", { type: "idea", status: "ready" });
  item("ID-0005", { type: "idea", status: "dropped" });
  item("ID-0006", { type: "idea", status: "ready" });
  item("ID-0007", { type: "idea", status: "done" });
  item("ID-0010", { status: "done", relates: "[ID-0002]" });
  item("ID-0011", { status: "ready", relates: "[ID-0004, ID-0005]" });
  item("ID-0012", { status: "dropped", relates: "[ID-0002]" });
  item("ID-0013", { status: "done", relates: "[ID-0003]", archived: "true" }); // archived: not a referrer
  item("ID-0020", { type: "epic", status: "ready", relates: "[ID-0006]" });
  item("ID-0021", { parent: "ID-0020", status: "done" });
  item("ID-0022", { parent: "ID-0020", status: "dropped" });

  // discussions share the idea rule
  item("DC-0001", { type: "discussion", status: "ready" });
  item("DC-0002", { type: "discussion", status: "ready" });
  item("DC-0010", { status: "in_progress", relates: "[DC-0002]" });

  // features: one with a plan, one without
  item("FT-0001", { type: "feature", status: "ready" });
  item("FT-0002", { type: "feature", status: "ready" });
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function derivedOf(it: IndexedItem) {
  // reverse-edge lists follow readdir order — sort them so the snapshot
  // records the SET, not the filesystem's order
  return {
    status: it.meta.status,
    blocked: it.blocked,
    paused: it.paused,
    paused_by: it.paused_by,
    ready: it.ready,
    turn: it.turn,
    blocks: [...it.blocks].sort(compareIds),
    children: [...it.children].sort(compareIds),
    plan_state: it.plan_state,
    plan_progress: it.plan_progress,
    plan_problems: it.plan_problems,
    idea_state: it.idea_state,
    idea_progress: it.idea_progress,
    idea_refs: it.idea_refs, // already sorted by compareIds in derive()
    found_here: [...it.found_here].sort((a, b) => compareIds(a.id, b.id)),
    feature_plans: it.feature_plans ? [...it.feature_plans].sort(compareIds) : undefined,
    feature_parts: it.feature_parts ? [...it.feature_parts].sort(compareIds) : undefined,
    feature_progress: it.feature_progress,
  };
}

describe("derived state of every item in the fixture graph", () => {
  it("records blocked/paused/ready/turn, plan, idea and feature state per item", async () => {
    const idx = await Index.load(plans);
    const out: Record<string, unknown> = {};
    for (const [id, it] of [...idx.items.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      out[id] = derivedOf(it);
    }
    expect(out).toMatchSnapshot();
  });

  it("records the featureQuality roll-up per feature item", async () => {
    const idx = await Index.load(plans);
    const out: Record<string, unknown> = {};
    for (const [id, it] of [...idx.items.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (it.meta.type === "feature") out[id] = featureQuality(it, idx.items);
    }
    expect(out).toMatchSnapshot();
  });

  it("records planProblemItems ordering per epic", async () => {
    const idx = await Index.load(plans);
    const out: Record<string, unknown> = {};
    for (const [id, it] of [...idx.items.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (it.meta.type === "epic") out[id] = idx.planProblemItems(id);
    }
    expect(out).toMatchSnapshot();
  });
});

describe("pure rules", () => {
  const depRows: Array<[Status, boolean, ("review" | "done")?]> = [
    ["done", true, undefined],
    ["done", false, undefined],
    ["dropped", true, undefined],
    ["in_review", true, undefined],
    ["in_review", false, undefined],
    ["in_review", true, "review"],
    ["in_review", true, "done"],
    ["in_review", false, "review"],
    ["in_review", false, "done"],
    ["in_progress", true, undefined],
    ["ready", true, undefined],
    ["waiting", true, undefined],
    ["hold", true, undefined],
    ["draft", true, undefined],
  ];
  it.each(depRows)("depSatisfied(%s, reviewUnblocks=%s, unblocks_on=%s)", (s, ru, uo) => {
    expect(depSatisfied(s, ru, uo)).toMatchSnapshot();
  });

  const ideaRows: Array<[Status, Status[]]> = [
    ["ready", []],
    ["ready", ["done"]],
    ["ready", ["done", "dropped"]],
    ["ready", ["done", "ready"]],
    ["ready", ["dropped"]],
    ["ready", ["in_progress"]],
    ["ready", ["in_review"]],
    ["draft", []],
    ["draft", ["done"]],
    ["draft", ["ready"]],
    ["done", []],
    ["done", ["ready"]],
    ["dropped", ["done"]],
    ["in_progress", ["done"]],
    ["hold", []],
  ];
  it.each(ideaRows)("ideaStateOf(%s, %j)", (s, refs) => {
    expect(ideaStateOf(s, refs)).toMatchSnapshot();
    // discussions share the idea rule — record both columns
    expect(discussionStateOf(s, refs)).toBe(ideaStateOf(s, refs));
  });

  it("isProblemItem is a bug type or the bug domain", () => {
    const rows = [
      { type: "bug", domains: [] },
      { type: "task", domains: ["bug"] },
      { type: "task", domains: [] },
      { type: "wish", domains: ["bug", "core"] },
      { type: "epic", domains: ["bug"] },
    ].map((m) => isProblemItem(ItemMeta.parse({ id: "CH-0001", title: "x", ...m })));
    expect(rows).toMatchSnapshot();
  });
});

describe("featureQuality over synthetic parts", () => {
  const mk = (id: string, over: Partial<IndexedItem["meta"]> & { status: Status }, flags: Partial<IndexedItem> = {}): IndexedItem => ({
    meta: ItemMeta.parse({ id, type: "task", title: `${id} t`, ...over }),
    sections: [],
    artifacts: [],
    checks: [],
    path: `items/${id}.md`,
    blocked: false,
    paused: false,
    blocks: [],
    children: [],
    found_here: [],
    ready: false,
    turn: "agent",
    ...flags,
  });

  const feature = (plans: string[], parts: string[]): IndexedItem => ({
    ...mk("FT-0001", { type: "feature", status: "ready" }),
    feature_plans: plans,
    feature_parts: parts,
  });

  const cases: Array<[string, () => unknown]> = [
    [
      "no plans, no parts → unplanned",
      () => featureQuality(feature([], []), new Map()),
    ],
    [
      "parts planned but none started → planned",
      () => {
        const items = new Map([["T-1", mk("T-1", { status: "ready" })]]);
        const f = feature(["EP-1"], ["T-1"]);
        items.set("FT-0001", f);
        return featureQuality(f, items);
      },
    ],
    [
      "a part in flight → incomplete + active",
      () => {
        const items = new Map([
          ["T-1", mk("T-1", { status: "done" })],
          ["T-2", mk("T-2", { status: "in_progress" })],
        ]);
        const f = feature(["EP-1"], ["T-1", "T-2"]);
        items.set("FT-0001", f);
        return featureQuality(f, items);
      },
    ],
    [
      "every part finished → complete",
      () => {
        const items = new Map([
          ["T-1", mk("T-1", { status: "done" })],
          ["T-2", mk("T-2", { status: "dropped" })],
        ]);
        const f = feature(["EP-1"], ["T-1", "T-2"]);
        items.set("FT-0001", f);
        return featureQuality(f, items);
      },
    ],
    [
      "an open problem part makes the feature buggy",
      () => {
        const items = new Map([
          ["T-1", mk("T-1", { status: "done" })],
          ["BG-1", mk("BG-1", { type: "bug", status: "ready" })],
        ]);
        const f = feature(["EP-1"], ["T-1", "BG-1"]);
        items.set("FT-0001", f);
        return featureQuality(f, items);
      },
    ],
    [
      "a problem naming the plan in found_by counts too",
      () => {
        const ep = mk("EP-1", { type: "epic", status: "ready" });
        ep.found_here = [{ id: "BG-9", status: "ready" }];
        const items = new Map([
          ["EP-1", ep],
          ["T-1", mk("T-1", { status: "done" })],
          ["BG-9", mk("BG-9", { type: "bug", status: "ready" })],
        ]);
        const f = feature(["EP-1"], ["T-1"]);
        items.set("FT-0001", f);
        return featureQuality(f, items);
      },
    ],
    [
      "unfinished parts with none ready → blocked",
      () => {
        const items = new Map([
          ["T-1", mk("T-1", { status: "ready" }, { blocked: true })],
          ["T-2", mk("T-2", { status: "draft" })],
        ]);
        const f = feature(["EP-1"], ["T-1", "T-2"]);
        items.set("FT-0001", f);
        return featureQuality(f, items);
      },
    ],
    [
      "a paused part counts held; a ready part keeps the feature idle",
      () => {
        const items = new Map([
          ["T-1", mk("T-1", { status: "ready" }, { paused: true, paused_by: "EP-9" })],
          ["T-2", mk("T-2", { status: "ready" })],
        ]);
        const f = feature(["EP-1"], ["T-1", "T-2"]);
        items.set("FT-0001", f);
        return featureQuality(f, items);
      },
    ],
  ];
  it.each(cases)("%s", (_name, run) => {
    expect(run()).toMatchSnapshot();
  });
});
