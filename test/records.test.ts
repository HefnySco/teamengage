import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Record as KernelRecord } from "../src/core/model/record.js";
import {
  appendRecord,
  appendRecordFile,
  readRecords,
  recordOfDecision,
  recordView,
  sectionRecords,
  stripTrailer,
  streamOfSection,
  trailerOf,
} from "../src/core/files/records.js";
import { appendLog } from "../src/core/files/markdown.js";
import { parseItemFile } from "../src/core/files/markdown.js";
import type { DecisionDoc } from "../src/core/model/decision.js";

/**
 * TE-0387 (K4): the kernel record contract — one Record shape, one append
 * path, one typed read path for log / review / evidence / handoff /
 * lesson / decision.
 */

const here = dirname(fileURLToPath(import.meta.url));
const NOW = "2026-12-01T10:00:00Z";
const desk = { session: "devin@desk#aa01", machine: "desk" };

function doc(sections: { heading: string; body: string }[] = []) {
  return { sections: sections.map((s) => ({ ...s })) };
}

describe("the kernel Record shape", () => {
  it("validates a record from every declared stream", () => {
    const base = {
      id: "x:1",
      at: NOW,
      actor: desk,
      basis: { kind: "item", ref: "GL-0001" },
      body: "- something happened",
      fields: {},
    };
    for (const stream of ["log", "review", "evidence", "handoff", "lesson", "decision"]) {
      const rec = KernelRecord.parse({ ...base, stream });
      expect(rec.stream).toBe(stream);
      expect(rec.actor.session).toBe("devin@desk#aa01");
      expect(rec.actor.machine).toBe("desk");
      expect(rec.basis).toEqual({ kind: "item", ref: "GL-0001" });
    }
  });
});

describe("appendRecord — the one section-stream write", () => {
  it("lands a log line under ## Log with actor, machine and basis on the trailer", () => {
    const d = doc();
    appendLog(d, `- ${NOW} devin@desk#aa01 claimed the item`, {
      node: "GL-0001",
      at: NOW,
      actor: desk,
    });
    const body = d.sections.find((s) => s.heading === "Log")!.body;
    expect(stripTrailer(body.trimEnd())).toBe(`- ${NOW} devin@desk#aa01 claimed the item`);
    const t = trailerOf(body.trimEnd());
    expect(t).toMatchObject({
      at: NOW,
      session: "devin@desk#aa01",
      machine: "desk",
      basis: { kind: "item", ref: "GL-0001" },
    });
  });

  it("writes review, evidence and handoff into their declared sections", () => {
    const d = doc();
    for (const [stream, heading] of [
      ["review", "Review"],
      ["evidence", "Evidence"],
      ["handoff", "Handoff"],
    ] as const) {
      appendRecord(d, stream, `- ${NOW} claude@lap#bb02 did the thing`, {
        node: "GL-0001",
        at: NOW,
        actor: { session: "claude@lap#bb02", machine: "lap" },
      });
      const s = d.sections.find((x) => x.heading === heading);
      expect(s, `${stream} → ## ${heading}`).toBeDefined();
      expect(trailerOf(s!.body.trimEnd())?.machine).toBe("lap");
    }
  });
});

describe("readRecords — the one typed read", () => {
  it("parses pre-contract lines with basis unknown and never refuses", () => {
    const old = `- 2025-01-02T03:04:05Z claude@lap#bb02 claimed the item\n- 2025-01-02T04:00:00Z human moved status ready → in_progress\n  continuation line\n`;
    const recs = readRecords("log", old, "GL-0001");
    expect(recs).toHaveLength(2);
    expect(recs[0].at).toBe("2025-01-02T03:04:05Z");
    expect(recs[0].actor).toEqual({ session: "claude@lap#bb02", machine: "lap" });
    expect(recs[0].basis).toEqual({ kind: "unknown" });
    expect(recs[1].actor).toEqual({ session: "human", machine: "unknown" });
    expect(recs[1].body).toContain("continuation line");
    // a line with no readable prefix loads fully unknown — no throw
    const bare = readRecords("log", `- just text\n`);
    expect(bare[0].at).toBe("unknown");
    expect(bare[0].basis.kind).toBe("unknown");
  });

  it("round-trips a written record — trailer off the body, provenance on the record", () => {
    const d = doc();
    appendRecord(
      d,
      "evidence",
      `- verified: build — passed\n  https://example.test/log`,
      {
        node: "GL-0001",
        at: NOW,
        actor: desk,
        basis: { kind: "record", ref: "verify:GL-0001" },
      },
    );
    const stored = d.sections[0].body;
    const recs = readRecords("evidence", stored, "GL-0001");
    expect(recs).toHaveLength(1);
    const r = recs[0];
    expect(r.stream).toBe("evidence");
    expect(r.node).toBe("GL-0001");
    expect(r.at).toBe(NOW);
    expect(r.actor).toEqual(desk);
    expect(r.basis).toEqual({ kind: "record", ref: "verify:GL-0001" });
    expect(r.fields.check).toBe("build");
    expect(r.fields.passed).toBe(true);
    expect(r.body).not.toContain("te:rec");
  });

  it("reads a review's verdict field", () => {
    const recs = readRecords(
      "review",
      `- ${NOW} claude@lap#bb02 ok — submitted\n  checked the diff\n`,
      "GL-0001",
    );
    expect(recs[0].fields.verdict).toBe("ok");
  });
});

describe("lessons — the line-file stream", () => {
  it("appends through appendRecordFile and reads back with provenance", () => {
    const stored = appendRecordFile("lesson", "", {
      stream: "lesson",
      at: NOW,
      actor: desk,
      basis: { kind: "item", ref: "GL-0009" },
      body: "never trust a green check without reading the log",
      fields: { domain: "te" },
    });
    expect(stored).toBe(`- 2026-12-01 devin@desk#aa01 — never trust a green check without reading the log <!-- te:rec ${NOW} devin@desk#aa01 desk item:GL-0009 -->\n`);
    const recs = readRecords("lesson", stored);
    expect(recs[0].actor).toEqual(desk);
    expect(recs[0].basis).toEqual({ kind: "item", ref: "GL-0009" });
    expect(stripTrailer(recs[0].body)).toBe(recs[0].body);
  });
});

describe("decisions — the file record", () => {
  it("reads provenance off the frontmatter keys", () => {
    const d = {
      meta: {
        id: "D-0007",
        title: "use the record contract",
        item: "GL-0001",
        decided_by: "human",
        machine: "desk",
        created: "2026-12-01",
        version: 1,
      },
      sections: [{ heading: "Answer", body: "yes — one shape\n" }],
    } as unknown as DecisionDoc;
    const rec = recordOfDecision(d);
    expect(rec.stream).toBe("decision");
    expect(rec.node).toBe("GL-0001");
    expect(rec.actor).toEqual({ session: "human", machine: "desk" });
    expect(rec.basis).toEqual({ kind: "item", ref: "GL-0001" });
    expect(rec.at).toBe("2026-12-01");
  });
});

describe("continuation writes — the two-write review shape", () => {
  it("a `  findings:` write is never stamped — it belongs to the verdict record above", () => {
    const d = doc();
    const ctx = { node: "GL-0001", at: NOW, actor: desk };
    // the real machine.ts shape: one verdict write, then the findings block
    appendRecord(
      d,
      "review",
      `- ${NOW} claude@lap#bb02 issues — needs your call — the summary`,
      ctx,
    );
    appendRecord(d, "review", `  findings:\n  1. [must] fix it (file.ts)\n`, ctx);
    const body = d.sections[0].body;
    expect(body).not.toContain("findings: <!--");
    const recs = readRecords("review", body, "GL-0001");
    expect(recs).toHaveLength(1);
    expect(recs[0].body).toContain("findings:");
    expect(recs[0].body).not.toContain("te:rec");
    expect(recs[0].fields.verdict).toBe("issues");
    const view = recordView("review", body, "GL-0001");
    expect(view).not.toContain("<!--");
    expect(view).toContain("findings:");
    expect(view).toContain("of GL-0001");
  });

  it("a stored stray trailer on a continuation line never reaches the view", () => {
    // a write stamped before the record-start rule left a trailer inside
    // the record body — the read path strips it like the record's own
    const stored =
      `- ${NOW} claude@lap#bb02 issues — the summary <!-- te:rec ${NOW} claude@lap#bb02 lap item:GL-0001 -->\n` +
      `  findings: <!-- te:rec ${NOW} claude@lap#bb02 lap item:GL-0001 -->\n` +
      `  1. [must] fix it\n`;
    const recs = readRecords("review", stored, "GL-0001");
    expect(recs[0].body).not.toContain("te:rec");
    const view = recordView("review", stored, "GL-0001");
    expect(view).not.toContain("<!--");
    expect(view).toContain("findings:");
  });

  it("a write packing several records stamps each record-start line", () => {
    const d = doc();
    appendRecord(
      d,
      "evidence",
      `- commit repo@abc1234 the change\n- provides: a helper\n- tests: all green`,
      { node: "GL-0001", at: NOW, actor: desk },
    );
    const recs = readRecords("evidence", d.sections[0].body, "GL-0001");
    expect(recs).toHaveLength(3);
    for (const r of recs) {
      expect(r.actor).toEqual(desk);
      expect(r.basis).toEqual({ kind: "item", ref: "GL-0001" });
    }
    // a run sharing one provenance shows the suffix once — a bare line
    // reads as "same as above"
    const view = recordView("evidence", d.sections[0].body, "GL-0001");
    expect(view.match(/\(by /g)).toHaveLength(1);
  });
});

describe("recordView — the readable form", () => {
  it("shows the machine a bare-session line does not spell", () => {
    const view = recordView(
      "log",
      `- ${NOW} human reset dispatch state <!-- te:rec ${NOW} human desk item:GL-0001 -->\n`,
    );
    expect(view).toContain("on desk");
    expect(view).toContain("of GL-0001");
    expect(view).not.toContain("<!--");
  });

  it("shows the basis a stored line does not, and never the trailer", () => {
    const d = doc();
    appendRecord(d, "evidence", `- commit repo@abc1234 the change`, {
      node: "GL-0001",
      at: NOW,
      actor: desk,
      basis: { kind: "record", ref: "verify:GL-0001" },
    });
    const view = recordView("evidence", d.sections[0].body, "GL-0001");
    expect(view).toContain("by devin@desk#aa01");
    expect(view).toContain("of verify:GL-0001");
    expect(view).not.toContain("te:rec");
    expect(view).not.toContain("<!--");
  });

  it("leaves a pre-contract line untouched", () => {
    const view = recordView("log", `- 2025-01-02T03:04:05Z claude@lap#bb02 x\n`);
    expect(view).toBe("- 2025-01-02T03:04:05Z claude@lap#bb02 x");
  });
});

describe("stream declarations", () => {
  it("maps the record headings to their streams and nothing else", () => {
    expect(streamOfSection("Log")?.id).toBe("log");
    expect(streamOfSection("Review")?.id).toBe("review");
    expect(streamOfSection("Evidence")?.id).toBe("evidence");
    expect(streamOfSection("Handoff")?.id).toBe("handoff");
    expect(streamOfSection("Summary")).toBeUndefined();
  });
});

describe("pre-change records — the fixture", () => {
  it("loads every stored line with basis unknown and never an error", () => {
    const text = readFileSync(join(here, "fixtures", "pre-contract-item.md"), "utf8");
    const parsed = parseItemFile(text, "pre-contract-item.md");
    const recs = sectionRecords(parsed.sections, "GL-0099");
    // 3 log lines + 2 evidence lines + 1 review block — all parse, all unknown basis
    expect(recs.map((r) => r.stream)).toEqual([
      "log",
      "log",
      "log",
      "evidence",
      "evidence",
      "review",
    ]);
    for (const r of recs) {
      expect(() => KernelRecord.parse(r)).not.toThrow();
      expect(r.basis.kind).toBe("unknown");
      expect(r.body).not.toContain("te:rec");
    }
    // the prefix actor and time still read; the machine comes off the session id
    expect(recs[0].actor).toEqual({ session: "human", machine: "unknown" });
    expect(recs[1].actor.machine).toBe("mhefny-ThinkPad-T14-Gen-6");
    expect(recs[0].at).toBe("2026-11-29T15:13:57.061Z");
    // the review's findings block stays one record with its verdict line
    const review = recs.at(-1)!;
    expect(review.fields.verdict).toBe("ok");
    expect(review.body).toContain("findings:");
  });
});
