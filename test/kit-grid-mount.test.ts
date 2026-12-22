import { readFileSync } from "node:fs";
import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { setPackData } from "../web/pack.js";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import * as kit from "../web/kit/index.js";
import { GridRow, GridHeader } from "../web/kit/grid.js";

// TE-0619 / PG2 — acceptance at mount level: GridRow and GridHeader are
// rendered by preact into the tiny DOM tree (same setup as
// kit-search-mount). Layout itself is CSS; what the mount proves is that
// both rows compute the same grid-template-columns and put the state
// cell at the same position, that the title cell carries the full text
// in its title attribute, that a dropped row wears is-dropped, that a
// domains cell prints max chips then +n, and that hide_below drops a
// column under its viewport width.

const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;

setPackData({
  primary: "alpha",
  packs: {
    alpha: {
      name: "alpha",
      phases: ["draft", "ready", "in_progress", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft" },
        { id: "ready", phase: "ready" },
        { id: "active", phase: "in_progress" },
        { id: "achieved", phase: "done", terminal: true },
        { id: "dropped", phase: "closed", terminal: true },
      ],
      types: [{ id: "epic", container: true, claimable: true }],
    },
  },
  kernel: { finding_states: [] },
});

// the pack's declared columns plus the standard furniture a screen adds
const COLUMNS = [
  { key: "id", cell: "ref", width: 76 },
  { key: "title", cell: "text", width: "rest" },
  { key: "problems", cell: "problems", width: 96 },
  { key: "domains", cell: "domains", width: 200, max: 2 },
  { key: "derived_status", cell: "state", width: 112 },
  { key: "progress", cell: "progress", width: 150 },
  { key: "tier", cell: "chip", width: 80, hide_below: 1100 },
  { key: "actions", cell: "actions", width: 32 },
];

const rowA = {
  id: "TE-1",
  title: "a".repeat(10),
  status: "active",
  plan_state: "in_progress",
  plan_progress: { done: 1, total: 2 },
  domains: ["web"],
  tier: "standard",
};
const rowB = {
  id: "TE-2",
  title: "b".repeat(120),
  status: "ready",
  plan_progress: { done: 0, total: 3 },
  domains: ["web", "ui", "ops"],
  tier: "heavy",
};
const rowDropped = {
  id: "TE-3",
  title: "an old plan",
  status: "dropped",
  plan_state: "dropped",
  plan_progress: { done: 5, total: 5 },
  domains: [],
};

const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("expected a mounted node");
  return v;
};
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const byClass = (cls: string) => (el: FakeElement) =>
  (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);
const cellEls = (row: FakeElement) =>
  row.childNodes.filter((c): c is FakeElement => c.nodeType === 1);
const styleOf = (el: FakeElement) => el.style as unknown as Record<string, string>;

describe("kit grid (TE-0619): GridRow and GridHeader line up every column", () => {
  let host: FakeElement;
  const mount = (node: FakeNode) => {
    host = new FakeElement("div", doc);
    render(node as never, host as never);
    return host;
  };

  beforeEach(() => {
    host = new FakeElement("div", doc);
  });

  it("grid.js exports GridRow and GridHeader and the kit object carries both", () => {
    expect(typeof GridRow).toBe("function");
    expect(typeof GridHeader).toBe("function");
    expect((kit as Record<string, unknown>).GridRow).toBe(GridRow);
    expect((kit as Record<string, unknown>).GridHeader).toBe(GridHeader);
  });

  it("two rows with 10- and 120-character titles put the state cell at the same position on the same tracks", () => {
    mount(
      h(
        "div",
        {},
        h(GridRow as never, { columns: COLUMNS, row: rowA, viewportWidth: 1440 }),
        h(GridRow as never, { columns: COLUMNS, row: rowB, viewportWidth: 1440 }),
      ) as never,
    );
    const rows = all(host).filter(byClass("te-grid-row"));
    expect(rows).toHaveLength(2);
    const [a, b] = rows;
    // identical tracks — the fixed columns cannot drift with title length
    expect(styleOf(must(a)).gridTemplateColumns).toBe(styleOf(must(b)).gridTemplateColumns);
    expect(styleOf(must(a)).gridTemplateColumns).toContain("minmax(8rem,1fr)");
    // the state cell sits at the same index inside each row
    const stateIndex = (row: FakeElement) =>
      cellEls(row).findIndex((c) => (c.getAttribute("class") ?? "").includes("te-grid-cell-state"));
    expect(stateIndex(must(a))).toBeGreaterThanOrEqual(0);
    expect(stateIndex(must(a))).toBe(stateIndex(must(b)));
    // and the header draws the same tracks with a label per column
    const headHost = new FakeElement("div", doc);
    render(
      h(GridHeader as never, { columns: COLUMNS, viewportWidth: 1440 }) as never,
      headHost as never,
    );
    const head = all(headHost).find(byClass("te-grid-head"));
    expect(styleOf(must(head)).gridTemplateColumns).toBe(styleOf(must(a)).gridTemplateColumns);
    expect(all(must(head)).filter(byClass("te-grid-head-cell"))).toHaveLength(COLUMNS.length);
  });

  it("a 120-character title stays one line and carries the full title in its title attribute", () => {
    mount(h(GridRow as never, { columns: COLUMNS, row: rowB, viewportWidth: 1440 }) as never);
    const text = all(host).find(byClass("te-grid-text"));
    expect(must(text).getAttribute("title")).toBe(rowB.title);
    // one line is the .te-grid-text rule (nowrap + ellipsis) — the class is the contract
    expect(must(text).getAttribute("class")).toContain("te-grid-text");
  });

  it("a dropped row gets the is-dropped class (grey bar + struck state text)", () => {
    mount(h(GridRow as never, { columns: COLUMNS, row: rowDropped, viewportWidth: 1440 }) as never);
    const row = all(host).find(byClass("te-grid-row"));
    expect(must(row).getAttribute("class")).toContain("is-dropped");
    // the state cell still renders — the strike is the is-dropped CSS rule
    expect(
      all(must(row)).some((el) => (el.getAttribute("class") ?? "").includes("te-grid-cell-state")),
    ).toBe(true);
  });

  it("a domains cell with max 2 and 3 domains prints 2 chips and +1", () => {
    mount(h(GridRow as never, { columns: COLUMNS, row: rowB, viewportWidth: 1440 }) as never);
    const domains = all(host).find(byClass("te-grid-domains"));
    const chips = all(must(domains)).filter(byClass("triage-tag"));
    expect(chips).toHaveLength(2);
    expect(must(domains).textContent).toContain("+1");
  });

  it("a column with hide_below 1100 is hidden at 1000 px and shown at 1200 px", () => {
    mount(h(GridRow as never, { columns: COLUMNS, row: rowA, viewportWidth: 1000 }) as never);
    let row = all(host).find(byClass("te-grid-row"));
    expect(cellEls(must(row))).toHaveLength(COLUMNS.length - 1);
    expect(all(must(row)).some((el) => el.textContent === "heavy")).toBe(false);
    expect(styleOf(must(row)).gridTemplateColumns).not.toContain("80px");

    const headHost = new FakeElement("div", doc);
    render(
      h(GridHeader as never, { columns: COLUMNS, viewportWidth: 1000 }) as never,
      headHost as never,
    );
    const head = all(headHost).find(byClass("te-grid-head"));
    expect(all(must(head)).filter(byClass("te-grid-head-cell"))).toHaveLength(COLUMNS.length - 1);

    const wideHost = new FakeElement("div", doc);
    render(
      h(GridRow as never, { columns: COLUMNS, row: rowA, viewportWidth: 1200 }) as never,
      wideHost as never,
    );
    row = all(wideHost).find(byClass("te-grid-row"));
    expect(cellEls(must(row))).toHaveLength(COLUMNS.length);
    expect(all(must(row)).some((el) => el.textContent === "standard")).toBe(true);
  });

  // TE-0870 — the marks used to size to their text, so their edges moved
  // from row to row. The mount proves every mark is the direct child of its
  // cell (an empty tier included); the stylesheet rule on that child is what
  // makes it fill the fixed track.
  it("state and tier marks fill their cell in every row, an empty tier included", () => {
    const marks = [
      { status: "draft", tier: "light" },
      { status: "ready", tier: "standard" },
      { derived_status: "active", tier: "heavy" },
      { plan_state: "in_progress", tier: "" },
      { status: "achieved" },
    ];
    mount(
      h(
        "div",
        {},
        ...marks.map((m, i) =>
          h(GridRow as never, {
            columns: COLUMNS,
            row: { id: `TE-${i}`, title: "t", ...m },
            viewportWidth: 1440,
          }),
        ),
      ) as never,
    );
    for (const cell of ["te-grid-cell-state", "te-grid-cell-chip"]) {
      const cells = all(host).filter(byClass(cell));
      expect(cells).toHaveLength(marks.length);
      for (const c of cells) expect(cellEls(c)).toHaveLength(1);
    }
    const tiers = all(host).filter(byClass("te-grid-chip"));
    expect(tiers.map((c) => c.textContent)).toEqual(["light", "standard", "heavy", "", ""]);

    const css = readFileSync(new URL("../web/teamengage.css", import.meta.url), "utf8");
    const rule = must(
      /\.te-grid-cell-state > \*,\s*\.te-grid-cell-chip > \* \{([^}]*)\}/.exec(css)?.[1],
    );
    for (const decl of [
      "box-sizing: border-box",
      "width: 100%",
      "min-width: 0",
      "overflow: hidden",
      "text-align: center",
      "text-overflow: ellipsis",
    ])
      expect(rule).toContain(`${decl};`);
  });
});
