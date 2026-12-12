/**
 * src/cli/setup/formats/jsonc.ts — the comment-preserving editor for
 * .json and .jsonc client configs (TE-0736).
 *
 * Edits are surgical: the parse tree gives exact byte offsets, so the
 * teamengage property is inserted, replaced or deleted in place and
 * nothing else is reformatted — comments, key order, other servers,
 * permissions and user instructions survive byte-for-byte. A file with
 * syntax errors refuses the edit (ok:false) — a broken config is never
 * rewritten destructively, it becomes a manual step.
 */

import {
  findNodeAtLocation,
  getNodeValue,
  parseTree,
  type Node,
  type ParseError,
} from "jsonc-parser";
import type { EntryRead, FormatEditor, ServerEditResult } from "./index.js";

/** the whitespace before a line's content, for the line holding offset */
function linePad(source: string, offset: number): string {
  const start = source.lastIndexOf("\n", offset - 1) + 1;
  const match = /^[ \t]*/.exec(source.slice(start, offset));
  return match?.[0] ?? "";
}

/** the file's own indent unit so inserted lines match it */
function indentUnit(source: string): string {
  for (const line of source.split("\n")) {
    const ws = /^([ \t]+)\S/.exec(line)?.[1];
    if (ws !== undefined) return ws;
  }
  return "  ";
}

/**
 * Serialize a value like JSON.stringify(v, null, step), then move every
 * continuation line under `pad` — the inserted block aligns with the
 * properties around it.
 */
function serializeAt(value: unknown, pad: string, step: string): string {
  return JSON.stringify(value, null, step).split("\n").join(`\n${pad}`);
}

/** the property node for `key` directly inside an object node */
function childProperty(obj: Node, key: string): Node | undefined {
  return (obj.children ?? []).find(
    (c) => c.type === "property" && getNodeValue(c.children?.[0] as Node) === key,
  );
}

/** parse the file — empty text is a fresh file, errors make it unsafe */
function parseConfig(
  text: string,
): { ok: true; source: string; tree: Node } | { ok: false; reason: string } {
  if (!text.trim()) return { ok: true, source: "{}\n", tree: parseTree("{}\n")! };
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || tree === undefined) {
    return {
      ok: false,
      reason: `the file has ${errors.length || 1} syntax error${errors.length === 1 ? "" : "s"} — edit it by hand`,
    };
  }
  return { ok: true, source: text, tree };
}

/**
 * The deepest existing node along `path` — an object to insert into.
 * depth === path.length means the entry exists (its value node is
 * returned); the caller replaces it in place.
 */
function deepest(tree: Node, path: string[]): { node: Node; depth: number } {
  let node = tree;
  let depth = 0;
  while (depth < path.length && node.type === "object") {
    const prop = childProperty(node, path[depth]);
    if (prop === undefined) break;
    node = prop.children![1];
    ++depth;
  }
  return { node, depth };
}

/** `key: wrapped` inserted as the last property of an object node */
function insertProperty(source: string, obj: Node, key: string, wrapped: unknown): string {
  const step = indentUnit(source);
  const children = (obj.children ?? []).filter((c) => c.type === "property");
  const pad =
    children.length > 0
      ? linePad(source, children[children.length - 1].offset)
      : linePad(source, obj.offset) + step;
  const propText = `${JSON.stringify(key)}: ${serializeAt(wrapped, pad, step)}`;
  if (children.length > 0) {
    const at = children[children.length - 1].offset + children[children.length - 1].length;
    return `${source.slice(0, at)},\n${pad}${propText}${source.slice(at)}`;
  }
  // an empty object: fill between the braces
  const openEnd = obj.offset + 1;
  const closeStart = obj.offset + obj.length - 1;
  const inner = source.slice(openEnd, closeStart);
  if (inner.trim() !== "") {
    // comments inside an empty object — leave them, append after them
    const padOut = linePad(source, obj.offset);
    return `${source.slice(0, openEnd)}${inner}\n${pad}${propText}\n${padOut}${source.slice(closeStart)}`;
  }
  const padOut = linePad(source, obj.offset);
  return `${source.slice(0, openEnd)}\n${pad}${propText}\n${padOut}${source.slice(closeStart)}`;
}

/** delete one property node plus its separator comma — siblings untouched */
function removeProperty(source: string, prop: Node): string {
  const parent = prop.parent!;
  const siblings = (parent.children ?? []).filter((c) => c.type === "property");
  const i = siblings.indexOf(prop);
  if (siblings.length > 1 && i === 0) {
    // first of many: drop the node, its comma and the gap before the next
    const next = siblings[1];
    return source.slice(0, prop.offset) + source.slice(next.offset);
  }
  if (siblings.length > 1) {
    // later: drop the comma and gap after the previous sibling, and the node
    const prev = siblings[i - 1];
    return source.slice(0, prev.offset + prev.length) + source.slice(prop.offset + prop.length);
  }
  // the only property: collapse to empty braces when nothing else lives inside
  const inner =
    source.slice(parent.offset + 1, prop.offset) +
    source.slice(prop.offset + prop.length, parent.offset + parent.length - 1);
  if (inner.trim() === "") {
    return source.slice(0, parent.offset + 1) + source.slice(parent.offset + parent.length - 1);
  }
  return source.slice(0, prop.offset) + source.slice(prop.offset + prop.length);
}

export function jsoncEditor(
  entriesEqual: (a: unknown, b: unknown) => boolean,
  format: "json" | "jsonc",
): FormatEditor {
  const pathFor = (pointer: string[], name: string) => [...pointer, name];

  return {
    format,

    readEntry(text, pointer, name): EntryRead {
      const parsed = parseConfig(text);
      if (!parsed.ok) return { ok: false, found: false, reason: parsed.reason };
      const node = findNodeAtLocation(parsed.tree, pathFor(pointer, name));
      if (node === undefined) return { ok: true, found: false };
      // JSON round-trip: the parsed value gets a real prototype so a
      // deep-equal against a plain object holds
      return { ok: true, found: true, value: JSON.parse(JSON.stringify(getNodeValue(node))) };
    },

    setEntry(text, pointer, name, value): ServerEditResult {
      const parsed = parseConfig(text);
      if (!parsed.ok) return { ok: false, text, changed: false, reason: parsed.reason };
      const { source, tree } = parsed;
      const path = pathFor(pointer, name);
      const { node, depth } = deepest(tree, path);

      if (depth === path.length) {
        // the entry exists — replace only its value node (keep the key's
        // own spelling and position)
        const pad = linePad(source, node.offset);
        const next =
          source.slice(0, node.offset) +
          serializeAt(value, pad, indentUnit(source)) +
          source.slice(node.offset + node.length);
        return { ok: true, text: next, changed: next !== source };
      }
      if (node.type !== "object") {
        return {
          ok: false,
          text,
          changed: false,
          reason: `'${path[depth - 1] ?? pointer[0]}' holds a non-object value — edit it by hand`,
        };
      }
      // wrap the value in the missing segments, outermost first
      let wrapped: unknown = value;
      for (let i = path.length - 1; i > depth; --i) wrapped = { [path[i]]: wrapped };
      const next = insertProperty(source, node, path[depth], wrapped);
      return { ok: true, text: next, changed: next !== source };
    },

    removeEntry(text, pointer, name): ServerEditResult {
      const parsed = parseConfig(text);
      if (!parsed.ok) return { ok: false, text, changed: false, reason: parsed.reason };
      const { source, tree } = parsed;
      const value = findNodeAtLocation(tree, pathFor(pointer, name));
      if (value === undefined) return { ok: true, text: source, changed: false };
      const next = removeProperty(source, value.parent!);
      return { ok: true, text: next, changed: next !== source };
    },

    canonicalEntry: (_pointer, _name, value) => value,
    entriesEqual: (existing, desired) => entriesEqual(existing, desired),
  };
}
