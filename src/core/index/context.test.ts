import { describe, it, expect } from "vitest";
import {
  rankContext,
  contextWords,
  touchPathWords,
  lessonScopeReason,
  memoryAudienceMatches,
  scopeMatches,
  type ContextItem,
  type ContextCandidate,
  type ScopeTarget,
} from "./context.js";
import type { LessonScope } from "../files/lessons.js";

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

/**
 * TE-0605 / RL1: the one scope selector and the one match function —
 * every axis alone, every axis against a target that cannot answer it,
 * and the combos a real lesson or memory carries.
 */
describe("scopeMatches — the selector axes (TE-0605)", () => {
  const target: ScopeTarget = {
    repos: ["teamengage", "droneengage_mavlink"],
    paths: [
      { repo: "teamengage", path: "src/daemon/**" },
      { repo: "teamengage", path: "src/x.hpp" },
      { repo: "droneengage_mavlink", path: "src/mavlink/**/*.hpp" },
      { repo: "", path: "docs/guide.md" },
    ],
    domains: ["kernel"],
    apps: ["SelfApp"],
    machines: ["M1"],
    role: "planner",
    model: "claude-opus-5-5",
    modelFamily: "opus",
    kind: "devin",
  };

  it("an empty or absent selector matches anything", () => {
    expect(scopeMatches(undefined, target)).toBe(true);
    expect(scopeMatches({}, target)).toBe(true);
    expect(scopeMatches({ apps: [] }, target)).toBe(true);
  });

  it.each<[string, LessonScope, boolean]>([
    ["repos glob", { repos: ["droneengage_*"] }, true],
    ["repos exact", { repos: ["teamengage"] }, true],
    ["repos miss", { repos: ["other_*"] }, false],
    ["paths glob", { paths: ["**/*.hpp"] }, true],
    ["paths repo-qualified", { paths: ["droneengage_*:src/mavlink/**"] }, true],
    ["paths wrong repo", { paths: ["teamengage:src/mavlink/**"] }, false],
    ["paths bare miss", { paths: ["src/kernel/**"] }, false],
    ["domains", { domains: ["kernel"] }, true],
    ["domains miss", { domains: ["web"] }, false],
    ["apps case-insensitive", { apps: ["selfapp"] }, true],
    ["apps miss", { apps: ["otherapp"] }, false],
    ["machines", { machines: ["m1"] }, true],
    ["machines miss", { machines: ["m2"] }, false],
    ["roles", { roles: ["planner"] }, true],
    ["roles miss", { roles: ["coder"] }, false],
    ["models by family", { models: ["opus"] }, true],
    ["models by id", { models: ["claude-opus-5-5"] }, true],
    ["models miss", { models: ["gpt-5"] }, false],
    ["kinds", { kinds: ["devin"] }, true],
    ["kinds miss", { kinds: ["codex"] }, false],
  ])("%s", (_name, selector, want) => {
    expect(scopeMatches(selector, target)).toBe(want);
  });

  it("every declared axis must hit — one miss fails the whole selector", () => {
    expect(
      scopeMatches({ apps: ["selfapp"], machines: ["m1"], roles: ["planner"] }, target),
    ).toBe(true);
    expect(
      scopeMatches({ apps: ["selfapp"], machines: ["m2"] }, target),
    ).toBe(false);
    expect(
      scopeMatches({ repos: ["teamengage"], kinds: ["devin"] }, target),
    ).toBe(true);
    expect(
      scopeMatches({ repos: ["teamengage"], kinds: ["other"] }, target),
    ).toBe(false);
  });

  it("a declared axis the target cannot answer never matches", () => {
    const itemOnly: ScopeTarget = { apps: ["selfapp"], machines: ["m1"] };
    expect(scopeMatches({ roles: ["planner"] }, itemOnly)).toBe(false);
    expect(scopeMatches({ apps: ["selfapp"] }, itemOnly)).toBe(true);
    const sessionOnly: ScopeTarget = { role: "planner", kind: "devin" };
    expect(scopeMatches({ apps: ["selfapp"] }, sessionOnly)).toBe(false);
    expect(scopeMatches({ roles: ["planner"], kinds: ["devin"] }, sessionOnly)).toBe(true);
  });
});

describe("lessonScopeReason / memoryAudienceMatches on the unified selector", () => {
  it("repos globs match the item's Touches repos — droneengage_* hits mavlink, not teamengage", () => {
    const onMavlink = {
      apps: [] as string[],
      machines: [] as string[],
      repos: ["droneengage_mavlink"],
      paths: [{ repo: "droneengage_mavlink", path: "src/**" }],
    };
    const onTeamengage = {
      apps: [] as string[],
      machines: [] as string[],
      repos: ["teamengage"],
      paths: [{ repo: "teamengage", path: "src/**" }],
    };
    const selector = { repos: ["droneengage_*"] };
    expect(lessonScopeReason(onMavlink, selector)).toBe("for repo droneengage_*");
    expect(lessonScopeReason(onTeamengage, selector)).toBeUndefined();
    // and the paths axis against a Touches entry naming src/x.hpp
    const hpp = { paths: ["**/*.hpp"] };
    expect(
      lessonScopeReason(
        { apps: [], machines: [], paths: [{ repo: "teamengage", path: "src/x.hpp" }] },
        hpp,
      ),
    ).toBe("for path **/*.hpp");
  });

  it("the reason names every matched axis", () => {
    const item = {
      apps: ["selfapp"],
      machines: ["m1"],
      repos: ["teamengage"],
      paths: [{ repo: "teamengage", path: "src/daemon/**" }],
      domains: ["kernel"],
    };
    expect(
      lessonScopeReason(item, { apps: ["selfapp"], machines: ["M1"] }),
    ).toBe("for app selfapp, for machine M1");
    expect(
      lessonScopeReason(item, { repos: ["teamengage"], paths: ["src/daemon/**"] }),
    ).toBe("for repo teamengage, for path src/daemon/**");
    expect(lessonScopeReason(item, { repos: ["nope"] })).toBeUndefined();
    expect(lessonScopeReason(item, { apps: ["selfapp"], roles: ["planner"] })).toBeUndefined();
  });

  it("memoryAudienceMatches routes through scopeMatches — same answers as before", () => {
    const identity = { role: "planner", model: "claude-opus-5-5", agent: "devin-pro" };
    const config = {
      agent_kinds: { devin: ["devin-*"] },
      agent_models: { opus: ["devin-*"] },
    };
    expect(memoryAudienceMatches(undefined, identity, config)).toBe(true);
    expect(memoryAudienceMatches({ roles: ["planner"] }, identity, config)).toBe(true);
    expect(memoryAudienceMatches({ roles: ["coder"] }, identity, config)).toBe(false);
    expect(memoryAudienceMatches({ models: ["opus"] }, identity, config)).toBe(true);
    expect(memoryAudienceMatches({ kinds: ["devin"] }, identity, config)).toBe(true);
    expect(memoryAudienceMatches({ kinds: ["other"] }, identity, config)).toBe(false);
    // an explicit kind wins over the agent_kinds resolution
    expect(
      memoryAudienceMatches({ kinds: ["custom"] }, { ...identity, kind: "custom" }, config),
    ).toBe(true);
  });
});
