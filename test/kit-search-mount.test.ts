import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { setPackData } from "../web/pack.js";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import { SmartSearch } from "../web/kit/search.js";

// TE-0576 / PS2 — acceptance 5 at mount level: SmartSearch is rendered by
// preact into a real (tiny) DOM tree and key events are dispatched on the
// input, so the dropdown open/close rules, the two-step Esc and Enter are
// checked as behaviour — not as calls into the helper functions. The repo
// keeps jsdom out on purpose, so the DOM below is the small surface
// preact's diff touches: nodes, attributes, the style object and
// addEventListener.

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
