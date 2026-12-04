import { describe, it, expect, vi } from "vitest";

// TE-0561 / OR2 — ref columns in the generic views. common.js and
// list.js import ../app.js for their components; the mock keeps the
// real htm binding so the components still produce inspectable vnodes.
vi.mock("../web/app.js", async () => {
  const { h } = await import("preact");
  const htm = (await import("htm")).default;
  return {
    api: vi.fn(),
    post: vi.fn(),
    nav: vi.fn(),
    html: htm.bind(h),
    DomainTags: () => null,
    StarBtn: () => null,
    TrashIcon: () => null,
    ItemKindIcon: () => null,
    PageToolbar: ({ children }) => children,
    useFolders: () => ({ data: undefined }),
    useFolderFilter: () => null,
    itemInFolderFilter: () => true,
    clearFolderFilter: () => {},
  };
});

// ListView is a hook component — the mock answers each hook once so the
// call returns the rendered vnode tree without a DOM or a renderer
vi.mock("preact/hooks", () => ({
  useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
  useMemo: (fn: () => unknown) => fn(),
  useEffect: () => {},
  useRef: (v: unknown) => ({ current: v }),
}));

import { setPackData } from "../web/pack.js";
import { ListView } from "../web/views/list.js";
import {
  isViewRef,
  matchViewQuery,
  rowHay,
  valueItems,
  valueSortText,
  ValueCell,
} from "../web/views/common.js";

// htm vnodes: walk children, read props — no DOM needed. Function
// components stay unexpanded in the tree, so expand() calls them first.
type VNode = { type?: unknown; props?: { children?: unknown; [k: string]: unknown } };
const isVNode = (n: unknown): n is VNode => n !== null && typeof n === "object" && "props" in n;
const expand = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(expand);
  if (isVNode(node) && typeof node.type === "function") return expand(node.type(node.props ?? {}));
  if (isVNode(node)) return { ...node, props: { ...node.props, children: expand(node.props?.children) } };
  return node;
};
const flat = (node: unknown): VNode[] => {
  const ex = expand(node);
  return (Array.isArray(ex) ? ex : [ex]).flatMap((n) =>
    Array.isArray(n) ? flat(n) : isVNode(n) ? [n, ...flat(n.props?.children)] : [],
  );
};
const textOf = (node: unknown): string => {
  const ex = expand(node);
  return (Array.isArray(ex) ? ex : [ex])
    .map((n) => {
      if (typeof n === "string" || typeof n === "number") return String(n);
      if (Array.isArray(n)) return textOf(n);
      if (isVNode(n)) return textOf(n.props?.children);
      return "";
    })
    .join("");
};

// the smallest pack payload the row furniture reads — phases order the
// finished test, statuses feed the badges
setPackData({
  primary: "beta",
  packs: {
    beta: {
      name: "beta",
      phases: ["draft", "ready", "in_progress", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft" },
        { id: "open", phase: "ready" },
        { id: "active", phase: "in_progress" },
        { id: "achieved", phase: "done", terminal: true },
        { id: "dropped", phase: "closed", terminal: true },
      ],
      types: [{ id: "person" }, { id: "org_unit", class: "entity" }],
      relations: [],
    },
  },
  kernel: { finding_states: [] },
});

const resolvedRef = { ref: "U-0001", id: "U-0001", name: "Sales" };
const edgeRef = {
  ref: "U-0001",
  id: "U-0001",
  name: "Sales",
  edge: { to: "U-0001", job_title: "CTO" },
};
const unresolvedRef = { ref: "U-9999", unresolved: true };

describe("isViewRef / valueItems (TE-0561 / OR2)", () => {
  it("tells a view ref from a plain column value", () => {
    expect(isViewRef(resolvedRef)).toBe(true);
    expect(isViewRef([resolvedRef])).toBe(false);
    expect(isViewRef({ to: "U-0001" })).toBe(false);
    expect(isViewRef("U-0001")).toBe(false);
    expect(isViewRef(7)).toBe(false);
    expect(isViewRef(null)).toBe(false);
  });

  it("splits a scalar or list value into ref entries and text", () => {
    expect(valueItems(resolvedRef)).toEqual([{ ref: resolvedRef }]);
    expect(valueItems([resolvedRef, unresolvedRef])).toHaveLength(2);
    expect(valueItems("main")).toEqual([{ text: "main" }]);
    expect(valueItems(null)).toEqual([{ text: "—" }]);
    expect(valueItems([7, "x"])).toEqual([{ text: "7" }, { text: "x" }]);
  });
});

describe("ValueCell ref rendering (TE-0561 / OR2)", () => {
  it("a resolved ref renders its display name as a link to the item page", () => {
    const v = ValueCell({ value: resolvedRef, col: "member_of", onOpen: () => {} }) as VNode;
    const links = flat(v).filter((n) => n.type === "a");
    expect(links).toHaveLength(1);
    expect(links[0]?.props?.href).toBe("#/item/U-0001");
    expect(textOf(links[0])).toBe("Sales");
  });

  it("a list field renders one link per target", () => {
    const second = { ref: "U-0002", id: "U-0002", name: "Engineering" };
    const v = ValueCell({ value: [resolvedRef, second], col: "mentors", onOpen: () => {} }) as VNode;
    const links = flat(v).filter((n) => n.type === "a");
    expect(links.map((l) => l.props?.href)).toEqual(["#/item/U-0001", "#/item/U-0002"]);
    expect(textOf(v)).toContain("Sales");
    expect(textOf(v)).toContain("Engineering");
  });

  it("an unresolved ref prints its raw id marked unresolved, no link", () => {
    const v = ValueCell({ value: unresolvedRef, col: "member_of", onOpen: () => {} }) as VNode;
    expect(flat(v).filter((n) => n.type === "a")).toHaveLength(0);
    expect(textOf(v)).toContain("U-9999");
    expect(textOf(v)).toContain("unresolved");
  });

  it("a dotted column shows the edge attribute next to the link", () => {
    const v = ValueCell({ value: edgeRef, col: "member_of.job_title", onOpen: () => {} }) as VNode;
    const links = flat(v).filter((n) => n.type === "a");
    expect(links).toHaveLength(1);
    expect(textOf(v)).toContain("job_title");
    expect(textOf(v)).toContain("CTO");
  });

  it("a bare ref on a dotted column shows the attribute as an em dash", () => {
    const v = ValueCell({ value: resolvedRef, col: "member_of.job_title", onOpen: () => {} }) as VNode;
    expect(textOf(v)).toContain("job_title: —");
  });

  it("non-ref values still print plain text", () => {
    const v = ValueCell({ value: "main", col: "unit", onOpen: () => {} }) as VNode;
    expect(textOf(v)).toBe("main");
    expect(flat(v).filter((n) => n.type === "a")).toHaveLength(0);
  });
});

describe("sort and search use the displayed name (TE-0561 / OR2)", () => {
  it("valueSortText sorts refs by name and appends the edge attribute on dotted columns", () => {
    const zeta = { ref: "U-0009", id: "U-0009", name: "Zeta" };
    const alpha = { ref: "U-0001", id: "U-0001", name: "Alpha" };
    expect(valueSortText(alpha)).toBe("Alpha");
    expect(valueSortText(alpha)!.localeCompare(valueSortText(zeta)!)).toBeLessThan(0);
    expect(valueSortText(edgeRef, "job_title")).toBe("Sales CTO");
    expect(valueSortText(null)).toBeNull();
    expect(valueSortText(7)).toBe("7");
  });

  it("rowHay carries the ref name, id and edge attributes for the filter box", () => {
    const row = {
      id: "P-0001",
      title: "Maya",
      status: "open",
      type: "person",
      values: { member_of: edgeRef },
    };
    const hay = rowHay(row);
    expect(hay).toContain("Sales");
    expect(hay).toContain("U-0001");
    expect(hay).toContain("CTO");
    expect(matchViewQuery(row, "sales")).toBe(true);
    expect(matchViewQuery(row, "cto")).toBe(true);
    expect(matchViewQuery(row, "nowhere")).toBe(false);
  });
});

describe("ListView people view (TE-0561 / OR2)", () => {
  it("a ref column shows the target's name as a link, not the raw id", () => {
    const row = {
      id: "P-0001",
      title: "Maya",
      status: "open",
      type: "person",
      values: { member_of: edgeRef, "member_of.job_title": edgeRef },
    };
    const v = ListView({
      data: { view: { id: "people" }, rows: [row] },
      spec: { columns: ["member_of", "member_of.job_title"] },
      onOpen: () => {},
      reload: () => {},
      searchCtx: undefined,
    }) as VNode;
    const links = flat(v).filter((n) => n.type === "a");
    const unitLinks = links.filter((l) => l.props?.href === "#/item/U-0001");
    // member_of and member_of.job_title each link the unit by name
    expect(unitLinks.length).toBeGreaterThanOrEqual(2);
    expect(unitLinks.every((l) => textOf(l) === "Sales")).toBe(true);
    expect(textOf(v)).toContain("job_title");
    expect(textOf(v)).toContain("CTO");
    expect(textOf(v)).not.toContain("member_of=U-0001");
  });
});
