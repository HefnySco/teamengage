import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { PackError, resolvePackPath, validatePack } from "./load.js";

/** The real ops pack as YAML — the construct is tested against the consumer that needs it. */
function opsYaml(): Record<string, unknown> {
  return YAML.parse(readFileSync(resolvePackPath("ops"), "utf8")) as Record<string, unknown>;
}

describe("observed max_age_field (TE-0477)", () => {
  it("the ops pack's probe observation reads probe_every as its per-target max age", () => {
    const pack = validatePack(opsYaml(), "ops-test");
    expect(pack.observed?.probe?.max_age_field).toBe("probe_every");
    expect(pack.observed?.probe?.max_age).toBeUndefined();
    expect(pack.observed?.probe?.local).toBe(true);
  });

  it("max_age and max_age_field are mutually exclusive, and one is required", () => {
    const both = opsYaml() as { observed: { probe: Record<string, unknown> } };
    both.observed.probe.max_age = "1h";
    expect(() => validatePack(both, "ops-test")).toThrow(PackError);
    expect(() => validatePack(both, "ops-test")).toThrow(/one max-age source/);

    const neither = opsYaml() as { observed: { probe: Record<string, unknown> } };
    delete neither.observed.probe.max_age_field;
    expect(() => validatePack(neither, "ops-test")).toThrow(/one max-age source/);
  });

  it("max_age_field must name a declared string field", () => {
    const missing = opsYaml() as { observed: { probe: Record<string, unknown> } };
    missing.observed.probe.max_age_field = "missing_duration";
    expect(() => validatePack(missing, "ops-test")).toThrow(/undeclared field 'missing_duration'/);

    const wrongKind = opsYaml() as {
      observed: { probe: Record<string, unknown> };
      fields: { probe_every: Record<string, unknown> };
    };
    wrongKind.fields.probe_every.kind = "int";
    expect(() => validatePack(wrongKind, "ops-test")).toThrow(/not a string duration field/);
  });
});
