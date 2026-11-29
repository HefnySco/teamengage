import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

/**
 * TE-0272 — the kernel guard (ported from strategy-engage SE-0036/SE-0038):
 * no non-test source file under the kernel folders may name a node type, a
 * stored status or a relation of a shipped pack outside comments. The
 * names are read from every shipped pack under packs/ so a new pack is checked
 * too — only generic code may live in the kernel; everything domain rides
 * the pack seam.
 *
 * TE-0390 (K6): the whole core now scans — every src/core folder except
 * ops (the ops pack's own surface, K9) plus the loose .ts files at the
 * core root.
 *
 * TE-0394 (K6): the web surfaces joined the scan — every top-level
 * web/*.js (web/dist is generated, never scanned). The web reads its pack
 * vocabulary from GET /api/pack; the only ALLOW entry under web/ is
 * ops-floor.js (K9 — the ops pack's own surface).
 *
 * TE-0393 (K6): the CLI surface joined the scan — src/cli reads its
 * vocabulary through cli/pack.ts; the only ALLOW entries under src/cli
 * are the ops command files (K9 — the ops pack's own surface).
 *
 * TE-0391 (K6): the daemon joined the scan — src/daemon reads its
 * vocabulary through daemon/pack.ts; the only ALLOW entry under
 * src/daemon is opsapi.ts (K9 — the ops pack's own surface).
 *
 * TE-0392 (K6): the agent surfaces joined the scan — src/mcp reads its
 * vocabulary through mcp/pack.ts and builds its tool enums off the
 * loaded packs; the only ALLOW entry under src/agent is ops-tools.ts
 * (K9 — the ops pack's own surface).
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEB_ROOT = join(ROOT, "..", "web");

// every src/core folder (the ops pack's own surface, core/ops, stays
// out) plus the CLI surface, src/cli (TE-0393)
const SCAN_DIRS = [
  ...readdirSync(join(ROOT, "core"), { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== "ops")
    .map((e) => join("core", e.name)),
  "cli",
  "daemon",
  "mcp",
  "agent",
];

// the loose .ts files at the core root (core/index.ts)
const SCAN_FILES = readdirSync(join(ROOT, "core"), { withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts"))
  .map((e) => join("core", e.name));

// TE-0394 (K6): the web surfaces — top-level web/*.js only (dist is the
// esbuild output, not a surface)
const SCAN_WEB = readdirSync(WEB_ROOT, { withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith(".js"))
  .map((e) => join(WEB_ROOT, e.name));

/**
 * Known residual surfaces — each entry is documented in docs/KERNEL.md
 * ("still pack-flavoured"). Keep this list empty when possible; a literal
 * landing elsewhere fails the suite. Phase names are kernel vocabulary —
 * `phaseStatus(PACK, "done")` is the sanctioned way to name the status on
 * a phase — but the spellings coincide with status ids, so each use is
 * listed here rather than excepted globally.
 */
const ALLOW: Record<string, Set<string>> = {
  // the Action union and its dispatch name pack actions ("hold",
  // "review"); "done"/"skipped" are finding_states values, not statuses
  "src/core/state/machine.ts": new Set(["done", "skipped", "hold", "review"]),
  // the finding_states field value — a finding is "done"|"skipped"
  "src/core/model/item.ts": new Set(["done", "skipped"]),
  // the search-result kind for a saved chat names the pack's source type
  "src/core/index/search.ts": new Set(["discussion"]),
  // found_here roll-up still compares stored statuses — hard-coded,
  // should read pack.terminal (see docs/KERNEL.md)
  "src/core/index/history.ts": new Set(["done", "dropped"]),
  // the touch_overlap setting's value names a refusal mode, not a status
  // (TE-0344): warn | hold on whether a Touches overlap holds an item
  "src/core/model/workspace.ts": new Set(["hold"]),
  // phaseStatus()/FLIGHT_PHASES name kernel phases; PlanState and
  // IdeaState are derived-state unions reusing the spellings; "done" in
  // the DFS visit marker is not a status
  "src/core/index/index.ts": new Set(["draft", "ready", "in_progress", "in_review", "done", "dropped"]),
  // the finding kinds playbook/machine/env share the ops pack's type
  // spellings — kernel vocabulary, like history.ts's done/dropped
  "src/core/validate/validate.ts": new Set(["playbook", "machine", "env"]),
  // phaseStatus() args are phases; FeaturePartState is a derived-state
  // union reusing the spellings ("ready", "draft", "waiting"); "active"
  // is the FeatureActivity spelling the apps pack's status shares
  "src/core/index/feature.ts": new Set(["draft", "ready", "in_progress", "in_review", "waiting", "active"]),
  // KERNEL_PHASES — the kernel's own fixed lifecycle; the pack's status
  // ids happen to share the spellings. KERNEL_SYNCED_RECORDS names the
  // record streams the kernel stores synced (TE-0305) — "review" shares
  // a pack type's spelling
  "src/core/pack/schema.ts": new Set(["draft", "ready", "in_progress", "in_review", "done", "review"]),
  // K9 (TE-0394): the ops floor is the ops pack's own surface — its
  // "review" marks read the dispatch wire's reviewer mode, a wire value
  // ops-floor owns, not the teamengage pack's type
  "web/ops-floor.js": new Set(["review"]),
  // K9 (TE-0393): the machines/env command is the ops pack's own
  // surface — "job" is a trans-entry kind, "env" the te env command word
  "src/cli/commands/machines.ts": new Set(["job", "env"]),
  // K9 (TE-0393): the ops command is the ops pack's own surface — the
  // job exec states are ops-pack status spellings
  "src/cli/commands/ops.ts": new Set(["waiting", "paused", "refused", "succeeded", "stopped", "failed"]),
  // K9 (TE-0391): the ops API routes are the ops pack's own surface —
  // machine types, playbook kinds and job exec states are ops-pack
  // vocabulary the routes read and print
  "src/daemon/api/opsapi.ts": new Set(["machine", "playbook", "waiting", "passed", "failed"]),
  // K9 (TE-0392): the ops tools are the ops pack's own surface — the
  // verify reply prints the ops check-result status
  "src/agent/ops-tools.ts": new Set(["passed"]),
};

/** `.ts` files, tests excluded. */
function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) out.push(p);
    }
  };
  for (const d of SCAN_DIRS) walk(join(ROOT, d));
  for (const f of SCAN_FILES) out.push(join(ROOT, f));
  for (const f of SCAN_WEB) out.push(f);
  return out;
}

/** the path the ALLOW map keys — web/ files sit one level above src/ */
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

describe("kernel guard (TE-0272): no pack literal outside comments", () => {
  const literals = packLiterals();
  const files = sources();

  it("detects a planted literal — and skips it inside a comment", () => {
    const dirty = stripComments(
      `const t = "epic"; // a "done" in prose is fine\n/* "waiting" too */`,
    );
    expect(/["']epic["']/.test(dirty)).toBe(true);
    expect(/["']done["']/.test(dirty)).toBe(false);
    expect(/["']waiting["']/.test(dirty)).toBe(false);
  });

  it("reads the pack vocabulary itself", () => {
    expect(literals).toContain("task");
    expect(literals).toContain("done");
    expect(literals).toContain("depends_on");
    expect(literals.length).toBeGreaterThan(10);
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
        const re = new RegExp(`["']${lit}["']`);
        if (re.test(text)) hits.push(`${rel} names "${lit}"`);
      }
    }
    expect(hits).toEqual([]);
  });
});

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
