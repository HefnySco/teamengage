import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TEAM_LESSON_DOMAIN,
  appendLesson,
  lessonRecords,
  liveLessonEntries,
  liveLessonLine,
  readLessons,
  removeLesson,
} from "./lessons.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "te-lessons-"));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("shared lessons per domain (GL-0322)", () => {
  it("lesson with domain simulation adds one line to lessons/simulation.md", async () => {
    await appendLesson(
      dir,
      "simulation",
      "agent-x@host#1a2b",
      "the sim needs TE_HOME set",
      "2026-11-14T01:00:00Z",
    );
    const file = readFileSync(join(dir, "lessons", "simulation.md"), "utf8");
    expect(file).toContain("# lessons — #simulation");
    expect(file).toContain("- 2026-11-14 agent-x@host#1a2b — the sim needs TE_HOME set");
    expect(await readLessons(dir, "simulation")).toEqual([
      "2026-11-14 agent-x@host#1a2b — the sim needs TE_HOME set",
    ]);
  });

  it("appends keep order and fold multi-line text to one line", async () => {
    await appendLesson(
      dir,
      "simulation",
      "agent-y@host#9c",
      "line one\nline two",
      "2026-11-14T02:00:00Z",
    );
    const ls = await readLessons(dir, "simulation");
    expect(ls).toHaveLength(2);
    expect(ls[1]).toBe("2026-11-14 agent-y@host#9c — line one line two");
  });

  it("a missing domain file reads as empty", async () => {
    expect(await readLessons(dir, "nothing")).toEqual([]);
  });

  it("removeLesson drops the nth - line and returns it", async () => {
    expect(await removeLesson(dir, "simulation", 2)).toBe(
      "2026-11-14 agent-y@host#9c — line one line two",
    );
    expect(await readLessons(dir, "simulation")).toEqual([
      "2026-11-14 agent-x@host#1a2b — the sim needs TE_HOME set",
    ]);
    expect(await removeLesson(dir, "simulation", 5)).toBeNull();
    expect(await removeLesson(dir, "nothing", 1)).toBeNull();
  });
});

describe("lesson memory fields (TE-0583)", () => {
  it("kind and audience round-trip through the lesson record", async () => {
    await appendLesson(
      dir,
      "memory",
      "agent-mem@test#1",
      "Opus plans and designs; cheaper models code",
      "2026-12-05T03:00:00Z",
      { machine: "test" },
      { kind: "preference", audience: { roles: ["planner"], models: ["opus"] } },
    );
    const file = readFileSync(join(dir, "lessons", "memory.md"), "utf8");
    expect(file).toContain("(kind:preference; roles:[planner]; models:[opus])");

    const recs = await lessonRecords(dir, "memory");
    expect(recs).toHaveLength(1);
    expect(recs[0].fields.kind).toBe("preference");
    expect(recs[0].fields.audience).toEqual({ roles: ["planner"], models: ["opus"] });

    const live = (await liveLessonEntries(dir, "memory"))[0].rec;
    expect(live.fields.kind).toBe("preference");
    expect(liveLessonLine(live)).toBe(
      "2026-12-05 agent-mem@test#1 — Opus plans and designs; cheaper models code",
    );
  });

  it("an old lesson line reads kind lesson with an empty audience and stays byte-equal", async () => {
    const file = join(dir, "lessons", "legacy.md");
    mkdirSync(join(dir, "lessons"), { recursive: true });
    const before = "# lessons — #legacy\n\n- 2026-01-01 old@host#1 — a plain lesson\n";
    writeFileSync(file, before);
    const recs = await lessonRecords(dir, "legacy");
    expect(recs).toHaveLength(1);
    expect(recs[0].fields.kind).toBe("lesson");
    expect(recs[0].fields.audience).toEqual({});
    expect(readFileSync(file)).toEqual(Buffer.from(before));
  });

  it("prose parentheticals on an old line are not read as a memory suffix", async () => {
    const file = join(dir, "lessons", "legacy-prose.md");
    mkdirSync(join(dir, "lessons"), { recursive: true });
    writeFileSync(
      file,
      [
        "# lessons — #legacy-prose",
        "",
        "- 2026-01-01 old@host#1 — retry with backoff when the port is busy (kind: fast)",
        "- 2026-01-02 old@host#1 — ask the planner first (roles: planner)",
        "- 2026-01-03 old@host#1 — the reviewer signs off (roles:planner)",
        "- 2026-01-04 old@host#1 — note (kind:preference) mid-line stays text",
        "",
      ].join("\n"),
    );
    const recs = await lessonRecords(dir, "legacy-prose");
    expect(recs).toHaveLength(4);
    for (const rec of recs) {
      expect(rec.fields.kind).toBe("lesson");
      expect(rec.fields.audience).toEqual({});
    }
    const lines = (await liveLessonEntries(dir, "legacy-prose")).map((e) => liveLessonLine(e.rec));
    expect(lines[0]).toContain("(kind: fast)");
    expect(lines[1]).toContain("(roles: planner)");
    expect(lines[2]).toContain("(roles:planner)");
    expect(lines[3]).toContain("(kind:preference)");
    expect(lines[3]).toContain("mid-line stays text");
  });

  it("a domain-free memory is stored in lessons/_team.md and reads back", async () => {
    await appendLesson(
      dir,
      TEAM_LESSON_DOMAIN,
      "agent-team@test#1",
      "Opus plans and designs; cheaper models code",
      "2026-12-05T04:00:00Z",
      { machine: "test" },
      {
        kind: "preference",
        audience: { roles: ["planner"], models: ["opus"], kinds: ["devin"] },
      },
    );
    const file = readFileSync(join(dir, "lessons", "_team.md"), "utf8");
    expect(file).toContain("# lessons — #_team");
    expect(file).toContain("kinds:[devin]");
    const recs = await lessonRecords(dir, TEAM_LESSON_DOMAIN);
    expect(recs).toHaveLength(1);
    expect(recs[0].fields.domain).toBe("_team");
    expect(recs[0].fields.kind).toBe("preference");
    expect(recs[0].fields.audience).toEqual({
      roles: ["planner"],
      models: ["opus"],
      kinds: ["devin"],
    });
  });
});
