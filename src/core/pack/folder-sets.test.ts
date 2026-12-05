import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { loadPack, resolvePackPath, validatePack, validateRegistry, PackError } from "./load.js";

function rawPack() {
  return YAML.parse(readFileSync(resolvePackPath("teamengage"), "utf8"));
}

describe("folder sets in pack schema (TE-0526)", () => {
  it("loads a folder set with accepts, descriptive fields and show", () => {
    const raw = rawPack();
    raw.folder_sets = [
      {
        id: "work",
        accepts: ["task", "idea"],
        fields: {
          note: { kind: "text" },
          labels: { kind: "tag" },
          color: { kind: "color" },
          icon: { kind: "icon" },
          order: { kind: "order" },
        },
        show: ["ui", "docs"],
      },
    ];
    const pack = validatePack(raw, resolvePackPath("teamengage"));
    expect(pack.folder_sets?.[0]?.id).toBe("work");
    expect(pack.folder_sets?.[0]?.accepts).toEqual(["task", "idea"]);
  });

  it.each(["date", "observed", "relation"])("refuses the stateful field kind %s", (kind) => {
    const raw = rawPack();
    raw.folder_sets = [{ id: "work", accepts: ["task"], fields: { bad: { kind } } }];
    expect(() => validatePack(raw, resolvePackPath("teamengage"))).toThrow(/not descriptive/);
  });

  it("refuses a required flag on a folder field", () => {
    const raw = rawPack();
    raw.folder_sets = [
      { id: "work", accepts: ["task"], fields: { bad: { kind: "text", required: ["done"] } } },
    ];
    expect(() => validatePack(raw, resolvePackPath("teamengage"))).toThrow();
  });

  it("refuses one type in two sets of one pack", () => {
    const raw = rawPack();
    raw.folder_sets = [
      { id: "work", accepts: ["task"] },
      { id: "other", accepts: ["task"] },
    ];
    expect(() => validatePack(raw, resolvePackPath("teamengage"))).toThrow(/one set only/);
  });

  it("refuses an undeclared bare type and a malformed pack:type entry", () => {
    const raw = rawPack();
    raw.folder_sets = [{ id: "work", accepts: ["not_a_type"] }];
    expect(() => validatePack(raw, resolvePackPath("teamengage"))).toThrow(/undeclared type/);
    raw.folder_sets = [{ id: "work", accepts: [":task"] }];
    expect(() => validatePack(raw, resolvePackPath("teamengage"))).toThrow(/malformed type/);
  });

  it("validateRegistry resolves pack:type accepts and refuses cross-pack duplicate ownership", () => {
    const alpha = rawPack();
    alpha.name = "alpha";
    alpha.relations = [];
    alpha.views = []; // TE-0544: the real pack's views need its relations — stripped with them
    alpha.folder_sets = [{ id: "work", accepts: ["beta:task"] }];
    const beta = rawPack();
    beta.name = "beta";
    beta.relations = [];
    beta.views = [];
    beta.folder_sets = [];
    const a = validatePack(alpha, "alpha");
    const b = validatePack(beta, "beta");
    expect(() => validateRegistry([a, b])).not.toThrow();

    const alphaBad = rawPack();
    alphaBad.name = "alpha";
    alphaBad.relations = [];
    alphaBad.views = [];
    alphaBad.folder_sets = [{ id: "work", accepts: ["missing:task"] }];
    expect(() => validateRegistry([validatePack(alphaBad, "alpha"), b])).toThrow(PackError);

    const betaBad = rawPack();
    betaBad.name = "beta";
    betaBad.relations = [];
    betaBad.views = [];
    betaBad.folder_sets = [{ id: "other", accepts: ["task"] }];
    expect(() => validateRegistry([a, validatePack(betaBad, "beta")])).toThrow(/one set only/);
  });

  it("a shipped pack with no folder_sets key keeps loading (TE-0528 gave teamengage its sets)", () => {
    expect(loadPack(resolvePackPath("ops")).folder_sets).toBeUndefined();
  });
});
