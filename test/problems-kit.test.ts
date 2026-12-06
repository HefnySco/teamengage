import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";

// TE-0618 / PG1 — the problems controls at mount level: ProblemChip,
// ProblemRow and PlanProblems come from the screen kit now, so this test
// mounts them the way a pack screen does (through the kit namespace) and
// checks the chip text/classes, the lazy /api/items/<id>/problems fetch
// on first open, the fold on second click and the row's onOpen. jsdom is
// not a dependency — the DOM is test/fake-dom.ts, like the other mount
// tests.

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

// api() goes through fetch — the stub answers the glossary probe the kit
// fires at load and the problems endpoint PlanProblems calls on expand
const problemRows = [
  { id: "TE-9", status: "in_progress", title: "the gate flakes" },
  { id: "TE-10", status: "done", title: "fixed typo" },
];
const fetches: string[] = [];
g.fetch = async (path: unknown) => {
  const url = String(path);
  fetches.push(url);
  const body = url.includes("/problems") ? { problems: problemRows } : { packs: {} };
  return { ok: true, status: 200, json: async () => body };
};

const [kit, { setPackData }] = await Promise.all([
  import("../web/kit/index.js"),
  import("../web/pack.js"),
]);
// the api helper waits on the workspace gate app.js normally resolves
kit.resolveWorkspaceReady();

const doc = new FakeDocument();
g.document = doc;

setPackData({
  primary: "teamengage",
  packs: {
    teamengage: {
      name: "teamengage",
      phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft", display: { color: "secondary" } },
        { id: "ready", phase: "ready", display: { color: "primary" } },
        { id: "in_progress", phase: "in_progress", display: { color: "warning" } },
        { id: "done", phase: "done", terminal: true, display: { color: "success" } },
        { id: "dropped", phase: "closed", terminal: true, display: { color: "danger" } },
      ],
      types: [
        { id: "epic", display: { kind: "plan" }, container: true },
        { id: "task", display: { kind: "task" }, claimable: true },
      ],
    },
  },
  kernel: { finding_states: [] },
});

const tick = () => new Promise((r) => setTimeout(r, 60));
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const byClass = (cls: string) => (el: FakeElement) =>
  (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);
const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("expected a mounted node");
  return v;
};

describe("problems controls on the screen kit (TE-0618 / PG1)", () => {
  let host: FakeElement;
  beforeEach(() => {
    fetches.length = 0;
    host = new FakeElement("div", doc);
  });

  it("the kit object a pack screen gets carries all three controls", () => {
    expect(typeof kit.ProblemChip).toBe("function");
    expect(typeof kit.ProblemRow).toBe("function");
    expect(typeof kit.PlanProblems).toBe("function");
  });

  it("app.js defines none of the problems controls — they come from the kit", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const app = readFileSync(join(here, "..", "web", "app.js"), "utf8");
    for (const name of ["ProblemChip", "ProblemRow", "PlanProblems"])
      expect(app, name).not.toMatch(new RegExp(`const ${name} =`));
  });

  it("ProblemChip prints the open/done counts with the problem colour and the fold hint", () => {
    render(h(kit.ProblemChip as never, { p: { open: 2, done: 1 }, onToggle: () => {} }) as never, host as never);
    const chip = must(all(host).find(byClass("plan-chip")));
    expect(chip.textContent).toBe("problems 2 open / 1 done");
    expect(byClass("ps-problem")(chip)).toBe(true);
    expect(chip.getAttribute("title")).toContain("2 open, 1 done");
    expect(byClass("clickable")(chip)).toBe(true);

    host = new FakeElement("div", doc);
    render(h(kit.ProblemChip as never, { p: { open: 0, done: 3 } }) as never, host as never);
    const done = must(all(host).find(byClass("plan-chip")));
    expect(byClass("ps-done")(done)).toBe(true);
    expect(byClass("clickable")(done)).toBe(false);

    host = new FakeElement("div", doc);
    render(h(kit.ProblemChip as never, { p: { open: 0, done: 0 } }) as never, host as never);
    expect(all(host)).toHaveLength(0); // no problems — no chip
  });

  it("ProblemRow shows id, status badge and title, and opens the item on click", () => {
    const opened: string[] = [];
    render(
      h(kit.ProblemRow as never, {
        i: { id: "TE-9", status: "in_progress", title: "the gate flakes" },
        onOpen: (id: string) => opened.push(id),
      }) as never,
      host as never,
    );
    const row = must(all(host).find(byClass("prob-li")));
    expect(row.textContent).toContain("TE-9");
    expect(row.textContent).toContain("the gate flakes");
    expect(all(row).some((el) => byClass("badge")(el))).toBe(true);
    row.fire("click");
    expect(opened).toEqual(["TE-9"]);
  });

  it("PlanProblems lazy-fetches the list on first open and folds on the second", async () => {
    const opened: string[] = [];
    render(
      h(kit.PlanProblems as never, {
        id: "TE-1",
        p: { open: 2, done: 0 },
        onOpen: (id: string) => opened.push(id),
      }) as never,
      host as never,
    );
    const chip = () => must(all(host).find(byClass("plan-chip")));
    expect(all(host).find(byClass("prob-list"))).toBeUndefined(); // folded at start
    expect(fetches.filter((u) => u.includes("/problems"))).toHaveLength(0); // no fetch yet

    chip().fire("click"); // first open — fetches once
    await tick();
    expect(fetches.filter((u) => u.includes("/api/items/TE-1/problems"))).toHaveLength(1);
    const rows = all(host).filter(byClass("prob-li"));
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("TE-9"),
      expect.stringContaining("TE-10"),
    ]);

    rows[0].fire("click"); // a problem row opens its item, not the plan
    expect(opened).toEqual(["TE-9"]);

    chip().fire("click"); // second click folds the list
    await tick();
    expect(all(host).find(byClass("prob-list"))).toBeUndefined();

    chip().fire("click"); // reopen — the fetched rows are kept, no second fetch
    await tick();
    expect(all(host).filter(byClass("prob-li"))).toHaveLength(2);
    expect(fetches.filter((u) => u.includes("/problems"))).toHaveLength(1);
  });

  it("PlanProblems renders nothing when the plan has no problems", () => {
    render(h(kit.PlanProblems as never, { id: "TE-1", p: { open: 0, done: 0 }, onOpen: () => {} }) as never, host as never);
    expect(all(host)).toHaveLength(0);
  });

  it("the item page header mounts ItemPlanProblems only on container items", async () => {
    // app.js cannot be imported in vitest — it renders at module load. The
    // header's container branch mounts the kit component, so the source
    // check pins the wiring and the mount below proves the behaviour:
    // a container item gets the chip + lazy list, any other type gets none
    const here = dirname(fileURLToPath(import.meta.url));
    const app = readFileSync(join(here, "..", "web", "app.js"), "utf8");
    expect(app).toContain("<${ItemPlanProblems}");

    const opened: string[] = [];
    const plan = { meta: { id: "TE-1", type: "epic" }, plan_problems: { open: 2, done: 0 } };
    render(h(kit.ItemPlanProblems as never, { it: plan, onOpen: (id: string) => opened.push(id) }) as never, host as never);
    const chip = must(all(host).find(byClass("plan-chip")));
    expect(chip.textContent).toBe("problems 2 open / 0 done");

    chip.fire("click"); // first open fetches the problem rows once
    await tick();
    expect(fetches.filter((u) => u.includes("/api/items/TE-1/problems"))).toHaveLength(1);
    const rows = all(host).filter(byClass("prob-li"));
    expect(rows).toHaveLength(2);
    must(rows[0]).fire("click");
    expect(opened).toEqual(["TE-9"]);

    host = new FakeElement("div", doc);
    const task = { meta: { id: "TE-2", type: "task" }, plan_problems: { open: 3, done: 0 } };
    render(h(kit.ItemPlanProblems as never, { it: task, onOpen: () => {} }) as never, host as never);
    expect(all(host)).toHaveLength(0); // not a container — no problems control
    expect(fetches.filter((u) => u.includes("/problems"))).toHaveLength(1); // and no fetch
  });
});
