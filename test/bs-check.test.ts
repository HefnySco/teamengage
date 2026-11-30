import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { loadPack, validatePack, validateRegistry } from "../src/core/pack/load.js";

const PACK_PATH = "src/packs/brainstorm/pack.yaml";
const rawPack = () => YAML.parse(readFileSync(PACK_PATH, "utf8"));

describe("brainstorm pack", () => {
  it("validates standalone + registry", () => {
    const p = loadPack(PACK_PATH);
    const t = loadPack("src/packs/teamengage/pack.yaml");
    const a = loadPack("src/packs/apps/pack.yaml");
    expect(() => validateRegistry([p], { alsoResolve: [t, a] })).not.toThrow();
    console.log("types:", p.types.map(x => x.id).join(","), "| statuses:", p.statuses.map(x => x.id).join(","));
  });

  it("declares pack-owned node fields that merge into the field map (TE-0419)", () => {
    const p = loadPack(PACK_PATH);
    expect(p.node_fields?.prompt?.kind).toBe("string");
    expect(p.node_fields?.options).toEqual({ kind: "array", items: "string", optional: true });
    // merged: type field sets, relations and conditions can name them
    expect(p.fields.prompt).toBeDefined();
    expect(p.types.find((t) => t.id === "spark")?.fields).toContain("options");
    expect(p.types.find((t) => t.id === "forum")?.fields).toContain("prompt");
  });

  it("validatePack refuses a node field that collides with a kernel field (TE-0419)", () => {
    const raw = rawPack();
    raw.node_fields = { ...raw.node_fields, title: { kind: "string", optional: true } };
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/node field 'title' collides with a kernel field/);
  });

  it("the spark declares its node sections; the other types keep the kernel set (TE-0422)", () => {
    const p = loadPack(PACK_PATH);
    expect(p.types.find((t) => t.id === "spark")?.sections).toEqual(["Options", "Weighing"]);
    expect(p.types.find((t) => t.id === "seed")?.sections).toBeUndefined();
  });

  it("validatePack refuses a node section a kernel heading or a record stream owns (TE-0422)", () => {
    const raw = rawPack();
    const spark = (raw.types as Array<Record<string, unknown>>).find((t) => t.id === "spark")!;
    spark.sections = ["Pros", "pros"]; // a case-insensitive duplicate
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/declares node section 'pros' twice/);
    spark.sections = ["Notes"]; // a kernel-owned heading
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/node section 'Notes' collides with a kernel-owned heading/);
    spark.sections = ["voices"]; // the voice record stream's section
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/node section 'voices' collides with a kernel-owned heading/);
  });
});
