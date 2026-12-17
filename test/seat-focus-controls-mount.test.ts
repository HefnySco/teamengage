import { describe, it, expect, vi } from "vitest";
import { h, render } from "preact";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import { SeatFocusBlock, SeatFocusControls } from "../web/seat-focus-controls.js";

// Mount-level coverage for the floor seat's focus actions: the controls are
// glyphs, carry the shared button class plus their semantic colour class, and
// still call the same set/lock/clear handlers the seat passes in.

const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;

const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const buttonsIn = (host: FakeElement) => all(host).filter((el) => el.localName === "button");
const firstPath = (button: FakeElement) =>
  all(button).find((el) => el.localName === "path")?.getAttribute("d") ?? "";

const mount = (focus: { workspace: string; apps: string[]; locked?: boolean } | undefined) => {
  const host = new FakeElement("div", doc);
  const handlers = { onSet: vi.fn(), onLock: vi.fn(), onClear: vi.fn() };
  render(
    h(SeatFocusControls as never, {
      focus,
      onSet: handlers.onSet,
      onLock: handlers.onLock,
      onClear: handlers.onClear,
    }) as never,
    host as never,
  );
  return { host, handlers, buttons: buttonsIn(host) };
};

describe("SeatFocusControls mounted", () => {
  it("renders only the blue brain set control while no focus is pinned", () => {
    const { buttons } = mount(undefined);
    expect(buttons).toHaveLength(1);
    expect(buttons[0].getAttribute("class")).toBe("of-focusbtn of-focusset");
    expect(buttons[0].textContent).toBe("");
    expect(all(buttons[0]).some((el) => el.localName === "svg")).toBe(true);
    expect(buttons[0].getAttribute("aria-label")).toContain("set this session's focus");
  });

  it("renders lock and clear as glyph buttons with the same base class and their colour classes", () => {
    const { buttons } = mount({ workspace: "main", apps: ["de_comm"] });
    expect(buttons).toHaveLength(3);
    for (const button of buttons) {
      expect((button.getAttribute("class") ?? "").split(/\s+/)).toContain("of-focusbtn");
      expect(button.textContent).toBe("");
      expect(all(button).some((el) => el.localName === "svg")).toBe(true);
    }
    expect(buttons[1].getAttribute("class")).toBe("of-focusbtn of-focuslock");
    expect(buttons[2].getAttribute("class")).toBe("of-focusbtn of-focusclear");
    expect(firstPath(buttons[1])).toMatch(/^M11 1/); // unlocked focus → open padlock
  });

  it("shows the closed padlock for a locked focus", () => {
    const { buttons } = mount({ workspace: "main", apps: [], locked: true });
    expect(buttons[1].getAttribute("title")).toBe("let the agent change its focus again");
    expect(firstPath(buttons[1])).toMatch(/^M8 1/);
  });

  it("fires the seat's set, lock and clear handlers", () => {
    const { buttons, handlers } = mount({ workspace: "main", apps: [] });
    buttons[0].fire("click");
    buttons[1].fire("click");
    buttons[2].fire("click");
    expect(handlers.onSet).toHaveBeenCalledTimes(1);
    expect(handlers.onLock).toHaveBeenCalledTimes(1);
    expect(handlers.onClear).toHaveBeenCalledTimes(1);
  });
});

describe("SeatFocusBlock mounted", () => {
  const byClass = (cls: string) => (el: FakeElement) =>
    (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);
  const mountBlock = (
    focus: { workspace: string; apps: string[]; locked?: boolean } | undefined,
    withControls = true,
  ) => {
    const host = new FakeElement("div", doc);
    const handlers = { onSet: vi.fn(), onLock: vi.fn(), onClear: vi.fn() };
    render(
      h(SeatFocusBlock as never, {
        focus,
        onSet: withControls ? handlers.onSet : undefined,
        onLock: handlers.onLock,
        onClear: handlers.onClear,
      }) as never,
      host as never,
    );
    return { host, handlers };
  };

  it("puts the focus text and the action glyphs on separate rows", () => {
    const { host } = mountBlock({ workspace: "teamengage_os", apps: ["teamengage"] });
    const textRow = all(host).find(byClass("of-focusrow"));
    const actionRow = all(host).find(byClass("of-focusactions"));
    expect(textRow).toBeDefined();
    expect(actionRow).toBeDefined();
    expect(textRow?.textContent).toContain("focus: teamengage_os / teamengage");
    expect(all(textRow!).filter((el) => el.localName === "button")).toHaveLength(0);
    expect(all(actionRow!).filter((el) => el.localName === "button")).toHaveLength(3);
  });

  it("keeps the focus text row when the seat cannot change the focus", () => {
    const { host } = mountBlock({ workspace: "teamengage_os", apps: [] }, false);
    expect(all(host).find(byClass("of-focusrow"))?.textContent).toContain("focus: teamengage_os");
    expect(all(host).find(byClass("of-focusactions"))).toBeUndefined();
  });
});
