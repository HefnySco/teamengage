import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import { FakeClock } from "../src/core/clock/clock.js";
import {
  appendCorrectionToDoc,
  correctionOf,
  liveDecisionTitle,
  liveBody,
  liveRecords,
  readRecords,
  recordOfDecision,
  recordView,
  stripTrailer,
} from "../src/core/files/records.js";
import { parseItemFile, parseMarkdown } from "../src/core/files/markdown.js";
import { appendLesson, liveLessons, lessonRecords } from "../src/core/files/lessons.js";
import { DecisionMeta, type DecisionDoc } from "../src/core/model/decision.js";

/**
 * TE-0388 / K4: supersede works for every declared record stream — a
 * section stream's `## ` section, a decision's `## Corrections`, a
 * domain's lessons file. The old record stays stored and loads marked
 * superseded; readers show the live value. A stream the pack marks
 * `correctable: false` refuses.
 */

let home: string;
let plans: string;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let clock: FakeClock;

function item(id: string, body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: in_review\nversion: 1\ndomains: [teamengage]\n---\n\n${body}`,
  );
}

function sectionOf(id: string, heading: string): string {
  const file = join(plans, "items", id.split("-")[0], `${id}.md`);
  const doc = parseItemFile(readFileSync(file, "utf8"), file);
  return doc.sections.find((s) => s.heading === heading)?.body ?? "";
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-supersede-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\ndomains:\n  teamengage: {}\n",
  );

  item(
    "WS-0004",
    "## Summary\nx\n\n## Evidence\n- commit deadbeef\n- verified: lint — passed\n\n## Log\n- 2026-11-20T09:00:00Z a@test#0001 claimed the item\n\n## Review\n- 2026-11-21T10:00:00Z rev@test#0002 ok — first pass\n\n## Handoff\n- state: half done\n",
  );
  item("WS-0005", "## Summary\nx\n\n## Log\n- 2026-11-20T09:00:00Z a@test#0001 did the thing\n");

  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "decisions", "D-0400.md"),
    `---\nid: D-0400\ntitle: "use the cache"\nitem: WS-0004\ndecided_by: human\nmachine: test\ncreated: 2026-11-01\nversion: 1\n---\n\n## Question\nSee WS-0004.\n\n## Answer\nuse the cache\n`,
  );
  writeFileSync(
    join(plans, "decisions", "D-0401.md"),
    `---\nid: D-0401\ntitle: "Widen Touches (4 files)"\nitem: WS-0004\ndecided_by: human\nmachine: test\ncreated: 2026-11-01\nversion: 1\n---\n\n## Question\nSee WS-0004.\n\n## Answer\nWiden Touches (4 files)\n`,
  );

  mkdirSync(join(plans, "lessons"), { recursive: true });
  writeFileSync(
    join(plans, "lessons", "teamengage.md"),
    "# lessons — #teamengage\n\n- 2026-11-01 a@test#0001 — always run typecheck first\n",
  );

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock("2026-12-01T10:00:00Z");
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("correction records — the derived mark", () => {
  it("a supersedes line parses as a correction", () => {
    const c = correctionOf(
      '- supersedes "did the thing" → did the other thing — typo (a@test#0001, 2026-12-01 10:00)',
    );
    expect(c).toEqual({
      of: "did the thing",
      correct: "did the other thing",
      reason: "typo",
    });
  });

  it("readRecords marks the named record superseded and the correction record", () => {
    const text =
      "- 2026-11-20T09:00:00Z a@test#0001 did the thing\n" +
      '- supersedes "did the thing" → did the other thing (a@test#0001, 2026-12-01 10:00)\n';
    const recs = readRecords("log", text, "WS-0005");
    expect(recs).toHaveLength(2);
    expect(recs[0].fields.superseded).toBe(true);
    expect(recs[0].fields.live).toBe("did the other thing");
    expect(recs[0].fields.corrections).toBe(1);
    expect(recs[1].fields.correction).toBe(true);
    expect(recs[1].fields.supersedes_id).toBe(recs[0].id);
    // the live view folds the matched correction and shows the live value
    const live = liveRecords("log", text, "WS-0005");
    expect(live).toHaveLength(1);
    expect(liveBody(live[0])).toContain("did the other thing");
    expect(recordView("log", text, "WS-0005")).toContain("(1 correction)");
    expect(recordView("log", text, "WS-0005")).not.toContain("supersedes");
  });

  it("an unmatched correction stays visible on its own", () => {
    const text = '- supersedes "nothing stored" → x (a@test#0001, 2026-12-01 10:00)\n';
    const recs = readRecords("log", text);
    expect(recs[0].fields.correction).toBe(true);
    expect(recs[0].fields.supersedes_id).toBeUndefined();
    expect(liveRecords("log", text)).toHaveLength(1);
  });

  it("a corrected record value that contains $& splices literally", () => {
    const text =
      "- use the cache\n" +
      '- supersedes "cache" → $& store (a@t, 2026-12-01 10:00)\n';
    const [orig] = readRecords("log", text);
    expect(liveBody(orig)).toBe("- use the $& store");
  });

  it("a chain of corrections reports the final live value and the count", () => {
    const text =
      "- did the thing\n" +
      '- supersedes "did the thing" → did the other thing (a@t, 2026-12-01 10:00)\n' +
      '- supersedes "did the other thing" → did the final thing (a@t, 2026-12-01 10:01)\n';
    const [orig] = readRecords("log", text);
    expect(orig.fields.live).toBe("did the final thing");
    expect(orig.fields.corrections).toBe(2);
    expect(liveRecords("log", text)).toHaveLength(1);
  });
});

describe("appendCorrectionToDoc — the file-per-key shape", () => {
  const file = `---\nid: D-1\n---\n\n## Question\nq\n\n## Answer\na\n`;

  it("creates ## Corrections at the end of file", () => {
    const out = appendCorrectionToDoc(file, "- corr one");
    expect(out).toContain("## Corrections\n- corr one\n");
    expect(out.indexOf("## Answer")).toBeLessThan(out.indexOf("## Corrections"));
  });

  it("appends under an existing ## Corrections", () => {
    const out = appendCorrectionToDoc(file + "\n## Corrections\n- corr one\n", "- corr two");
    expect(out).toContain("## Corrections\n- corr one\n- corr two\n");
  });
});

describe("recordOfDecision — a corrected decision loads marked", () => {
  it("fields carry superseded + live from its ## Corrections", () => {
    const doc = parseMarkdown(
      appendCorrectionToDoc(
        `---\nid: D-9\ntitle: "keep the cache"\nitem: WS-1\ndecided_by: human\ncreated: 2026-11-01\n---\n\n## Answer\nkeep the cache\n`,
        '- supersedes "keep the cache" → drop the cache — perf (a@test#0001, 2026-12-01 10:00) <!-- te:rec 2026-12-01T10:00:00Z a@test#0001 test record:decision:D-9 -->',
      ),
      DecisionMeta,
      "x",
    ) as DecisionDoc;
    const rec = recordOfDecision(doc);
    expect(rec.fields.superseded).toBe(true);
    expect(rec.fields.live).toBe("drop the cache");
    expect(rec.fields.corrections).toBe(1);
  });
});

describe("liveDecisionTitle — a correction splices into the title", () => {
  const mkChain = (title: string, corrections: [string, string][]) => {
    let text = `---\nid: D-9\ntitle: "${title}"\nitem: WS-1\ndecided_by: human\ncreated: 2026-11-01\n---\n\n## Answer\nyes\n`;
    for (const [i, [quote, fix]] of corrections.entries()) {
      text = appendCorrectionToDoc(
        text,
        `- supersedes "${quote}" → ${fix} — fix (a@test#0001, 2026-12-01 10:0${i}) <!-- te:rec 2026-12-01T10:0${i}:00Z a@test#0001 test record:decision:D-9 -->`,
      );
    }
    return parseMarkdown(text, DecisionMeta, "x") as DecisionDoc;
  };
  const mk = (title: string, quote: string, fix: string) => mkChain(title, [[quote, fix]]);

  it("a quote inside the title replaces only that part", () => {
    expect(liveDecisionTitle(mk("Widen Touches (4 files)", "4 files", "5 files"))).toBe(
      "Widen Touches (5 files)",
    );
  });

  it("a quote that is not in the title leaves the title as stored", () => {
    expect(liveDecisionTitle(mk("Widen Touches (4 files)", "nothing here", "5 files"))).toBe(
      "Widen Touches (4 files)",
    );
  });

  it("a chain of corrections shows the last corrected value in the title", () => {
    const doc = mkChain("Widen Touches (4 files)", [
      ["4 files", "5 files"],
      ["5 files", "6 files"],
    ]);
    expect(recordOfDecision(doc).fields.of).toBe("4 files");
    expect(recordOfDecision(doc).fields.live).toBe("6 files");
    expect(liveDecisionTitle(doc)).toBe("Widen Touches (6 files)");
  });

  it("a corrected value that contains $& stays literal", () => {
    expect(liveDecisionTitle(mk("Widen Touches (4 files)", "4 files", "5 files $&"))).toBe(
      "Widen Touches (5 files $&)",
    );
  });
});

describe("supersede — the declared streams", () => {
  it("no stream → the evidence shape is byte-identical (characterization)", async () => {
    const s = sessions.hello("corr-evidence");
    await ops.supersede("WS-0004", s, {
      line: "commit deadbeef",
      correct: "commit cafe1234",
      reason: "wrong sha",
    });
    const body = readFileSync(join(plans, "items", "WS", "WS-0004.md"), "utf8");
    expect(body).toMatch(
      /## Evidence\n[\s\S]*- supersedes "commit deadbeef" → commit cafe1234 — wrong sha \(corr-evidence@test#[0-9a-f]{4}, 2026-12-01 10:00\)/,
    );
    expect(body).toMatch(/## Log[\s\S]*superseded an Evidence line/);
  });

  it("stream log → the correction lands under ## Log and marks the record", async () => {
    const s = sessions.hello("corr-log");
    await ops.supersede("WS-0005", s, {
      stream: "log",
      line: "did the thing",
      correct: "did the other thing",
    });
    const body = sectionOf("WS-0005", "Log");
    // the old line stays; the correction names it; the audit line is logged
    expect(body).toContain("did the thing");
    expect(stripTrailer(body)).toContain(
      '- supersedes "did the thing" → did the other thing (corr-log@test#',
    );
    expect(body).toContain("superseded a Log line");
    const recs = readRecords("log", body, "WS-0005");
    const orig = recs.find((r) => r.body.includes("did the thing") && !r.fields.correction);
    expect(orig?.fields.superseded).toBe(true);
    expect(orig?.fields.live).toBe("did the other thing");
  });

  it("stream review → the correction lands under ## Review", async () => {
    const s = sessions.hello("corr-rev");
    await ops.supersede("WS-0004", s, {
      stream: "review",
      line: "ok — first pass",
      correct: "issues — first pass",
      reason: "misread the diff",
    });
    const body = sectionOf("WS-0004", "Review");
    expect(stripTrailer(body)).toContain(
      '- supersedes "ok — first pass" → issues — first pass — misread the diff (corr-rev@test#',
    );
    const recs = readRecords("review", body, "WS-0004");
    expect(recs.find((r) => r.fields.correction)?.fields.supersedes_id).toBeDefined();
  });

  it("stream handoff → the correction lands under ## Handoff", async () => {
    const s = sessions.hello("corr-hand");
    await ops.supersede("WS-0004", s, {
      stream: "handoff",
      line: "state: half done",
      correct: "state: fully done",
    });
    expect(stripTrailer(sectionOf("WS-0004", "Handoff"))).toContain(
      '- supersedes "state: half done" → state: fully done (corr-hand@test#',
    );
  });

  it("stream decision → the correction lands under ## Corrections; brief shows the live title", async () => {
    const s = sessions.hello("corr-dec");
    await ops.supersede("D-0400", s, {
      stream: "decision",
      line: "use the cache",
      correct: "drop the cache",
      reason: "perf",
    });
    const file = readFileSync(join(plans, "decisions", "D-0400.md"), "utf8");
    expect(file).toContain("## Corrections");
    expect(file).toContain(
      '- supersedes "use the cache" → drop the cache — perf (corr-dec@test#',
    );
    expect(file).toContain("<!-- te:rec");
    // the old answer stays stored
    expect(file).toContain("## Answer\nuse the cache");
    const b = await ops.brief("WS-0004");
    const d = b.decisions.find((x) => x.meta.id === "D-0400");
    expect(d?.meta.title).toBe("drop the cache");
    // WS-0005's brief lists it as a domain decision (same #teamengage
    // domain, not on its own decisions list) — live title there too
    const b5 = await ops.brief("WS-0005");
    expect(b5.domain_decisions.find((x) => x.id === "D-0400")?.title).toBe("drop the cache");
  });

  it("two chained corrections on a decision title show the last value in brief", async () => {
    const s = sessions.hello("corr-dec-chain");
    await ops.supersede("D-0401", s, {
      stream: "decision",
      line: "4 files",
      correct: "5 files",
    });
    await ops.supersede("D-0401", s, {
      stream: "decision",
      line: "5 files",
      correct: "6 files",
    });
    const b = await ops.brief("WS-0004");
    expect(b.decisions.find((x) => x.meta.id === "D-0401")?.meta.title).toBe(
      "Widen Touches (6 files)",
    );
  });

  it("stream lesson → the correction lands in lessons/<domain>.md; live lessons show the value", async () => {
    const s = sessions.hello("corr-lesson");
    await appendLesson(plans, "teamengage", "a@test#0001", "keep tests hermetic", "2026-11-02T00:00:00Z", {
      machine: "test",
    });
    await ops.supersede("#teamengage", s, {
      stream: "lesson",
      line: "always run typecheck first",
      correct: "run lint first",
      reason: "the linter covers it",
    });
    const file = readFileSync(join(plans, "lessons", "teamengage.md"), "utf8");
    expect(file).toContain("always run typecheck first");
    expect(file).toContain(
      'supersedes "always run typecheck first" → run lint first — the linter covers it (corr-lesson@test#',
    );
    const recs = await lessonRecords(plans, "teamengage");
    const orig = recs.find((r) => r.body.includes("always run typecheck first") && !r.fields.correction);
    expect(orig?.fields.superseded).toBe(true);
    const live = await liveLessons(plans, "teamengage");
    expect(live.find((l) => l.includes("run lint first"))).toBeDefined();
    expect(live.some((l) => l.includes("(1 correction)"))).toBe(true);
    expect(live.some((l) => l.includes("supersedes"))).toBe(false);
    // brief's lessons list is the same live view
    const brief = await ops.lessonsFor(["teamengage"]);
    expect(brief.some((l) => l.includes("run lint first"))).toBe(true);
  });

  it("a stream the pack marks correctable: false refuses", async () => {
    const s = sessions.hello("corr-refuse");
    for (const stream of ["event", "verify", "message", "verify_log", "transcript"]) {
      await expect(
        ops.supersede("WS-0004", s, { stream, line: "x", correct: "y" }),
      ).rejects.toThrow(/takes no corrections/);
    }
  });

  it("an unknown stream refuses", async () => {
    const s = sessions.hello("corr-unknown");
    await expect(
      ops.supersede("WS-0004", s, { stream: "bogus", line: "x", correct: "y" }),
    ).rejects.toThrow(/unknown record stream/);
  });

  it("a lesson supersede on a missing domain refuses", async () => {
    const s = sessions.hello("corr-nolesson");
    await expect(
      ops.supersede("#nosuchdomain", s, { stream: "lesson", line: "x", correct: "y" }),
    ).rejects.toThrow(/no lessons file/);
  });

  it("a decision supersede on a missing id refuses", async () => {
    const s = sessions.hello("corr-nodec");
    await expect(
      ops.supersede("D-9999", s, { stream: "decision", line: "x", correct: "y" }),
    ).rejects.toThrow(/no decision/);
  });
});

describe("brief shows a record's actor and basis (TE-0387)", () => {
  it("a lesson line gains the machine and basis its text does not spell", async () => {
    await appendLesson(
      plans,
      "teamengage",
      "human",
      "write the assertion before the fix",
      "2026-11-04T00:00:00Z",
      { machine: "test", basis: { kind: "item", ref: "WS-0005" } },
    );
    const live = await liveLessons(plans, "teamengage");
    const line = live.find((l) => l.includes("write the assertion before the fix"))!;
    // the line already shows <date> <session>; the trailer adds the rest
    expect(line).toContain("on test");
    expect(line).toContain("of WS-0005");
    expect(line).not.toContain("<!--");
  });

  it("a brief decision line carries its provenance on the item and the domain lists", async () => {
    const b = await ops.brief("WS-0004");
    const d = b.decisions.find((x) => x.meta.id === "D-0400")!;
    expect(d.provenance).toContain("by human@test");
    expect(d.provenance).toContain("of WS-0004");
    const b5 = await ops.brief("WS-0005");
    const dd = b5.domain_decisions.find((x) => x.id === "D-0400")!;
    expect(dd.provenance).toContain("of WS-0004");
  });
});
