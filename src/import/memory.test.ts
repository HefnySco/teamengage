import { describe, it, expect } from "vitest";
import { parseMemoryFile, planMemoryImport, MEMORY_TEXT_MAX } from "./memory.js";
import type { ImportSource } from "./import.js";

/**
 * TE-0588 / MM6: Claude Code memory files → team-memory proposals.
 * feedback → preference; user/reference/project → fact; the body is the
 * text cut to 300 chars; the source file is named; a project memory gets
 * a review_by date. A file with no frontmatter is skipped, named.
 */

const src = (path: string, content: string): ImportSource => ({ path, content });

const FEEDBACK = `---
name: commit-style
description: how the human wants commits written
metadata:
  type: feedback
---

Never add Co-Authored-By or AI attribution lines to commits.
Always bump the module bugfix version in the same commit.
`;

const PROJECT = `---
name: build-host
description: where ARM builds run
metadata:
  type: project
---

rpi5.local is the primary build and test host for ARM modules.
`;

describe("parseMemoryFile (TE-0588)", () => {
  it("a feedback file becomes a preference named after its file", () => {
    const r = parseMemoryFile(src("mem/commit-style.md", FEEDBACK));
    expect(r).toMatchObject({
      file: "mem/commit-style.md",
      name: "commit-style",
      kind: "preference",
    });
    if (!("reason" in r)) {
      expect(r.text).toBe(
        "Never add Co-Authored-By or AI attribution lines to commits. Always bump the module bugfix version in the same commit.",
      );
      expect(r.reviewBy).toBeUndefined();
    }
  });

  it("user and reference files become facts", () => {
    for (const type of ["user", "reference"]) {
      const r = parseMemoryFile(
        src("m.md", `---\nmetadata:\n  type: ${type}\n---\n\nA fact.\n`),
      );
      expect(r).toMatchObject({ kind: "fact" });
      expect("reason" in r).toBe(false);
    }
  });

  it("a project file becomes a fact with a review_by date", () => {
    const r = parseMemoryFile(src("p.md", PROJECT), {
      reviewAfterMs: 60 * 86_400_000,
      now: new Date("2026-12-05T00:00:00Z"),
    });
    expect(r).toMatchObject({ kind: "fact", reviewBy: "2027-02-03" });
    if (!("reason" in r)) expect(r.text).toContain("rpi5.local");
  });

  it("the body is cut to 300 characters", () => {
    const long = `---\nmetadata:\n  type: user\n---\n\n${"x".repeat(400)}\n`;
    const r = parseMemoryFile(src("long.md", long));
    expect("reason" in r).toBe(false);
    if (!("reason" in r)) expect(r.text).toHaveLength(MEMORY_TEXT_MAX);
  });

  it("a file with no frontmatter is skipped with a line that names it", () => {
    const r = parseMemoryFile(src("plain.md", "# just notes\n\nsome text\n"));
    expect(r).toEqual({ file: "plain.md", reason: "no frontmatter" });
  });

  it("an unknown metadata.type is skipped, named", () => {
    const r = parseMemoryFile(src("odd.md", "---\nmetadata:\n  type: weird\n---\n\nbody\n"));
    expect(r).toMatchObject({ file: "odd.md" });
    expect("reason" in r && r.reason).toContain("weird");
  });
});

describe("planMemoryImport (TE-0588)", () => {
  it("one feedback and one project file give two proposals and no skips", () => {
    const plan = planMemoryImport(
      [src("a.md", FEEDBACK), src("b.md", PROJECT)],
      { reviewAfterMs: 60 * 86_400_000, now: new Date("2026-12-05T00:00:00Z") },
    );
    expect(plan.proposals).toHaveLength(2);
    expect(plan.proposals.map((p) => p.kind)).toEqual(["preference", "fact"]);
    expect(plan.skipped).toHaveLength(0);
  });
});
