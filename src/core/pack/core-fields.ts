import type { FieldSpec, PackSpec } from "./schema.js";

/**
 * TE-0646 / F1: the kernel's core item field set — the fields every
 * markdown item type carries, owned by the kernel instead of the Forge
 * pack's `fields:` map. validatePack merges this set under each pack's
 * own declarations: a pack that never names one of these still loads
 * with it, and a pack may re-declare a core field to tune its spec (a
 * status default, a drives flag, a label) as long as the `kind` matches —
 * the stored shape is kernel-fixed. Yaml-form document types are exempt
 * from the kind rule (D-0039): their `version`/`id` shape is the
 * document's own.
 *
 * The `label:` pairs ship here so a pack that undeclares the field keeps
 * the same localized labels the Forge pack carried — the demos' packs
 * asserted them through `pack.fields.<name>.label`.
 */

/** A type whose nodes are markdown frontmatter items — the kind rule and
 *  the implicit core-field admission apply to these only. */
export function markdownItemType(t: PackSpec["types"][number]): boolean {
  return t.document?.form !== "yaml";
}

export const CORE_FIELDS: Record<string, FieldSpec> = {
  id: { kind: "string", label: { en: "id", ar: "المعرف" } },
  type: { kind: "enum", values_ref: "types", label: { en: "type", ar: "النوع" } },
  title: { kind: "string", label: { en: "title", ar: "العنوان" } },
  status: { kind: "enum", values_ref: "statuses", label: { en: "status", ar: "الحالة" } },
  version: { kind: "int", min: 1, default: 1, label: { en: "version", ar: "الإصدار" } },
  created: { kind: "date", optional: true, label: { en: "created", ar: "تاريخ الإنشاء" } },
  updated: { kind: "date", optional: true, label: { en: "updated", ar: "تاريخ التحديث" } },
  finished_at: { kind: "string", optional: true },
  parent: { kind: "ref", optional: true, label: { en: "parent", ar: "الأب" } },
  depends_on: {
    kind: "array",
    items: "ref",
    default: [],
    label: { en: "depends on", ar: "يعتمد على" },
  },
  relates: {
    kind: "array",
    items: "ref",
    default: [],
    label: { en: "relates", ar: "يرتبط بـ" },
  },
  question: { kind: "object", optional: true, label: { en: "question", ar: "السؤال" } },
  archived: { kind: "boolean", optional: true },
  star_color: { kind: "enum", values: ["yellow", "red", "green", "blue"], optional: true },
  remind_at: {
    kind: "date",
    optional: true,
    drives: { flags: { remind_due: { offset: "0d", attention: true } } },
  },
};

/** The core field names — the set a markdown item type always admits. */
export const CORE_FIELD_NAMES: ReadonlySet<string> = new Set(Object.keys(CORE_FIELDS));

/**
 * TE-0658: the field names a type may never mark `editable:` — node
 * identity, the stored lifecycle and the claim/review bookkeeping the
 * kernel writes itself. A pack declaring one is refused at load.
 */
export const NON_EDITABLE_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "type",
  "status",
  "version",
  "created",
  "updated",
  "ai_review",
  "question",
  "submitted_model",
  "reviewer_selection",
  "attempts",
]);

/**
 * Is `name` inside the type's admitted field set — a type with no `fields:`
 * list keeps every pack field; a markdown item type always admits the core
 * names even when its list omits them (TE-0646 / F1). Yaml-form document
 * types hold their declared list only — their stored keys are the
 * document's own schema.
 */
export function typeFieldAdmits(t: PackSpec["types"][number], name: string): boolean {
  return (
    t.fields === undefined ||
    t.fields.includes(name) ||
    (markdownItemType(t) && CORE_FIELD_NAMES.has(name))
  );
}
