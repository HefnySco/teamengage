/**
 * Characterization: src/core/model/item.ts (TE-0263).
 * For every item type: the fixture file parses, and render(parse(file))
 * returns the same file byte for byte. What the parser accepts, rejects,
 * defaults, keeps and drops is recorded — current behavior, bugs included.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseItemFile, serializeMarkdown } from "../../src/core/files/markdown.js";
import { ItemMeta } from "../../src/core/model/item.js";

const here = dirname(fileURLToPath(import.meta.url));
const itemsDir = join(here, "fixtures", "items");
const fixtureFiles = readdirSync(itemsDir).filter((f) => f.endsWith(".md"));

describe("parse → render is a byte-identical round-trip per item type", () => {
  it.each(fixtureFiles)("%s", (file) => {
    const text = readFileSync(join(itemsDir, file), "utf8");
    const doc = parseItemFile(text, file);
    // snapshot the parsed shape (raw holds the whole file — kept out)
    expect({
      meta: doc.meta,
      preamble: doc.preamble,
      sections: doc.sections.map((s) => ({ heading: s.heading, body: s.body })),
      artifacts: doc.artifacts,
      checks: doc.checks,
    }).toMatchSnapshot();
    expect(serializeMarkdown(doc)).toBe(text);
  });
});

describe("what the meta parse does to each field", () => {
  const cases: Array<[string, Record<string, unknown>, () => unknown]> = [
    [
      "a minimal item gets schema defaults",
      { id: "CH-0001", type: "task", title: "x" },
      () => {
        const m = ItemMeta.parse({ id: "CH-0001", type: "task", title: "x" });
        return {
          status: m.status,
          priority: m.priority,
          version: m.version,
          domains: m.domains,
          targets: m.targets,
          depends_on: m.depends_on,
          relates: m.relates,
        };
      },
    ],
    [
      "unknown frontmatter fields are preserved",
      {},
      () => {
        const m = ItemMeta.parse({
          id: "CH-0001",
          type: "task",
          title: "x",
          custom_field: { a: 1 },
          x_note: "keep me",
        });
        return [m.custom_field, m.x_note];
      },
    ],
    [
      "a stored plan_closed flag is stripped on parse",
      {},
      () => {
        const m = ItemMeta.parse({
          id: "CH-0001",
          type: "epic",
          title: "x",
          plan_closed: true,
        }) as Record<string, unknown>;
        return "plan_closed" in m;
      },
    ],
  ];
  it.each(cases)("%s", (_name, _input, run) => {
    expect(run()).toMatchSnapshot();
  });
});

describe("what the file parser refuses", () => {
  const cases: Array<[string, string]> = [
    ["no frontmatter", "## Summary\nx\n"],
    ["unterminated frontmatter", "---\nid: CH-0001\ntype: task\ntitle: x\n"],
    ["frontmatter that is not valid yaml", "---\nbad: [x\n---\n"],
    [
      "conflict markers in the file",
      "---\nid: CH-0003\ntype: task\ntitle: x\n---\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n",
    ],
    [
      "meta that fails the schema",
      "---\nid: ch-0001\ntype: task\ntitle: x\n---\n\n## Summary\nx\n",
    ],
    [
      "a bad item type",
      "---\nid: CH-0001\ntype: chore\ntitle: x\n---\n",
    ],
    [
      "## Checks that is not a yaml list",
      "---\nid: CH-0001\ntype: task\ntitle: x\n---\n\n## Checks\nnot a list\n",
    ],
    [
      "## Checks entry missing its name",
      "---\nid: CH-0001\ntype: task\ntitle: x\n---\n\n## Checks\n- run: npm test\n",
    ],
  ];
  it.each(cases)("%s", (_name, text) => {
    try {
      parseItemFile(text, "fixture.md");
      expect.unreachable("the parse should have thrown");
    } catch (e) {
      const err = e as Error & { code?: string };
      expect(`${err.name} [${err.code ?? "-"}] ${err.message}`).toMatchSnapshot();
    }
  });
});
