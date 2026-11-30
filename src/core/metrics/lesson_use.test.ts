import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Index } from "../index/index.js";
import { validate } from "../validate/validate.js";
import type { ObservedValue } from "../observed/observed.js";
import type { LessonShownValue } from "../observed/lesson_shown.js";
import { deriveMetrics } from "./metrics.js";
import { deriveLessonUse } from "./lesson_use.js";

/**
 * TE-0429: the te metrics lessons table joins the local shown counters
 * with the items' bounce stats, and validate reports a lesson no brief
 * showed inside lesson_unused_after as info (0 disables it).
 */

const day = 86_400_000;
const now = Date.parse("2026-12-01T00:00:00Z");

const obs = (value: LessonShownValue, at: string): ObservedValue<LessonShownValue> => ({
  value,
  observed_at: at,
});

describe("deriveLessonUse", () => {
  it("joins shown counters with the bounce rate of the items that saw a lesson", () => {
    // WS-0001: one submit + one issues verdict → 100% bounce; WS-0002: clean
    const stats = deriveMetrics([
      { ts: "2026-11-20T00:00:00Z", action: "submit", item: "WS-0001", actor: "a@m#1" },
      { ts: "2026-11-20T01:00:00Z", action: "review", item: "WS-0001", actor: "b@m#2", note: "issues" },
      { ts: "2026-11-21T00:00:00Z", action: "submit", item: "WS-0002", actor: "a@m#1" },
      { ts: "2026-11-21T01:00:00Z", action: "accept", item: "WS-0002", actor: "human" },
    ]);
    const shown = new Map<string, ObservedValue<LessonShownValue>>([
      [
        "teamengage#3",
        obs(
          { shown: 2, sessions: ["s1", "s2"], items: ["WS-0001", "WS-0002"] },
          "2026-11-28T00:00:00Z",
        ),
      ],
    ]);
    const rows = deriveLessonUse(["#teamengage:3", "#teamengage:7"], shown, stats);
    const seen = rows.find((r) => r.ref === "#teamengage:3")!;
    expect(seen.shown).toBe(2);
    expect(seen.last_shown).toBe("2026-11-28");
    expect(seen.items).toBe(2);
    expect(seen.bounce_rate).toBe(0.5);
    // a lesson never shown sorts first — the table answers "who sees it"
    const unseen = rows.find((r) => r.ref === "#teamengage:7")!;
    expect(unseen.shown).toBe(0);
    expect(unseen.last_shown).toBeUndefined();
    expect(rows[0].ref).toBe("#teamengage:7");
  });
});

describe("unused_lesson finding", () => {
  let dir: string;
  let plans: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "te-lsn-val-"));
    plans = join(dir, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    writeFileSync(
      join(plans, "items", "WS", "WS-0001.md"),
      "---\nid: WS-0001\ntype: task\ntitle: one\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n",
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const lessons = [
    { ref: "#teamengage:3", at: now - 90 * day, text: "kill the stale daemon", path: "lessons/teamengage.md" },
    { ref: "#teamengage:7", at: now - 10 * day, text: "a fresh lesson", path: "lessons/teamengage.md" },
  ];

  it("reports a lesson no brief showed inside lesson_unused_after as info, with the fix", async () => {
    const idx = await Index.load(plans);
    const findings = validate(idx, {
      now,
      lessons,
      lessonUse: new Map(),
      lessonUnusedAfterMs: 60 * day,
    });
    const unused = findings.filter((f) => f.kind === "unused_lesson");
    expect(unused).toHaveLength(1);
    expect(unused[0].severity).toBe("info");
    expect(unused[0].fix).toBe("drop #teamengage:3 or bind it to an app");
    expect(unused[0].message).toContain("#teamengage:3");
  });

  it("a recent last-shown or a young lesson clears the finding", async () => {
    const idx = await Index.load(plans);
    const findings = validate(idx, {
      now,
      lessons,
      // #teamengage:3 was shown 10d ago — inside the window
      lessonUse: new Map([["#teamengage:3", { shown: 4, at: now - 10 * day }]]),
      lessonUnusedAfterMs: 60 * day,
    });
    expect(findings.filter((f) => f.kind === "unused_lesson")).toHaveLength(0);
  });

  it("lesson_unused_after 0 turns the finding off", async () => {
    const idx = await Index.load(plans);
    const findings = validate(idx, {
      now,
      lessons,
      lessonUse: new Map(),
      lessonUnusedAfterMs: 0,
    });
    expect(findings.filter((f) => f.kind === "unused_lesson")).toHaveLength(0);
  });
});
