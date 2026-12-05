import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

// TE-0577 / PS3 — the guard that keeps every screen on the kit controls.
// A screen source (web/views/** and the pack screens under
// src/packs/*/screens/**) must not:
//   - build its own search input or suggestion state — SmartSearch
//     (web/kit/search.js) owns the box, the @/#/is: dropdown and its keys;
//   - call fetch or the api helper for /api/items — the kit item store
//     (useItems/itemStore, web/store.js) owns the item list;
//   - pass a camelCase UI key to t() — UI keys go through tk(); t() is for
//     inline English/Arabic text (the raw filterRows/collapseAll labels
//     came from t("filterRows")).
// Source checks like page-search.test.ts — jsdom is not a dependency.

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const SCREEN_EXT = /\.(?:js|jsx|mjs|cjs|ts|tsx)$/;

const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : SCREEN_EXT.test(e.name) ? [join(dir, e.name)] : [],
  );

// every screen source: the generic views plus whatever screens the packs
// declare — the src/packs/*/screens glob is empty until a pack ships one
const screenFiles = (): string[] => {
  const views = walk(join(root, "web", "views"));
  const packsDir = join(root, "src", "packs");
  const packScreens = existsSync(packsDir)
    ? readdirSync(packsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => join(packsDir, e.name, "screens"))
        .filter((d) => existsSync(d))
        .flatMap(walk)
    : [];
  return [...views, ...packScreens];
};

const lineOf = (src: string, index: number) => src.slice(0, index).split("\n").length;

// state names a screen may legitimately keep for SmartSearch's `suggest`
// prop — every other identifier containing "sug" is hand-rolled dropdown state
const SUG_ALLOW = new Set(["suggest", "setSuggest", "suggestion", "setSuggestion", "suggestions", "setSuggestions"]);
const isSugName = (name: string) => /sug/i.test(name) && !SUG_ALLOW.has(name.toLowerCase());

/**
 * Every kit bypass in one screen source, as "file:line — problem: fix"
 * strings. Pure so the scratch-file cases below can feed it a string.
 */
export const screenProblems = (file: string, src: string): string[] => {
  const problems: string[] = [];
  const at = (index: number) => `${file}:${lineOf(src, index)}`;

  // a screen mounts SmartSearch — never SearchBox/PageToolbar/SearchSug
  // directly, and never an <input> that searches or filters rows
  for (const m of src.matchAll(/<\$\{?\s*(SearchBox|PageToolbar|SearchSug)\b/g))
    problems.push(`${at(m.index)} — own ${m[1]}: mount SmartSearch from the kit instead`);
  // <input …> — the tag ends at a ">" that is not the ">" of "=>"
  for (const m of src.matchAll(/<input\b[\s\S]*?(?<![=])>/g))
    if (/\b(?:search|filter)\w*/i.test(m[0]))
      problems.push(`${at(m.index)} — own search input: mount SmartSearch from the kit instead`);

  // suggestion state: useState names like sugSel/sugOff/sugFocus, helper
  // declarations like searchSug/SearchSug, and the kit's "sug" dropdown class
  for (const m of src.matchAll(/(?:const|let|var)\s*\[([^\]]+)\]\s*=\s*useState\b/g))
    for (const name of m[1].split(","))
      if (isSugName(name.trim()))
        problems.push(`${at(m.index)} — own suggestion state "${name.trim()}": SmartSearch owns the dropdown`);
  for (const m of src.matchAll(/(?:const|let|var|function)\s+([A-Za-z_$][\w$]*)\s*[=(]/g))
    if (isSugName(m[1]))
      problems.push(`${at(m.index)} — own suggestion helper "${m[1]}": SmartSearch owns the dropdown`);
  for (const m of src.matchAll(/class(?:Name)?\s*=\s*(?:"[^"]*\bsug\b[^"]*"|'[^']*\bsug\b[^']*'|\$\{[^}]*\bsug\b)/g))
    problems.push(`${at(m.index)} — hand-rolled suggestion dropdown: SmartSearch owns it`);

  // the item list comes from the kit store — a screen never calls
  // fetch/api for /api/items itself (statement window around the literal)
  for (const m of src.matchAll(/\/api\/items\b/g)) {
    const window = src.slice(Math.max(0, (m.index ?? 0) - 500), (m.index ?? 0) + 120);
    if (/\b(?:fetch|api|post|get|del|put|patch|useApi)\s*\(/.test(window))
      problems.push(`${at(m.index ?? 0)} — direct /api/items call: read items through the kit item store (useItems/itemStore)`);
  }

  // t() takes inline text — a camelCase literal is a UI_STRINGS key and
  // belongs to tk() (t("filterRows") printed the raw key)
  for (const m of src.matchAll(/(?<![.\w$])t\s*\(\s*["'`]([A-Za-z_$][\w$]*)["'`]/g))
    if (/^[a-z][\w$]*[A-Z]/.test(m[1]))
      problems.push(`${at(m.index ?? 0)} — t("${m[1]}") is a UI key: use tk("${m[1]}")`);

  return problems;
};

describe("screen kit guard (TE-0577): screens use the kit, not their own copies", () => {
  it("the scan covers the generic views and any pack screens", () => {
    const files = screenFiles().map((f) => relative(root, f));
    for (const view of ["board.js", "list.js", "tree.js", "window.js", "common.js"])
      expect(files, view).toContain(`web/views/${view}`);
  });

  it("every screen source stays on the kit controls", () => {
    const problems = screenFiles().flatMap((f) =>
      screenProblems(relative(root, f), readFileSync(f, "utf8")),
    );
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("flags a screen's own <input> search box — file, line and the kit control", () => {
    const src = [
      'import { html, useState } from "../kit/index.js";',
      "export const Bad = () => {",
      "  const [q, setQ] = useState(\"\");",
      "  return html`<div>",
      '    <input type="search" placeholder="filter rows…" value=${q} onInput=${(e) => setQ(e.target.value)} />',
      "  </div>`;",
      "};",
    ].join("\n");
    const problems = screenProblems("src/packs/demo/screens/bad.js", src);
    expect(problems.some((p) => p.includes("src/packs/demo/screens/bad.js:5") && p.includes("SmartSearch"))).toBe(true);
  });

  it("flags t() with a camelCase UI key — file, line and tk()", () => {
    const problems = screenProblems("web/views/scratch.js", 'const label = t("filterRows");\n');
    expect(problems).toEqual([expect.stringContaining("web/views/scratch.js:1")]);
    expect(problems[0]).toContain('tk("filterRows")');
  });

  it("flags the other kit bypasses — suggestion state, /api/items, SearchBox", () => {
    const src = [
      "const [sugSel, setSugSel] = useState(0);",
      'const rows = await api("/api/items?archived=all");',
      "return html`<${SearchBox} value=${q} onChange=${setQ} />`;",
    ].join("\n");
    const problems = screenProblems("web/views/scratch.js", src);
    expect(problems.some((p) => p.includes(":1") && p.includes("suggestion state"))).toBe(true);
    expect(problems.some((p) => p.includes(":2") && p.includes("/api/items"))).toBe(true);
    expect(problems.some((p) => p.includes(":3") && p.includes("SmartSearch"))).toBe(true);
  });
});
