import { describe, expect, it } from "vitest";
import YAML from "yaml";
import {
  findView,
  parseViewFilter,
  renderView,
  unknownViewError,
  viewIds,
  type ResolvedView,
  type ViewSource,
} from "./view.js";
import { validatePack, validateRegistry, PackError, type Pack } from "./load.js";
import type { IndexedItem } from "../index/index.js";
import type { ItemMeta } from "../model/item.js";

/**
 * TE-0542 / SV6: pack views as query shapes. The fixture pack declares
 * one of each kind — a part_of tree with progress, a value/target
 * scorecard, a unit-laned board and a plain list — and the tests read
 * the same compact text and JSON data the agent and API surfaces share.
 */

const FIXTURE_YAML = `name: alpha
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft, open], agent: [active, achieved, dropped]}
actors: [agent, human, daemon]
types:
  - {id: cycle}
  - {id: goal}
  - {id: task}
  - {id: person, class: entity}
  - {id: org_unit, class: entity}
relations:
  - {id: part_of, field: parent, to: [cycle, goal, task], child: container, acyclic: true}
  - {id: accountable_unit, field: unit, to: [org_unit], effect: none, inherits_down: part_of}
fields:
  title: {kind: string}
  parent: {kind: ref, optional: true}
  unit: {kind: ref, optional: true}
  value: {kind: number, optional: true}
  target: {kind: number, optional: true}
transitions:
  - {action: open, from: [draft], to: open, by: any}
  - {action: claim, from: [open], to: active, by: agent_or_human, types: [cycle, goal, task]}
views:
  - id: org-tree
    kind: tree
    types: [cycle, goal, task]
    edge: part_of
    root: cycle
    columns: [unit]
  - id: goal-score
    kind: scorecard
    types: [goal]
    columns: [value, target]
    filter: {unit: main}
  - id: task-board
    kind: board
    types: [task]
    lanes: [unit]
  - id: people
    kind: list
    types: [person]
    columns: [unit]
`;

const pack: Pack = validatePack(YAML.parse(FIXTURE_YAML), "alpha");

function item(
  id: string,
  type: string,
  status: string,
  fields: Record<string, unknown> = {},
): IndexedItem {
  return {
    meta: { id, type, title: `title ${id}`, status, ...fields } as unknown as ItemMeta,
    sections: [],
    artifacts: [],
    checks: [],
    path: `${id}.md`,
    blocked: false,
    paused: false,
    blocks: [],
    children: [],
  } as unknown as IndexedItem;
}

const ITEMS: IndexedItem[] = [
  item("C-0001", "cycle", "active", { unit: "hq" }),
  item("G-0001", "goal", "active", { parent: "C-0001", unit: "main", value: 7, target: 10 }),
  item("G-0002", "goal", "open", { parent: "C-0001", unit: "east", value: 3, target: 5 }),
  item("T-0001", "task", "achieved", { parent: "G-0001", unit: "main" }),
  item("T-0002", "task", "active", { parent: "G-0001", unit: "main" }),
  item("T-0003", "task", "open", { parent: "G-0002", unit: "east" }),
  item("P-0001", "person", "open", { unit: "main" }),
  item("P-0002", "person", "open", { unit: "east" }),
];

const src: ViewSource = {
  items: new Map(ITEMS.map((it) => [it.meta.id, it])),
  packOf: () => pack,
};

function resolved(id: string): ResolvedView {
  const r = findView([pack], id);
  if (!r) throw new Error(`fixture view '${id}' missing`);
  return r;
}

const render = (id: string, filter?: unknown) => renderView(src, [pack], resolved(id), filter);

describe("views in the pack schema (TE-0542 / SV6)", () => {
  it("loads the four view kinds with their parameters", () => {
    expect(pack.views?.map((v) => `${v.id}:${v.kind}`)).toEqual([
      "org-tree:tree",
      "goal-score:scorecard",
      "task-board:board",
      "people:list",
    ]);
    expect(viewIds([pack])).toEqual(["org-tree", "goal-score", "task-board", "people"]);
  });

  it("refuses a tree without an edge and a scorecard without columns", () => {
    const raw = YAML.parse(FIXTURE_YAML);
    raw.views = [{ id: "x", kind: "tree", types: ["task"] }];
    expect(() => validatePack(raw, "alpha")).toThrow(/needs an edge/);
    raw.views = [{ id: "x", kind: "scorecard", types: ["goal"] }];
    expect(() => validatePack(raw, "alpha")).toThrow(/needs columns/);
  });

  it("accepts kind gantt; an unknown kind is refused naming all five kinds (TE-0553)", () => {
    const raw = YAML.parse(FIXTURE_YAML);
    raw.fields.starts_on = { kind: "date", optional: true };
    raw.views = [{ id: "x", kind: "gantt", types: ["task"], start: "starts_on", end: "created" }];
    expect(() => validatePack(raw, "alpha")).not.toThrow();
    raw.views = [{ id: "x", kind: "spiral", types: ["task"] }];
    expect(() => validatePack(raw, "alpha")).toThrow(PackError);
    expect(() => validatePack(raw, "alpha")).toThrow(
      /Expected 'list' \| 'tree' \| 'board' \| 'scorecard' \| 'gantt'/,
    );
  });

  it("refuses undeclared types, edges, columns, lanes and filter fields", () => {
    const raw = YAML.parse(FIXTURE_YAML);
    raw.views = [{ id: "x", kind: "list", types: ["ghost"] }];
    expect(() => validatePack(raw, "alpha")).toThrow(/undeclared type/);
    raw.views = [{ id: "x", kind: "tree", types: ["task"], edge: "ghost" }];
    expect(() => validatePack(raw, "alpha")).toThrow(/undeclared relation/);
    raw.views = [{ id: "x", kind: "list", types: ["task"], columns: ["ghost"] }];
    expect(() => validatePack(raw, "alpha")).toThrow(/pack fields map/);
    raw.views = [{ id: "x", kind: "board", types: ["task"], lanes: ["ghost"] }];
    expect(() => validatePack(raw, "alpha")).toThrow(/neither a pack field nor a relation/);
    raw.views = [{ id: "x", kind: "list", types: ["task"], filter: { ghost: 1 } }];
    expect(() => validatePack(raw, "alpha")).toThrow(/undeclared field/);
  });

  it("validateRegistry refuses a view id declared twice across packs", () => {
    const other = YAML.parse(FIXTURE_YAML);
    other.name = "beta";
    const a = validatePack(YAML.parse(FIXTURE_YAML), "alpha");
    const b = validatePack(other, "beta");
    expect(() => validateRegistry([a, b])).toThrow(PackError);
    expect(() => validateRegistry([a, b])).toThrow(/view 'org-tree'/);
  });
});

describe("renderView (TE-0542 / SV6)", () => {
  it("tree: indented lines with status, phase and progress", () => {
    const r = render("org-tree");
    expect(r.text).toContain("view org-tree (tree) pack=alpha");
    expect(r.text).toContain("- C-0001 active (in_progress) — title C-0001 progress 1/3 unit=hq");
    expect(r.text).toContain("  - G-0001 active (in_progress) — title G-0001 progress 1/2 unit=main");
    expect(r.text).toContain("    - T-0001 achieved (done) — title T-0001 unit=main");
    expect(r.text).toContain("    - T-0002 active (in_progress) — title T-0002 unit=main");
    expect(r.text).toContain("  - G-0002 open (ready) — title G-0002 progress 0/1 unit=east");
    // the JSON carries the same tree
    const c1 = r.data.roots?.[0];
    expect(c1?.id).toBe("C-0001");
    expect(c1?.progress).toEqual({ done: 1, total: 3 });
    expect(c1?.children.map((c) => c.id)).toEqual(["G-0001", "G-0002"]);
    expect(c1?.children[0]?.children.map((c) => c.id)).toEqual(["T-0001", "T-0002"]);
  });

  it("tree: a request filter narrows the forest — a parent outside scope leaves its children as roots", () => {
    const filtered = render("org-tree", { unit: "east" });
    expect(filtered.text).not.toContain("C-0001");
    expect(filtered.text).not.toContain("T-0001");
    expect(filtered.text).not.toContain("T-0002");
    expect(filtered.data.roots?.map((n) => n.id)).toEqual(["G-0002"]);
    expect(filtered.data.roots?.[0]?.children.map((c) => c.id)).toEqual(["T-0003"]);
  });

  it("tree: an inherited accountable unit matches the unit filter", () => {
    const inherited = item("T-0004", "task", "open", { parent: "G-0002" });
    inherited.effective_values = {
      accountable_unit: { refs: ["east"], origin: { kind: "inherited", from: "G-0002" } },
    };
    const inheritedSrc: ViewSource = {
      items: new Map([...src.items, [inherited.meta.id, inherited]]),
      packOf: src.packOf,
    };
    const r = renderView(inheritedSrc, [pack], resolved("org-tree"), { unit: "east" });
    expect(r.data.roots?.map((n) => n.id)).toEqual(["G-0002"]);
    expect(r.data.roots?.[0]?.children.map((c) => c.id)).toEqual(["T-0003", "T-0004"]);
    expect(r.text).toContain("T-0004");
  });

  it("scorecard: the declared filter applies and columns print value vs target", () => {
    const r = render("goal-score");
    // pack filter unit=main keeps G-0001 only
    expect(r.text).toContain("- G-0001 active (in_progress) — title G-0001 value=7 target=10");
    expect(r.text).not.toContain("G-0002");
    const rows = r.data.rows ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.values).toEqual({ value: 7, target: 10 });
  });

  it("board: phase groups with lane rows", () => {
    const r = render("task-board");
    expect(r.text).toContain("in_progress (1)");
    expect(r.text).toContain("  main (1)");
    expect(r.text).toContain("    - T-0002 active (in_progress) — title T-0002");
    expect(r.text).toContain("ready (1)");
    expect(r.text).toContain("  east (1)");
    expect(r.text).toContain("done (1)");
    const groups = r.data.groups ?? [];
    expect(groups.map((g) => g.phase)).toEqual(["ready", "in_progress", "done"]);
    const inProgress = groups.find((g) => g.phase === "in_progress");
    expect(inProgress?.lanes.map((l) => `${l.lane}:${l.rows.length}`)).toEqual(["main:1"]);
  });

  it("list: rows in id order with declared columns", () => {
    const r = render("people");
    expect(r.text).toContain("- P-0001 open (ready) — title P-0001 unit=main");
    expect(r.text).toContain("- P-0002 open (ready) — title P-0002 unit=east");
    expect(r.data.rows?.map((x) => x.id)).toEqual(["P-0001", "P-0002"]);
  });

  it("a request filter merges over the pack's and narrows rows", () => {
    const r = render("people", { unit: "east" });
    expect(r.data.rows?.map((x) => x.id)).toEqual(["P-0002"]);
    const json = render("people", '{"unit":"main"}');
    expect(json.data.rows?.map((x) => x.id)).toEqual(["P-0001"]);
    const pairs = render("people", "unit=east");
    expect(pairs.data.rows?.map((x) => x.id)).toEqual(["P-0002"]);
  });

  it("parseViewFilter refuses malformed input", () => {
    expect(parseViewFilter(undefined)).toEqual({});
    expect(parseViewFilter('{"a":1}')).toEqual({ a: 1 });
    expect(parseViewFilter("a=1&b=true")).toEqual({ a: "1", b: true });
    expect(() => parseViewFilter("[1,2]")).toThrow(/object or a key=value/);
    expect(() => parseViewFilter("{bad")).toThrow(/not JSON/);
    expect(() => parseViewFilter(42)).toThrow(/object or a key=value/);
  });
});

describe("view row furniture (TE-0556)", () => {
  const srcOf = (items: IndexedItem[]): ViewSource => ({
    items: new Map(items.map((it) => [it.meta.id, it])),
    packOf: () => pack,
  });

  it("list rows carry claim, deps, domains, star, plan/idea state and participants", () => {
    const a = item("P-0100", "person", "open", {
      domains: ["eng"],
      depends_on: ["P-0001"],
      star_color: "blue",
      project: "demo",
    });
    a.claim = {
      holder: "agent-1@host#s1",
      machine: "host",
      claimed_at: "2024-01-01T00:00:00Z",
      last_seen: "2024-01-01T00:00:00Z",
    } as IndexedItem["claim"];
    a.blocked = true;
    a.paused = true;
    a.paused_by = "P-0001";
    a.plan_state = "in_progress" as IndexedItem["plan_state"];
    a.plan_progress = { done: 1, total: 3 };
    a.idea_state = "ready" as IndexedItem["idea_state"];
    a.idea_progress = { done: 2, total: 5 };
    a.idea_refs = ["I-0001"];
    a.idea_superseded = true;
    a.sections = [{ heading: "Participants", body: "- alice\n- bob" }];
    const b = item("P-0101", "person", "draft");
    const r = renderView(srcOf([a, b]), [pack], resolved("people"), undefined);
    const row = r.data.rows?.find((x) => x.id === "P-0100");
    expect(row?.domains).toEqual(["eng"]);
    expect(row?.depends_on).toEqual(["P-0001"]);
    expect(row?.project).toBe("demo");
    expect(row?.claim?.holder).toBe("agent-1@host#s1");
    expect(row?.blocked).toBe(true);
    expect(row?.paused).toBe(true);
    expect(row?.paused_by).toBe("P-0001");
    expect(row?.star_color).toBe("blue");
    expect(row?.plan_state).toBe("in_progress");
    expect(row?.plan_progress).toEqual({ done: 1, total: 3 });
    expect(row?.idea_state).toBe("ready");
    expect(row?.idea_progress).toEqual({ done: 2, total: 5 });
    expect(row?.idea_refs).toEqual(["I-0001"]);
    expect(row?.idea_superseded).toBe(true);
    expect(row?.participants).toEqual(["alice", "bob"]);
    // a row without the furniture answers undefined, never a crash
    const plain = r.data.rows?.find((x) => x.id === "P-0101");
    expect(plain?.participants).toBeUndefined();
    expect(plain?.plan_state).toBeUndefined();
  });

  it("tree nodes name their direct draft-phase children for approve-all", () => {
    const parent = item("C-0200", "cycle", "active");
    const draftKid = item("T-0200", "task", "draft", { parent: "C-0200" });
    const doneKid = item("T-0201", "task", "achieved", { parent: "C-0200" });
    parent.children = ["T-0200", "T-0201"];
    const r = renderView(
      srcOf([parent, draftKid, doneKid]),
      [pack],
      resolved("org-tree"),
      undefined,
    );
    const node = r.data.roots?.find((n) => n.id === "C-0200");
    // draft_children reads the index's children list — the same set
    // /api/batch approve walks — filtered to the draft phase
    expect(node?.draft_children).toEqual(["T-0200"]);
    const kids = node?.children ?? [];
    expect(kids.find((k) => k.id === "T-0200")?.draft_children).toBeUndefined();
  });
});

describe("ref columns (TE-0561 / OR2)", () => {
  const REF_YAML = `name: beta
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft, open], agent: [active, achieved, dropped]}
actors: [agent, human, daemon]
transitions:
  - {action: open, from: [draft], to: open, by: any}
types:
  - {id: org_unit, class: entity}
  - {id: person, class: entity}
relations:
  - id: member_of
    field: member_of
    to: [org_unit]
    effect: none
    instance_fields:
      job_title: {kind: string}
fields:
  title: {kind: string}
  name: {kind: string, optional: true}
  member_of: {kind: ref, optional: true}
  mentors: {kind: array, items: ref, optional: true}
views:
  - id: people
    kind: list
    types: [person]
    columns: [name, member_of, member_of.job_title, mentors]
`;
  const refPack: Pack = validatePack(YAML.parse(REF_YAML), "beta");
  const refItems: IndexedItem[] = [
    item("U-0001", "org_unit", "open", { name: "Sales", title: "Sales unit page" }),
    item("U-0002", "org_unit", "open", { title: "Engineering" }),
    item("P-0001", "person", "open", {
      name: "Maya",
      member_of: { to: "U-0001", job_title: "CTO" },
      mentors: ["P-0002"],
    }),
    item("P-0002", "person", "open", { member_of: "U-0002", mentors: [] }),
    item("P-0003", "person", "open", { member_of: "U-9999" }),
    item("P-0004", "person", "open", { member_of: "main" }),
  ];
  const refSrc: ViewSource = {
    items: new Map(refItems.map((it) => [it.meta.id, it])),
    packOf: () => refPack,
  };
  const refView = findView([refPack], "people");
  if (!refView) throw new Error("fixture view 'people' missing");
  const renderRefs = () => renderView(refSrc, [refPack], refView, undefined);

  it("ref columns print name [ID] and resolve against the index", () => {
    const r = renderRefs();
    expect(r.text).toContain("member_of=Sales [U-0001]");
    // the title is the fallback when the target carries no name field
    expect(r.text).toContain("member_of=Engineering [U-0002]");
    // a list field shows every target
    expect(r.text).toContain("mentors=title P-0002 [P-0002]");
  });

  it("a dotted column prints the edge attribute on the resolved ref", () => {
    const r = renderRefs();
    expect(r.text).toContain("member_of.job_title=Sales [U-0001] job_title=CTO");
    // a bare ref has no edge object — the attribute prints an em dash
    expect(r.text).toContain("member_of.job_title=Engineering [U-0002] job_title=—");
  });

  it("an unresolved ref keeps its raw id marked unresolved; non-ref strings stay plain", () => {
    const r = renderRefs();
    expect(r.text).toContain("member_of=U-9999 (unresolved)");
    expect(r.text).toContain("member_of=main");
    expect(r.text).not.toContain("main (unresolved)");
  });

  it("the JSON rows carry the resolved ref entries with edge objects", () => {
    const r = renderRefs();
    const rows = Object.fromEntries((r.data.rows ?? []).map((x) => [x.id, x.values ?? {}]));
    expect(rows["P-0001"]?.member_of).toEqual({
      ref: "U-0001",
      id: "U-0001",
      name: "Sales",
      edge: { to: "U-0001", job_title: "CTO" },
    });
    expect(rows["P-0001"]?.["member_of.job_title"]).toEqual(rows["P-0001"]?.member_of);
    expect(rows["P-0001"]?.mentors).toEqual([{ ref: "P-0002", id: "P-0002", name: "title P-0002" }]);
    expect(rows["P-0003"]?.member_of).toEqual({ ref: "U-9999", unresolved: true });
    expect(rows["P-0004"]?.member_of).toBe("main");
    expect(rows["P-0002"]?.member_of).toEqual({ ref: "U-0002", id: "U-0002", name: "Engineering" });
  });

  it("validatePack refuses dotted columns on non-ref fields and undeclared instance fields", () => {
    const raw = YAML.parse(REF_YAML);
    raw.views[0].columns = ["member_of.bogus"];
    expect(() => validatePack(raw, "beta")).toThrow(/instance field 'bogus'/);
    raw.views[0].columns = ["name.job_title"];
    expect(() => validatePack(raw, "beta")).toThrow(/not a ref field/);
    raw.views[0].columns = ["ghost.job_title"];
    expect(() => validatePack(raw, "beta")).toThrow(/not in the pack fields map/);
    // the declared pair still loads
    raw.views[0].columns = ["member_of.job_title"];
    expect(() => validatePack(raw, "beta")).not.toThrow();
  });
});

describe("gantt views (TE-0640 / G1)", () => {
  const GANTT_YAML = `name: gantt
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft, open], agent: [active, achieved, dropped]}
actors: [agent, human, daemon]
types:
  - {id: item}
relations:
  - {id: part_of, field: parent, to: [item], child: same_type, acyclic: true}
  - {id: needs, field: needs, to: [item], effect: none}
fields:
  title: {kind: string}
  parent: {kind: ref, optional: true}
  needs: {kind: array, items: ref, optional: true}
  starts_on: {kind: date, optional: true}
  due: {kind: date, optional: true, drives: {flags: {overdue: "0d"}}}
  milestones: {kind: array, items: object, optional: true, drives: {member: due, flags: {ms_late: "0d"}}}
  site: {kind: string, optional: true}
transitions:
  - {action: open, from: [draft], to: open, by: any}
views:
  - id: plan
    kind: gantt
    types: [item]
    edge: part_of
    deps: needs
    start: [starts_on, created]
    end: [due]
    milestones: milestones
    columns: [site]
  - id: by-site
    kind: gantt
    types: [item]
    edge: part_of
    start: starts_on
    end: due
    group_by: site
`;

  const gPack: Pack = validatePack(YAML.parse(GANTT_YAML), "gantt");

  const gItems: IndexedItem[] = [
    item("I-0001", "item", "active", { starts_on: "2026-01-01", due: "2026-02-01", site: "alpha" }),
    item("I-0002", "item", "open", {
      created: "2026-01-10",
      due: "2026-03-01",
      site: "alpha",
      parent: "I-0001",
      needs: ["I-0001"],
    }),
    // end and no start — a milestone point
    item("I-0003", "item", "open", { due: "2026-04-01", site: "gamma" }),
    // no dates at all — lands in unscheduled, never dropped
    item("I-0004", "item", "open", { site: "alpha" }),
    // milestone entries only — still a dated row
    item("I-0005", "item", "active", {
      milestones: [{ due: "2020-01-15", label: "mid" }],
      site: "beta",
    }),
    // scheduled but banded away from its parent — a root in its own band
    item("I-0006", "item", "open", {
      starts_on: "2026-01-05",
      due: "2026-02-20",
      site: "beta",
      parent: "I-0001",
    }),
  ];
  gItems[0]!.date_flags = ["overdue"];

  const gSrc: ViewSource = {
    items: new Map(gItems.map((it) => [it.meta.id, it])),
    packOf: () => gPack,
  };
  const gResolved = (id: string): ResolvedView => {
    const r = findView([gPack], id);
    if (!r) throw new Error(`fixture view '${id}' missing`);
    return r;
  };

  it("refuses a gantt with no date source and undeclared field/relation names", () => {
    const raw = YAML.parse(GANTT_YAML);
    raw.views = [{ id: "x", kind: "gantt", types: ["item"] }];
    expect(() => validatePack(raw, "gantt")).toThrow(/needs a start or an end/);
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], start: "ghost" }];
    expect(() => validatePack(raw, "gantt")).toThrow(/not in the pack fields map/);
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], start: "site" }];
    expect(() => validatePack(raw, "gantt")).toThrow(/not a date field/);
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], end: "created", milestones: "ghost" }];
    expect(() => validatePack(raw, "gantt")).toThrow(/not in the pack fields map/);
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], end: "created", milestones: "site" }];
    expect(() => validatePack(raw, "gantt")).toThrow(/not an array-of-object/);
    raw.fields.plain_objs = { kind: "array", items: "object", optional: true };
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], end: "created", milestones: "plain_objs" }];
    expect(() => validatePack(raw, "gantt")).toThrow(/drives\.member/);
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], end: "created", deps: "ghost" }];
    expect(() => validatePack(raw, "gantt")).toThrow(/undeclared relation/);
    raw.views = [{ id: "x", kind: "list", types: ["item"], start: "created" }];
    expect(() => validatePack(raw, "gantt")).toThrow(/gantt-only/);
  });

  it("validateRegistry resolves a pack: deps across the registry", () => {
    const raw = YAML.parse(GANTT_YAML);
    raw.views[0].deps = "ghostpack:needs";
    const p = validatePack(raw, "gantt");
    expect(() => validateRegistry([p])).toThrow(/deps unknown pack/);
    const ok = YAML.parse(GANTT_YAML);
    ok.views[0].deps = "gantt:needs";
    expect(() => validateRegistry([validatePack(ok, "gantt")])).not.toThrow();
  });

  it("gantt: bars, fallback start, milestone point, unscheduled, links and flags", () => {
    const r = renderView(gSrc, [gPack], gResolved("plan"), undefined);
    expect(r.text).toContain("view plan (gantt) pack=gantt");
    // root bars in start order — I-0002 and I-0006 nest under I-0001
    const roots = r.data.bars ?? [];
    expect(roots.map((b) => b.id)).toEqual(["I-0001", "I-0003", "I-0005"]);
    const i1 = roots[0]!;
    expect(i1.start).toBe("2026-01-01T00:00:00.000Z");
    expect(i1.start_field).toBe("starts_on");
    expect(i1.end).toBe("2026-02-01T00:00:00.000Z");
    expect(i1.date_flags).toEqual(["overdue"]);
    expect(i1.children?.map((c) => c.id)).toEqual(["I-0006", "I-0002"]);
    // I-0002 fell back to created — its starts_on is unset
    const i2 = i1.children?.[1];
    expect(i2?.id).toBe("I-0002");
    expect(i2?.start).toBe("2026-01-10T00:00:00.000Z");
    expect(i2?.start_field).toBe("created");
    // an end with no start is a milestone point
    const i3 = roots.find((b) => b.id === "I-0003");
    expect(i3?.milestone).toBe(true);
    expect(i3?.end).toBe("2026-04-01T00:00:00.000Z");
    expect(i3?.start).toBeUndefined();
    // a milestone-only node is a dated row, not unscheduled
    const i5 = roots.find((b) => b.id === "I-0005");
    expect(i5?.points?.[0]?.date).toBe("2020-01-15T00:00:00.000Z");
    expect(i5?.points?.[0]?.label).toBe("mid");
    expect(i5?.points?.[0]?.due).toBe("2020-01-15");
    // deps edges become finish-to-start links
    expect(r.data.links).toEqual([{ from: "I-0001", to: "I-0002" }]);
    // a node with no dates is not dropped
    expect(r.data.unscheduled?.map((x) => x.id)).toEqual(["I-0004"]);
    // the text prints one compact line per bar — the same nodes the JSON carries
    expect(r.text).toContain("- I-0001 active (in_progress) — title I-0001 2026-01-01→2026-02-01 flags=overdue site=alpha");
    expect(r.text).toContain("  - I-0006 open (ready) — title I-0006 2026-01-05→2026-02-20 site=beta");
    expect(r.text).toContain("  - I-0002 open (ready) — title I-0002 2026-01-10→2026-03-01 deps=I-0001 site=alpha");
    expect(r.text).toContain("- I-0003 open (ready) — title I-0003 ◆ 2026-04-01 site=gamma");
    expect(r.text).toContain("- I-0005 active (in_progress) — title I-0005 points=2020-01-15 site=beta");
    expect(r.text).toContain("unscheduled (1)");
    expect(r.text).toContain("- I-0004 open (ready) — title I-0004 site=alpha");
    const textIds = [...r.text.matchAll(/^\s*- ([A-Z]-\d{4}) /gm)].map((m) => m[1]);
    const jsonIds = [
      ...(function flat(bars: typeof roots): string[] {
        return bars.flatMap((b) => [b.id, ...flat(b.children ?? [])]);
      })(roots),
      ...(r.data.unscheduled ?? []).map((x) => x.id),
    ];
    expect(textIds.sort()).toEqual(jsonIds.sort());
  });

  it("gantt: group_by gives one band per value and edge nests inside the band", () => {
    const r = renderView(gSrc, [gPack], gResolved("by-site"), undefined);
    const bands = r.data.bands ?? [];
    expect(bands.map((b) => b.band)).toEqual(["alpha", "beta", "gamma"]);
    const alpha = bands[0]!;
    // I-0002's parent is a bar in the same band — it nests under it
    expect(alpha.bars.map((b) => b.id)).toEqual(["I-0001"]);
    // I-0002 has no starts_on — under by-site's scalar start it is an
    // end-only milestone point banded with its parent
    expect(alpha.bars[0]?.children.map((c) => c.id)).toEqual(["I-0002"]);
    const beta = bands[1]!;
    // I-0006's parent sits in another band — it is a root of its own
    expect(beta.bars.map((b) => b.id)).toEqual(["I-0006"]);
    expect(beta.bars[0]?.children).toEqual([]);
    const gamma = bands[2]!;
    expect(gamma.bars[0]?.id).toBe("I-0003");
    expect(gamma.bars[0]?.milestone).toBe(true);
    // unscheduled rows stay a flat list under the bands — by-site declares
    // no milestones field, so milestone-only I-0005 carries no dates here
    expect(r.data.unscheduled?.map((x) => x.id)).toEqual(["I-0004", "I-0005"]);
    expect(r.text).toContain("alpha (2)");
    expect(r.text).toContain("beta (1)");
    expect(r.text).toContain("unscheduled (2)");
  });
});

describe("gantt requires gate (TE-0642)", () => {
  const GATED_YAML = `name: gated
version: "0.1.0"
phases: [draft, ready, in_progress, done, closed]
statuses:
  - {id: draft, phase: draft}
  - {id: open, phase: ready}
  - {id: active, phase: in_progress}
  - {id: achieved, phase: done, terminal: true}
  - {id: dropped, phase: closed, terminal: true, closed_as: dropped}
turn: {human: [draft, open], agent: [active, achieved, dropped]}
actors: [agent, human, daemon]
types:
  - {id: item}
fields:
  title: {kind: string}
  starts_on: {kind: date, optional: true}
  due: {kind: date, optional: true}
transitions:
  - {action: open, from: [draft], to: open, by: any}
views:
  - id: gated
    kind: gantt
    types: [item]
    start: [starts_on, created]
    end: due
    requires: end
  - id: gated-start
    kind: gantt
    types: [item]
    start: starts_on
    end: due
    requires: start
`;

  const rPack: Pack = validatePack(YAML.parse(GATED_YAML), "gated");

  const rItems: IndexedItem[] = [
    // start_on + due — a bar starting at starts_on
    item("R-0001", "item", "open", { starts_on: "2026-01-01", due: "2026-02-01" }),
    // created + due — a bar starting at the created fallback
    item("R-0002", "item", "open", { created: "2026-01-10", due: "2026-03-01" }),
    // due only, no start source — scheduled, an end-only point
    item("R-0003", "item", "open", { due: "2026-04-01" }),
    // start_on but no due — under requires: end it is unscheduled
    item("R-0004", "item", "open", { starts_on: "2026-01-05" }),
    // created but no due — under requires: end it is unscheduled
    item("R-0005", "item", "open", { created: "2026-01-15" }),
    // no dates at all — unscheduled either way
    item("R-0006", "item", "open", {}),
  ];

  const rSrc: ViewSource = {
    items: new Map(rItems.map((it) => [it.meta.id, it])),
    packOf: () => rPack,
  };
  const rResolved = (id: string): ResolvedView => {
    const r = findView([rPack], id);
    if (!r) throw new Error(`fixture view '${id}' missing`);
    return r;
  };

  it("requires: end lands start-carrying items with no end in unscheduled", () => {
    const r = renderView(rSrc, [rPack], rResolved("gated"), undefined);
    const bars = r.data.bars ?? [];
    expect(bars.map((b) => b.id)).toEqual(["R-0001", "R-0002", "R-0003"]);
    expect(bars[0]?.start_field).toBe("starts_on");
    expect(bars[1]?.start_field).toBe("created");
    expect(bars[2]?.milestone).toBe(true);
    expect(r.data.unscheduled?.map((x) => x.id)).toEqual(["R-0004", "R-0005", "R-0006"]);
    expect(r.text).toContain("unscheduled (3)");
  });

  it("requires: start lands end-carrying items with no start in unscheduled", () => {
    const r = renderView(rSrc, [rPack], rResolved("gated-start"), undefined);
    const bars = r.data.bars ?? [];
    // R-0004 has a start with no end — an open bar; R-0003's due alone
    // does not schedule it; R-0005's created is not a named start source
    expect(bars.map((b) => b.id)).toEqual(["R-0001", "R-0004"]);
    expect(r.data.unscheduled?.map((x) => x.id)).toEqual(["R-0002", "R-0003", "R-0005", "R-0006"]);
  });

  it("refuses requires on a non-gantt view and requires without its date source", () => {
    const raw = YAML.parse(GATED_YAML);
    raw.views = [{ id: "x", kind: "list", types: ["item"], requires: "end" }];
    expect(() => validatePack(raw, "gated")).toThrow(/gantt-only/);
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], start: "starts_on", requires: "end" }];
    expect(() => validatePack(raw, "gated")).toThrow(/requires 'end' but declares no end/);
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], end: "due", requires: "start" }];
    expect(() => validatePack(raw, "gated")).toThrow(/requires 'start' but declares no start/);
    // an unknown gate fails the enum
    raw.views = [{ id: "x", kind: "gantt", types: ["item"], end: "due", requires: "middle" }];
    expect(() => validatePack(raw, "gated")).toThrow();
  });
});

describe("unknown view ids (TE-0542 / SV6)", () => {
  it("findView misses and unknownViewError lists the declared views", () => {
    expect(findView([pack], "ghost")).toBeUndefined();
    const err = unknownViewError([pack], "ghost");
    expect(err.message).toContain("unknown view 'ghost'");
    expect(err.message).toContain("org-tree");
    expect(err.message).toContain("people");
    const bare = unknownViewError([], "ghost");
    expect(bare.message).toContain("no pack declares views");
  });
});
