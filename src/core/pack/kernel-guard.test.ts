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
 * pack spelling ride object keys, and the ops pack's own surface waits
 * for K9 in OPS_PENDING.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_ROOT = join(ROOT, "..", "web");

/**
 * The ops pack's own surface (K9) — pack vocabulary in these files is by
 * design, the same rule that keeps src/packs out of the scan. Each entry
 * names a file and says why it waits; K9 removes them as the ops surface
 * splits. The test prints the count so a growing list is visible.
 */
const OPS_PENDING = new Map<string, string>([
  ["src/core/ops/apps.ts", "K9 — ops pack surface"],
  ["src/core/ops/deployed.ts", "K9 — ops pack surface"],
  ["src/core/ops/env.ts", "K9 — ops pack surface"],
  ["src/core/ops/job.ts", "K9 — ops pack surface"],
  ["src/core/ops/lock.ts", "K9 — ops pack surface"],
  ["src/core/ops/machine.ts", "K9 — ops pack surface"],
  ["src/core/ops/notes.ts", "K9 — ops pack surface"],
  ["src/core/ops/playbook.ts", "K9 — ops pack surface"],
  ["src/core/ops/probe.ts", "K9 — ops pack surface"],
  ["src/core/ops/rename.ts", "K9 — ops pack surface"],
  ["src/core/ops/runner.ts", "K9 — ops pack surface"],
  ["src/core/ops/trans.ts", "K9 — ops pack surface"],
  ["src/core/ops/version.ts", "K9 — ops pack surface"],
  ["src/core/ops/watch.ts", "K9 — ops pack surface"],
  ["src/cli/commands/machines.ts", "K9 — the machines/env commands are the ops pack's own surface"],
  ["src/cli/commands/ops.ts", "K9 — the ops command is the ops pack's own surface"],
  ["src/daemon/api/opsapi.ts", "K9 — the ops API routes are the ops pack's own surface"],
  ["src/agent/ops-tools.ts", "K9 — the ops tools are the ops pack's own surface"],
  ["web/ops-floor.js", "K9 — the ops floor is the ops pack's own surface"],
]);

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
 * all of web/ except web/dist — tests never scanned, OPS_PENDING files
 * skipped until K9. No folder list: a file planted in a brand-new folder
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
  walk(ROOT, (p) => p.endsWith(".ts") && !p.endsWith(".test.ts") && !relative(ROOT, p).startsWith(`packs/`));
  walk(WEB_ROOT, (p) => p.endsWith(".js") && !p.endsWith(".test.js") && !relative(WEB_ROOT, p).startsWith(`dist/`));
  return out.filter((p) => !OPS_PENDING.has(relName(p)));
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
    let yaml: { types?: { id: string }[]; statuses?: { id: string }[]; relations?: { id: string }[] };
    try {
      yaml = YAML.parse(readFileSync(join(ROOT, "packs", dir, "pack.yaml"), "utf8"));
    } catch {
      continue; // not a pack dir or an unreadable file — nothing to scan
    }
    for (const t of yaml.types ?? []) out.add(t.id);
    for (const s of yaml.statuses ?? []) out.add(s.id);
    for (const r of yaml.relations ?? []) out.add(r.id);
  }
  return [...out];
}

/** Line and block comments hold prose, not literals — blank them out. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => " ".repeat(m.length))
    .replace(/\/\/[^\n]*/g, "");
}

/** quoted occurrences of a pack literal — "done", 'epic' — in source text */
function namesLiteral(text: string, lit: string): boolean {
  return new RegExp(`["']${lit}["']`).test(text);
}

describe("kernel guard (TE-0272): no pack literal outside comments", () => {
  const literals = packLiterals();
  const files = sources();
  console.info(`kernel guard: ${files.length} files scanned, ${OPS_PENDING.size} ops files wait for K9 (OPS_PENDING)`);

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

  it("every OPS_PENDING entry names an ops file that exists", () => {
    for (const [file, why] of OPS_PENDING) {
      expect(why, `${file} waits for K9 — say so in the entry`).toContain("K9");
      expect(statSync(join(ROOT, "..", file)).isFile(), file).toBe(true);
    }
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
  return out.sort((a, b) => a.at - b.at).map((o) => o.spec).filter((s) => /(?:^|\/)packs\//.test(s));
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
