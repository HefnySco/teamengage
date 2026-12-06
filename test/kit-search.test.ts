import { describe, it, expect, beforeEach } from "vitest";
import { setPackData } from "../web/pack.js";
import {
  itemHay,
  loadSearch,
  matchItem,
  matchSearch,
  queryWords,
  saveSearch,
  searchEscape,
  searchFlags,
  searchKeyDown,
  searchSug,
} from "../web/kit/search.js";

// TE-0576 / PS2 — the one query grammar and the one search control's
// behaviour, exercised as functions (jsdom is not a dependency): the
// dropdown's contents (searchSug), its keys (searchKeyDown), the Esc
// contract (searchEscape) and the session memory (loadSearch/saveSearch).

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
        { id: "bug", problem: true, claimable: true },
        { id: "idea", source: true },
      ],
    },
  },
  kernel: { finding_states: [] },
});

const item = (over = {}) => ({
  id: "TE-1",
  title: "fix the gate",
  status: "active",
  type: "task",
  ...over,
});

describe("matchSearch — the one query grammar (TE-0576)", () => {
  it("plain words hit the haystack, every word must match", () => {
    expect(matchSearch(item(), "fix gate")).toBe(true);
    expect(matchSearch(item(), "fix missing")).toBe(false);
    expect(matchSearch(item(), "")).toBe(true);
    expect(matchSearch(item(), "@")).toBe(true); // a lone @ is not a filter
    expect(matchSearch(item(), "#")).toBe(true);
  });

  it("@holder narrows the claim by agent name, with the name boundary", () => {
    const claimed = item({ claim: { holder: "devin@mhef#abc", machine: "mhef" } });
    expect(matchSearch(claimed, "@devin")).toBe(true);
    expect(matchSearch(claimed, "@dev")).toBe(false); // "@dev" is not "@devin"
    expect(matchSearch(claimed, "@devin@mhef")).toBe(true);
    expect(matchSearch(claimed, "@other")).toBe(false);
    expect(matchSearch(item(), "@devin")).toBe(false);
  });

  it("#domain hits through the haystack like a word", () => {
    const tagged = item({ domains: ["web"] });
    expect(matchSearch(tagged, "#web")).toBe(true);
    expect(matchSearch(tagged, "#ops")).toBe(false);
  });

  it("is:flag runs the shared flag table", () => {
    expect(matchSearch(item(), "is:claimed")).toBe(false);
    expect(matchSearch(item({ claim: { holder: "a@h#s" } }), "is:claimed")).toBe(true);
    expect(matchSearch(item(), "is:unclaimed")).toBe(true);
    expect(matchSearch(item({ status: "hold" }), "is:stuck")).toBe(true);
    expect(matchSearch(item({ attempts: 3 }), "is:stuck", { maxAttempts: 3 })).toBe(true);
    expect(matchSearch(item({ status: "achieved" }), "is:stuck")).toBe(false);
    expect(matchSearch(item({ type: "epic" }), "is:plan")).toBe(true);
    expect(matchSearch(item({ type: "idea" }), "is:source")).toBe(true);
    expect(matchSearch(item(), "is:bogus")).toBe(true); // unknown flags stay ignored
  });

  it("is:problems — open problems on the row, or the row is one (TE-0622)", () => {
    expect(matchSearch(item({ plan_problems: { open: 2, done: 1 } }), "is:problems")).toBe(true);
    expect(matchSearch(item({ plan_problems: { open: 0, done: 3 } }), "is:problems")).toBe(false);
    expect(matchSearch(item(), "is:problems")).toBe(false);
    // the row itself is an open problem: a problem-flagged type off the
    // done and closed phases — a finished problem stays out
    expect(matchSearch(item({ type: "bug" }), "is:problems")).toBe(true);
    expect(matchSearch(item({ type: "bug", status: "achieved" }), "is:problems")).toBe(false);
    expect(matchSearch(item({ type: "bug", status: "dropped" }), "is:problems")).toBe(false);
    expect(matchSearch(item({ type: "task" }), "is:problems")).toBe(false);
  });

  it("in:<id> keeps the row inside that plan's subtree", () => {
    const byId = new Map([
      ["TE-1", item({ id: "TE-1", parent: "TE-9" })],
      ["TE-9", item({ id: "TE-9", parent: null })],
    ]);
    const child = item({ id: "TE-2", parent: "TE-1" });
    expect(matchSearch(child, "in:TE-9", { byId })).toBe(true);
    expect(matchSearch(child, "in:TE-1", { byId })).toBe(true); // the plan itself counts
    expect(matchSearch(item({ id: "TE-3" }), "in:TE-9", { byId })).toBe(false);
  });

  it("ctx.hay replaces the item haystack — the views pass rowHay", () => {
    const row = { id: "V-1", claim: { holder: "a@h#s" } };
    expect(matchSearch(row, "v-1", { hay: (r) => r.id })).toBe(true);
    expect(matchSearch(row, "fix", { hay: (r) => r.id })).toBe(false);
  });

  it("matchItem is matchSearch over the item haystack", () => {
    const i = item({ domains: ["web"], project: "teamengage" });
    expect(matchItem(i, ["fix", "teamengage"])).toBe(true);
    expect(matchItem(i, ["fix", "nope"])).toBe(false);
    expect(itemHay(i)).toContain("#web");
  });
});

describe("searchSug — the dropdown's contents (TE-0576)", () => {
  const pool = [
    item({ id: "TE-1", claim: { holder: "devin@mhef#1", machine: "mhef" }, domains: ["web"] }),
    item({ id: "TE-2", claim: { holder: "devin@mhef#2", machine: "mhef" }, domains: ["ops"] }),
    item({ id: "TE-3", domains: ["web"] }),
  ];

  it("a plain token offers no dropdown", () => {
    expect(searchSug("fix gate", pool).def).toBeNull();
  });

  it("@ lists claim holders by count plus the unclaimed shortcut", () => {
    const { def, tok } = searchSug("show @de", pool);
    expect(tok).toBe("@de");
    const inserts = def.items.map((s) => s.insert);
    expect(inserts).toContain("@devin");
    expect(inserts).toContain("is:unclaimed");
  });

  it("# lists the pool's domains", () => {
    const { def } = searchSug("tag #w", pool);
    const inserts = def.items.map((s) => s.insert);
    expect(inserts).toEqual(["#web"]);
  });

  it("is: lists the shared flag names", () => {
    const { def } = searchSug("is:st", pool);
    const inserts = def.items.map((s) => s.insert);
    expect(inserts).toContain("is:stuck");
    expect(inserts).toContain("is:starred");
  });

  it("is:problems shows in the suggestions with its description (TE-0622)", () => {
    const { def } = searchSug("is:prob", pool);
    expect(def.items.map((s) => s.insert)).toContain("is:problems");
    const [desc] = searchFlags().problems;
    expect(typeof desc).toBe("string");
    expect(desc.length).toBeGreaterThan(0);
  });
});

describe("searchKeyDown — the dropdown's keys (TE-0576)", () => {
  const sug = { title: "agents", items: [{ insert: "@devin" }, { insert: "@ops" }] };
  const key = (k: string) => {
    const e = { key: k, prevented: false, preventDefault() { this.prevented = true; } };
    return e;
  };

  it("arrows cycle the highlight and swallow the key", () => {
    let sel = 0;
    const setSel = (f: (s: number) => number) => (sel = f(sel));
    expect(searchKeyDown(key("ArrowDown") as never, sug, sel, () => {}, setSel)).toBe(true);
    expect(sel).toBe(1);
    searchKeyDown(key("ArrowUp") as never, sug, sel, () => {}, setSel);
    searchKeyDown(key("ArrowUp") as never, sug, sel, () => {}, setSel);
    expect(sel).toBe(1); // wraps around, never below zero
    expect(searchKeyDown(key("ArrowDown") as never, sug, 5, () => {}, setSel)).toBe(true);
  });

  it("Enter applies the highlighted suggestion instead of onEnter", () => {
    const applied: string[] = [];
    let opened = 0;
    const e = key("Enter");
    searchKeyDown(e as never, sug, 1, (insert: string) => applied.push(insert), () => {}, () => opened++);
    expect(applied).toEqual(["@ops"]);
    expect(opened).toBe(0);
    expect(e.prevented).toBe(true);
  });

  it("Tab applies the suggestion too", () => {
    const applied: string[] = [];
    searchKeyDown(key("Tab") as never, sug, 0, (insert: string) => applied.push(insert), () => {});
    expect(applied).toEqual(["@devin"]);
  });

  it("Enter with no dropdown calls onEnter — the single direct hit", () => {
    let opened = 0;
    expect(searchKeyDown(key("Enter") as never, null, 0, () => {}, () => {}, () => opened++)).toBe(true);
    expect(opened).toBe(1);
  });

  it("other keys pass through untouched", () => {
    const e = key("a");
    expect(searchKeyDown(e as never, sug, 0, () => {}, () => {})).toBe(false);
    expect(e.prevented).toBe(false);
  });
});

describe("searchEscape — the Esc contract (TE-0576)", () => {
  it("an open dropdown eats Esc and asks to be dismissed", () => {
    let dismissed = 0;
    expect(searchEscape({ items: [{}] }, () => dismissed++)).toBe(true);
    expect(dismissed).toBe(1);
  });

  it("no dropdown lets Esc through — the box clears the query", () => {
    expect(searchEscape(null, () => {})).toBe(false);
  });
});

describe("loadSearch/saveSearch — the per-page session memory (TE-0576)", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    (globalThis as Record<string, unknown>).sessionStorage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    };
  });

  it("a saved query loads back under its key only", () => {
    saveSearch("te.board.q", "is:stuck");
    expect(loadSearch("te.board.q")).toBe("is:stuck");
    expect(loadSearch("te.inbox.q")).toBe("");
  });

  it("blocked storage degrades to no memory, never a throw", () => {
    delete (globalThis as Record<string, unknown>).sessionStorage;
    expect(loadSearch("x")).toBe("");
    expect(() => saveSearch("x", "y")).not.toThrow();
  });
});

describe("queryWords", () => {
  it("lowercases and splits on whitespace, arrays join first", () => {
    expect(queryWords("Fix  GATE")).toEqual(["fix", "gate"]);
    expect(queryWords(["Fix", "GATE"])).toEqual(["fix", "gate"]);
    expect(queryWords("")).toEqual([]);
  });
});
