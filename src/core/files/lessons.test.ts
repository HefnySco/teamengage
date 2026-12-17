import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TEAM_LESSON_DOMAIN,
  appendLesson,
  appendLessonCorrection,
  appendLessonMemory,
  appendLessonScope,
  appendLessonSelector,
  lessonRecords,
  lessonScopeSuffix,
  lessonSelectorSuffix,
  lessonKey,
  lessonSimilarity,
  lessonTextOf,
  lessonWordSet,
  liveLessonEntries,
  liveLessonLine,
  memoryTextKey,
  mergePendingLessonRepeat,
  parseLessonMemory,
  parseLessonScope,
  parseLessonSelector,
  pendingLessons,
  readLessons,
  recordPendingLesson,
  removeLesson,
  stripLessonSelector,
  updateLesson,
} from "./lessons.js";
import { correctionBody } from "./records.js";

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
    expect(file).toContain("(for kind:preference; roles:[planner]; models:[opus])");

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

describe("the unified scope selector (TE-0605 / RL1)", () => {
  it("the two legacy suffix forms read byte-identical with the same meaning", async () => {
    const file = join(dir, "lessons", "selector-legacy.md");
    mkdirSync(join(dir, "lessons"), { recursive: true });
    const before = [
      "# lessons — #selector-legacy",
      "",
      "- 2026-01-01 old@host#1 — app and machine bound (for apps:alpha,beta; machines:m-1)",
      "- 2026-01-02 old@host#1 — a planner preference (kind:preference; roles:[planner]; models:[opus]; kinds:[devin])",
      "- 2026-01-03 old@host#1 — prose stays (for example) and (kind: fast)",
      "",
    ].join("\n");
    writeFileSync(file, before);
    expect(readFileSync(file, "utf8")).toBe(before);

    const recs = await lessonRecords(dir, "selector-legacy");
    expect(recs).toHaveLength(3);
    expect(recs[0].fields.scope).toEqual({ apps: ["alpha", "beta"], machines: ["m-1"] });
    expect(recs[1].fields.kind).toBe("preference");
    expect(recs[1].fields.audience).toEqual({
      roles: ["planner"],
      models: ["opus"],
      kinds: ["devin"],
    });
    expect(recs[1].fields.scope).toEqual({
      roles: ["planner"],
      models: ["opus"],
      kinds: ["devin"],
    });
    // prose parentheticals are not selectors — no scope, kind lesson
    expect(recs[2].fields.scope).toBeUndefined();
    expect(recs[2].fields.kind).toBe("lesson");
    expect((await liveLessonEntries(dir, "selector-legacy")).map((e) => liveLessonLine(e.rec))[2])
      .toContain("(for example)");
  });

  it("parsers read both forms to the same selector", () => {
    const legacyScope = "note (for apps:a,b; machines:m)";
    const legacyMemory = "note (kind:preference; roles:[planner]; models:[opus]; kinds:[devin])";
    expect(parseLessonScope(legacyScope)).toEqual({ apps: ["a", "b"], machines: ["m"] });
    expect(parseLessonMemory(legacyMemory)).toEqual({
      kind: "preference",
      audience: { roles: ["planner"], models: ["opus"], kinds: ["devin"] },
    });
    // the same selector in the one new shape
    const unified =
      "note (for kind:preference; apps:[a,b]; machines:[m]; roles:[planner]; models:[opus]; kinds:[devin])";
    expect(parseLessonSelector(unified)).toEqual({
      kind: "preference",
      scope: {
        apps: ["a", "b"],
        machines: ["m"],
        roles: ["planner"],
        models: ["opus"],
        kinds: ["devin"],
      },
    });
    expect(parseLessonMemory(unified)).toEqual(parseLessonMemory(legacyMemory));
    expect(parseLessonScope(unified)).toEqual({
      apps: ["a", "b"],
      machines: ["m"],
      roles: ["planner"],
      models: ["opus"],
      kinds: ["devin"],
    });
  });

  it("the writer emits the one selector shape and it round-trips", () => {
    const sel = {
      kind: "preference",
      scope: {
        repos: ["droneengage_*"],
        paths: ["**/*.hpp"],
        domains: ["web"],
        apps: ["selfapp"],
        machines: ["m1"],
        roles: ["planner"],
        models: ["opus"],
        kinds: ["devin"],
      },
    };
    const suffix = lessonSelectorSuffix(sel);
    expect(suffix).toBe(
      " (for kind:preference; repos:[droneengage_*]; paths:[**/*.hpp]; domains:[web]; apps:[selfapp]; machines:[m1]; roles:[planner]; models:[opus]; kinds:[devin])",
    );
    expect(parseLessonSelector(`note${suffix}`)).toEqual(sel);
    expect(stripLessonSelector(`note${suffix}`)).toBe("note");
    // scope-only and memory-only writers share the same shape
    expect(lessonScopeSuffix({ apps: ["a"], machines: ["m"] })).toBe(" (for apps:[a]; machines:[m])");
    expect(parseLessonScope(`note (for apps:[a]; machines:[m])`)).toEqual({
      apps: ["a"],
      machines: ["m"],
    });
  });

  it("appending merges per axis and preserves kind", () => {
    const scoped = appendLessonScope("note", { apps: ["selfapp"] });
    expect(scoped).toBe("note (for apps:[selfapp])");
    const withRoles = appendLessonSelector(scoped, {
      scope: { roles: ["planner"] },
    });
    expect(withRoles).toBe("note (for apps:[selfapp]; roles:[planner])");
    // the memory append keeps the item axes and replaces the audience axes
    const remembered = appendLessonMemory(withRoles, {
      kind: "fact",
      audience: { models: ["opus"] },
    });
    expect(remembered).toBe("note (for kind:fact; apps:[selfapp]; models:[opus])");
    expect(parseLessonMemory(remembered)).toEqual({
      kind: "fact",
      audience: { models: ["opus"] },
    });
  });

  it("a supersede keeps the record id", async () => {
    await appendLesson(
      dir,
      "sup-id",
      "agent-sup@test#1",
      "the old wrong lesson",
      "2026-12-06T01:00:00Z",
    );
    const before = (await liveLessonEntries(dir, "sup-id"))[0].rec;
    const body = correctionBody(
      "the old wrong lesson",
      "the corrected lesson",
      undefined,
      "test",
      "2026-12-06T02:00:00Z",
    );
    await appendLessonCorrection(dir, "sup-id", body, {
      at: "2026-12-06T02:00:00Z",
      actor: { session: "agent-fix@test#2", machine: "test" },
    });
    const after = (await liveLessonEntries(dir, "sup-id"))[0].rec;
    expect(after.id).toBe(before.id);
    expect(after.id).toMatch(/^lesson:1$/);
    expect(liveLessonLine(after)).toContain("the corrected lesson");
  });
});

describe("near-duplicate similarity and pending merge (TE-0774)", () => {
  it("lessonWordSet normalizes case and punctuation; a selector suffix never reaches it", () => {
    expect(lessonWordSet("Always run TE verify --ws!")).toEqual(
      new Set(["always", "run", "te", "verify", "ws"]),
    );
    expect(lessonWordSet("note text (for kind:fact; apps:[a])")).toEqual(
      new Set(["note", "text"]),
    );
  });

  it("lessonSimilarity is Jaccard over the word sets", () => {
    expect(lessonSimilarity("same words here", "same words here")).toBe(1);
    expect(lessonSimilarity("alpha beta", "gamma delta")).toBe(0);
    // 7 shared of 10 union
    expect(
      lessonSimilarity(
        "always run npm run parity before you submit the work",
        "always run npm run parity before submitting the work",
      ),
    ).toBeCloseTo(0.7);
    // ~0.56 — under the 0.6 default
    expect(
      lessonSimilarity(
        "review the diff before you approve the change",
        "review the diff carefully before approving the change",
      ),
    ).toBeCloseTo(5 / 9);
  });

  it("mergePendingLessonRepeat raises the count and keeps session and source", async () => {
    const n = await recordPendingLesson(dir, {
      domain: "merge-unit",
      text: "a pending proposal",
      by: "first@x#1",
      at: "2026-12-15T00:00:00Z",
      source: "LM-1",
    });
    const p = await mergePendingLessonRepeat(
      dir,
      n,
      { session: "second@x#2", source: "LM-2" },
      "2026-12-15T01:00:00Z",
    );
    expect(p?.repeats).toBe(1);
    expect(p?.sessions).toEqual(["second@x#2"]);
    expect(p?.sources).toEqual(["LM-2"]);
    expect(p?.at).toBe("2026-12-15T01:00:00Z");
    // the proposal's own source is not duplicated into sources
    const again = await mergePendingLessonRepeat(
      dir,
      n,
      { session: "third@x#3", source: "lm-1" },
      "2026-12-15T02:00:00Z",
    );
    expect(again?.repeats).toBe(2);
    expect(again?.sources).toEqual(["LM-2"]);
    expect((await pendingLessons(dir)).find((x) => x.n === n)?.repeats).toBe(2);
  });
});

describe("lesson text with internal em-dashes (TEO-0002)", () => {
  const stored =
    "- 2026-12-17 agent@test#1 — Before submit, run git show — declare it — keep the reason";
  const full = "Before submit, run git show — declare it — keep the reason";

  it("lessonTextOf strips only the date+session prefix", () => {
    expect(lessonTextOf(stored)).toBe(full);
  });

  it("duplicate and similarity keys compare the full text", () => {
    expect(memoryTextKey(lessonTextOf(stored))).toBe(memoryTextKey(full));
    expect(lessonSimilarity(full, lessonTextOf(stored))).toBe(1);
  });

  it("lessonKey compares the full text — same tail clause is not a duplicate", () => {
    expect(lessonKey(stored)).toBe(lessonKey(full));
    const other =
      "- 2026-12-17 agent@test#1 — a different rule — keep the reason";
    expect(lessonKey(other)).not.toBe(lessonKey(stored));
  });

  it("updateLesson rewrites the line with the full text", async () => {
    await appendLesson(dir, "emdash-merge", "agent@test#1", full, "2026-12-17T00:00:00Z");
    await updateLesson(dir, "emdash-merge", 1, "agent@test#2", "2026-12-17T01:00:00Z");
    const lines = await readLessons(dir, "emdash-merge");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(full);
  });
});
