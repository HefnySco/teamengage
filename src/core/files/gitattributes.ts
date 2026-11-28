/**
 * The plans repo's `.gitattributes` (SC-11, docs/STORAGE-CONTRACT.md): the
 * synced append-only streams, the item records the store regenerates and
 * the machine ledgers all merge by union — without it a diverged pull is a
 * raw conflict on every event stream tail. `te init` provisions the missing
 * lines, `te validate` reports them, and the SC-11 conformance test reads
 * the same list so the three never drift apart.
 *
 * Paths are relative to the plans git repo root — the task folder in
 * overlay layout, the plans dir itself in standard layout.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The required merge=union lines — one set, read by init, validate and SC-11. */
export const REQUIRED_GITATTRIBUTES_LINES: readonly string[] = [
  ".teamengage/**/*.jsonl merge=union",
  ".teamengage/items/**/*.md merge=union",
  "machines/*.trans.md merge=union",
];

/** Required lines absent from `<repoRoot>/.gitattributes` — a missing file misses all. */
export function missingGitattributesLines(repoRoot: string): string[] {
  const file = join(repoRoot, ".gitattributes");
  const have = new Set(
    (existsSync(file) ? readFileSync(file, "utf8") : "")
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );
  return REQUIRED_GITATTRIBUTES_LINES.filter((l) => !have.has(l));
}

/**
 * Append the missing required lines to `<repoRoot>/.gitattributes`. Existing
 * lines and comments stay untouched and a present line is never duplicated —
 * a second call is a no-op. Returns the lines added.
 */
export function ensureGitattributes(repoRoot: string): string[] {
  const missing = missingGitattributesLines(repoRoot);
  if (missing.length === 0) return [];
  const file = join(repoRoot, ".gitattributes");
  const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
  writeFileSync(
    file,
    cur + (cur === "" || cur.endsWith("\n") ? "" : "\n") + missing.join("\n") + "\n",
  );
  return missing;
}
