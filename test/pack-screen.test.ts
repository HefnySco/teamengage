import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { PackScreen, packScreenUrl } from "../web/kit/pack-screen.js";
import { PackViewBody } from "../web/kit/pack-view.js";
import { setPackData } from "../web/pack.js";
import * as kit from "../web/kit/index.js";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";

// TE-0578 / PS4 — the pack-screen host at mount level: a view's screen
// module loads through the injected `load`, its default export renders as
// a component with { data, onOpen, reload, kit }, and any failure — a
// rejected load, a missing default export, a render throw — swaps in the
// caller's fallback (the error line plus the generic screen). jsdom is
// not a dependency; the DOM is test/fake-dom.ts.

const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;

// preact flushes useEffect on a ~35 ms timer when requestAnimationFrame
// is absent (node) — the settle wait must clear it
const tick = () => new Promise((r) => setTimeout(r, 60));
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const text = (n: FakeNode): string => n.textContent;

const data = { view: { id: "plans", kind: "tree", pack: "teamengage" }, filter: {}, roots: [] };
const onOpen = () => {};
const reload = () => Promise.resolve();

/** What the screen component saw — the contract the host must pass. */
let seen: Record<string, unknown> | undefined;

const HelloScreen = (props: Record<string, unknown>) => {
  seen = props;
  return (props.kit as typeof kit).html`<div class="hello-screen">screen for ${(props.data as typeof data).view.id}</div>`;
};

const fallback = (e: unknown) =>
  kit.html`<div class="generic-fallback"><p class="screen-error">generic + ${String((e as Error)?.message ?? e)}</p><div class="generic-body">generic screen</div></div>`;

describe("PackScreen host (TE-0578 / PS4)", () => {
  let host: FakeElement;
  beforeEach(() => {
    seen = undefined;
    host = new FakeElement("div", doc);
  });

  it("loads the module and renders its default export with { data, onOpen, reload, kit }", async () => {
    render(
      h(PackScreen as never, {
        id: "plans",
        data,
        onOpen,
        reload,
        kit,
        fallback,
        load: async () => ({ default: HelloScreen }),
      }),
      host as never,
    );
    await tick();
    await tick();
    expect(text(host)).toContain("screen for plans");
    expect(all(host).some((el) => el.getAttribute("class") === "hello-screen")).toBe(true);
    expect(seen?.data).toBe(data);
    expect(seen?.onOpen).toBe(onOpen);
    expect(seen?.reload).toBe(reload);
    expect(seen?.kit).toBe(kit);
    expect(typeof (seen?.kit as typeof kit).html).toBe("function");
    expect(typeof (seen?.kit as typeof kit).useState).toBe("function");
  });

  it("PackView mounts the pack screen for a view that declares screen", async () => {
    setPackData({
      primary: "teamengage",
      packs: {
        teamengage: {
          views: [{ id: "hello-screen", kind: "list", screen: "screens/hello.js" }],
          statuses: [],
          types: [],
        },
      },
      kernel: { finding_states: [] },
    });
    const viewData = { view: { id: "hello-screen", kind: "list", pack: "teamengage" }, filter: {}, roots: [] };
    const useApi = (path: string) =>
      path.startsWith("/api/view/")
        ? { data: viewData, err: null, reload }
        : { data: {}, err: null, reload };
    render(
      h(PackViewBody as never, {
        id: "hello-screen",
        onOpen,
        useApi,
        screenLoad: async () => ({ default: HelloScreen }),
      }),
      host as never,
    );
    await tick();
    await tick();
    expect(text(host)).toContain("screen for hello-screen");
    expect(all(host).some((el) => el.getAttribute("class") === "hello-screen")).toBe(true);
    expect(text(host)).not.toContain("generic screen");
  });

  it("a screen whose module fails to load shows the fallback with the error", async () => {
    render(
      h(PackScreen as never, {
        id: "plans",
        data,
        onOpen,
        reload,
        kit,
        fallback,
        load: async () => {
          throw new Error("404 Not Found");
        },
      }),
      host as never,
    );
    await tick();
    await tick();
    expect(text(host)).toContain("generic screen");
    expect(text(host)).toContain("404 Not Found");
    expect(seen).toBeUndefined();
  });

  it("a module with no default export falls back naming the problem", async () => {
    render(
      h(PackScreen as never, {
        id: "plans",
        data,
        onOpen,
        reload,
        kit,
        fallback,
        load: async () => ({}),
      }),
      host as never,
    );
    await tick();
    await tick();
    expect(text(host)).toContain("generic screen");
    expect(text(host)).toContain("no default export");
  });

  it("a screen that throws while rendering shows the generic screen and one error line", async () => {
    const Boom = () => {
      throw new Error("screen exploded");
    };
    render(
      h(PackScreen as never, {
        id: "plans",
        data,
        onOpen,
        reload,
        kit,
        fallback,
        load: async () => ({ default: Boom }),
      }),
      host as never,
    );
    await tick();
    await tick();
    await tick();
    expect(text(host)).toContain("generic screen");
    expect(text(host)).toContain("screen exploded");
    expect(all(host).filter((el) => el.getAttribute("class") === "screen-error")).toHaveLength(1);
  });

  it("packScreenUrl addresses the daemon route with the workspace query", () => {
    expect(packScreenUrl("plans")).toBe("/api/view-screen/plans");
    expect(packScreenUrl("a b")).toBe("/api/view-screen/a%20b");
  });
});
