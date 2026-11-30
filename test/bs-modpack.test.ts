import { describe, it, expect } from "vitest";
describe("brainstorm as module pack", () => {
  it("ItemMeta + ItemType derive from it", async () => {
    process.env.TE_PACK_PATH = "src/packs/brainstorm/pack.yaml";
    const it_ = await import("../src/core/model/item.js");
    console.log("types:", it_.ItemType.options.join(","));
    expect(it_.ItemType.options).toContain("spark");
  });
});
