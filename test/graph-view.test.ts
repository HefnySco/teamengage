import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import htm from "htm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import { tk, tfk } from "../web/i18n.js";
import { localizeMarkup, setLang, UI_STRINGS } from "../web/i18n.js";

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
const hasAncestorClass = (el: FakeElement, cls: string): boolean => {
  for (let n = el.parentNode; n; n = n.parentNode) {
    if (n.nodeType === 1 && elementClasses(n as FakeElement).includes(cls)) return true;
  }
  return false;
};
const matchesGraphSelector = (el: FakeElement, selector: string): boolean => {
  if (selector === "g.node[id]") {
    return el.localName === "g" && elementClasses(el).includes("node") && Boolean(el.getAttribute("id") || (el as FakeElement & { id?: string }).id);
  }
  if (selector === ".nodeLabel p") return el.localName === "p" && hasAncestorClass(el, "nodeLabel");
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
Object.defineProperty(FakeElement.prototype, "children", {
  get(this: FakeElement) {
    return this.childNodes.filter((n) => n.nodeType === 1);
  },
});
Object.defineProperty(FakeElement.prototype, "textContent", {
  get(this: FakeElement) {
    return this.childNodes.map((c) => c.textContent).join("");
  },
  set(this: FakeElement, value: string) {
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value) this.appendChild(this.ownerDocument.createTextNode(value));
  },
});
(FakeElement.prototype as FakeElement & { prepend: (...nodes: Array<FakeNode | string>) => void }).prepend = function (
  this: FakeElement,
  ...nodes: Array<FakeNode | string>
) {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = typeof nodes[i] === "string" ? this.ownerDocument.createTextNode(String(nodes[i])) : (nodes[i] as FakeNode);
    this.insertBefore(n, this.firstChild);
  }
};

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
  useRefHook: typeof useRef = useRef,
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
    "tk",
    "tfk",
    `${js.slice(start, end)}; return Graph;`,
  ) as (...args: unknown[]) => GraphComponent;
  return factory(
    () => [],
    () => ({ data: [] }),
    useState,
    useEffect,
    useRefHook,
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
    { "📄": '<svg class="kind-task"></svg>' },
    { light: "L", standard: "S", heavy: "H" },
    MiniMap,
    ActBtn,
    CheckIcon,
    0.2,
    16,
    sessionStorage,
    async () => {},
    tk,
    tfk,
  );
};

const mountGraphLive = (api: (path: string) => Promise<unknown>) => {
  const refs: Array<{ current: unknown }> = [];
  const useRefCapture = <T,>(initial: T) => {
    const ref = useRef(initial);
    refs.push(ref as { current: unknown });
    return ref;
  };
  const Graph = graphComponent(api, useRefCapture as typeof useRef);
  const host = new FakeElement("div", doc);
  render(h(Graph as never, { onOpen: () => {} }) as never, host as never);
  return { host, refs };
};

const mountGraph = (paths: string[]) => {
  const api = (path: string) => {
    paths.push(path);
    return new Promise(() => {});
  };
  return mountGraphLive(api).host;
};

const deferred = () => {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const svgBoxFromRefs = (refs: Array<{ current: unknown }>): FakeElement => {
  const elements = refs.map((r) => r.current).filter((x): x is FakeElement => x instanceof FakeElement);
  const inner = elements.find((el) => elements.some((other) => other !== el && other.contains(el)));
  if (!inner) throw new Error("graph svg box ref not mounted");
  return inner;
};

const addCompactNode = (box: FakeElement): FakeElement => {
  const g = doc.createElementNS("http://www.w3.org/2000/svg", "g") as FakeElement & { id: string };
  g.setAttribute("class", "node");
  g.setAttribute("id", "gtest-flowchart-GL_1001-0");
  g.id = "gtest-flowchart-GL_1001-0";
  const label = doc.createElementNS("http://www.w3.org/2000/svg", "span");
  label.setAttribute("class", "nodeLabel");
  const p = doc.createElement("p") as FakeElement & { innerHTML: string };
  p.appendChild(doc.createTextNode("📄 GL-1001"));
  p.innerHTML = "📄 GL-1001";
  label.appendChild(p);
  g.appendChild(label);
  box.appendChild(g);
  return g;
};

const overLimitResponse = (title: string) => ({
  mermaid: "x".repeat(250001),
  count: 1,
  kinds: { "GL-1001": "task" },
  tiers: {},
  titles: { "GL-1001": title },
});

const sizeSelect = (host: FakeElement) => {
  const el = all(host).filter((x) => x.localName === "select")[2];
  if (!el) throw new Error("graph size selector not mounted");
  return el;
};

const choose = async (host: FakeElement, value: string) => {
  const el = sizeSelect(host);
  el.value = value;
  el.fire("change");
  await settle();
};

describe("Graph size selector (TE-0882)", () => {
  beforeEach(() => {
    storage.clear();
  });

  it("mounts exactly the five visible choices and keeps 80 as the default", async () => {
    const paths: string[] = [];
    const host = mountGraph(paths);
    await settle();
    const select = sizeSelect(host);
    const options = select.childNodes.filter((n) => n.nodeType === 1) as FakeElement[];
    expect(options.map((o) => o.textContent)).toEqual([
      "80 nodes",
      "200 nodes",
      "350 nodes",
      "500 nodes",
      "full",
    ]);
    expect(String(select.value)).toBe("80");
    const title = String(select.getAttribute("title"));
    expect(title).toBe("most nodes the graph draws — the rest fold into a '+N more' node; full draws all nodes and can be slow");
    expect(title.indexOf("the rest fold into")).toBeLessThan(title.indexOf("full draws all nodes"));
    expect(paths[0]).toBe("/api/graph");
  });

  it("keeps the Arabic strings aligned with the mounted English strings", () => {
    const help = "most nodes the graph draws — the rest fold into a '+N more' node; full draws all nodes and can be slow";
    expect(UI_STRINGS.mostNodesGraph.en).toBe(help);
    expect(UI_STRINGS.nodes350.en).toBe("350 nodes");
    setLang("ar");
    try {
      const localized = localizeMarkup(`<select title="${help}"><option>350 nodes</option></select>`);
      expect(localized).toContain(`title="${UI_STRINGS.mostNodesGraph.ar}"`);
      expect(localized).toContain(`>${UI_STRINGS.nodes350.ar}<`);
    } finally {
      setLang("en");
    }
  });

  it("sends max=350 after the 350 nodes choice and the unlimited mode after full", async () => {
    const paths: string[] = [];
    const host = mountGraph(paths);
    await settle();

    await choose(host, "350");
    expect(paths.at(-1)).toBe("/api/graph/data?max=350");

    await choose(host, "0");
    expect(paths.at(-1)).toBe("/api/graph/data?max=all");
    expect(paths.at(-1)).not.toMatch(/max=\d/);
  });

  it("restores a saved 350 choice in the same tab", async () => {
    storage.set(
      "te.graph.f",
      JSON.stringify({ q: "", status: "", domain: "", linked: false, max: 350 }),
    );
    const paths: string[] = [];
    const host = mountGraph(paths);
    await settle();
    expect(String(sizeSelect(host).value)).toBe("350");
    expect(paths[0]).toBe("/api/graph/data?max=350");
  });

  it("restores a saved full choice in the same tab", async () => {
    storage.set(
      "te.graph.f",
      JSON.stringify({ q: "", status: "", domain: "", linked: false, max: 0 }),
    );
    const paths: string[] = [];
    const host = mountGraph(paths);
    await settle();
    expect(String(sizeSelect(host).value)).toBe("0");
    expect(paths[0]).toBe("/api/graph/data?max=all");
    expect(paths[0]).not.toMatch(/max=\d/);
  });
});

describe("Graph Mermaid text guard (TE-0883)", () => {
  it("configures a bounded Mermaid maxTextSize of 250000 characters", () => {
    const js = readFileSync(join(REPO, "web", "app.js"), "utf8");
    expect(js).toContain("MERMAID_TEXT_LIMIT = 250000");
    expect(js).toContain("maxTextSize: MERMAID_TEXT_LIMIT");
  });

  it("shows a plain warning before render and never the Mermaid error diagram over the limit", async () => {
    const pending = deferred();
    const { host } = mountGraphLive(() => pending.promise);
    await settle();
    pending.resolve(overLimitResponse("A full title"));
    await settle();
    expect(host.textContent).toContain(
      "the graph is not drawn — its source has 250001 characters, over the safe limit of 250000",
    );
    expect(host.textContent).toContain("narrow the search or lower the node limit");
    expect(host.textContent).not.toContain("Maximum text size in diagram exceeded");
    expect(host.textContent).not.toContain("the graph could not be drawn");
  });

  it("adds the full API title to a compact node tooltip", async () => {
    const pending = deferred();
    const { refs } = mountGraphLive(() => pending.promise);
    await settle();
    const box = svgBoxFromRefs(refs);
    const node = addCompactNode(box);
    const fullTitle = "A full node title that is much too long for a compact Mermaid label";
    pending.resolve(overLimitResponse(fullTitle));
    await settle();
    const tooltip = node.childNodes.find((n) => n.nodeType === 1 && (n as FakeElement).localName === "title") as FakeElement | undefined;
    expect(tooltip?.textContent).toBe(`task\n${fullTitle}`);
  });
});
