import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPack, type Pack } from "./load.js";

/**
 * TE-0367 — the glossary guard: every tool word the UI and `te` show must
 * have a pack glossary entry — one STE sentence of 20 words or less.
 * The required words are read from the pack itself (statuses, types,
 * tier enums, the verdict_* conditions transitions name, the actions a
 * human gate admits) and the page names from web/app.js's routes table —
 * so a new status, type, tier, verdict, action or page fails here until
 * pack.yaml explains it.
 */

const pack: Pack = loadPack();
const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", ".."); // src/
const REPO = join(SRC, ".."); // repo root

const entries = pack.glossary ?? [];
const byWord = new Map(entries.map((e) => [e.word, e]));

/** The stored statuses the UI chips show. */
const statuses = pack.statusIds;

/** The node types the item-kind icons show. */
const types = pack.types.map((t) => t.id);

/** The model tiers — every enum the tier fields declare. */
const tiers = [
  ...new Set(
    [pack.fields.tier?.values, pack.fields.authored_tier?.values]
      .filter((v): v is string[] => v !== undefined)
      .flat(),
  ),
];

/**
 * The review verdicts — the suffix of each `verdict_*` condition the
 * transition table names (verdict_ok → ok, verdict_issues → issues).
 */
const verdicts = [
  ...new Set(
    pack.transitions
      .flatMap((t) => t.when ?? [])
      .filter((w) => w.startsWith("verdict_"))
      .map((w) => w.slice("verdict_".length)),
  ),
];

/**
 * The human actions — every transition action whose gate admits the
 * human: `any`, or a gate name carrying "human".
 */
const humanActions = [
  ...new Set(
    pack.transitions
      .filter((t) => t.by === "any" || t.by.includes("human"))
      .map((t) => t.action),
  ),
];

/** The page names — the keys of web/app.js's routes table. */
const pages = [
  ...readFileSync(join(REPO, "web", "app.js"), "utf8")
    .match(/const routes = \{([^}]+)\}/)![1]
    .matchAll(/(\w+):\s*\w+/g),
].map((m) => m[1]);

/** Every word the glossary must explain, grouped for readable failures. */
const required: Record<string, string[]> = {
  status: statuses,
  type: types,
  tier: tiers,
  verdict: verdicts,
  "human action": humanActions,
  page: pages,
};

describe("pack glossary (TE-0367)", () => {
  it("reads the vocabulary it guards — the sets are not empty", () => {
    expect(statuses.length).toBeGreaterThan(3);
    expect(types.length).toBeGreaterThan(3);
    expect(tiers).toEqual(expect.arrayContaining(["light", "standard", "heavy"]));
    expect(verdicts).toEqual(expect.arrayContaining(["ok", "issues"]));
    expect(humanActions.length).toBeGreaterThan(10);
    expect(pages.length).toBeGreaterThan(10);
  });

  it("every status, type, tier, verdict, human action and page has an entry", () => {
    const missing: string[] = [];
    for (const [kind, words] of Object.entries(required)) {
      for (const w of words) {
        if (!byWord.has(w)) missing.push(`${kind} '${w}'`);
      }
    }
    expect(missing).toEqual([]);
  });

  it("words are unique and see_also resolves to a declared entry", () => {
    const dup = entries.map((e) => e.word).filter((w, i, a) => a.indexOf(w) !== i);
    expect(dup).toEqual([]);
    const dangling = entries
      .filter((e) => e.see_also !== undefined && !byWord.has(e.see_also))
      .map((e) => `${e.word} → ${e.see_also}`);
    expect(dangling).toEqual([]);
  });

  it("each entry is one sentence of 20 words or less", () => {
    const bad = entries
      .filter((e) => {
        const words = e.text.trim().split(/\s+/).length;
        // one sentence: no interior . ! ? followed by more text
        const multi = /[.!?]["')\]]?\s+\S/.test(e.text.trim());
        return words > 20 || multi || e.text.trim() === "";
      })
      .map((e) => `${e.word} (${e.text.trim().split(/\s+/).length} words)`);
    expect(bad).toEqual([]);
  });
});
