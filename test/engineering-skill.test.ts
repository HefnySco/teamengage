import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const skillPath = join(repoRoot, "skills", "te-engineering", "SKILL.md");
const readmePath = join(repoRoot, "skills", "README.md");
const skill = readFileSync(skillPath, "utf8");
const readme = readFileSync(readmePath, "utf8");

describe("te-engineering skill (TE-0852)", () => {
  it("has valid name and description metadata", () => {
    const frontmatter = skill.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? "";
    expect(frontmatter).toContain("name: te-engineering");
    expect(frontmatter).toMatch(/description: \S/);
  });

  it("the skill catalog lists it with the other read-only tools", () => {
    expect(readme).toContain("| `te-engineering/` |");
    expect(readme).toContain("Read-only engineering analysis");
  });

  it("the procedure requests folded sections and cites each source", () => {
    for (const needle of [
      'more:"<section-slug>"',
      "page:N",
      "full:true",
      "<path>#<## Section>",
      "#preamble",
      "#frontmatter",
    ]) {
      expect(skill).toContain(needle);
    }
  });

  it("the procedure covers Apps, consumers, design files and linked artifacts", () => {
    for (const needle of [
      "focused Apps",
      "direct consumers",
      "~consumers",
      "#~consumers",
      "references:",
      "## Artifacts",
      "purpose: reference",
      "purpose: approval",
    ]) {
      expect(skill).toContain(needle);
    }
  });

  it("the procedure keeps source facts, proposals, decisions, implementation and proof separate", () => {
    for (const needle of [
      "source fact",
      "proposal / candidate",
      "decision",
      "implementation",
      "proof",
      "test plan is not a passed test",
      "linked image is not approval",
    ]) {
      expect(skill).toContain(needle);
    }
  });

  it("the answer format reports inaccessible information explicitly", () => {
    expect(skill).toContain("inaccessible");
    expect(skill).toContain("Inaccessible");
    expect(skill).toContain("missing tool");
    expect(skill).toContain("does not expose");
  });

  it("the sample answer distinguishes an image reference from approval and a test plan from a passed test", () => {
    expect(skill).toContain("purpose: reference");
    expect(skill).toContain("not design approval");
    expect(skill).toContain("purpose: approval");
    expect(skill).toContain("#Test plan");
    expect(skill).toContain("verification is not proven");
  });

  it("the example uses only available MCP read tools", () => {
    const exampleReads = skill.split("Read tools only:")[1]?.split("```")[1] ?? "";
    expect(exampleReads).toContain("brief {");
    expect(exampleReads).not.toContain("query");
    expect(exampleReads).not.toContain("search");
    expect(skill).not.toContain("curl");
    expect(skill).not.toContain("127.0.0.1:4747");
    expect(skill).toContain("No direct HTTP, local file inspection");
  });

  it("the skill links the consistency procedure", () => {
    expect(skill).toContain("references/consistency.md");
    expect(
      existsSync(join(repoRoot, "skills", "te-engineering", "references", "consistency.md")),
    ).toBe(true);
  });
});
