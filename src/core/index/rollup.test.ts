import { describe, it, expect } from "vitest";
import { validatePack, validateRegistry, type Pack } from "../pack/load.js";
import { Index, type IndexedItem } from "./index.js";
import type { ItemMeta } from "../model/index.js";

/**
 * TE-0540 / SV4: weighted roll-up progress — a tree relation declares
 * `rollup: {weight: <field>}`; the field sits on the child node or on
 * the edge instance; a container's progress is the weighted share of
 * done leaves (default weight 1).
 */

const RAW = {
  name: "weighted",
  version: "0.1.0",
  phases: ["draft", "ready", "in_progress", "done", "closed"],
  statuses: [
    { id: "drafted", phase: "draft" },
    { id: "open", phase: "ready" },
    { id: "active", phase: "in_progress" },
    { id: "achieved", phase: "done", terminal: true },
    { id: "abandoned", phase: "closed", terminal: true, closed_as: "dropped" },
  ],
  turn: { human: ["drafted"], agent: ["open", "active", "achieved", "abandoned"] },
  actors: ["agent", "human", "daemon"],
  types: [
    { id: "cycle", claimable: false, container: true },
    { id: "pillar", claimable: false, container: true },
    { id: "task", claimable: true },
  ],
  relations: [
    {
      id: "part_of",
      field: "parent",
      to: ["cycle", "pillar", "task"],
      child: "container",
      acyclic: true,
      rolls_up: true,
      rollup: { weight: "weight" },
    },
  ],
  transitions: [
    { action: "open", from: ["drafted"], to: "open", by: "any" },
    { action: "achieve", from: ["open", "active"], to: "achieved", by: "agent_or_human" },
    { action: "close", from: ["open", "active"], to: "abandoned", by: "human" },
  ],
  fields: {
    parent: { kind: "ref", optional: true },
    weight: { kind: "number", optional: true },
  },
};

const pack: Pack = validatePack(RAW, "weighted/pack.yaml");
const REGISTRY = validateRegistry([pack]);

const node = (meta: Record<string, unknown>): IndexedItem => ({
  meta: meta as ItemMeta,
  pack: "weighted",
  sections: [],
  artifacts: [],
  checks: [],
  path: `items/${meta.id}.md`,
  blocked: false,
  paused: false,
  blocks: [],
  children: [],
  allocations: [],
  found_here: [],
  ready: false,
  turn: "agent",
});

function indexOf(nodes: IndexedItem[]): Index {
  const idx = new Index("<no-plans>", undefined, "weighted", REGISTRY);
  for (const n of nodes) idx.items.set(n.meta.id, n);
  idx.setClaim(null); // run derive
  return idx;
}

const cycle = (id: string) =>
  node({ id, type: "cycle", title: id, status: "active" });
const pillar = (id: string, parent: string, weight?: number) =>
  node({
    id,
    type: "pillar",
    title: id,
    status: "active",
    parent,
    ...(weight === undefined ? {} : { weight }),
  });
const task = (id: string, parent: string, status: string) =>
  node({ id, type: "task", title: id, status, parent });

describe("weighted roll-up progress (TE-0540 / SV4)", () => {
  it("a cycle with pillars of weight 70 and 30 shows 70% when only the 70 pillar's leaf is done", () => {
    const idx = indexOf([
      cycle("C-0001"),
      pillar("P-0001", "C-0001", 70),
      pillar("P-0002", "C-0001", 30),
      task("T-0001", "P-0001", "achieved"),
      task("T-0002", "P-0002", "open"),
    ]);
    // leaf weights: 70·1 under P-0001, 30·1 under P-0002
    expect(idx.get("C-0001")!.rollup_progress).toEqual({ done: 70, total: 100 });
    expect(idx.get("P-0001")!.rollup_progress).toEqual({ done: 1, total: 1 });
    expect(idx.get("T-0001")!.rollup_progress).toBeUndefined();
  });

  it("weights multiply down the tree — a weighted pillar scales every leaf beneath it", () => {
    const idx = indexOf([
      cycle("C-0001"),
      pillar("P-0001", "C-0001", 70),
      pillar("P-0002", "C-0001", 30),
      // an unweighted objective level between pillar and leaf
      node({ id: "O-0001", type: "pillar", title: "O-0001", status: "active", parent: "P-0001" }),
      task("T-0001", "O-0001", "achieved"),
      task("T-0002", "O-0001", "open"),
      task("T-0003", "P-0002", "open"),
    ]);
    // T-0001/T-0002 weigh 70 each (one done), T-0003 weighs 30
    expect(idx.get("C-0001")!.rollup_progress).toEqual({ done: 70, total: 170 });
    expect(idx.get("P-0001")!.rollup_progress).toEqual({ done: 1, total: 2 });
  });

  it("containers without weights show the same progress as the plain leaf count", () => {
    const idx = indexOf([
      cycle("C-0001"),
      pillar("P-0001", "C-0001"),
      pillar("P-0002", "C-0001"),
      task("T-0001", "P-0001", "achieved"),
      task("T-0002", "P-0002", "open"),
      task("T-0003", "P-0002", "achieved"),
    ]);
    expect(idx.get("C-0001")!.rollup_progress).toEqual({ done: 2, total: 3 });
    expect(idx.get("P-0002")!.rollup_progress).toEqual({ done: 1, total: 2 });
  });

  it("the weight reads off the edge instance before the child node's field", () => {
    const idx = indexOf([
      cycle("C-0001"),
      // edge object carries weight 55 — beats the node's own weight 70
      node({
        id: "P-0001",
        type: "pillar",
        title: "P-0001",
        status: "active",
        parent: { to: "C-0001", weight: 55 },
        weight: 70,
      }),
      pillar("P-0002", "C-0001", 30),
      task("T-0001", "P-0001", "achieved"),
      task("T-0002", "P-0002", "open"),
    ]);
    expect(idx.get("C-0001")!.rollup_progress).toEqual({ done: 55, total: 85 });
  });

  it("rollup on a non-child relation is refused at pack validation", () => {
    const bad = {
      ...RAW,
      relations: [{ ...RAW.relations[0], child: undefined, rollup: { weight: "weight" } }],
    };
    expect(() => validatePack(bad, "weighted/pack.yaml")).toThrow(/not a tree \(child\) relation/);
  });
});
