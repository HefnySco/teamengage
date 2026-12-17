import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";

// TE-0579 / PS5 — the plans pack screen mounted on the real screen kit:
// root order and the persisted sort, remembered folds, the done-plans
// toggle, one status mark per row and the quiet columns. The screen
// module is served raw (no imports), so the test hands it the kit
// namespace exactly like PackScreen does. jsdom is not a dependency —
// the DOM is test/fake-dom.ts, like the other mount tests.

class MemStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
}

const g = globalThis as Record<string, unknown>;
// fold.js reads localStorage at module load — the storage globals must
// exist before the kit evaluates; document stays unset through the
// imports so the kit's DOM probes stay inert (the i18n.js convention),
// then the test installs the fake document before rendering
g.localStorage = new MemStorage();
g.sessionStorage = new MemStorage();
g.addEventListener = () => {};
g.removeEventListener = () => {};

const [{ default: PlansScreen }, kit, { setPackData }, { DialogHost }] = await Promise.all([
  import("../src/packs/teamengage/screens/plans.js"),
  import("../web/kit/index.js"),
  import("../web/pack.js"),
  import("../web/dialogs.js"),
]);

const doc = new FakeDocument();
g.document = doc;

// the smallest pack payload the kit helpers read — the teamengage
// lifecycle (six phases, done/closed finished) and the epic/task kinds
setPackData({
  primary: "teamengage",
  packs: {
    teamengage: {
      name: "teamengage",
      phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft", display: { color: "secondary" } },
        { id: "ready", phase: "ready", display: { color: "primary" } },
        { id: "hold", phase: "ready", flag: "pauses", display: { color: "hold" } },
        { id: "in_progress", phase: "in_progress", display: { color: "warning" } },
        { id: "waiting", phase: "in_progress", flag: "awaiting", display: { color: "info" } },
        { id: "in_review", phase: "in_review", display: { color: "review" } },
        { id: "done", phase: "done", terminal: true, display: { color: "success" } },
        {
          id: "dropped",
          phase: "closed",
          terminal: true,
          closed_as: "dropped",
          display: { color: "danger" },
        },
      ],
      types: [
        { id: "epic", display: { kind: "plan", label: "plan", color: "primary" }, container: true },
        { id: "task", display: { kind: "task" }, claimable: true },
        { id: "bug", display: { kind: "bug" }, problem: true },
        {
          id: "idea",
          display: { kind: "idea" },
          source: true,
          statuses: ["ready", "done", "dropped"],
        },
        {
          id: "discussion",
          display: { kind: "discuss" },
          source: true,
          statuses: ["ready", "done", "dropped"],
        },
        { id: "feature", display: { kind: "feature" } },
      ],
      // the declaration the screen reads through kit.viewSpec — mirrors
      // pack.yaml's views.plans (TE-0621 / PG4)
      views: [
        {
          id: "plans",
          kind: "tree",
          columns: [
            { key: "problems", cell: "problems", width: 96 },
            { key: "domains", cell: "domains", width: 200, max: 2 },
            { key: "derived_status", cell: "state", width: 112 },
            { key: "progress", cell: "progress", width: 150 },
            { key: "tier", cell: "chip", width: 80, hide_below: 1100 },
          ],
          group_by: "project",
          extras: "found_here",
        },
      ],
    },
  },
  kernel: { finding_states: [] },
});

// ---- fixtures ---------------------------------------------------------------

const tick = () => new Promise((r) => setTimeout(r, 60));
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const text = (n: FakeNode) => n.textContent;
const byClass = (cls: string) => (el: FakeElement) =>
  (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);
const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("expected a mounted node");
  return v;
};

const values = (extra: Record<string, unknown> = {}) => ({
  project: "teamengage",
  domains: ["web"],
  tier: null,
  depends_on: [],
  ...extra,
});

const task = (id: string, status: string, phase: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: "task",
  title: `${id} title`,
  status,
  phase,
  project: "teamengage",
  created: "2025-01-01T00:00:00Z",
  updated: "2025-01-01T00:00:00Z",
  domains: ["web"],
  depends_on: [],
  values: values(),
  children: [],
  ...extra,
});

const plan = (
  id: string,
  created: string,
  planState: string,
  planProgress: { done: number; total: number },
  children: unknown[] = [],
  extra: Record<string, unknown> = {},
) => ({
  id,
  type: "epic",
  title: `${id} title`,
  status: "in_progress",
  phase: "in_progress",
  project: "teamengage",
  plan_state: planState,
  plan_progress: planProgress,
  plan_problems: { open: 0, done: 0 },
  progress: planProgress,
  created,
  updated: created,
  domains: ["web"],
  depends_on: [],
  values: values(),
  children,
  ...extra,
});

// P-NEW (newest) holds a live task and a folded sub-plan with a draft
// part; P-OLD is partly done; P-DONE is fully finished and hides behind
// the done-plans toggle. P-NEW's found list carries two problems that
// are not its parts (one open, one done) plus a part id the group must
// skip — T-2 already shows as P-SUB's child
const data = {
  view: { id: "plans", kind: "tree", pack: "teamengage" },
  filter: {},
  roots: [
    plan(
      "P-NEW",
      "2025-01-02T00:00:00Z",
      "in_progress",
      { done: 0, total: 2 },
      [
        // input order is plan-first on purpose — the screen sorts tasks first
        plan(
          "P-SUB",
          "2025-01-01T00:00:00Z",
          "in_progress",
          { done: 0, total: 1 },
          [task("T-2", "draft", "draft")],
          {
            plan_problems: { open: 1, done: 0 },
            domains: ["kernel"],
            values: values({ domains: ["kernel"] }),
          },
        ),
        task("T-1", "in_progress", "in_progress", {
          domains: ["sync"],
          values: values({ domains: ["sync"] }),
        }),
      ],
      {
        plan_problems: { open: 2, done: 1 },
        values: values({ tier: "standard" }),
        found: [
          { id: "B-1", title: "B-1 found bug", status: "ready", type: "bug", found_by: ["T-1"] },
          { id: "B-2", title: "B-2 found bug", status: "done", type: "bug", found_by: ["P-SUB"] },
          {
            id: "T-2",
            title: "T-2 part problem",
            status: "draft",
            type: "bug",
            found_by: ["P-NEW"],
          },
        ],
      },
    ),
    plan("P-OLD", "2024-12-31T00:00:00Z", "in_progress", { done: 1, total: 1 }, [
      task("T-3", "done", "done"),
    ]),
    plan(
      "P-DONE",
      "2024-12-30T00:00:00Z",
      "done",
      { done: 1, total: 1 },
      [task("T-DONE", "done", "done")],
      { status: "done", phase: "done" },
    ),
  ],
};

// ---- mount helpers -----------------------------------------------------------

const renderScreen = async (host: FakeElement, d: unknown = data) => {
  render(
    h(PlansScreen as never, {
      data: d,
      onOpen: () => {},
      reload: () => Promise.resolve(),
      kit,
    }) as never,
    host as never,
  );
  await tick();
  await tick();
};

const planRows = (host: FakeElement) => all(host).filter(byClass("plan-li"));
const gridRows = (host: FakeElement) => all(host).filter(byClass("te-grid-row"));
const rowFor = (host: FakeElement, id: string) =>
  must(planRows(host).find((el) => el.textContent.includes(id)));
const rowIds = (host: FakeElement) =>
  planRows(host).map((el) =>
    must(
      all(el).find((n) => (n.getAttribute("class") ?? "").split(/\s+/).includes("id")),
    ).textContent.trim(),
  );
const badgesIn = (row: FakeElement) =>
  all(row).filter((el) => (el.getAttribute("class") ?? "").includes("badge"));
const cellsIn = (row: FakeElement) =>
  row.childNodes.filter(
    (n): n is FakeElement =>
      n.nodeType === 1 && (n.getAttribute("class") ?? "").includes("te-grid-cell"),
  );
const cellIndex = (row: FakeElement, cellClass: string) =>
  cellsIn(row).findIndex((el) => (el.getAttribute("class") ?? "").split(/\s+/).includes(cellClass));
const styleOf = (el: FakeElement) => el.style as unknown as Record<string, string>;
const click = async (el: FakeElement) => {
  el.fire("click");
  await tick();
  await tick();
};
const buttonNamed = (host: FakeElement, text: string) =>
  must(all(host).find((el) => el.localName === "button" && el.textContent.trim() === text));

describe("plans pack screen (TE-0579 / PS5)", () => {
  let host: FakeElement;
  const storage = () => ({
    local: g.localStorage as MemStorage,
    session: g.sessionStorage as MemStorage,
  });

  beforeEach(() => {
    storage().local.clear();
    storage().session.clear();
    host = new FakeElement("div", doc);
  });

  it("renders the forest on grid rows: roots newest first, tasks before sub-plans, sub-plans folded", async () => {
    await renderScreen(host);
    expect(rowIds(host)).toEqual(["P-NEW", "T-1", "P-SUB", "B-1", "B-2", "P-OLD", "T-3"]);
    expect(text(host)).toContain("2 of 3 plans");
    // P-SUB is folded — its draft child stays hidden until the fold opens;
    // the found group sits after the plan's parts, part ids excluded
    expect(text(host)).not.toContain("T-2 title");
  });

  it("state and progress cells of every row sit at the same column index", async () => {
    await renderScreen(host);
    const rows = gridRows(host);
    expect(rows.length).toBeGreaterThan(0);
    const stateAt = cellIndex(rows[0]!, "te-grid-cell-state");
    const progressAt = cellIndex(rows[0]!, "te-grid-cell-progress");
    expect(stateAt).toBeGreaterThan(-1);
    expect(progressAt).toBeGreaterThan(-1);
    for (const row of rows) {
      expect(cellIndex(row, "te-grid-cell-state")).toBe(stateAt);
      expect(cellIndex(row, "te-grid-cell-progress")).toBe(progressAt);
    }
    // the header draws the same tracks — one head cell per column
    const head = must(all(host).find(byClass("te-grid-head")));
    expect(head.childNodes.filter((n) => n.nodeType === 1).length).toBe(cellsIn(rows[0]!).length);
  });

  it("prints one status mark per row: plan chip + progress on plans, a single badge on tasks", async () => {
    await renderScreen(host);
    const planRow = rowFor(host, "P-NEW");
    expect(planRow.textContent).toContain("in progress"); // the plan chip
    expect(planRow.textContent).toContain("0/2"); // the progress readout
    // no raw status badge beside the plan chip — status ids never print
    expect(badgesIn(planRow).map((b) => b.textContent.trim())).not.toContain("in_progress");
    const taskRow = rowFor(host, "T-1");
    const badges = badgesIn(taskRow).map((b) => b.textContent.trim());
    expect(badges).toEqual(["in_progress"]); // exactly one status mark
    const doneRow = rowFor(host, "T-3");
    expect(badgesIn(doneRow).map((b) => b.textContent.trim())).toEqual(["done"]);
  });

  it("places the star first and the graph second beside the title, never in the right-hand actions", async () => {
    await renderScreen(host);
    const quickIn = (row: FakeElement) => {
      const titleCell = cellsIn(row)[3]!;
      const quick = must(all(titleCell).find(byClass("te-row-quick")));
      const descendants = all(titleCell);
      expect(descendants.indexOf(quick)).toBeGreaterThan(
        descendants.findIndex((el) => byClass("te-grid-text")(el)),
      );
      return quick;
    };
    const buttonsIn = (el: FakeElement) => all(el).filter((n) => n.localName === "button");
    const planButtons = buttonsIn(quickIn(rowFor(host, "P-NEW")));
    expect(planButtons[0]?.getAttribute("title")).toMatch(/^star/);
    expect(planButtons[1]?.getAttribute("title")).toContain("dependency graph");
    const taskButtons = buttonsIn(quickIn(rowFor(host, "T-1")));
    expect(taskButtons[0]?.getAttribute("title")).toMatch(/^star/);
    expect(taskButtons.some((b) => (b.getAttribute("title") ?? "").includes("dependency graph"))).toBe(false);
    for (const id of ["P-NEW", "T-1"]) {
      const actsCell = cellsIn(rowFor(host, id)).at(-1)!;
      expect(all(actsCell).some((el) => byClass("te-row-quick")(el))).toBe(false);
      expect(
        all(actsCell).some(
          (el) =>
            el.localName === "button" &&
            ((el.getAttribute("title") ?? "").startsWith("star") ||
              (el.getAttribute("title") ?? "").includes("dependency graph")),
        ),
      ).toBe(false);
    }
  });

  it("prints no project text; the declared columns draw as grid cells", async () => {
    await renderScreen(host);
    expect(text(host)).not.toContain("project:");
    expect(all(host).filter(byClass("te-project-group"))).toHaveLength(0);
    const head = must(all(host).find(byClass("te-grid-head")));
    const labels = head.childNodes.map((n) => n.textContent.trim());
    expect(labels).toEqual([
      "",
      "",
      "ID",
      "Plan",
      "Problems",
      "Domains",
      "Derived status",
      "Progress",
      "Tier",
      "",
    ]);
    // fixed tracks leave room for the longest tier and status text
    const tracks = styleOf(head).gridTemplateColumns;
    expect(tracks).toContain("112px");
    expect(tracks).toContain("80px");
    // the varied tier still reaches its cell; empty cells stay empty
    expect(rowFor(host, "P-NEW").textContent).toContain("standard");
    expect(rowFor(host, "P-OLD").textContent).not.toContain("standard");
  });

  it("drops a declared column that is quiet on the rows in view", async () => {
    const quietData = {
      ...data,
      roots: data.roots.map((r) => ({ ...r, values: { ...r.values, tier: null } })),
    };
    await renderScreen(host, quietData);
    const head = must(all(host).find(byClass("te-grid-head")));
    const labels = head.childNodes.map((n) => n.textContent.trim());
    expect(labels).not.toContain("Tier");
    expect(labels).toContain("Problems");
  });

  it("under an open plan: parts first, then the found group with found-by and a dimmed done row", async () => {
    await renderScreen(host);
    expect(text(host)).toContain("found during this plan");
    expect(text(host)).toContain("1 open · 1 done");
    expect(rowFor(host, "B-1").textContent).toContain("found by T-1");
    expect(rowFor(host, "B-2").textContent).toContain("found by P-SUB");
    // the done problem sits inside the dimmed wrapper; the part id the
    // found list also carried never prints a second row
    const dim = must(all(host).find(byClass("te-found-done")));
    expect(dim.textContent).toContain("B-2");
    expect(planRows(host).filter((el) => el.textContent.includes("T-2 part problem"))).toHaveLength(
      0,
    );
    // the group hides with its plan — fold P-NEW and the found rows go
    const foldToggle = must(
      all(rowFor(host, "P-NEW")).find((el) => el.getAttribute("title") === "collapse"),
    );
    await click(foldToggle);
    expect(text(host)).not.toContain("found during this plan");
    expect(text(host)).not.toContain("B-1 found bug");
  });

  it("the problems chip shows the open count and opens the plan", async () => {
    await renderScreen(host);
    expect(rowFor(host, "P-NEW").textContent).toContain("! 2 open");
    expect(text(host)).not.toContain("T-2 title"); // P-SUB still folded
    const chip = must(
      all(host).find(
        (el) =>
          (el.getAttribute("class") ?? "").split(/\s+/).includes("plan-chip") &&
          el.textContent.trim() === "! 1 open",
      ),
    );
    await click(chip);
    expect(text(host)).toContain("T-2 title"); // the plan opened
    expect(JSON.parse(storage().local.getItem("te.fold.plans") ?? "{}")).toMatchObject({
      "P-SUB": true,
    });
  });

  it("prints the project once in a group header only when the view holds more than one", async () => {
    const twoProjects = {
      ...data,
      roots: (data.roots as { project?: string }[]).map((r, i) => ({
        ...r,
        project: i === 0 ? "alpha" : "beta",
      })),
    };
    const host2 = new FakeElement("div", doc);
    await renderScreen(host2, twoProjects);
    const groups = all(host2).filter(byClass("te-project-group"));
    expect(groups).toHaveLength(2);
    expect(groups[0]!.textContent).toContain("alpha");
    expect(groups[1]!.textContent).toContain("beta");
  });

  it("finished rows offer no delete; a live unclaimed row does", async () => {
    await renderScreen(host);
    const hasDelete = (row: FakeElement) =>
      all(row).some(
        (el) => el.localName === "button" && (el.getAttribute("title") ?? "").startsWith("delete"),
      );
    expect(hasDelete(rowFor(host, "T-3"))).toBe(false); // done — history, archive is its way out
    expect(hasDelete(rowFor(host, "T-1"))).toBe(true); // live and unclaimed
    // the plan rows carry the graph button and the draft-parts approve
    expect(
      all(rowFor(host, "P-NEW")).some(
        (el) =>
          el.localName === "button" &&
          (el.getAttribute("title") ?? "").includes("dependency graph"),
      ),
    ).toBe(true);
    expect(
      all(rowFor(host, "P-SUB")).some(
        (el) =>
          el.localName === "button" &&
          (el.getAttribute("title") ?? "").includes("approve the 1 draft part"),
      ),
    ).toBe(true);
  });

  it("sorts roots by the chosen order and remembers it across a reload", async () => {
    await renderScreen(host);
    expect(rowIds(host)[0]).toBe("P-NEW"); // created-desc — the newest plan first
    await click(buttonNamed(host, "done %"));
    const ids = rowIds(host);
    expect(ids.indexOf("P-OLD")).toBeLessThan(ids.indexOf("P-NEW"));
    expect(storage().session.getItem("te.plans.sort")).toBe("completion-desc");
    // a fresh mount reads the remembered sort — P-OLD still leads
    const host2 = new FakeElement("div", doc);
    await renderScreen(host2);
    expect(rowIds(host2)[0]).toBe("P-OLD");
  });

  it("opens roots and folds sub-plans at start; a fold choice survives a reload", async () => {
    await renderScreen(host);
    expect(text(host)).toContain("T-1"); // root open
    expect(text(host)).not.toContain("T-2"); // sub-plan folded
    const foldToggle = must(all(host).find((el) => el.getAttribute("title") === "expand"));
    await click(foldToggle);
    expect(text(host)).toContain("T-2");
    expect(JSON.parse(storage().local.getItem("te.fold.plans") ?? "{}")).toMatchObject({
      "P-SUB": true,
    });
    const host2 = new FakeElement("div", doc);
    await renderScreen(host2);
    expect(text(host2)).toContain("T-2"); // remembered open
  });

  it("hides fully finished plans behind the done-plans toggle and remembers it", async () => {
    await renderScreen(host);
    expect(text(host)).toContain("2 of 3 plans");
    expect(text(host)).not.toContain("P-DONE");
    expect(text(host)).toContain("archive finished 1"); // only T-3 sits in view
    await click(buttonNamed(host, "+ done plans"));
    expect(text(host)).toContain("P-DONE");
    expect(text(host)).toContain("3 of 3 plans");
    expect(text(host)).toContain("archive finished 3"); // P-DONE, T-DONE, T-3
    expect(storage().session.getItem("te.plans.done")).toBe("1");
    const host2 = new FakeElement("div", doc);
    await renderScreen(host2);
    expect(text(host2)).toContain("P-DONE");
  });

  it("the shared search grammar filters the forest and opens the match path", async () => {
    await renderScreen(host);
    const input = must(all(host).find((el) => el.localName === "input"));
    input.value = "T-2";
    input.fire("input");
    await tick();
    await tick();
    const ids = rowIds(host);
    expect(ids).toEqual(["P-NEW", "P-SUB", "T-2"]);
    expect(text(host)).toContain("1 of 3 plans");
  });
});

// ---- PG5 / TE-0622 — the is:problems filter and the loose group -------------

// P-FINISHED is done but carries an open found problem; P-LIVE has three
// parts (one done) and two found problems (one done); P-CLEAN has none.
// B-LOOSE is a parentless bug with no found_by; B-LOOSE-DONE is finished
// and must stay out of the filter
const pgData = {
  view: { id: "plans", kind: "tree", pack: "teamengage" },
  filter: {},
  loose: [
    {
      id: "B-LOOSE",
      type: "bug",
      title: "B-LOOSE loose bug",
      status: "ready",
      phase: "ready",
      project: "teamengage",
      domains: [],
      values: values(),
    },
    {
      id: "B-LOOSE-DONE",
      type: "bug",
      title: "B-LOOSE-DONE done bug",
      status: "done",
      phase: "done",
      project: "teamengage",
      domains: [],
      values: values(),
    },
  ],
  roots: [
    plan(
      "P-FINISHED",
      "2024-01-01T00:00:00Z",
      "done",
      { done: 1, total: 1 },
      [task("T-FIN", "done", "done")],
      {
        status: "done",
        phase: "done",
        plan_problems: { open: 1, done: 0 },
        found: [
          { id: "B-FIN", title: "B-FIN found bug", status: "ready", type: "bug", found_by: ["T-FIN"] },
        ],
      },
    ),
    plan("P-LIVE", "2025-01-01T00:00:00Z", "in_progress", { done: 1, total: 3 }, [
      task("T-A", "done", "done"),
      task("T-B", "in_progress", "in_progress"),
      task("T-C", "draft", "draft"),
    ], {
      plan_problems: { open: 2, done: 1 },
      found: [
        { id: "B-1", title: "B-1 found bug", status: "ready", type: "bug", found_by: ["T-B"] },
        { id: "B-2", title: "B-2 found bug", status: "done", type: "bug", found_by: ["T-A"] },
      ],
    }),
    plan("P-CLEAN", "2025-01-03T00:00:00Z", "in_progress", { done: 0, total: 1 }, [
      task("T-Z", "in_progress", "in_progress"),
    ]),
  ],
};

const problemsButton = (host: FakeElement) =>
  must(
    all(host).find(
      (el) => el.localName === "button" && el.textContent.includes("open problems"),
    ),
  );
const summaryLines = (host: FakeElement) =>
  all(host).filter(byClass("te-parts-summary")).map((el) => el.textContent);

describe("plans screen — is:problems filter (TE-0622 / PG5)", () => {
  let host: FakeElement;
  const storage = () => ({
    local: g.localStorage as MemStorage,
    session: g.sessionStorage as MemStorage,
  });

  beforeEach(() => {
    storage().local.clear();
    storage().session.clear();
    host = new FakeElement("div", doc);
  });

  it("the toolbar button toggles is:problems and counts the open problems", async () => {
    await renderScreen(host, pgData);
    const btn = problemsButton(host);
    expect(btn.textContent).toContain("open problems · 3"); // B-FIN, B-1, B-LOOSE
    expect(text(host)).not.toContain("not in any plan");
    await click(btn);
    const input = must(all(host).find((el) => el.localName === "input"));
    expect(input.value).toBe("is:problems");
    expect(problemsButton(host).textContent).toContain("×");
    // only the plans with open problems stay — the done one included
    const ids = rowIds(host);
    expect(ids).toContain("P-FINISHED");
    expect(ids).toContain("P-LIVE");
    expect(ids).not.toContain("P-CLEAN");
    expect(text(host)).toContain("2 of 3 plans");
    // a second click clears the word again
    await click(problemsButton(host));
    expect(must(all(host).find((el) => el.localName === "input")).value).toBe("");
  });

  it("under the filter a plan's parts fold into one summary line; 'show parts' opens them", async () => {
    await renderScreen(host, pgData);
    await click(problemsButton(host));
    const sums = summaryLines(host);
    expect(sums.some((s) => s.includes("3 original parts · 1 done"))).toBe(true);
    expect(sums.some((s) => s.includes("1 original part · all done"))).toBe(true);
    // the folded parts are not rows; the found problems show in full and
    // the done one is counted as hidden
    expect(rowFor(host, "P-LIVE")).toBeDefined();
    expect(text(host)).toContain("found during this plan");
    expect(text(host)).toContain("1 open");
    expect(text(host)).toContain("1 done (hidden)");
    expect(text(host)).not.toContain("T-A title");
    // 'show parts' unfolds the plan's original parts
    const showParts = must(
      all(host).find((el) => el.localName === "a" && el.textContent.trim() === "show parts"),
    );
    await click(showParts);
    expect(text(host)).toContain("T-A title");
    expect(text(host)).toContain("T-B title");
    expect(text(host)).toContain("hide parts");
  });

  it("the 'Not in any plan' group lists the loose problem and hides the done one", async () => {
    await renderScreen(host, pgData);
    await click(problemsButton(host));
    expect(text(host)).toContain("not in any plan");
    const loose = must(all(host).find(byClass("te-loose-row")));
    expect(loose.textContent).toContain("B-LOOSE");
    expect(loose.textContent).not.toContain("B-LOOSE-DONE");
    expect(text(host)).toContain("file under plan…");
  });

  it("'file under plan…' posts the reparent action and reloads", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const realFetch = globalThis.fetch;
    g.fetch = async (path: unknown, init?: { body?: string }) => {
      calls.push({ path: String(path), body: init?.body ? JSON.parse(init.body) : null });
      const payload = String(path).endsWith("/actions") ? [] : {};
      return { ok: true, status: 200, json: async () => payload, text: async () => "{}" };
    };
    try {
      kit.resolveWorkspaceReady();
      // itemStore.action posts through the injected api — wire it to the
      // kit's own so the fetch stub sees the reparent call
      kit.initItemStore({ api: kit.api, onEvent: () => {}, workspace: () => "" });
      await renderScreen(host, pgData);
      await click(problemsButton(host));
      const dialogHost = new FakeElement("div", doc);
      render(h(DialogHost as never, {}) as never, dialogHost as never);
      await tick(); // let DialogHost's useEffect wire emitChange
      const fileBtn = must(
        all(host).find(
          (el) => el.localName === "button" && el.textContent.trim() === "file under plan…",
        ),
      );
      await click(fileBtn);
      await tick();
      const input = must(all(dialogHost).find((el) => el.localName === "input"));
      input.value = "p-live";
      const okBtn = must(
        all(dialogHost).find(
          (el) =>
            el.localName === "button" &&
            (el.getAttribute("class") ?? "").includes("btn-primary"),
        ),
      );
      await click(okBtn);
      await tick();
      await tick();
      const reparent = calls.find((c) => c.path.includes("/reparent"));
      expect(reparent?.path).toContain("/api/items/B-LOOSE/reparent");
      expect(reparent?.body).toEqual({ parent: "P-LIVE" });
    } finally {
      g.fetch = realFetch;
    }
  });
});
