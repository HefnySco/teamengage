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

const [{ default: PlansScreen }, kit, { setPackData }] = await Promise.all([
  import("../src/packs/teamengage/screens/plans.js"),
  import("../web/kit/index.js"),
  import("../web/pack.js"),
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
        { id: "dropped", phase: "closed", terminal: true, closed_as: "dropped", display: { color: "danger" } },
      ],
      types: [
        { id: "epic", display: { kind: "plan", label: "plan", color: "primary" }, container: true },
        { id: "task", display: { kind: "task" }, claimable: true },
        { id: "idea", display: { kind: "idea" }, source: true, statuses: ["ready", "done", "dropped"] },
        { id: "discussion", display: { kind: "discuss" }, source: true, statuses: ["ready", "done", "dropped"] },
        { id: "feature", display: { kind: "feature" } },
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
  plan_state: planState,
  plan_progress: planProgress,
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
// the done-plans toggle
const data = {
  view: { id: "plans", kind: "tree", pack: "teamengage" },
  filter: {},
  roots: [
    plan("P-NEW", "2025-01-02T00:00:00Z", "in_progress", { done: 0, total: 2 }, [
      // input order is plan-first on purpose — the screen sorts tasks first
      plan("P-SUB", "2025-01-01T00:00:00Z", "in_progress", { done: 0, total: 1 }, [
        task("T-2", "draft", "draft"),
      ]),
      task("T-1", "in_progress", "in_progress"),
    ], { values: values({ tier: "standard" }) }),
    plan("P-OLD", "2024-12-31T00:00:00Z", "in_progress", { done: 1, total: 1 }, [
      task("T-3", "done", "done"),
    ]),
    plan("P-DONE", "2024-12-30T00:00:00Z", "done", { done: 1, total: 1 }, [
      task("T-DONE", "done", "done"),
    ], { status: "done", phase: "done" }),
  ],
};

// ---- mount helpers -----------------------------------------------------------

const renderScreen = async (host: FakeElement) => {
  render(h(PlansScreen as never, { data, onOpen: () => {}, reload: () => Promise.resolve(), kit }) as never, host as never);
  await tick();
  await tick();
};

const planRows = (host: FakeElement) => all(host).filter(byClass("plan-li"));
const rowFor = (host: FakeElement, id: string) =>
  must(planRows(host).find((el) => el.textContent.includes(id)));
const rowIds = (host: FakeElement) =>
  planRows(host).map((el) => must(all(el).find((n) => (n.getAttribute("class") ?? "").split(/\s+/).includes("id"))).textContent.trim());
const badgesIn = (row: FakeElement) => all(row).filter((el) => (el.getAttribute("class") ?? "").includes("badge"));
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

  it("renders the forest: roots newest first, tasks before sub-plans, sub-plans folded", async () => {
    await renderScreen(host);
    expect(rowIds(host)).toEqual(["P-NEW", "T-1", "P-SUB", "P-OLD", "T-3"]);
    expect(text(host)).toContain("2 of 3 plans");
    // P-SUB is folded — its draft child stays hidden until the fold opens
    expect(text(host)).not.toContain("T-2");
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

  it("prints no project or empty-tier chips; a varied column still gets its chip", async () => {
    await renderScreen(host);
    expect(text(host)).not.toContain("project:");
    expect(text(host)).not.toContain("tier: —");
    expect(rowFor(host, "P-NEW").textContent).toContain("tier: standard");
  });

  it("finished rows offer no delete; a live unclaimed row does", async () => {
    await renderScreen(host);
    const hasDelete = (row: FakeElement) =>
      all(row).some((el) => el.localName === "button" && (el.getAttribute("title") ?? "").startsWith("delete"));
    expect(hasDelete(rowFor(host, "T-3"))).toBe(false); // done — history, archive is its way out
    expect(hasDelete(rowFor(host, "T-1"))).toBe(true); // live and unclaimed
    // the plan rows carry the graph button and the draft-parts approve
    expect(
      all(rowFor(host, "P-NEW")).some(
        (el) => el.localName === "button" && (el.getAttribute("title") ?? "").includes("dependency graph"),
      ),
    ).toBe(true);
    expect(
      all(rowFor(host, "P-SUB")).some(
        (el) => el.localName === "button" && (el.getAttribute("title") ?? "").includes("approve the 1 draft part"),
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
    expect(JSON.parse(storage().local.getItem("te.fold.plans") ?? "{}")).toMatchObject({ "P-SUB": true });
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
