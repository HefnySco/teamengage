import { describe, it, expect } from "vitest";
import { loadPack, validateRegistry } from "../src/core/pack/load.js";
describe("brainstorm pack", () => {
  it("validates standalone + registry", () => {
    const p = loadPack("src/packs/brainstorm/pack.yaml");
    const t = loadPack("src/packs/teamengage/pack.yaml");
    const a = loadPack("src/packs/apps/pack.yaml");
    expect(() => validateRegistry([p], { alsoResolve: [t, a] })).not.toThrow();
    console.log("types:", p.types.map(x => x.id).join(","), "| statuses:", p.statuses.map(x => x.id).join(","));
  });
});
