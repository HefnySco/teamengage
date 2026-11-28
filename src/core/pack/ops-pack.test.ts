import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import YAML from "yaml";
import { loadPack, packCandidates, validatePack, type Pack } from "./load.js";
import { JobState, JobStepState } from "../ops/job.js";
import { StepKind } from "../ops/playbook.js";
import { EDGE_KINDS } from "../ops/machine.js";

/**
 * TE-0280 (C1): the ops pack — ops described in the SE-0073 pack form.
 * The pack must load and validate through the same loader the teamengage
 * pack uses, and every '# GAP: <id>' comment in it must have a row in
 * docs/OPS-PACK-FIT.md. The fit report itself is a doc — the test checks
 * the contract, not the prose.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const PACK_PATH = packCandidates("ops").find((p) => p.includes("packs/ops/pack.yaml"))!;
const FIT_PATH = join(HERE, "..", "..", "..", "docs", "OPS-PACK-FIT.md");

const pack: Pack = loadPack(PACK_PATH, "ops");
const packText = readFileSync(PACK_PATH, "utf8");
const fitText = readFileSync(FIT_PATH, "utf8");

/** the '# GAP: <id>' comment ids, in file order, deduplicated */
function gapIds(): string[] {
  return [...new Set([...packText.matchAll(/#\s*GAP:\s*([a-z0-9-]+)/g)].map((m) => m[1]))];
}

describe("the ops pack (TE-0280)", () => {
  it("loads with loadPack() and validates with validatePack()", () => {
    expect(pack.name).toBe("ops");
    const raw = YAML.parse(packText);
    expect(() => validatePack(raw, PACK_PATH)).not.toThrow();
  });

  it("declares the types playbook, job, step and machine", () => {
    const ids = pack.types.map((t) => t.id);
    for (const t of ["playbook", "job", "step", "machine"]) {
      expect(ids, `type ${t}`).toContain(t);
    }
  });

  it("maps every JobState to a pack status on a kernel phase", () => {
    for (const s of JobState.options) {
      const spec = pack.statuses.find((x) => x.id === s);
      expect(spec, `JobState ${s}`).toBeDefined();
      expect(pack.phases).toContain(spec!.phase);
    }
  });

  it("maps every JobStepState to a pack status on a kernel phase", () => {
    for (const s of JobStepState.options) {
      const spec = pack.statuses.find((x) => x.id === s);
      expect(spec, `JobStepState ${s}`).toBeDefined();
      expect(pack.phases).toContain(spec!.phase);
    }
  });

  it("terminal job and step states are terminal statuses", () => {
    for (const s of ["succeeded", "stopped", "aborted", "passed", "skipped"]) {
      expect(pack.terminal.has(s), `status ${s}`).toBe(true);
    }
  });

  it("waiting and failed are flags on in_progress, not phases", () => {
    expect(pack.statuses.find((s) => s.id === "waiting")?.flag).toBe("awaiting");
    expect(pack.statuses.find((s) => s.id === "failed")?.flag).toBe("pauses");
  });

  it("keeps the step kinds and the machine edge kinds as field values", () => {
    for (const k of StepKind.options) {
      expect(pack.fields.kind.values, `step kind ${k}`).toContain(k);
    }
    expect(pack.fields.edges.items).toBe("object");
    // the edge kinds themselves live inside the objects — gap-typed-refs
    for (const k of EDGE_KINDS) expect(fitText).toContain(k);
  });

  it("every '# GAP:' comment in pack.yaml has a row in OPS-PACK-FIT.md", () => {
    const gaps = gapIds();
    expect(gaps.length).toBeGreaterThan(0);
    for (const g of gaps) {
      expect(fitText, `gap ${g} named in the fit report`).toContain(g);
    }
  });

  it("the fit report ends with a verdict line", () => {
    expect(/verdict:/i.test(fitText)).toBe(true);
  });
});
