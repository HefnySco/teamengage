import { describe, it, expect } from "vitest";

process.env.TE_PACK_PATH = "src/packs/brainstorm/pack.yaml";

describe("brainstorm as module pack", () => {
  it("ItemMeta + ItemType derive from it", async () => {
    const it_ = await import("../src/core/model/item.js");
    console.log("types:", it_.ItemType.options.join(","));
    expect(it_.ItemType.options).toContain("spark");
  });

  it("pack-owned node fields land on the stored node meta (TE-0419)", async () => {
    const it_ = await import("../src/core/model/item.js");
    const meta = it_.ItemMeta.parse({
      id: "BS-0001",
      type: "spark",
      title: "weigh a fake idea",
      status: "weighing",
      prompt: "which option wins?",
      options: ["alpha", "beta"],
    });
    const m = meta as Record<string, unknown>;
    expect(m.prompt).toBe("which option wins?");
    expect(m.options).toEqual(["alpha", "beta"]);
  });

  it("a stored node file keeps its pack-owned fields through a rewrite (TE-0419)", async () => {
    const { parseItemFile, serializeMarkdown } = await import("../src/core/files/markdown.js");
    const doc = parseItemFile(
      "---\nid: BS-0001\ntype: spark\ntitle: weigh a fake idea\nstatus: weighing\noptions: [alpha, beta]\n---\n\n## Summary\nx\n",
    );
    const meta = doc.meta as Record<string, unknown>;
    expect(meta.options).toEqual(["alpha", "beta"]);
    meta.options = ["alpha", "beta", "gamma"];
    expect(serializeMarkdown(doc)).toContain("options: [alpha, beta, gamma]");
  });

  it("a proposed spark file carries the pack-declared node sections (TE-0422)", async () => {
    const { renderTaskFile } = await import("../src/core/files/template.js");
    const file = renderTaskFile({
      id: "BS-0001",
      type: "spark",
      title: "weigh a fake idea",
      sections: { Options: "- alpha\n- beta", Weighing: "beta wins on cost" },
    });
    expect(file).toContain("## Options\n- alpha\n- beta\n");
    expect(file).toContain("## Weighing\nbeta wins on cost\n");
    // the kernel's own set stays — a work node still carries its checklist
    expect(file).toContain("## Acceptance");
  });
});
