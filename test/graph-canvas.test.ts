import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import htm from "htm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import { tk, tfk } from "../web/i18n.js";
import { setPackData } from "../web/pack.js";
import { CanvasGraph, canvasElements, canvasStyle, layoutGraph, miniMapFrame, statusFill } from "../web/graph-canvas.js";

// The renderer reads relation semantics and status phases from the pack,
// like the live board. The fixture carries the teamengage vocabulary the
// graph API emits.
setPackData({
  primary: "teamengage",
  packs: {
    teamengage: {
      name: "teamengage",
      phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft" },
        { id: "ready", phase: "ready" },
        { id: "hold", phase: "ready", flag: "pauses" },
        { id: "in_progress", phase: "in_progress" },
        { id: "waiting", phase: "in_progress", flag: "awaiting" },
        { id: "in_review", phase: "in_review" },
        { id: "done", phase: "done", terminal: true },
        { id: "dropped", phase: "closed", terminal: true },
      ],
      types: [
        { id: "epic", display: { kind: "plan" }, container: true },
        { id: "task", display: { kind: "task" }, claimable: true },
        { id: "bug", display: { kind: "bug" }, problem: true },
      ],
      relations: [
        { id: "parent", field: "parent", child: "same_type" },
        { id: "depends_on", field: "depends_on", blocks: {} },
        { id: "found_by", field: "found_by", derives: "found_here" },
      ],
    },
  },
  kernel: { finding_states: [] },
});

const node = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `the full title of ${id}`,
  kind: "task",
  status: "ready",
  ...over,
});
const edge = (source: string, target: string, relation: string) => ({
  id: `${relation}:${source}->${target}`,
  source,
  target,
  relation,
});

describe("canvas graph layout (TE-0886)", () => {
  it("is deterministic and puts dependency targets in later columns", () => {
    const data = {
      nodes: [node("TE-0003"), node("TE-0001"), node("TE-0002")],
      edges: [edge("TE-0001", "TE-0002", "depends_on"), edge("TE-0002", "TE-0003", "depends_on")],
    };
    const first = layoutGraph(data);
    expect(layoutGraph(data)).toEqual(first);
    expect(first.positions["TE-0001"].rank).toBe(0);
    expect(first.positions["TE-0002"].rank).toBe(1);
    expect(first.positions["TE-0003"].rank).toBe(2);
    expect(first.positions["TE-0001"].x).toBeLessThan(first.positions["TE-0002"].x);
    expect(first.positions["TE-0002"].x).toBeLessThan(first.positions["TE-0003"].x);
  });

  it("places parent-only children after their shown parent instead of rank zero", () => {
    const data = {
      nodes: [node("TE-0100", { kind: "plan" }), node("TE-0101"), node("TE-0102")],
      edges: [edge("TE-0100", "TE-0101", "parent"), edge("TE-0101", "TE-0102", "parent")],
    };
    const layout = layoutGraph(data);
    expect(layout.positions["TE-0100"].rank).toBe(0);
    expect(layout.positions["TE-0101"].rank).toBe(1);
    expect(layout.positions["TE-0102"].rank).toBe(2);
    expect(layout.positions["TE-0101"].x).toBeGreaterThan(layout.positions["TE-0100"].x);
    expect(layout.positions["TE-0102"].x).toBeGreaterThan(layout.positions["TE-0101"].x);
  });

  it("places found_by-only problems after their shown finding item", () => {
    const data = {
      nodes: [node("TE-0200"), node("TE-0201", { kind: "bug" })],
      edges: [edge("TE-0200", "TE-0201", "found_by")],
    };
    const layout = layoutGraph(data);
    expect(layout.positions["TE-0200"].rank).toBe(0);
    expect(layout.positions["TE-0201"].rank).toBe(1);
    expect(layout.positions["TE-0201"].x).toBeGreaterThan(layout.positions["TE-0200"].x);
  });

  it("keeps dependency ranks primary when a node also has a parent link", () => {
    const data = {
      nodes: [node("TE-0300"), node("TE-0301"), node("TE-0302")],
      edges: [
        edge("TE-0300", "TE-0301", "depends_on"),
        edge("TE-0302", "TE-0301", "parent"),
      ],
    };
    const layout = layoutGraph(data);
    expect(layout.positions["TE-0300"].rank).toBe(0);
    expect(layout.positions["TE-0301"].rank).toBe(1);
    expect(layout.positions["TE-0302"].rank).toBe(0);
  });

  it("packs nodes with no shown link into a row-major grid, not one column", () => {
    const data = {
      nodes: Array.from({ length: 9 }, (_, i) => node(`TE-04${String(i).padStart(2, "0")}`)),
      edges: [],
    };
    const layout = layoutGraph(data);
    expect(layout.gridColumns).toBe(3);
    expect(layout.unlinked).toHaveLength(9);
    expect(new Set(layout.unlinked.map((id) => layout.positions[id].x)).size).toBe(3);
    expect(new Set(layout.unlinked.map((id) => layout.positions[id].y)).size).toBe(3);
  });

  it("marks dependency-cycle edges without dropping the cyclic nodes", () => {
    const data = {
      nodes: [node("TE-0500"), node("TE-0501"), node("TE-0502")],
      edges: [
        edge("TE-0500", "TE-0501", "depends_on"),
        edge("TE-0501", "TE-0500", "depends_on"),
        edge("TE-0501", "TE-0502", "depends_on"),
      ],
    };
    const layout = layoutGraph(data);
    expect(Object.keys(layout.positions).sort()).toEqual(["TE-0500", "TE-0501", "TE-0502"]);
    expect(layout.cyclicEdgeIds).toEqual(data.edges.slice(0, 2).map((e) => e.id).sort());
  });

  it("scales a wide layout into the canvas minimap bounds", () => {
    const data = {
      nodes: Array.from({ length: 100 }, (_, i) => node(`TE-08${String(i).padStart(2, "0")}`)),
      edges: [],
    };
    const frame = miniMapFrame(layoutGraph(data));
    expect(frame.width).toBe(160);
    expect(frame.height).toBe(120);
    expect(frame.contentWidth).toBeLessThanOrEqual(160);
    expect(frame.contentHeight).toBeLessThanOrEqual(120);
    expect(frame.scale).toBeGreaterThan(0);
    expect(frame.offsetX).toBeGreaterThanOrEqual(0);
    expect(frame.offsetY).toBeGreaterThanOrEqual(0);
  });
});

describe("canvas graph elements (TE-0886)", () => {
  it("carries every API node and edge, the full title, the kind marker and the status colour", () => {
    const data = {
      nodes: [
        node("TE-0600", { title: "A very long full title that must survive the compact label", tier: "light" }),
        node("TE-0601", { kind: "plan", status: "done", plan_progress: { done: 2, total: 3 } }),
        node("TE-0602", { kind: "bug", status: "in_progress" }),
      ],
      edges: [
        edge("TE-0600", "TE-0601", "depends_on"),
        edge("TE-0601", "TE-0602", "parent"),
        edge("TE-0600", "TE-0602", "found_by"),
      ],
      highlight: ["TE-0600"],
    };
    const elements = canvasElements(data);
    const nodes = elements.filter((el) => !("source" in el.data));
    const edges = elements.filter((el) => "source" in el.data);
    expect(nodes).toHaveLength(3);
    expect(edges).toHaveLength(3);
    const first = nodes.find((el) => el.data.id === "TE-0600");
    expect(first?.data.title).toBe("A very long full title that must survive the compact label");
    expect(first?.data.label).toContain("📄 TE-0600 L");
    expect(first?.data.label.length).toBeLessThan(first?.data.title.length + 20);
    expect(first?.data.fill).toBe(statusFill("ready"));
    expect(first?.classes).toContain("searchHit");
    expect(nodes.find((el) => el.data.id === "TE-0601")?.data.fill).toBe("#198754");
    expect(nodes.find((el) => el.data.id === "TE-0602")?.data.fill).toBe("#ffc107");
    expect(edges.find((el) => el.data.relation === "depends_on")?.classes).toContain("blocking");
    expect(edges.find((el) => el.data.relation === "parent")?.classes).toContain("child");
    expect(edges.find((el) => el.data.relation === "found_by")?.classes).toContain("origin");
  });

  it("matches the Mermaid edge meanings: solid dependency, dotted parent and thick found_by", () => {
    const styles = canvasStyle();
    const edge = styles.find((s) => s.selector === "edge")?.style as Record<string, unknown>;
    const parent = styles.find((s) => s.selector === "edge.child")?.style as Record<string, unknown>;
    const found = styles.find((s) => s.selector === "edge.origin")?.style as Record<string, unknown>;
    expect(edge["line-style"]).toBeUndefined();
    expect(parent["line-style"]).toBe("dotted");
    expect(Number(found.width)).toBeGreaterThan(Number(edge.width));
    expect(edge["target-arrow-shape"]).toBe("triangle");
  });

  it("keeps two relations between the same two nodes as separate curved edges", () => {
    const data = {
      nodes: [node("TE-0700"), node("TE-0701")],
      edges: [edge("TE-0700", "TE-0701", "depends_on"), edge("TE-0700", "TE-0701", "found_by")],
    };
    const elements = canvasElements(data);
    const parallel = elements.filter((el) => "source" in el.data);
    expect(parallel.map((el) => el.data.relation).sort()).toEqual(["depends_on", "found_by"]);
    expect(new Set(parallel.map((el) => el.data.id)).size).toBe(2);
    const styles = canvasStyle();
    const edgeStyle = styles.find((s) => s.selector === "edge")?.style as Record<string, unknown>;
    expect(edgeStyle["curve-style"]).toBe("bezier");
  });
});

// ---- mounted renderer switch: the same fake-DOM extraction pattern as
// graph-view.test.ts, kept here so the old Mermaid tests stay untouched ----
const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;
const html = htm.bind(h);
const REPO = process.cwd();
const fakeWithQueries = FakeElement.prototype as FakeElement & {
  querySelectorAll: (selector: string) => FakeElement[];
  querySelector: (selector: string) => FakeElement | null;
  onchange: unknown;
};
const elementClasses = (el: FakeElement): string[] =>
  String((el as FakeElement & { className?: string }).className ?? el.getAttribute("class") ?? "")
    .split(/\s+/)
    .filter(Boolean);
const descendants = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...descendants(c)] : []));
const matchesGraphSelector = (el: FakeElement, selector: string): boolean => {
  if (selector === "g.node[id]") return false;
  if (selector === ".nodeLabel p") return false;
  if (selector === ".graph-tier") return elementClasses(el).includes("graph-tier");
  return false;
};
fakeWithQueries.querySelectorAll = function (this: FakeElement, selector: string) {
  return descendants(this).filter((el) => matchesGraphSelector(el, selector));
};
fakeWithQueries.querySelector = function (this: FakeElement, selector: string) {
  return descendants(this).find((el) => matchesGraphSelector(el, selector)) ?? null;
};
fakeWithQueries.onchange = null;

const storage = new Map<string, string>();
const sessionStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, String(value));
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => storage.clear(),
};
(globalThis as Record<string, unknown>).sessionStorage = sessionStorage;

const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const tick = () => new Promise((r) => setTimeout(r, 60));
const settle = async () => {
  await tick();
  await tick();
};

type GraphComponent = (props: { onOpen: (id: string) => void; id?: string }) => unknown;
const graphComponent = (
  api: (path: string) => Promise<unknown>,
  canvasComponent: unknown = CanvasGraph,
): GraphComponent => {
  const js = readFileSync(join(REPO, "web", "app.js"), "utf8");
  const start = js.indexOf("const Graph =");
  const end = js.indexOf("const LOG_LINE", start);
  if (start < 0 || end < 0) throw new Error("Graph declaration not found");
  const SmartSearch = () => h("input", {});
  const MiniMap = () => null;
  const ActBtn = () => null;
  const CheckIcon = () => null;
  const factory = new Function(
    "useDomains",
    "useItems",
    "useState",
    "useEffect",
    "useRef",
    "useMemo",
    "useLayoutEffect",
    "api",
    "post",
    "toast",
    "html",
    "SmartSearch",
    "pack",
    "S",
    "KIND_MARK_SVG",
    "TIER_LETTER",
    "MiniMap",
    "ActBtn",
    "CheckIcon",
    "ZOOM_MIN",
    "ZOOM_MAX",
    "sessionStorage",
    "refreshDomains",
    "CanvasGraph",
    "tk",
    "tfk",
    `${js.slice(start, end)}; return Graph;`,
  ) as (...args: unknown[]) => GraphComponent;
  return factory(
    () => [],
    () => ({ data: [] }),
    useState,
    useEffect,
    useRef,
    useMemo,
    useLayoutEffect,
    api,
    async () => ({}),
    () => {},
    html,
    SmartSearch,
    {
      statuses: () => [],
      statusLabel: (s: string) => s,
      typeForKind: (k: string) => k,
      typeLabel: (k: string) => k,
    },
    { draft: "draft" },
    {},
    { light: "L", standard: "S", heavy: "H" },
    MiniMap,
    ActBtn,
    CheckIcon,
    0.2,
    16,
    sessionStorage,
    async () => {},
    canvasComponent,
    tk,
    tfk,
  );
};

const mountGraph = (paths: string[]) => {
  const api = (path: string) => {
    paths.push(path);
    return new Promise(() => {});
  };
  const Graph = graphComponent(api);
  const host = new FakeElement("div", doc);
  render(h(Graph as never, { onOpen: () => {} }) as never, host as never);
  return host;
};

describe("graph renderer switch (TE-0886)", () => {
  beforeEach(() => {
    storage.clear();
  });

  it("mounts a Mermaid/canvas choice and switches between the two API routes", async () => {
    const paths: string[] = [];
    const host = mountGraph(paths);
    await settle();
    expect(paths[0]).toBe("/api/graph");
    const buttons = all(host).filter((el) => el.localName === "button");
    const canvas = buttons.find((el) => el.textContent === "canvas");
    const mermaid = buttons.find((el) => el.textContent === "Mermaid");
    expect(canvas).toBeTruthy();
    expect(mermaid).toBeTruthy();

    canvas?.fire("click");
    await settle();
    expect(paths.at(-1)).toBe("/api/graph/data");

    mermaid?.fire("click");
    await settle();
    expect(paths.at(-1)).toBe("/api/graph");
  });

  it("restores the manual canvas choice in the same tab", async () => {
    storage.set("te.graph.renderer", "canvas");
    const paths: string[] = [];
    mountGraph(paths);
    await settle();
    expect(paths[0]).toBe("/api/graph/data");
  });

  it("resets the saved filters when the graph scope changes to a plan", async () => {
    storage.set(
      "te.graph.f",
      JSON.stringify({ q: "fox", status: "ready", domain: "flux", linked: true, max: 350 }),
    );
    const paths: string[] = [];
    const Graph = graphComponent((path: string) => {
      paths.push(path);
      return new Promise(() => {});
    });
    const host = new FakeElement("div", doc);
    render(h(Graph as never, { onOpen: () => {} }) as never, host as never);
    await settle();
    render(h(Graph as never, { onOpen: () => {}, id: "TE-1000" }) as never, host as never);
    await settle();
    expect(paths.at(-1)).toBe("/api/graph?under=TE-1000");
  });
});

const graphDataPayload = (shown: number) => ({
  count: shown,
  shown,
  hidden: 0,
  highlight: [],
  nodes: Array.from({ length: shown }, (_, i) => node(`TE-${String(i + 1).padStart(4, "0")}`)),
  edges: [],
});

const largeGraphFilter = (max: number | 0) => {
  storage.set(
    "te.graph.f",
    JSON.stringify({ q: "", status: "", domain: "", linked: false, max }),
  );
};

describe("automatic graph renderer (TE-0887)", () => {
  beforeEach(() => {
    storage.clear();
  });

  it("chooses canvas at 350 shown nodes and never enters the Mermaid route", async () => {
    largeGraphFilter(350);
    const paths: string[] = [];
    const canvasProps: Array<{ data: { nodes: unknown[] } }> = [];
    const CanvasStub = (props: { data: { nodes: unknown[] } }) => {
      canvasProps.push(props);
      return h("div", { class: "canvas-stub" }, "canvas");
    };
    const api = (path: string) => {
      paths.push(path);
      return Promise.resolve(graphDataPayload(350));
    };
    const Graph = graphComponent(api, CanvasStub);
    const host = new FakeElement("div", doc);
    render(h(Graph as never, { onOpen: () => {} }) as never, host as never);
    await settle();
    expect(paths).toEqual(["/api/graph/data?max=350"]);
    expect(canvasProps.at(-1)?.data.nodes).toHaveLength(350);
    expect(paths.some((path) => path.startsWith("/api/graph?"))).toBe(false);
  });

  it("keeps Mermaid as the automatic renderer below 350 shown nodes", async () => {
    largeGraphFilter(350);
    const paths: string[] = [];
    const api = (path: string) => {
      paths.push(path);
      if (path.startsWith("/api/graph/data")) return Promise.resolve(graphDataPayload(349));
      return Promise.resolve({
        mermaid: "x".repeat(250001),
        count: 349,
        kinds: {},
        tiers: {},
        titles: {},
      });
    };
    const Graph = graphComponent(api, () => h("div", { class: "canvas-stub" }, "canvas"));
    const host = new FakeElement("div", doc);
    render(h(Graph as never, { onOpen: () => {} }) as never, host as never);
    await settle();
    expect(paths).toEqual(["/api/graph/data?max=350", "/api/graph?max=350"]);
    expect(host.textContent).toContain("the graph is not drawn");
    expect(all(host).some((el) => elementClasses(el).includes("canvas-stub"))).toBe(false);
  });

  it("lets the remembered manual Mermaid choice override the automatic large-graph default", async () => {
    largeGraphFilter(350);
    storage.set("te.graph.renderer", "mermaid");
    const paths: string[] = [];
    const api = (path: string) => {
      paths.push(path);
      return Promise.resolve({
        mermaid: "x".repeat(250001),
        count: 500,
        kinds: {},
        tiers: {},
        titles: {},
      });
    };
    const Graph = graphComponent(api, () => h("div", { class: "canvas-stub" }, "canvas"));
    const host = new FakeElement("div", doc);
    render(h(Graph as never, { onOpen: () => {} }) as never, host as never);
    await settle();
    expect(paths).toEqual(["/api/graph?max=350"]);
    expect(host.textContent).toContain("the graph is not drawn");
  });
});

describe("canvas minimap (TE-0887)", () => {
  it("mounts the overview canvas and viewport marker with the graph", () => {
    const data = {
      nodes: [node("TE-0900"), node("TE-0901")],
      edges: [edge("TE-0900", "TE-0901", "depends_on")],
      highlight: ["TE-0901"],
    };
    const host = new FakeElement("div", doc);
    render(h(CanvasGraph as never, { data, onOpen: () => {}, onFocus: () => {} }) as never, host as never);
    const mini = all(host).find((el) => elementClasses(el).includes("graph-canvas-mini"));
    expect(mini).toBeTruthy();
    expect(mini?.getAttribute("title")).toBe(tk("overviewDrag"));
    expect(all(host).some((el) => el.localName === "canvas")).toBe(true);
    expect(all(host).some((el) => elementClasses(el).includes("vp"))).toBe(true);
    render(null as never, host as never);
  });
});
