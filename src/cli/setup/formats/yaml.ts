/**
 * src/cli/setup/formats/yaml.ts — the YAML editor (TE-0736).
 *
 * The `yaml` package keeps the source's CST on parseDocument, so
 * setIn/deleteIn rewrite only the touched node and comments, other
 * servers and user instructions survive byte-for-byte. A document with
 * parse errors refuses the edit — it becomes a manual step, never a
 * destructive rewrite.
 */

import { parseDocument } from "yaml";
import type { EntryRead, FormatEditor, ServerEditResult } from "./index.js";

function parseConfig(text: string): { ok: true } | { ok: false; reason: string } {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    return {
      ok: false,
      reason: `the file has ${doc.errors.length} syntax error${doc.errors.length === 1 ? "" : "s"} — edit it by hand`,
    };
  }
  return { ok: true };
}

export function yamlEditor(entriesEqual: (a: unknown, b: unknown) => boolean): FormatEditor {
  const pathFor = (pointer: string[], name: string) => [...pointer, name];

  return {
    format: "yaml",

    readEntry(text, pointer, name): EntryRead {
      const parsed = parseConfig(text);
      if (!parsed.ok) return { ok: false, found: false, reason: parsed.reason };
      const doc = parseDocument(text);
      const node = doc.getIn(pathFor(pointer, name), true);
      if (node === undefined) return { ok: true, found: false };
      // walk the plain JS form — a YAMLMap/YAMLSeq would never
      // deep-equal the plain object the caller compares against
      let value: unknown = doc.toJS();
      for (const seg of pathFor(pointer, name)) {
        value =
          value !== null && typeof value === "object"
            ? (value as Record<string, unknown>)[seg]
            : undefined;
      }
      return { ok: true, found: true, value };
    },

    setEntry(text, pointer, name, value): ServerEditResult {
      const parsed = parseConfig(text);
      if (!parsed.ok) return { ok: false, text, changed: false, reason: parsed.reason };
      const doc = parseDocument(text);
      doc.setIn(pathFor(pointer, name), value);
      const next = doc.toString();
      return { ok: true, text: next, changed: next !== text };
    },

    removeEntry(text, pointer, name): ServerEditResult {
      const parsed = parseConfig(text);
      if (!parsed.ok) return { ok: false, text, changed: false, reason: parsed.reason };
      const doc = parseDocument(text);
      if (doc.getIn(pathFor(pointer, name), true) === undefined) {
        return { ok: true, text, changed: false };
      }
      doc.deleteIn(pathFor(pointer, name));
      const next = doc.toString();
      return { ok: true, text: next, changed: next !== text };
    },

    canonicalEntry: (_pointer, _name, value) => value,
    entriesEqual: (existing, desired) => entriesEqual(existing, desired),
  };
}
