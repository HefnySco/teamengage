import { describe, it, expect } from "vitest";
import YAML from "yaml";
import { validatePack, typeFieldSpec } from "./load.js";
import { CORE_FIELDS, typeFieldAdmits } from "./core-fields.js";

/**
 * TE-0646 / F1 — the kernel core field set: every pack loads with all of
 * them, a kind-mismatching re-declaration a markdown item type could
 * carry is refused, and yaml-form document types are exempt (D-0039).
 */

const MINI = `
name: mini
version: "1.0.0"
phases: [draft, done]
statuses:
  - {id: draft, phase: draft}
  - {id: done, phase: done}
turn: {human: [draft, done], agent: []}
actors: [human, agent]
transitions:
  - {action: finish, from: [draft], to: done, by: human_or_daemon}
`;

const load = (yaml: string) => validatePack(YAML.parse(`${MINI}\n${yaml}`), "mini/pack.yaml");

describe("kernel core field set (TE-0646 / F1)", () => {
  it("a pack that declares no core field still loads with all of them", () => {
    const pack = load(`
types:
  - {id: note, fields: [id, title]}
fields:
  custom: {kind: string, optional: true}
`);
    for (const name of Object.keys(CORE_FIELDS)) {
      expect(pack.fields[name], `core field '${name}'`).toBeDefined();
    }
    expect(pack.fields.custom).toBeDefined();
    // an undeclared status takes the pack's first status as its default —
    // the same value initialStatusOf reads
    expect(pack.fields.status.default).toBe("draft");
    // the remind_at core spec carries the reminder's attention flag
    expect(pack.fields.remind_at.drives?.flags.remind_due).toEqual({
      offset: "0d",
      attention: true,
    });
  });

  it("a same-kind re-declaration overrides the core spec", () => {
    const pack = load(`
types:
  - {id: note, fields: [id, title, status, updated]}
fields:
  status:  {kind: enum, values_ref: statuses, default: done}
  updated: {kind: date, optional: true, drives: {flags: {cold: "+7d"}}}
`);
    expect(pack.fields.status.default).toBe("done");
    expect(pack.fields.updated.drives?.flags.cold).toEqual("+7d");
  });

  it("a kind-mismatching core field a markdown item type may carry is refused, naming the field", () => {
    expect(() =>
      load(`
types:
  - {id: note, fields: [id, title, version]}
fields:
  version: {kind: string, optional: true}
`),
    ).toThrow(/field 'version'.*core kind 'int'/);
  });

  it("a kind mismatch is also refused when a field-set-less markdown type could carry it", () => {
    expect(() =>
      load(`
types:
  - {id: note}
fields:
  version: {kind: string, optional: true}
`),
    ).toThrow(/field 'version'/);
  });

  it("a yaml-form document type may keep its own shape on a core name (D-0039)", () => {
    const pack = load(`
types:
  - {id: note, fields: [id, title]}
  - id: doc
    files: 'docs/*.yaml'
    document: {form: yaml}
    fields: [id, version]
fields:
  version: {kind: string, optional: true}
`);
    expect(pack.fields.version.kind).toBe("string");
  });

  it("a markdown item type admits the core names its field set omits", () => {
    const pack = load(`
types:
  - {id: note, fields: [id], required: [title]}
  - id: doc
    files: 'docs/*.yaml'
    document: {form: yaml}
    fields: [id]
fields:
  custom: {kind: string}
`);
    const note = pack.types[0];
    expect(typeFieldAdmits(note, "title")).toBe(true);
    expect(typeFieldAdmits(note, "remind_at")).toBe(true);
    expect(typeFieldAdmits(note, "custom")).toBe(false);
    const { fields } = typeFieldSpec(pack, "note");
    expect(fields?.has("title")).toBe(true);
    expect(fields?.has("status")).toBe(true);
    // yaml document types stay strict — no implicit core admission
    expect(typeFieldAdmits(pack.types[1], "title")).toBe(false);
  });
});
