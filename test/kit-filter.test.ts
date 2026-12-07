import { describe, it, expect, beforeEach } from "vitest";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { FakeDocument, FakeElement, type FakeNode } from "./fake-dom.js";
import {
  FILTER_SEP,
  FilterEditor,
  canonicalFilter,
  composeFilter,
  isChipToken,
  isPlanOpener,
  pickFilterToken,
  splitFilter,
} from "../web/kit/filter.js";

// TE-0638 — the selector-filter grammar and the one FilterEditor control
// moved out of app.js into the screen kit so the dispatch console and the
// mandate scope field share them. The pure helpers are exercised as
// functions; the mounted half renders chips plus the SmartSearch field in
// the repo's tiny DOM (jsdom is not a dependency), like kit-search-mount.

const doc = new FakeDocument();
(globalThis as Record<string, unknown>).document = doc;

const tick = () => new Promise((r) => setTimeout(r, 0));
const all = (n: FakeNode): FakeElement[] =>
  n.childNodes.flatMap((c) => (c.nodeType === 1 ? [c as FakeElement, ...all(c)] : []));
const byClass = (cls: string) => (el: FakeElement) =>
  (el.getAttribute("class") ?? "").split(/\s+/).includes(cls);

describe("filter grammar (TE-0638)", () => {
  it("splits bare id patterns into chips and keeps the rest as text", () => {
    const s = splitFilter("TE-0001, #web:ready plan:PL-1032 -TE-0002");
    expect(s.chips).toEqual(["TE-0001"]);
    expect(s.text).toBe("#web:ready plan:PL-1032 -TE-0002");
  });

  it("a plan:/in: opener keeps its argument in the text, negated or not", () => {
    expect(splitFilter("plan PL-1").text).toBe("plan PL-1");
    expect(splitFilter("-in:PL-2").text).toBe("-in:PL-2");
    expect(splitFilter("in:TE-9 #dom").text).toBe("in:TE-9 #dom");
    expect(isPlanOpener("plan")).toBe(true);
    expect(isPlanOpener("-in:")).toBe(true);
    expect(isPlanOpener("TE-0001")).toBe(false);
  });

  it("chip tokens are positive id patterns only", () => {
    expect(isChipToken("TE-0001")).toBe(true);
    expect(isChipToken("SE-01xx")).toBe(true);
    expect(isChipToken("-TE-0002")).toBe(false);
    expect(isChipToken("#web")).toBe(false);
    expect(isChipToken("plan:")).toBe(false);
  });

  it("compose and canonical land the same filter on one string", () => {
    const a = canonicalFilter("TE-0001 #web:ready, plan:PL-1 -TE-0002");
    const b = canonicalFilter("  TE-0001   #web:ready plan:PL-1,-TE-0002 ");
    expect(a).toBe(b);
    expect(a).toBe(composeFilter(["TE-0001"], "#web:ready plan:PL-1 -TE-0002"));
    expect(canonicalFilter(a)).toBe(a); // idempotent — the dirty check relies on it
    expect(FILTER_SEP.test("a,b")).toBe(true);
  });

  it("a suggestion pick makes a chip or stays text by the token and asText flag", () => {
    const applied: Array<{ chips: string[]; text: string }> = [];
    // the text ends with the token being completed — the pick replaces it
    const cur = { chips: ["TE-0001"], text: "fix TE-0002" };
    // an id-pattern insert becomes a deduped chip
    pickFilterToken("TE-0002", "TE-0002", {}, cur, (d) => applied.push(d));
    expect(applied[0]).toEqual({ chips: ["TE-0001", "TE-0002"], text: "fix " });
    // the same id again does not duplicate the chip
    pickFilterToken("te-0002", "", {}, applied[0]!, (d) => applied.push(d));
    expect(applied[1]).toEqual({ chips: ["TE-0001", "TE-0002"], text: "fix " });
    // an asText plan id and a keyword stay in the text field
    pickFilterToken("PL-9", "", { asText: true }, applied[1]!, (d) => applied.push(d));
    expect(applied[2]).toEqual({ chips: ["TE-0001", "TE-0002"], text: "fix PL-9 " });
    pickFilterToken("#web", "", {}, applied[2]!, (d) => applied.push(d));
    expect(applied[3]).toEqual({ chips: ["TE-0001", "TE-0002"], text: "fix PL-9 #web " });
  });
});

describe("FilterEditor mounted (TE-0638)", () => {
  let host: FakeElement;
  let chipsSeen: string[][];
  let textSeen: string[];

  const Harness = () => {
    const [chips, setChips] = useState(["TE-0001"]);
    const [text, setText] = useState("#web");
    chipsSeen.push(chips);
    textSeen.push(text);
    return h(FilterEditor as never, {
      chips,
      text,
      onChips: setChips,
      onText: setText,
      onPick: () => {},
      suggest: () => ({ def: null, tok: "" }),
      onEnter: () => {},
      placeholder: "scope",
      ariaLabel: "test filter",
    });
  };

  beforeEach(() => {
    chipsSeen = [];
    textSeen = [];
    host = new FakeElement("div", doc);
    render(h(Harness, {}) as never, host as never);
  });

  it("renders the chips with remove buttons and the SmartSearch field", async () => {
    const chips = all(host).filter(byClass("filter-chip"));
    expect(chips).toHaveLength(1);
    expect(chips[0]!.textContent).toContain("TE-0001");
    const input = all(host).find((el) => el.localName === "input");
    expect(input).toBeDefined();
    expect(input!.getAttribute("aria-label")).toBe("test filter");
    expect(input!.value).toBe("#web");
  });

  it("the × button drops its chip through onChips; typing reports through onText", async () => {
    const x = all(host).find(byClass("filter-chip-x"));
    expect(x).toBeDefined();
    x!.fire("click");
    await tick();
    expect(chipsSeen.at(-1)).toEqual([]);
    expect(all(host).filter(byClass("filter-chip"))).toHaveLength(0);

    const input = all(host).find((el) => el.localName === "input")!;
    input.value = "#ops";
    input.fire("input");
    await tick();
    expect(textSeen.at(-1)).toBe("#ops");
  });
});
