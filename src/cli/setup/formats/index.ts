/**
 * src/cli/setup/formats/index.ts — preserving editors for every config
 * format a client adapter can name (TE-0736).
 *
 * Each editor knows one file format and three operations: read the
 * server entry under a pointer, set it, remove it. Every operation
 * keeps the rest of the file byte-stable where the format allows it —
 * comments, other servers, permissions and user instructions survive.
 * When a file cannot be edited safely (syntax errors, an ambiguous
 * layout, a format with no editor) the operation returns ok:false and
 * changes.ts turns it into a manual step — never a destructive rewrite.
 */

import { isDeepStrictEqual } from "node:util";
import type { ConfigFormat } from "../types.js";
import { jsoncEditor } from "./jsonc.js";
import { tomlEditor } from "./toml.js";
import { yamlEditor } from "./yaml.js";

/** outcome of a read — ok:false means the file cannot be read safely */
export interface EntryRead {
  ok: boolean;
  /** the entry exists under the pointer */
  found: boolean;
  /** the current value in the format's own representation */
  value?: unknown;
  /** why the read failed — lands in a manual step */
  reason?: string;
}

/** outcome of a write — ok:false means the edit is unsafe → manual step */
export interface ServerEditResult {
  ok: boolean;
  /** the full new file text (identical to the input when unchanged) */
  text: string;
  /** whether the text differs from the input */
  changed: boolean;
  /** why the edit cannot be applied safely */
  reason?: string;
}

/**
 * One file format's safe edit operations. `pointer` is the path of
 * key segments to the servers map (e.g. ["mcpServers"] or
 * ["mcp","servers"]); `name` is the server key under it.
 */
export interface FormatEditor {
  readonly format: ConfigFormat;
  /** the entry under pointer/name — found:false when absent */
  readEntry(text: string, pointer: string[], name: string): EntryRead;
  /** set the entry — replaces only that entry, preserves the rest */
  setEntry(text: string, pointer: string[], name: string, value: unknown): ServerEditResult;
  /** remove only that entry, preserve the rest */
  removeEntry(text: string, pointer: string[], name: string): ServerEditResult;
  /**
   * The format-canonical form of an entry — what readEntry.value would
   * hold if this value were stored. Comparison of a read-back entry
   * against canonicalEntry() decides same / different / conflict.
   */
  canonicalEntry(pointer: string[], name: string, value: unknown): unknown;
  /** whether two canonical entries are equal */
  entriesEqual(existing: unknown, desired: unknown): boolean;
}

const deepEqual = (a: unknown, b: unknown): boolean => isDeepStrictEqual(a, b);

const EDITORS: Partial<Record<ConfigFormat, FormatEditor>> = {
  json: jsoncEditor(deepEqual, "json"),
  jsonc: jsoncEditor(deepEqual, "jsonc"),
  toml: tomlEditor(deepEqual),
  yaml: yamlEditor(deepEqual),
};

/** the format of a config file, inferred from its extension */
export function formatForFile(file: string): ConfigFormat {
  const lower = file.toLowerCase();
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".jsonc")) return "jsonc";
  if (lower.endsWith(".toml")) return "toml";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  return "none";
}

/** the editor for a format — undefined for "none" or an unknown format */
export function editorForFormat(format: ConfigFormat): FormatEditor | undefined {
  return EDITORS[format];
}

/**
 * The conventional servers-map pointer for a format when the change
 * target names none: JSON/YAML clients use "mcpServers", TOML uses
 * "mcp_servers". Clients with a different layout name theirs in the
 * target (file#/mcp/servers).
 */
export function defaultServersPointer(format: ConfigFormat): string[] {
  return format === "toml" ? ["mcp_servers"] : ["mcpServers"];
}
