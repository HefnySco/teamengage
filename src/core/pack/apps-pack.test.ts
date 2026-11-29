import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import YAML from "yaml";
import { loadPack, packCandidates, validatePack, validateRegistry, type Pack } from "./load.js";

/**
 * TE-0329: the apps pack — the App type, its kinds and its edges declared
 * in pack YAML only (docs/KERNEL.md 'The App layer', TE-0323 design). The
 * pack must load and validate through the same loader the teamengage
 * pack uses, and the registry of all three packs (apps, teamengage, ops)
 * must validate — the ops-side App edges (`installed_on`, `target_app`,
 * `prebuild`/`postbuild`) resolve their `to: [apps:app]` targets there.
 */

const PACK_PATH = packCandidates("apps").find((p) => p.includes("packs/apps/pack.yaml"))!;
const TE_PATH = packCandidates("teamengage").find((p) => p.includes("packs/teamengage/pack.yaml"))!;
const OPS_PATH = packCandidates("ops").find((p) => p.includes("packs/ops/pack.yaml"))!;

const pack: Pack = loadPack(PACK_PATH, "apps");
const packText = readFileSync(PACK_PATH, "utf8");
const teamengage: Pack = loadPack(TE_PATH, "teamengage");
const ops: Pack = loadPack(OPS_PATH, "ops");

describe("the apps pack (TE-0329)", () => {
  it("loads with loadPack() and validates with validatePack()", () => {
    expect(pack.name).toBe("apps");
    const raw = YAML.parse(packText);
    expect(() => validatePack(raw, PACK_PATH)).not.toThrow();
  });

  it("validateRegistry passes with the teamengage and ops packs", () => {
    const reg = validateRegistry([pack, teamengage, ops]);
    expect([...reg.keys()]).toEqual(["apps", "teamengage", "ops"]);
  });

  it("declares the app type as a keyed document node", () => {
    const app = pack.types.find((t) => t.id === "app")!;
    expect(app.claimable).toBe(false);
    expect(app.files).toBe("apps/*.app.md");
    expect(app.keys).toEqual(["id", "repo", "aliases"]);
    expect(app.statuses).toEqual(["active"]);
    expect(app.initial).toBe("active");
  });

  it("kind is an open enum in pack data — a new kind needs no code change", () => {
    const raw = YAML.parse(packText);
    const kind = raw.fields.kind;
    expect(kind.kind).toBe("enum");
    for (const k of ["module", "server", "tool", "script", "common_lib"]) {
      expect(kind.values, `kind ${k}`).toContain(k);
    }
    // the same file with one more kind value still validates — a
    // workspace extends the list in pack data, never in code
    kind.values = [...kind.values, "drone"];
    expect(() => validatePack(raw, PACK_PATH)).not.toThrow();
  });

  it("declares the App edges the design names — uses on the App, the rest on their own packs", () => {
    const relIds = (p: Pack) => (p.relations ?? []).map((r) => r.id);
    expect(relIds(pack)).toEqual(expect.arrayContaining(["uses", "applies_to", "derived_from"]));
    expect(relIds(ops)).toEqual(
      expect.arrayContaining(["installed_on", "target_app", "prebuild", "postbuild"]),
    );
    // installed_on — machine → App over the existing apps: object list
    const installed = (ops.relations ?? []).find((r) => r.id === "installed_on")!;
    expect(installed.field).toBe("apps");
    expect(installed.to).toEqual(["apps:app"]);
    expect(installed.resolve).toEqual({ member: "name" });
    expect(installed.instance_fields?.version?.observed?.max_age).toBe("30d");
    // target_app — targets.app strings resolve through the App's keys
    const target = (ops.relations ?? []).find((r) => r.id === "target_app")!;
    expect(target.field).toBe("app");
    expect(target.to).toEqual(["apps:app"]);
    expect(target.resolve).toBe("keys");
    // prebuild/postbuild — two ordered, match-discriminated relations on hooks
    for (const [id, phase] of [
      ["prebuild", "prebuild"],
      ["postbuild", "postbuild"],
    ] as const) {
      const hook = (ops.relations ?? []).find((r) => r.id === id)!;
      expect(hook.field).toBe("hooks");
      expect(hook.to).toEqual(["apps:app"]);
      expect(hook.ordered).toBe(true);
      expect(hook.match).toEqual({ phase });
    }
    // uses — App → App
    const uses = (pack.relations ?? []).find((r) => r.id === "uses")!;
    expect(uses.to).toEqual(["app"]);
  });
});
