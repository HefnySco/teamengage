import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * TE-0364 — the daemon calls no model API. The advisor is an external
 * agent CLI (`run.advisor` in machine.yaml, the same pattern as the coder
 * and the reviewer); daemon code stores the advice text only. This guard
 * fails when a file under src/daemon names an API key variable
 * (`*_API_KEY`) or a model API host, so a future change cannot wire a
 * model into the daemon unnoticed. The guard file itself is skipped — its
 * patterns name the strings it scans for.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);

const KEY_VAR = /\b[A-Z][A-Z0-9_]{2,}_API_KEY\b/;
const HOSTS = [
  "api.openai.com",
  "api.anthropic.com",
  "openrouter.ai",
  "generativelanguage.googleapis.com",
  "api.mistral.ai",
  "api.deepseek.com",
  "api.x.ai",
  "api.groq.com",
  "api.cohere.ai",
  "api.together.xyz",
  "api.fireworks.ai",
  "api.perplexity.ai",
];

/** The first forbidden name the text carries, or undefined. */
export function modelApiHit(text: string): string | undefined {
  const key = KEY_VAR.exec(text);
  if (key) return `API key variable '${key[0]}'`;
  const host = HOSTS.find((h) => text.includes(h));
  if (host) return `model API host '${host}'`;
  return undefined;
}

const tsFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return tsFiles(p);
    return e.isFile() && e.name.endsWith(".ts") ? [p] : [];
  });

describe("no model API in the daemon (TE-0364)", () => {
  it("no file under src/daemon names an API key variable or a model API host", () => {
    const hits: string[] = [];
    for (const file of tsFiles(HERE)) {
      if (file === SELF) continue;
      const hit = modelApiHit(readFileSync(file, "utf8"));
      if (hit) hits.push(`${file}: ${hit}`);
    }
    expect(hits).toEqual([]);
  });

  it("the detector fires — a text naming a key variable or a model host is caught", () => {
    expect(modelApiHit("const k = process.env.OPENAI_API_KEY;")).toContain("OPENAI_API_KEY");
    expect(modelApiHit('await fetch("https://api.anthropic.com/v1/messages")')).toContain(
      "api.anthropic.com",
    );
    expect(modelApiHit("const clean = true;")).toBeUndefined();
  });
});
