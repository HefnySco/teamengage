/**
 * src/cli/setup/formats/toml.ts — the conservative TOML editor for
 * clients like Codex (TE-0736).
 *
 * No TOML parser is pulled in: a server entry lives in one
 * `[mcp_servers.<name>]`-style table, so the editor works on that table
 * as a block of lines — append at EOF when absent, replace the same
 * line range when it differs, delete it on removal. Everything outside
 * the block is never touched. Two same-named tables, or a block that
 * drifted from what setup wrote, refuse the edit (ok:false or a
 * conflict upstream) — never a destructive rewrite.
 */

import type { EntryRead, FormatEditor, ServerEditResult } from "./index.js";

/** a TOML basic string — JSON escapes are a subset TOML accepts */
const tomlString = (s: string): string => JSON.stringify(s);

function tomlValue(value: unknown): string {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    const inner = Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${k} = ${tomlValue(v)}`)
      .join(", ");
    return `{ ${inner} }`;
  }
  return tomlString(String(value));
}

/** the `[<pointer>.<name>]` header line, e.g. [mcp_servers.teamengage] */
function tableHeader(pointer: string[], name: string): string {
  return `[${[...pointer, name].join(".")}]`;
}

/** the table body the setup entry renders to — one `key = value` per line */
function renderBody(value: unknown): string[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return [`value = ${tomlValue(value)}`];
  }
  return Object.entries(value as Record<string, unknown>).map(([k, v]) => `${k} = ${tomlValue(v)}`);
}

/**
 * Canonical comparison text: comment lines stay (they are user text),
 * blank lines and surrounding whitespace are ignored. Order matters —
 * a reordered or hand-edited block counts as different on purpose, so
 * removal asks instead of dropping user work silently.
 */
function normalizeBlock(lines: string[]): string {
  return lines
    .map((l) => l.trim())
    .filter((l) => l !== "")
    .join("\n");
}

interface Block {
  /** index of the `[...]` header line */
  start: number;
  /** index one past the last body line */
  end: number;
  lines: string[];
}

const TABLE_START = /^\s*\[/;

/** find the `[<pointer>.<name>]` table — all matches, so ambiguity is detectable */
function findBlocks(lines: string[], pointer: string[], name: string): Block[] {
  const header = tableHeader(pointer, name);
  const out: Block[] = [];
  for (let i = 0; i < lines.length; ++i) {
    if (lines[i].trim() !== header) continue;
    let end = i + 1;
    while (end < lines.length && !TABLE_START.test(lines[end])) ++end;
    out.push({ start: i, end, lines: lines.slice(i, end) });
  }
  return out;
}

function canonicalBlock(pointer: string[], name: string, value: unknown): string {
  return normalizeBlock([tableHeader(pointer, name), ...renderBody(value)]);
}

export function tomlEditor(entriesEqual: (a: unknown, b: unknown) => boolean): FormatEditor {
  return {
    format: "toml",

    readEntry(text, pointer, name): EntryRead {
      const lines = text.split("\n");
      const blocks = findBlocks(lines, pointer, name);
      if (blocks.length > 1) {
        return {
          ok: false,
          found: true,
          reason: `more than one ${tableHeader(pointer, name)} table — merge them by hand`,
        };
      }
      if (blocks.length === 0) return { ok: true, found: false };
      return { ok: true, found: true, value: normalizeBlock(blocks[0].lines) };
    },

    setEntry(text, pointer, name, value): ServerEditResult {
      const lines = text.split("\n");
      const blocks = findBlocks(lines, pointer, name);
      if (blocks.length > 1) {
        return {
          ok: false,
          text,
          changed: false,
          reason: `more than one ${tableHeader(pointer, name)} table — merge them by hand`,
        };
      }
      const desired = canonicalBlock(pointer, name, value);
      if (blocks.length === 1) {
        const block = blocks[0];
        if (normalizeBlock(block.lines) === desired) {
          return { ok: true, text, changed: false };
        }
        // replace the same line range — position and surrounding text kept
        const next = [
          ...lines.slice(0, block.start),
          tableHeader(pointer, name),
          ...renderBody(value),
          ...lines.slice(block.end),
        ];
        return { ok: true, text: next.join("\n"), changed: true };
      }
      // absent — append at EOF; nothing else is touched
      const trimmed = text.replace(/\n+$/, "");
      const prefix = trimmed === "" ? "" : `${trimmed}\n\n`;
      return {
        ok: true,
        text: `${prefix}${tableHeader(pointer, name)}\n${renderBody(value).join("\n")}\n`,
        changed: true,
      };
    },

    removeEntry(text, pointer, name): ServerEditResult {
      const lines = text.split("\n");
      const blocks = findBlocks(lines, pointer, name);
      if (blocks.length > 1) {
        return {
          ok: false,
          text,
          changed: false,
          reason: `more than one ${tableHeader(pointer, name)} table — merge them by hand`,
        };
      }
      if (blocks.length === 0) return { ok: true, text, changed: false };
      const block = blocks[0];
      const next = [...lines.slice(0, block.start), ...lines.slice(block.end)];
      // drop a doubled blank line the removal would leave inside the file
      for (let i = 1; i < next.length; ++i) {
        if (next[i - 1].trim() === "" && next[i].trim() === "") {
          next.splice(i, 1);
          break;
        }
      }
      return { ok: true, text: next.join("\n"), changed: true };
    },

    canonicalEntry: canonicalBlock,
    entriesEqual: (existing, desired) =>
      typeof existing === "string" && typeof desired === "string"
        ? existing === desired
        : entriesEqual(existing, desired),
  };
}
