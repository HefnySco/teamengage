import { crossCuttingMark } from "../model/item.js";

/**
 * Touches-path overlap between items (GL-0326). Target locks stop two
 * claims on the same resource; they don't see that two ready or
 * in-progress items name the same `**Touches:**` paths. Pure helpers —
 * the warning lives in claim/brief/board, never a refusal.
 */

export interface Touch {
  /** the part before the first colon — a repo/workspace name, "" for bare paths */
  repo: string;
  /** path or glob after the colon */
  path: string;
}

/** Parse the `**Touches:** repo: p1; repo2: p2` line of an item's text. */
export function parseTouches(text: string): Touch[] {
  const m = /^\**touches:?\**:?[ \t]*(.+)$/im.exec(text);
  if (!m) return [];
  return m[1]
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    // TE-0762: the cross-cutting mark is no repo:path — it never overlaps
    .filter((e) => crossCuttingMark(e) === undefined)
    .map((e) => {
      const i = e.indexOf(":");
      return i < 0
        ? { repo: "", path: e }
        : { repo: e.slice(0, i).trim(), path: e.slice(i + 1).trim() };
    })
    .filter((t) => t.path && t.path !== "TBD");
}

/**
 * The `;`-separated entries of a `**<name>:**` body line (TE-0396 / K-f):
 * a field a `resolve` relation reads may keep its stored strings on the
 * body line the field name spells — `**Touches:**` is the case today,
 * the human's write path for `meta.touches`. Entries with an empty or
 * `TBD` tail drop the same way parseTouches drops them.
 */
export function parseNamedList(text: string, name: string): string[] {
  const m = new RegExp(`^\\**${name}:?\\**:?[ \\t]*(.+)$`, "im").exec(text);
  if (!m) return [];
  return m[1]
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((e) => {
      const i = e.indexOf(":");
      const tail = i < 0 ? e : e.slice(i + 1).trim();
      return tail !== "" && tail !== "TBD";
    });
}

/** Does path `a` cover path `b`? Exact match, or a glob whose literal prefix reaches b. */
export function covers(a: string, b: string): boolean {
  if (a === b) return true;
  const star = a.indexOf("*");
  if (star < 0) return false;
  return b.startsWith(a.slice(0, star));
}

/** Two touches paths overlap when either covers the other. */
export function pathOverlap(a: string, b: string): boolean {
  return covers(a, b) || covers(b, a);
}

/**
 * The `repo:path` texts of `theirs` that `mine` overlaps — same repo only
 * (different repos never warn). De-duplicated.
 */
export function touchesOverlap(mine: Touch[], theirs: Touch[]): string[] {
  const out = new Set<string>();
  for (const m of mine)
    for (const t of theirs)
      if (m.repo === t.repo && pathOverlap(m.path, t.path)) out.add(`${t.repo}: ${t.path}`);
  return [...out];
}
