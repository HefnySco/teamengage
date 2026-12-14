import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("preact/hooks", () => ({
  useState: (init: unknown) => [
    typeof init === "function" ? (init as () => unknown)() : init,
    () => {},
  ],
  useMemo: (fn: () => unknown) => fn(),
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: (v: unknown) => ({ current: v }),
  useCallback: (fn: unknown) => fn,
}));

import { setPackData } from "../web/pack.js";
import { ListView } from "../web/views/list.js";

type VNode = { type?: unknown; props?: { children?: unknown; [k: string]: unknown } };
const isVNode = (n: unknown): n is VNode => n !== null && typeof n === "object" && "props" in n;
const expand = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(expand);
  if (isVNode(node) && typeof node.type === "function") return expand(node.type(node.props ?? {}));
  if (isVNode(node))
    return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
  return node;
};
const flat = (node: unknown): VNode[] => {
  const ex = expand(node);
  return (Array.isArray(ex) ? ex : [ex]).flatMap((n) =>
    Array.isArray(n) ? flat(n) : isVNode(n) ? [n, ...flat(n.props?.children)] : [],
  );
};

setPackData({
  primary: "beta",
  packs: {
    beta: {
      name: "beta",
      phases: ["draft", "ready", "in_progress", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft" },
        { id: "open", phase: "ready" },
        { id: "achieved", phase: "done", terminal: true },
      ],
      types: [{ id: "idea", source: true }],
      relations: [],
    },
  },
  kernel: { finding_states: [] },
});

describe("ListView row typography (TE-0758)", () => {
  it("uses the compact row, monospace id and semibold title classes the plans screen uses", () => {
    const row = { id: "I-0001", title: "A compact idea", status: "open", type: "idea", values: {} };
    const v = ListView({
      data: { view: { id: "ideas" }, rows: [row] },
      spec: { columns: [] },
      onOpen: () => {},
      reload: () => {},
      searchCtx: undefined,
    }) as VNode;
    const nodes = flat(v);
    const wrap = nodes.find(
      (n) => n.type === "div" && String(n.props?.class ?? "").includes("te-view-list"),
    );
    const table = nodes.find((n) => n.type === "table");
    const idLink = nodes.find((n) => n.type === "a" && n.props?.href === "#/item/I-0001");
    const title = nodes.find(
      (n) => n.type === "div" && String(n.props?.class ?? "").includes("fw-semibold"),
    );
    const bodyCells = nodes.filter((n) => n.type === "td");

    expect(String(wrap?.props?.class ?? "")).toContain("table-responsive");
    expect(String(table?.props?.class ?? "")).toContain("te-view-list-table");
    expect(String(idLink?.props?.class ?? "")).toContain("id");
    expect(String(idLink?.props?.class ?? "")).toContain("text-nowrap");
    expect(String(idLink?.props?.class ?? "")).toContain("te-view-link");
    expect(title).toBeTruthy();
    expect(bodyCells.length).toBeGreaterThan(0);
    expect(
      bodyCells.every(
        (td) =>
          !String(td.props?.class ?? "")
            .split(/\s+/)
            .includes("small"),
      ),
    ).toBe(true);
  });

  it("locks the compact row and quiet header sizes in the stylesheet", () => {
    const css = readFileSync(new URL("../web/teamengage.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.te-view-list\s*\{\s*font-size:\s*0\.85rem;/);
    expect(css).toMatch(/\.te-view-list-table thead th\s*\{[^}]*font-size:\s*0\.8rem;/s);
    expect(css).toMatch(/\.te-view-list-table thead th\s*\{[^}]*font-weight:\s*400;/s);
    expect(css).toMatch(/\.te-view-list-table \.te-view-sort\s*\{[^}]*color:\s*inherit;/s);
  });
});
