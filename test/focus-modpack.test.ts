import { describe, it, expect } from "vitest";

process.env.TE_PACK_PATH = "demos/focus/packs/focus/pack.yaml";

/**
 * TE-0650 — the Focus pack is the first primary that omits Forge-only
 * vocabulary: no `tier`/`unblocks_on` fields, no `in_review` phase, no
 * blocking/source/delivery relations. Kernel boot must tolerate the
 * omissions — every name that cannot resolve degrades to "" / a free
 * string / an inert relation instead of crashing the module load.
 */

describe("focus as module pack — kernel boot tolerates a non-Forge primary (TE-0650)", () => {
  it("the item model loads and parses a Focus capture", async () => {
    const it_ = await import("../src/core/model/item.js");
    expect(it_.ItemType.options).toContain("item");
    expect(it_.Status.options).toContain("ready");
    const meta = it_.ItemMeta.parse({ id: "FS-0001", type: "item", title: "a capture" });
    expect(meta.status).toBe("draft");
  });

  it("tier and unblocks_on degrade to free strings — no Forge enum", async () => {
    const it_ = await import("../src/core/model/item.js");
    expect(it_.TIERS).toEqual([]);
    expect(it_.tierRank("heavy")).toBe(-1);
    expect(it_.nextTier("heavy")).toBe("heavy");
    // kernel fields the pack omits still parse — the stored shape is kernel-owned
    const meta = it_.ItemMeta.parse({
      id: "FS-0001",
      type: "item",
      title: "t",
      tier: "heavy",
      unblocks_on: "review",
      domains: ["packs"],
    });
    expect(meta.tier).toBe("heavy");
  });

  it("the pack gains no Forge fields — the fix adds nothing to the Focus pack", async () => {
    const it_ = await import("../src/core/model/item.js");
    expect(it_.PACK.fields.tier).toBeUndefined();
    expect(it_.PACK.fields.unblocks_on).toBeUndefined();
    expect(it_.PACK.phases).not.toContain("in_review");
  });

  it("the daemon vocabulary resolves with no review phase and no Forge relations", async () => {
    const d = await import("../src/daemon/pack.js");
    expect(d.REVIEW_STATUS).toBe("");
    // TE-0648: the pack declares its own depends_on edge now — done and
    // dropped satisfy it; there is no early unblocking (no in_review)
    expect(d.DEPENDS_FIELD).toBe("depends_on");
    expect(d.RELATES_FIELD).toBe("");
    expect(d.FOUND_BY_FIELD).toBe("");
    expect(d.FEATURE_FIELD).toBe("");
    expect(d.TOUCHES_FIELD).toBe("");
    expect(d.DEPENDENCY_ACCEPTANCE_STATUSES).toEqual(new Set(["done", "dropped"]));
    expect(d.UNBLOCK_EARLY).toBe("");
    expect(d.UNBLOCK_DONE).toBe("");
  });

  it("the cli and mcp vocabulary resolve", async () => {
    const cli = await import("../src/cli/pack.js");
    expect(cli.REVIEW_STATUS).toBe("");
    expect(cli.UNBLOCK_REVIEW).toBe("");
    expect(cli.UNBLOCK_DONE).toBe("");
    // TE-0648: the pack's own parent edge resolves
    expect(cli.PARENT_FIELD).toBe("parent");
    const mcp = await import("../src/mcp/pack.js");
    expect(mcp.REVIEW_STATUS).toBe("");
    expect(mcp.DEPENDS_FIELD).toBe("depends_on");
    expect(mcp.FEATURE_FIELD).toBe("");
  });

  it("the index, feature roll-up and dispatch selector load — the real daemon boot path", async () => {
    const index = await import("../src/core/index/index.js");
    // TE-0648: the pack's depends_on edge carries the blocking rule
    expect(index.DEP_EDGE.field).toBe("depends_on");
    expect(index.ORIGIN_EDGE.field).toBe("");
    await import("../src/core/index/feature.js");
    await import("../src/core/dispatch/selector.js");
    await import("../src/core/state/machine.js");
  });

  it("the shipped Forge pack keeps the same strict reads", async () => {
    const { loadPack, phaseStatus, PackError } = await import("../src/core/pack/load.js");
    const { soleRelation } = await import("../src/core/model/refs.js");
    // the shipped file by path — TE_PACK_PATH would hijack a named resolve
    const forge = loadPack("src/packs/teamengage/pack.yaml");
    // unchanged: every kernel name resolves to the Forge spelling
    expect(phaseStatus(forge, "in_review")).toBe("in_review");
    expect(phaseStatus(forge, "draft")).toBe("draft");
    expect(soleRelation(forge, "blocking", (r) => r.blocks !== undefined).field).toBe(
      "depends_on",
    );
    // unchanged: ambiguity is still a load-time error
    expect(() => soleRelation(forge, "ambiguous", () => true)).toThrow();
    // unchanged: a declared phase with no unflagged status is still a pack error
    const malformed = { phases: ["in_review"], statuses: [] } as Parameters<
      typeof phaseStatus
    >[0];
    expect(() => phaseStatus(malformed, "in_review")).toThrow(PackError);
    // tolerated: the Focus pack leaves in_review out of phases:
    const focus = loadPack(process.env.TE_PACK_PATH!);
    expect(phaseStatus(focus, "in_review")).toBe("");
    // TE-0648: and names its own depends_on edge the blocking one
    expect(soleRelation(focus, "blocking", (r) => r.blocks !== undefined).field).toBe(
      "depends_on",
    );
  });
});
