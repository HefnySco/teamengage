import { describe, it, expect } from "vitest";
import {
  rankContext,
  contextWords,
  touchPathWords,
  type ContextItem,
  type ContextCandidate,
} from "./context.js";

/**
 * TE-0405: the brief ranks candidate records for an item — same parent or
 * dependency, then Touches overlap, then domain, then title words, then age.
 */

const ITEM: ContextItem = {
  id: "WS-0002",
  title: "assemble the brief context",
  domains: ["teamengage"],
  touches: [{ repo: "teamengage", path: "src/daemon/**" }],
  depends_on: ["WS-0001"],
  parent: "WS-0001",
  ancestors: ["WS-0001"],
};

const decision = (id: string, item: string, extra: Partial<ContextCandidate> = {}): ContextCandidate => ({
  id,
  item,
  title: `${id} decision`,
  domains: [],
  ...extra,
});

describe("rankContext — the signal order", () => {
  it("a decision on a dependency ranks above a decision that shares only the domain", () => {
    const on_dep = decision("D-0001", "WS-0001", { date: "2026-01-01" });
    const same_domain = decision("D-0002", "WS-0099", { domains: ["teamengage"], date: "2026-11-01" });
    const ranked = rankContext(ITEM, [same_domain, on_dep]);
    expect(ranked.map((r) => r.candidate.id)).toEqual(["D-0001", "D-0002"]);
    expect(ranked[0].reason).toBe("dependency");
    expect(ranked[1].reason).toBe("same domain");
  });

  it("a sibling under the same parent ranks 'same plan', above a same-path record", () => {
    const sibling = decision("D-0001", "WS-0003", { parent: "WS-0001" });
    const same_path = decision("D-0002", "WS-0004", {
      touches: [{ repo: "teamengage", path: "src/daemon/api/ops.ts" }],
    });
    const ranked = rankContext(ITEM, [same_path, sibling]);
    expect(ranked.map((r) => r.candidate.id)).toEqual(["D-0001", "D-0002"]);
    expect(ranked[0].reason).toBe("same plan");
    expect(ranked[1].reason).toBe("same path");
  });

  it("a lesson line with no Touches still ranks 'same path' when its text names one", () => {
    const lesson: ContextCandidate = {
      id: "ops#1",
      title: "",
      domains: ["other"],
      text: "a stale daemon keeps the ops port — restart it",
    };
    const ranked = rankContext(ITEM, [lesson]);
    expect(ranked[0].reason).toBe("same path");
  });

  it("title words rank only on two shared words; one is a coincidence", () => {
    const two_words = decision("D-0001", "WS-0005", { title: "the brief context fold" });
    const one_word = decision("D-0002", "WS-0006", { title: "context of nothing" });
    const ranked = rankContext(ITEM, [two_words, one_word]);
    expect(ranked.find((r) => r.candidate.id === "D-0001")?.reason).toBe("title words");
    expect(ranked.find((r) => r.candidate.id === "D-0002")?.reason).toBe("recent");
  });

  it("age is the tiebreak inside a tier", () => {
    const old = decision("D-0001", "WS-0007", { domains: ["teamengage"], date: "2026-01-01" });
    const fresh = decision("D-0002", "WS-0008", { domains: ["teamengage"], date: "2026-11-01" });
    expect(rankContext(ITEM, [old, fresh]).map((r) => r.candidate.id)).toEqual(["D-0002", "D-0001"]);
  });
});

describe("word sets", () => {
  it("contextWords drops stop words and short words", () => {
    expect(contextWords("The item and its brief context")).toEqual(new Set(["brief", "context"]));
  });

  it("touchPathWords keeps the distinctive segments, not src or a glob", () => {
    expect(
      touchPathWords([{ repo: "r", path: "src/daemon/api/**" }]),
    ).toEqual(new Set(["daemon", "api"]));
  });
});
