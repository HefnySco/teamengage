import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { validatePack, PackError, type Pack } from "./load.js";
import { Index } from "../index/index.js";

/**
 * TE-0669 / GLOBAL-WORKSPACE 4b: `scope: superglobal` marks a pack type as a
 * shared fact. The loader refuses the combinations that would give it a
 * lifecycle or a workspace home.
 */

const OPS_PACK = fileURLToPath(new URL("../../packs/ops/pack.yaml", import.meta.url));

function raw(): Record<string, unknown> {
  return YAML.parse(readFileSync(OPS_PACK, "utf8")) as Record<string, unknown>;
}

type TypeRow = Record<string, unknown> & { id: string };
const types = (r: Record<string, unknown>) => r.types as TypeRow[];
const typeById = (r: Record<string, unknown>, id: string) => types(r).find((t) => t.id === id)!;

describe("scope: superglobal (TE-0669)", () => {
  it("accepts a document type scoped superglobal with one standing status", () => {
    const r = raw();
    typeById(r, "machine").scope = "superglobal";
    const p = validatePack(r, OPS_PACK);
    expect(p.types.find((t) => t.id === "machine")?.scope).toBe("superglobal");
  });

  it("defaults to project scope when the key is absent", () => {
    const p = validatePack(raw(), OPS_PACK);
    // TE-0670: the ops machine type is the one superglobal-scoped type
    expect(p.types.filter((t) => t.scope === "superglobal").map((t) => t.id)).toEqual(["machine"]);
    expect(
      p.types.filter((t) => t.id !== "machine").every((t) => t.scope === undefined || t.scope === "project"),
    ).toBe(true);
  });

  it("refuses scope: superglobal with claimable: true", () => {
    const r = raw();
    const ty = typeById(r, "machine");
    ty.scope = "superglobal";
    ty.claimable = true;
    expect(() => validatePack(r, OPS_PACK)).toThrow(PackError);
    expect(() => validatePack(r, OPS_PACK)).toThrow(/scope: superglobal/);
  });

  it("refuses scope: superglobal with more than one status", () => {
    const r = raw();
    const ty = typeById(r, "machine");
    ty.scope = "superglobal";
    ty.statuses = ["active", "retired"];
    expect(() => validatePack(r, OPS_PACK)).toThrow(/at most one standing status/);
  });

  it("refuses scope: superglobal on a workspace_collection type", () => {
    const r = raw();
    typeById(r, "target").scope = "superglobal";
    expect(() => validatePack(r, OPS_PACK)).toThrow(/workspace_collection is project-only/);
  });

  it("refuses an unknown scope value", () => {
    const r = raw();
    typeById(r, "machine").scope = "galactic";
    expect(() => validatePack(r, OPS_PACK)).toThrow(PackError);
  });
});

describe("workspace scope indexing (TE-0669 / 4b)", () => {
  it("a superglobal index admits only scope: superglobal document types", async () => {
    const r = raw();
    typeById(r, "machine").scope = "superglobal";
    const pack: Pack = validatePack(r, OPS_PACK);

    const plansDir = mkdtempSync(join(tmpdir(), "te-scope-idx-"));
    try {
      mkdirSync(join(plansDir, "machines"), { recursive: true });
      mkdirSync(join(plansDir, "envs"), { recursive: true });
      writeFileSync(
        join(plansDir, "machines", "box.machine.md"),
        "---\nid: box\ntitle: Box\nstatus: active\n---\n\na machine\n",
      );
      writeFileSync(
        join(plansDir, "envs", "lab.env.md"),
        "---\nid: lab\ntitle: Lab\nstatus: active\n---\n\nan env\n",
      );
      const packs = new Map([["ops", pack]]);
      const sg = await Index.load(plansDir, undefined, undefined, packs, undefined, undefined, "superglobal");
      expect(sg.items.has("box")).toBe(true);
      expect(sg.items.has("lab")).toBe(false);
      const pj = await Index.load(plansDir, undefined, undefined, packs, undefined, undefined, "project");
      expect(pj.items.has("box")).toBe(true);
      expect(pj.items.has("lab")).toBe(true);
    } finally {
      rmSync(plansDir, { recursive: true, force: true });
    }
  });
});
