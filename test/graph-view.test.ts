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
fakeWithQueries.querySelectorAll = () => [];
fakeWithQueries.querySelector = () => null;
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

const graphComponent = (api: (path: string) => Promise<unknown>): GraphComponent => {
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
    useRef,
    useMemo,
    useLayoutEffect,
    api,
    async () => ({}),
    () => {},
    html,
    SmartSearch,
    { statuses: () => [], statusLabel: (s: string) => s },
    { draft: "draft" },
    {},
    {},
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
    expect(paths.at(-1)).toBe("/api/graph?max=350");

    await choose(host, "0");
    expect(paths.at(-1)).toBe("/api/graph?max=all");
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
    expect(paths[0]).toBe("/api/graph?max=350");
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
    expect(paths[0]).toBe("/api/graph?max=all");
    expect(paths[0]).not.toMatch(/max=\d/);
  });
});
