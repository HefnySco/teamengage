import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { h, render } from "preact";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setPackData } from "../web/pack.js";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import { GanttView } from "../web/views/gantt.js";
import { PackViewBody } from "../web/kit/pack-view.js";
import { setLang, UI_STRINGS } from "../web/i18n.js";

// TE-0641 / G2 — the gantt screen at mount level: the fixture mirrors
// TE-0640's builder output (nested bars, an end-only milestone, dated
// points, date flags, one link, one unscheduled row) and the checks are
// the acceptance items — bars, a milestone, a dependency arrow, the today
// line and the unscheduled list in the DOM; the zoom control switching
// the axis between day/week/month; Arabic turning the axis right to left
// with Arabic labels; a bar click opening the item; and a gantt-kind pack
// view routing to the generic screen. jsdom is not a dependency.

const doc = new FakeDocument();
const g = globalThis as Record<string, unknown>;
g.document = doc;
// SmartSearch (page-tools.js) registers a keydown listener in a mount
// effect; a missing global throws inside preact's effect flush and drops
// the effects queued behind it — the fold test's state reset depends on
// that queue completing
g.addEventListener = () => {};
g.removeEventListener = () => {};

setPackData({
  primary: "g",
  packs: {
    g: {
      name: "g",
      phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
      statuses: [
        { id: "open", phase: "ready" },
        { id: "active", phase: "in_progress" },
        { id: "ended", phase: "done", terminal: true },
      ],
      types: [{ id: "item", claimable: true }],
      views: [{ id: "plan", kind: "gantt" }],
    },
  },
  kernel: { finding_states: [] },
});

const DATA = {
  view: { id: "plan", kind: "gantt", pack: "g" },
  filter: {},
  bars: [
    {
      id: "I-0001",
      title: "phase one",
      status: "active",
      phase: "in_progress",
      type: "item",
      start: "2026-01-01T00:00:00.000Z",
      start_field: "starts_on",
      end: "2026-02-01T00:00:00.000Z",
      end_field: "due",
      date_flags: ["overdue"],
      children: [
        {
          id: "I-0002",
          title: "part two",
          status: "open",
          phase: "ready",
          type: "item",
          start: "2026-01-10T00:00:00.000Z",
          end: "2026-03-01T00:00:00.000Z",
          children: [],
        },
      ],
    },
    {
      id: "I-0003",
      title: "release day",
      status: "open",
      phase: "ready",
      type: "item",
      end: "2026-04-01T00:00:00.000Z",
      milestone: true,
      children: [],
    },
    {
      id: "I-0005",
      title: "checkpoints",
      status: "active",
      phase: "in_progress",
      type: "item",
      points: [{ date: "2026-01-15T00:00:00.000Z", label: "mid" }],
      children: [],
    },
  ],
  links: [{ from: "I-0001", to: "I-0002" }],
  unscheduled: [{ id: "I-0004", title: "undated row", status: "open", phase: "ready", type: "item" }],
};

const BANDED = {
  view: { id: "by-site", kind: "gantt", pack: "g" },
  filter: {},
  bands: [
    {
      band: "alpha",
      bars: [
        {
          id: "I-0011",
          title: "site a",
          status: "active",
          phase: "in_progress",
          type: "item",
          start: "2026-01-01T00:00:00.000Z",
          end: "2026-02-01T00:00:00.000Z",
          children: [],
        },
      ],
    },
    {
      band: "beta",
      bars: [
        {
          id: "I-0012",
          title: "site b",
          status: "open",
          phase: "ready",
          type: "item",
          start: "2026-02-01T00:00:00.000Z",
          end: "2026-03-01T00:00:00.000Z",
          children: [],
        },
      ],
    },
  ],
  links: [],
  unscheduled: [],
};

const tick = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 60));
};

const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("expected a mounted node");
  return v;
};
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const byClass = (cls: string) => (el: FakeElement) =>
  (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);
const leftPct = (el: FakeElement) =>
  parseFloat((el.style as unknown as Record<string, string>).left ?? "NaN");
const leftOf = (cls: string, id?: string) => (host: FakeElement) => {
  const el = all(host).find(
    (e) => byClass(cls)(e) && (id === undefined || e.getAttribute("data-id") === id),
  );
  return el ? leftPct(el) : Number.NaN;
};

describe("gantt screen (TE-0641 / G2)", () => {
  let host: FakeElement;
  let opened: string[];
  const onOpen = (id: string) => opened.push(id);
  const mount = (data: unknown = DATA) => {
    host = new FakeElement("div", doc);
    render(
      h(GanttView as never, { data, onOpen, reload: () => Promise.resolve(), searchCtx: {} }) as never,
      host as never,
    );
    return host;
  };

  beforeEach(() => {
    opened = [];
    setLang("en");
  });
  afterEach(() => setLang("en"));

  it("mounts bars, a milestone, a dependency arrow, the today line and the unscheduled list", async () => {
    mount();
    await tick();
    // the two dated bars mount — I-0005 carries points only, no bar
    expect(all(host).filter(byClass("te-gantt-bar")).map((b) => b.getAttribute("data-id")).sort()).toEqual([
      "I-0001",
      "I-0002",
    ]);
    // the late mark rides the flagged bar
    const late = must(all(host).find(byClass("te-gantt-late")));
    expect(late.getAttribute("title")).toContain("overdue");
    // the end-only bar is a milestone diamond and I-0005's dated point is one too
    const diamonds = all(host).filter(byClass("te-gantt-ms"));
    expect(diamonds.length).toBeGreaterThanOrEqual(2);
    expect(diamonds.some((d) => d.getAttribute("data-id") === "I-0003")).toBe(true);
    // finish-to-start arrow: the elbow path plus its tip, named by both ends
    const link = must(
      all(host).find(
        (el) =>
          el.localName === "path" &&
          el.getAttribute("class") === "te-gantt-link" &&
          el.getAttribute("data-from") === "I-0001" &&
          el.getAttribute("data-to") === "I-0002",
      ),
    );
    expect(link.getAttribute("d")).toMatch(/^M \S+ \S+ L \S+ \S+ L \S+ \S+ L \S+ \S+$/);
    // the today line sits inside the axis range
    const today = must(all(host).find(byClass("te-gantt-today")));
    const tx = leftPct(today);
    expect(tx).toBeGreaterThanOrEqual(0);
    expect(tx).toBeLessThanOrEqual(100);
    // the unscheduled list sits under the chart with its row
    const unsched = must(all(host).find(byClass("te-gantt-unsched")));
    expect(unsched.textContent).toContain("I-0004");
    expect(unsched.textContent).toContain("undated row");
  });

  it("the zoom control changes the axis between day, week and month", async () => {
    mount();
    await tick();
    const tickEls = () => all(host).filter(byClass("te-gantt-tick"));
    const msSet = () => tickEls().map((el) => el.getAttribute("data-ms"));
    const dayMs = msSet();
    expect(dayMs.length).toBeGreaterThan(3);
    const zoomBtn = (z: string) =>
      must(all(host).find((el) => el.localName === "button" && el.getAttribute("data-zoom") === z));

    zoomBtn("month").fire("click");
    await tick();
    const monthMs = msSet();
    expect(monthMs).not.toEqual(dayMs);
    // the same ~4-month span at month zoom needs far fewer ticks
    expect(monthMs.length).toBeLessThan(dayMs.length);
    expect(monthMs.length).toBeGreaterThanOrEqual(3);

    zoomBtn("week").fire("click");
    await tick();
    const weekMs = msSet();
    expect(weekMs).not.toEqual(monthMs);
    expect(weekMs).not.toEqual(dayMs);

    zoomBtn("day").fire("click");
    await tick();
    expect(msSet()).toEqual(dayMs);
  });

  it("in Arabic the axis runs right to left and every label is Arabic", async () => {
    setLang("ar");
    mount();
    await tick();
    const rtlChart = must(all(host).find(byClass("te-gantt-rtl")));
    // earliest tick sits at the right edge — left% descends along the axis
    const lefts = all(rtlChart).filter(byClass("te-gantt-tick")).map(leftPct);
    expect(lefts.length).toBeGreaterThan(3);
    for (let i = 1; i < lefts.length; i++) expect(lefts[i]).toBeLessThan(lefts[i - 1]!);
    // bars keep time running right to left: the earlier bar ends further right
    expect(leftOf("te-gantt-bar", "I-0001")(host)).toBeGreaterThan(50);
    // every control label is Arabic
    const ar = /[؀-ۿ]/;
    for (const z of ["day", "week", "month"]) {
      const b = must(
        all(host).find((el) => el.localName === "button" && el.getAttribute("data-zoom") === z),
      );
      expect(b.textContent).toMatch(ar);
    }
    expect(must(all(host).find(byClass("te-gantt-unsched-hd"))).textContent).toMatch(ar);
    expect(must(all(host).find(byClass("te-gantt-today"))).getAttribute("title")).toMatch(ar);
    // axis tick labels are localized through Intl — Arabic month names
    expect(all(host).filter(byClass("te-gantt-tick")).some((el) => ar.test(el.textContent))).toBe(true);
    // UI_STRINGS carries both languages for every gantt key
    for (const k of ["ganttDay", "ganttWeek", "ganttMonth", "ganttToday", "ganttZoom", "ganttMilestone", "ganttFlags", "ganttUnscheduled"])
      expect((UI_STRINGS as Record<string, { ar: string }>)[k]?.ar).toMatch(ar);
  });

  it("in English the axis runs left to right", async () => {
    mount();
    await tick();
    const lefts = all(host).filter(byClass("te-gantt-tick")).map(leftPct);
    for (let i = 1; i < lefts.length; i++) expect(lefts[i]).toBeGreaterThan(lefts[i - 1]!);
  });

  it("a click on a bar opens that item's page", async () => {
    mount();
    await tick();
    must(all(host).find((el) => byClass("te-gantt-bar")(el) && el.getAttribute("data-id") === "I-0001")).fire(
      "click",
    );
    await tick();
    expect(opened).toEqual(["I-0001"]);
    // the milestone point opens its item the same way
    must(all(host).find((el) => byClass("te-gantt-ms")(el) && el.getAttribute("data-id") === "I-0003")).fire(
      "click",
    );
    expect(opened).toEqual(["I-0001", "I-0003"]);
  });

  it("bands draw one labelled section each, and folding a bar hides its children and arrows", async () => {
    mount(BANDED);
    await tick();
    const bands = all(host).filter(byClass("te-gantt-band-label"));
    expect(bands).toHaveLength(2);
    expect(bands[0]!.textContent).toContain("alpha");
    expect(bands[1]!.textContent).toContain("beta");

    mount();
    await tick();
    // fold I-0001 — the child row and the link arrow drop out
    must(all(host).find(byClass("te-gantt-fold"))).fire("click");
    await tick();
    expect(all(host).filter(byClass("te-gantt-bar")).map((b) => b.getAttribute("data-id"))).not.toContain(
      "I-0002",
    );
    expect(
      all(host).some((el) => el.localName === "path" && el.getAttribute("data-to") === "I-0002"),
    ).toBe(false);
  });

  it("only the rows near the viewport mount — the TE-0568 rule", async () => {
    const many = {
      ...DATA,
      bars: Array.from({ length: 55 }, (_, i) => ({
        id: `I-${String(i + 1).padStart(4, "0")}`,
        title: `bar ${i}`,
        status: "active",
        phase: "in_progress",
        type: "item",
        start: "2026-01-01T00:00:00.000Z",
        end: "2026-02-01T00:00:00.000Z",
        children: [],
      })),
      links: [],
      unscheduled: [],
    };
    mount(many);
    await tick();
    const rows = all(host).filter(byClass("te-gantt-trackrow"));
    expect(rows.length).toBeLessThan(55);
    expect(rows.length).toBeGreaterThanOrEqual(40);
  });

  it("a gantt-kind pack view with no screen module renders the generic screen from /api/view/<id>", async () => {
    const useApi = (path: string) =>
      path.startsWith("/api/view/")
        ? { data: DATA, err: null, reload: () => Promise.resolve() }
        : { data: {}, err: null, reload: () => Promise.resolve() };
    const host2 = new FakeElement("div", doc);
    render(
      h(PackViewBody as never, { id: "plan", onOpen, useApi }) as never,
      host2 as never,
    );
    await tick();
    // the generic gantt screen mounted — the chart, not a "no screen" note
    expect(all(host2).some(byClass("te-gantt"))).toBe(true);
    expect(host2.textContent).toContain("I-0001");
    // and app.js routes gantt views into the nav as v/<id> — the kind list
    // sits next to tree, list and board (app.js cannot be imported: it
    // renders into the DOM at load)
    const appSrc = readFileSync(fileURLToPath(new URL("../web/app.js", import.meta.url)), "utf8");
    expect(/\[\s*"tree"\s*,\s*"list"\s*,\s*"board"\s*,\s*"gantt"\s*\]\.includes\(v\.kind\)/.test(appSrc)).toBe(
      true,
    );
  });
});
