import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { validatePack } from "../src/core/pack/load.js";

const PACK_PATH = "src/packs/teamengage/pack.yaml";
const rawPack = () => YAML.parse(readFileSync(PACK_PATH, "utf8"));
const plansView = (raw: { views: Array<Record<string, unknown>> }) =>
  raw.views.find((v) => v.id === "plans")!;

describe("pack view grid columns (TE-0620 / PG3)", () => {
  it("loads object columns with cell type, width and responsive limits", () => {
    const pack = validatePack(rawPack(), PACK_PATH);
    const view = pack.views?.find((v) => v.id === "plans");
    expect(view?.columns).toEqual([
      { key: "problems", cell: "problems", width: 96 },
      { key: "domains", cell: "domains", width: 200, max: 2 },
      { key: "derived_status", cell: "state", width: 112 }, // TE-0656 / D-0044
      { key: "progress", cell: "progress", width: 150 },
      { key: "tier", cell: "chip", width: 80, hide_below: 1100 },
    ]);
    expect(view?.group_by).toBe("project");
    expect(view?.extras).toBe("found_here");
    expect(view?.loose).toBe("problems");
  });

  it("refuses a bad cell type at pack load and names the view", () => {
    const raw = rawPack();
    plansView(raw).columns = [{ key: "domains", cell: "not-a-cell", width: 200 }];
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/view 'plans' column 'domains' has bad cell type/);
  });

  it("refuses a width under 16 at pack load and names the view", () => {
    const raw = rawPack();
    plansView(raw).columns = [{ key: "domains", cell: "domains", width: 15 }];
    expect(() => validatePack(raw, PACK_PATH)).toThrow(/view 'plans' column 'domains' width 15 is under 16/);
  });
});
