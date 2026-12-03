import { describe, it, expect } from "vitest";
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

/**
 * TE-0272 — the kernel guard (ported from strategy-engage SE-0036/SE-0038):
 * no non-test source file under the kernel folders may name a node type, a
 * stored status or a relation of a shipped pack outside comments. The
 * names are read from every shipped pack under packs/ so a new pack is
 * checked too — only generic code may live in the kernel; everything
 * domain rides the pack seam.
 *
 * TE-0395 (K6): the folder list is gone — the guard walks all of src/
 * (except src/packs, the pack data itself) and all of web/ (except
 * web/dist, the generated bundle). A new folder joins the scan with no
 * test edit; the planted-file test proves it. Wire words that share a
 * pack spelling ride object keys; TE-0478 leaves OPS_PENDING empty.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_ROOT = join(ROOT, "..", "web");

/**
 * The ops migration ledger. TE-0478 empties it: the ops surface reads and
 * writes pack-shaped records and keeps its one-release wire words behind
 * object keys, so every source file joins the scan.
 */
const OPS_PENDING = new Map<string, string>([]);

/**
 * Known residual surfaces — each entry is documented in docs/KERNEL.md
 * ("still pack-flavoured"). The kernel's own lifecycle vocabulary is the
 * one exception left: KERNEL_PHASES lives in the pack schema, and the
 * pack's status ids happen to share its spellings. Everywhere else names
 * a phase through KERNEL_PHASES / phaseStatus(), never a literal.
 */
const ALLOW: Record<string, Set<string>> = {
  "src/core/pack/schema.ts": new Set(["draft", "ready", "in_progress", "in_review", "done"]),
};

/**
 * `.ts` files under all of src/ except src/packs, plus `.js` files under
 * all of web/ except web/dist — tests never scanned. No folder list: a file planted in a brand-new folder
 * is scanned the same way.
 */
function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string, keep: (p: string) => boolean) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, keep);
      else if (keep(p)) out.push(p);
    }
  };
  walk(
    ROOT,
    (p) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !relative(ROOT, p).startsWith(`packs/`),
  );
  walk(
    WEB_ROOT,
    (p) =>
      p.endsWith(".js") && !p.endsWith(".test.js") && !relative(WEB_ROOT, p).startsWith(`dist/`),
  );
  return out;
}

/** the path the ALLOW and OPS_PENDING maps key — web/ files sit one level above src/ */
function relName(file: string): string {
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  return rel.startsWith("../web/") ? rel.slice(3) : "src/" + rel;
}

/** Every literal the guard scans for, read from every shipped pack. */
function packLiterals(): string[] {
  const out = new Set<string>();
  for (const dir of readdirSync(join(ROOT, "packs"))) {
    let yaml: {
      types?: { id: string }[];
      statuses?: { id: string }[];
      relations?: { id: string }[];
    };
    try {
      yaml = YAML.parse(readFileSync(join(ROOT, "packs", dir, "pack.yaml"), "utf8"));
    } catch {
      continue; // not a pack dir or an unreadable file — nothing to scan
    }
      for (const t of yaml.types ?? []) out.add(t.id);
    for (const s of yaml.statuses ?? []) out.add(s.id);
    for (const r of yaml.relations ?? []) out.add(r.id);
  }
  // `target` and `holder` are the lease schema's own placeholder names.
  // They are kernel syntax, not pack vocabulary, even when a pack happens
  // to use the same spelling for a relation of its own.
  out.delete("target");
  out.delete("holder");
  return [...out];
}

/** Line and block comments hold prose, not literals — blank them out. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length)).replace(/\/\/[^\n]*/g, "");
}

/** quoted occurrences of a pack literal — "done", 'epic' — in source text */
function namesLiteral(text: string, lit: string): boolean {
  return new RegExp(`["']${lit}["']`).test(text);
}

describe("kernel guard (TE-0272): no pack literal outside comments", () => {
  const literals = packLiterals();
  const files = sources();
  console.info(
    `kernel guard: ${files.length} files scanned, ${OPS_PENDING.size} ops files wait in OPS_PENDING`,
  );

  it("detects a planted literal — and skips it inside a comment", () => {
    const dirty = stripComments(
      `const t = "epic"; // a "done" in prose is fine\n/* "waiting" too */`,
    );
    expect(namesLiteral(dirty, "epic")).toBe(true);
    expect(namesLiteral(dirty, "done")).toBe(false);
    expect(namesLiteral(dirty, "waiting")).toBe(false);
  });

  it("scans a file planted in a brand-new folder — the walk is not list-driven", () => {
    const dir = join(ROOT, `guard-probe-${process.pid}`);
    mkdirSync(dir);
    try {
      writeFileSync(join(dir, "planted.ts"), `const s = "done";\nexport { s };\n`);
      const planted = sources().find((f) => relative(ROOT, f).startsWith("guard-probe-"));
      expect(planted).toBeDefined();
      const text = stripComments(readFileSync(planted!, "utf8"));
      expect(namesLiteral(text, "done")).toBe(true);
      expect(ALLOW[relName(planted!)]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the pack vocabulary itself", () => {
    expect(literals).toContain("task");
    expect(literals).toContain("done");
    expect(literals).toContain("depends_on");
    expect(literals.length).toBeGreaterThan(10);
  });

  it("OPS_PENDING is empty — every ops surface file joins the scan", () => {
    expect([...OPS_PENDING.keys()]).toEqual([]);
  });

  it("finds no pack type/status/relation literal in kernel sources", () => {
    const hits: string[] = [];
    for (const file of files) {
      const rel = relName(file);
      const text = stripComments(readFileSync(file, "utf8"));
      const allowed = ALLOW[rel] ?? new Set<string>();
      for (const lit of literals) {
        if (allowed.has(lit)) continue;
        // quoted occurrences only — "done", 'epic' — bare words in
        // identifiers (done_xxx, undefined) never count
        if (namesLiteral(text, lit)) hits.push(`${rel} names "${lit}"`);
      }
    }
    expect(hits).toEqual([]);
  });
});

/**
 * Pack-path imports are guarded too (the SE-0038 rule): no non-test source
 * under the scan dirs may import a path under a `packs/` dir. Pack code
 * reaches the kernel through loadPack() — the loader resolves pack.yaml at
 * runtime, so no file is allowed to name a packs path in an import.
 */
const IMPORT_ALLOW = new Set<string>();

/** Import specifiers that name a path under a `packs/` dir — static, re-export, side-effect or dynamic. */
function packImports(src: string): string[] {
  const out: { at: number; spec: string }[] = [];
  const push = (m: RegExpMatchArray) => out.push({ at: m.index ?? 0, spec: m[1]! });
  for (const m of src.matchAll(/(?:import|export)\b[^;\n]*?\bfrom\s*["']([^"']+)["']/g)) push(m);
  for (const m of src.matchAll(/^import\s+["']([^"']+)["']/gm)) push(m);
  for (const m of src.matchAll(/import\s*\(\s*["']([^"']+)["']/g)) push(m);
  return out
    .sort((a, b) => a.at - b.at)
    .map((o) => o.spec)
    .filter((s) => /(?:^|\/)packs\//.test(s));
}

describe("kernel guard (TE-0272): no packs/ path imports in the kernel", () => {
  const files = sources();

  it("detects planted packs imports — every import form, comments skipped", () => {
    const dirty = stripComments(
      `import { x } from "../../packs/teamengage/x.js";
import type { Y } from "../../packs/teamengage/y.js";
export { z } from "../../packs/teamengage/y.js";
const m = await import("../../packs/teamengage/y.js");
import "../../packs/teamengage/side.js";
// import commented from "../../packs/teamengage/commented.js"`,
    );
    expect(packImports(dirty)).toEqual([
      "../../packs/teamengage/x.js",
      "../../packs/teamengage/y.js",
      "../../packs/teamengage/y.js",
      "../../packs/teamengage/y.js",
      "../../packs/teamengage/side.js",
    ]);
  });

  it("finds no packs/ import under the kernel folders", () => {
    const hits: string[] = [];
    for (const file of files) {
      const rel = relName(file);
      if (IMPORT_ALLOW.has(rel)) continue;
      for (const spec of packImports(stripComments(readFileSync(file, "utf8")))) {
        hits.push(`${rel} imports '${spec}'`);
      }
    }
    expect(hits).toEqual([]);
  });
});


/**
 * TE-0526: folder data is organization only. Index, validation and the
 * store's tree operations may read it; dispatch, selectors, guidelines,
 * roll-ups and gates may not. The property scan is deliberately narrow —
 * folder words in prose or filenames are fine, live folder state access is not.
 */
const FOLDER_READ_ALLOW = new Set([
  "src/core/index/index.ts",
  "src/core/index/folders.ts",
  "src/core/validate/validate.ts",
  "src/daemon/store/store.ts",
]);

describe("kernel guard (TE-0526): behavior surfaces never read folder state", () => {
  it("detects a planted folder-state read", () => {
    expect(/\.filing\b|\.folders\b/.test("item.filing?.folder")).toBe(true);
    expect(/\.filing\b|\.folders\b/.test("item.ready")).toBe(false);
  });

  it("finds no folder-state read outside the folder implementation files", () => {
    const hits: string[] = [];
    for (const file of sources()) {
      const rel = relName(file);
      if (FOLDER_READ_ALLOW.has(rel)) continue;
      const text = stripComments(readFileSync(file, "utf8"));
      if (/\.filing\b|\.folders\b/.test(text)) hits.push(`${rel} reads folder state`);
    }
    expect(hits).toEqual([]);
  });
});
