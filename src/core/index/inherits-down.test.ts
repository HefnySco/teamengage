import { describe, it, expect } from "vitest";
import { validatePack, validateRegistry, PackError, type Pack } from "../pack/load.js";
import { Index, type IndexedItem } from "./index.js";
import type { ItemMeta } from "../model/index.js";

/**
 * TE-0539 (SV3): `inherits_down` on a relation — a node with no own refs
 * on the relation's field takes the inherited set: every tree ancestor
 * the relation's `to` admits plus the nearest ancestor's stored refs,
 * stamped with its origin. An `inherits_down` + `resolve` relation feeds
 * the K-f inherits projection, so a guideline on a pillar reaches an
 * initiative two levels down with no hand-written scope list.
 *
 * Fixture pack "fixture": cycle → pillar → objective → initiative on
 * `part_of`; `in_scope` (scope, resolve: keys) and `accountable_unit`
 * (unit) both declare `inherits_down: part_of`.
 */

const RAW = {
  name: "fixture",
  version: "0.1.0",
  phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
  statuses: [
    { id: "drafted", phase: "draft" },
    { id: "open", phase: "ready" },
    { id: "active", phase: "ready" },
    { id: "executing", phase: "in_progress" },
    { id: "review", phase: "in_review" },
    { id: "achieved", phase: "done", terminal: true },
    { id: "dropped", phase: "closed", terminal: true, closed_as: "dropped" },
  ],
  turn: {
    human: ["drafted", "review"],
    agent: ["open", "active", "executing", "achieved", "dropped"],
  },
  actors: ["agent", "human", "daemon"],
  types: [
    {
      id: "cycle",
      container: true,
      claimable: false,
      keys: ["id"],
      statuses: ["open", "active", "achieved", "dropped"],
      initial: "open",
    },
    {
      id: "pillar",
      container: true,
      claimable: false,
      keys: ["id"],
      statuses: ["open", "active", "achieved", "dropped"],
      initial: "open",
    },
    {
      id: "objective",
      container: true,
      claimable: false,
      keys: ["id"],
      statuses: ["open", "active", "achieved", "dropped"],
      initial: "open",
    },
    {
      id: "initiative",
      claimable: true,
      keys: ["id"],
      statuses: ["open", "active", "executing", "review", "achieved", "dropped"],
      initial: "open",
    },
    {
      id: "org_unit",
      claimable: false,
      keys: ["id"],
      statuses: ["open", "active", "dropped"],
      initial: "open",
    },
    {
      id: "guideline",
      claimable: false,
      keys: ["id"],
      statuses: ["open", "active", "dropped"],
      initial: "open",
    },
  ],
  relations: [
    {
      id: "part_of",
      field: "parent",
      to: ["cycle", "pillar", "objective", "initiative"],
      child: "container",
      acyclic: true,
    },
    {
      id: "in_scope",
      field: "scope",
      to: ["cycle", "pillar", "objective"],
      effect: "none",
      resolve: "keys",
      inherits_down: "part_of",
    },
    {
      id: "accountable_unit",
      field: "unit",
      to: ["org_unit"],
      effect: "none",
      inherits_down: "part_of",
    },
    {
      id: "applies_to",
      field: "applies_to",
      to: ["cycle", "pillar", "objective"],
      effect: "none",
      instance_fields: { paths: { kind: "string" } },
      inherits: ["check", "review_question"],
    },
  ],
  transitions: [{ action: "propose", from: ["drafted"], by: "any" }],
  fields: {
    id: { kind: "string" },
    parent: { kind: "ref", optional: true },
    scope: { kind: "array", items: "string", optional: true },
    unit: { kind: "ref", optional: true },
    applies_to: { kind: "array", items: "ref", optional: true },
    check: { kind: "object", optional: true },
    review_question: { kind: "string", optional: true },
  },
};

const pack: Pack = validatePack(RAW, "fixture/pack.yaml");
const REGISTRY = validateRegistry([pack]);

const node = (meta: Record<string, unknown>): IndexedItem => ({
  meta: meta as ItemMeta,
  pack: "fixture",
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
  const idx = new Index("<no-plans>", undefined, "fixture", REGISTRY);
  for (const n of nodes) idx.items.set(n.meta.id, n);
  idx.setClaim(null); // run derive
  return idx;
}

const tree = () => [
  node({ id: "CY-0001", type: "cycle", title: "cycle", status: "active" }),
  // the pillar carries the branch unit and no scope of its own
  node({
    id: "CY-0002",
    type: "pillar",
    title: "pillar",
    status: "active",
    parent: "CY-0001",
    unit: "OU-0001",
  }),
  node({ id: "CY-0003", type: "objective", title: "objective", status: "active", parent: "CY-0002" }),
  // two levels below the pillar, no scope and no unit of its own
  node({ id: "CY-0004", type: "initiative", title: "i4", status: "open", parent: "CY-0003" }),
  // same depth, but its own unit and scope win over the inherited set
  node({
    id: "CY-0005",
    type: "initiative",
    title: "i5",
    status: "open",
    parent: "CY-0003",
    unit: "OU-0002",
    scope: ["CY-0001"],
  }),
  node({ id: "OU-0001", type: "org_unit", title: "u1", status: "open" }),
  node({ id: "OU-0002", type: "org_unit", title: "u2", status: "open" }),
  node({
    id: "GD-0001",
    type: "guideline",
    title: "g",
    status: "open",
    applies_to: [{ to: "CY-0002" }],
    check: { name: "evidence", run: "echo ok" },
    review_question: "did it keep evidence?",
  }),
];

describe("inherits_down effective values", () => {
  it("a child with no accountable_unit shows its ancestor's unit as effective, marked inherited", () => {
    const idx = indexOf(tree());
    const eff = idx.get("CY-0004")!.effective_values!;
    expect(eff.accountable_unit).toEqual({
      refs: ["OU-0001"],
      origin: { kind: "inherited", from: "CY-0002" },
    });
  });

  it("an own value wins over the inherited value", () => {
    const idx = indexOf(tree());
    const eff = idx.get("CY-0005")!.effective_values!;
    expect(eff.accountable_unit).toEqual({
      refs: ["OU-0002"],
      origin: { kind: "own" },
    });
    expect(eff.in_scope).toEqual({ refs: ["CY-0001"], origin: { kind: "own" } });
  });

  it("the effective scope of a child is its admitted ancestors, marked inherited", () => {
    const idx = indexOf(tree());
    const eff = idx.get("CY-0004")!.effective_values!;
    expect(eff.in_scope?.origin).toEqual({ kind: "inherited", from: "CY-0003" });
    expect(eff.in_scope?.refs).toEqual(
      expect.arrayContaining(["CY-0003", "CY-0002", "CY-0001"]),
    );
  });

  it("a guideline applied to a pillar lands on an initiative two levels down without a hand-written scope list", () => {
    const idx = indexOf(tree());
    const inherited = idx.get("CY-0004")!.inherited ?? [];
    const hit = inherited.find((p) => p.relation === "applies_to" && p.source === "GD-0001");
    expect(hit).toBeDefined();
    expect(hit!.fields.check).toEqual({ name: "evidence", run: "echo ok" });
    expect(hit!.fields.review_question).toBe("did it keep evidence?");
  });

  it("an own scope wins — the same initiative shape with its own list stays out of the pillar's scope", () => {
    const idx = indexOf(tree());
    const inherited = idx.get("CY-0005")!.inherited ?? [];
    expect(inherited.find((p) => p.source === "GD-0001")).toBeUndefined();
  });
});

describe("inherits_down pack validation", () => {
  const packRaw = (inheritsDown: string) => ({
    name: "fixture",
    version: "0.1.0",
    phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
    statuses: [{ id: "open", phase: "ready" }],
    turn: { human: [], agent: ["open"] },
    actors: ["agent"],
    types: [{ id: "thing" }],
    transitions: [{ action: "propose", from: ["open"], by: "any" }],
    fields: { id: { kind: "string" }, link: { kind: "ref", optional: true } },
    relations: [
      { id: "part_of", field: "link", to: ["thing"] },
      { id: "scoped", field: "link", to: ["thing"], inherits_down: inheritsDown },
    ],
  });

  it("a bare inherits_down id naming a relation of the pack loads", () => {
    expect(() => validatePack(packRaw("part_of"), "fixture/pack.yaml")).not.toThrow();
  });

  it("a bare inherits_down id naming no relation is refused", () => {
    expect(() => validatePack(packRaw("missing"), "fixture/pack.yaml")).toThrow(PackError);
    expect(() => validatePack(packRaw("missing"), "fixture/pack.yaml")).toThrow(
      /no such relation/,
    );
  });
});
