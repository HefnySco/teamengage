import { describe, it, expect } from "vitest";
import { validatePack, validateRegistry, type Pack } from "../pack/load.js";
import { findView, renderView } from "../pack/view.js";
import { Index, type IndexedItem } from "./index.js";
import type { ItemMeta } from "../model/index.js";

/**
 * TE-0560 (OR1): a relation's `reverse` declaration derives back-references
 * on each target node — edge objects keep their instance fields, an edit
 * moves the source at the next derive, and `~<id>`/`#~<id>` view columns
 * read the same facet.
 */

const RAW = {
  name: "fixture",
  version: "0.1.0",
  phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
  statuses: [
    { id: "drafted", phase: "draft" },
    { id: "open", phase: "ready" },
    { id: "active", phase: "in_progress" },
    { id: "review", phase: "in_review" },
    { id: "achieved", phase: "done", terminal: true },
    { id: "dropped", phase: "closed", terminal: true, closed_as: "dropped" },
  ],
  turn: {
    human: ["drafted", "review"],
    agent: ["open", "active", "achieved", "dropped"],
  },
  actors: ["agent", "human", "daemon"],
  types: [
    {
      id: "org_unit",
      claimable: false,
      statuses: ["open", "achieved", "dropped"],
      initial: "open",
    },
    {
      id: "person",
      claimable: true,
      statuses: ["open", "active", "review", "achieved", "dropped"],
      initial: "open",
    },
  ],
  relations: [
    {
      id: "member_of",
      field: "member_of",
      to: ["org_unit"],
      effect: "none",
      reverse: { id: "members", label: "Members" },
      instance_fields: { job_title: { kind: "string" } },
    },
  ],
  transitions: [{ action: "propose", from: ["drafted"], by: "any" }],
  fields: {
    member_of: { kind: "array", items: "ref", optional: true },
  },
  views: [
    {
      id: "units",
      kind: "list",
      types: ["org_unit"],
      columns: ["~members", "#~members"],
    },
  ],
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

const fixture = () => [
  node({ id: "OU-0001", type: "org_unit", title: "unit one", status: "open" }),
  node({ id: "OU-0002", type: "org_unit", title: "unit two", status: "open" }),
  node({
    id: "P-0001",
    type: "person",
    title: "person one",
    status: "open",
    member_of: [{ to: "OU-0001", job_title: "Lead" }],
  }),
];

describe("declared reverse facets", () => {
  it("a target node lists the sources its declared relation points at, with edge data", () => {
    const idx = indexOf(fixture());
    const group = idx.get("OU-0001")!.linked_from!.members;
    expect(group).toMatchObject({
      id: "members",
      label: "Members",
      relation: "member_of",
      pack: "fixture",
    });
    expect(group.refs).toHaveLength(1);
    expect(group.refs[0]).toMatchObject({
      id: "P-0001",
      type: "person",
      status: "open",
      title: "person one",
      pack: "fixture",
    });
    expect(group.refs[0].edges).toEqual([{ to: "OU-0001", job_title: "Lead" }]);
    expect(idx.get("OU-0002")!.linked_from!.members).toBeUndefined();
    expect(idx.get("P-0001")!.linked_from).toEqual({});
  });

  it("editing the source's edge moves the back-reference at the next derive", () => {
    const idx = indexOf(fixture());
    const person = idx.get("P-0001")!;
    person.meta.member_of = [{ to: "OU-0002", job_title: "Member" }];
    idx.setClaim(null); // run derive

    expect(idx.get("OU-0001")!.linked_from!.members).toBeUndefined();
    const group = idx.get("OU-0002")!.linked_from!.members;
    expect(group.refs.map((r) => r.id)).toEqual(["P-0001"]);
    expect(group.refs[0].edges).toEqual([{ to: "OU-0002", job_title: "Member" }]);
  });

  it("~<reverse> and #~<reverse> view columns read the facet", () => {
    const idx = indexOf(fixture());
    const resolved = findView([pack], "units")!;
    const answer = renderView(idx, [pack], resolved, {});
    const row = answer.data.rows![0];
    expect(row.id).toBe("OU-0001");
    expect(row.values).toMatchObject({ "~members": ["P-0001"], "#~members": 1 });
    expect(answer.text).toContain("~members=P-0001");
    expect(answer.text).toContain("#~members=1");
    const empty = answer.data.rows!.find((r) => r.id === "OU-0002");
    expect(empty?.values).toMatchObject({ "~members": [], "#~members": 0 });
  });
});

describe("a pack with no reverse declaration", () => {
  const noReverse = validatePack(
    {
      ...RAW,
      relations: RAW.relations.map(({ reverse: _reverse, ...rel }) => rel),
      views: [],
    },
    "fixture/pack.yaml",
  );
  const noReverseRegistry = validateRegistry([noReverse]);

  it("leaves linked_from unset on every node — the derive skips entirely", () => {
    const idx = new Index("<no-plans>", undefined, "fixture", noReverseRegistry);
    for (const n of fixture()) idx.items.set(n.meta.id, n);
    idx.setClaim(null); // run derive
    for (const it of idx.items.values()) expect(it.linked_from).toBeUndefined();
  });
});
