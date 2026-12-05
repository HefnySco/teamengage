import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { setPackData } from "../web/pack.js";
import { SmartSearch } from "../web/kit/search.js";

// TE-0576 / PS2 — acceptance 5 at mount level: SmartSearch is rendered by
// preact into a real (tiny) DOM tree and key events are dispatched on the
// input, so the dropdown open/close rules, the two-step Esc and Enter are
// checked as behaviour — not as calls into the helper functions. The repo
// keeps jsdom out on purpose, so the DOM below is the small surface
// preact's diff touches: nodes, attributes, the style object and
// addEventListener.

class FakeNode {
  nodeType: number;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  constructor(nodeType: number, doc: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[i + 1] ?? null;
  }
  appendChild<T extends FakeNode>(n: T): T {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this;
    this.childNodes.push(n);
    return n;
  }
  insertBefore<T extends FakeNode>(n: T, ref: FakeNode | null | undefined): T {
    if (n.parentNode) n.parentNode.removeChild(n);
    const i = ref ? this.childNodes.indexOf(ref) : -1;
    n.parentNode = this;
    if (i < 0) this.childNodes.push(n);
    else this.childNodes.splice(i, 0, n);
    return n;
  }
  removeChild<T extends FakeNode>(n: T): T {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  contains(other: FakeNode | null): boolean {
    for (let n = other; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
}

class FakeText extends FakeNode {
  data: string;
  constructor(text: string, doc: FakeDocument) {
    super(3, doc);
    this.data = String(text);
  }
  get textContent(): string {
    return this.data;
  }
}

class FakeStyle {
  cssText = "";
  setProperty(_name: string, _value: string): void {}
}

interface FakeEvent {
  type: string;
  target: FakeElement | null;
  key?: string;
  defaultPrevented: boolean;
  _dispatched?: number;
  preventDefault(): void;
  stopPropagation(): void;
}

class FakeElement extends FakeNode {
  nodeType = 1;
  localName: string;
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = new FakeStyle();
  value: unknown = "";
  // preact probes `"on" + event in dom` before it registers a listener —
  // these id properties must exist or the event name keeps its casing.
  onblur: unknown = null;
  onclick: unknown = null;
  onfocus: unknown = null;
  oninput: unknown = null;
  onkeydown: unknown = null;
  onmousedown: unknown = null;
  private attrs = new Map<string, string>();
  private listeners = new Map<string, ((e: FakeEvent) => void)[]>();
  constructor(tag: string, doc: FakeDocument) {
    super(1, doc);
    this.localName = tag;
    this.tagName = tag.toUpperCase();
  }
  get attributes(): { name: string; value: string }[] {
    return [...this.attrs].map(([name, value]) => ({ name, value }));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: unknown): void {
    this.attrs.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  addEventListener(type: string, fn: (e: FakeEvent) => void, capture = false): void {
    const key = `${type}${capture}`;
    const list = this.listeners.get(key) ?? [];
    list.push(fn);
    this.listeners.set(key, list);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void, capture = false): void {
    const key = `${type}${capture}`;
    this.listeners.set(key, (this.listeners.get(key) ?? []).filter((f) => f !== fn));
  }
  /** Dispatch a fake event to every listener registered for `type`. */
  fire(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
    const e: FakeEvent = {
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {},
      ...init,
    };
    for (const [key, fns] of this.listeners) {
      if (key.startsWith(type)) for (const fn of fns) fn.call(this, e);
    }
    return e;
  }
}

class FakeDocument {
  documentElement: FakeElement;
  constructor() {
    this.documentElement = new FakeElement("html", this);
  }
  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }
}

const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;

setPackData({
  primary: "alpha",
  packs: {
    alpha: {
      name: "alpha",
      phases: ["draft", "ready", "in_progress", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft" },
        { id: "ready", phase: "ready" },
        { id: "hold", phase: "ready", flag: "pauses" },
        { id: "active", phase: "in_progress" },
        { id: "achieved", phase: "done", terminal: true },
        { id: "dropped", phase: "closed", terminal: true },
      ],
      types: [
        { id: "epic", container: true, claimable: true },
        { id: "task", claimable: true },
        { id: "idea", source: true },
      ],
    },
  },
  kernel: { finding_states: [] },
});

const pool = [
  {
    id: "TE-1",
    title: "fix the gate",
    status: "active",
    type: "task",
    claim: { holder: "devin@mhef#1", machine: "mhef" },
    domains: ["web"],
  },
  {
    id: "TE-2",
    title: "write the docs",
    status: "active",
    type: "task",
    claim: { holder: "devin@mhef#2", machine: "mhef" },
    domains: ["ops"],
  },
  { id: "TE-3", title: "plan the release", status: "ready", type: "task", domains: ["web"] },
];

let lastQuery = "";
let enterCalls = 0;

const Harness = () => {
  const [q, setQ] = useState("");
  lastQuery = q;
  return h(SmartSearch as never, {
    bare: true,
    query: q,
    onQuery: setQ,
    pool,
    storageKey: "te.mount-test.q",
    onEnter: () => {
      enterCalls++;
    },
    placeholder: "filter",
  });
};

const tick = () => new Promise((r) => setTimeout(r, 0));
const must = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("expected a mounted node");
  return v;
};
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const byClass = (cls: string) => (el: FakeElement) =>
  (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);

describe("SmartSearch mounted — focus, dropdown, Esc and Enter (TE-0576)", () => {
  let host: FakeElement;
  const sugEl = () => all(host).find(byClass("sug"));
  const inputEl = () => all(host).find((el) => el.localName === "input");
  const items = () => all(must(sugEl())).filter(byClass("it"));
  const type = async (v: string) => {
    must(inputEl()).value = v;
    must(inputEl()).fire("input");
    await tick();
  };
  const press = async (key: string) => {
    must(inputEl()).fire("keydown", { key });
    await tick();
  };
  const focus = async () => {
    must(inputEl()).fire("focus");
    await tick();
  };
  const blur = async () => {
    must(inputEl()).fire("blur");
    await tick();
  };

  beforeEach(() => {
    lastQuery = "";
    enterCalls = 0;
    host = new FakeElement("div", doc);
    render(h(Harness, {}) as never, host as never);
  });

  it("opens the dropdown only while focused, Esc dismisses then clears, a new token reopens", async () => {
    await type("@d");
    expect(sugEl()).toBeUndefined(); // never opened — the input was not focused
    await focus();
    expect(sugEl()).toBeDefined(); // "@" offers the agent suggestions
    expect(items().length).toBeGreaterThan(0);

    await press("Escape");
    expect(sugEl()).toBeUndefined(); // first Esc closed the dropdown
    expect(lastQuery).toBe("@d"); // the query survived

    await type("@dx");
    expect(sugEl()).toBeDefined(); // a new token reopens a dismissed dropdown

    await blur();
    expect(sugEl()).toBeUndefined(); // no dropdown while unfocused
    await type("@dxy");
    expect(sugEl()).toBeUndefined(); // typing alone does not reopen it
    await focus();
    expect(sugEl()).toBeDefined();

    await press("Escape"); // dropdown open → eats Esc, keeps the query
    expect(lastQuery).toBe("@dxy");
    await press("Escape"); // no dropdown → SearchBox clears the query
    expect(lastQuery).toBe("");
    expect(must(inputEl()).value).toBe("");
  });

  it("arrows move the highlight, Enter applies the suggestion, Enter alone calls onEnter", async () => {
    await focus();
    await type("@");
    expect(items()).toHaveLength(2); // "@devin" then "is:unclaimed"
    expect(byClass("sel")(items()[0])).toBe(true);

    await press("ArrowDown");
    expect(byClass("sel")(items()[1])).toBe(true);
    await press("ArrowUp");
    expect(byClass("sel")(items()[0])).toBe(true);

    await press("Enter"); // applies the highlighted "@devin"
    expect(lastQuery).toBe("@devin ");
    expect(must(inputEl()).value).toBe("@devin ");

    await type("fix"); // a plain word offers no dropdown
    expect(sugEl()).toBeUndefined();
    await press("Enter"); // dropdown closed → the page's direct-hit hook
    expect(enterCalls).toBe(1);
  });
});
