import { describe, it, expect } from "vitest";
import {
  parseItemFile,
  serializeMarkdown,
  appendLog,
  getSection,
  setSection,
  emitFrontmatter,
  normalizedItemText,
  parseChecks,
  renderChecks,
} from "./markdown.js";
import { ConflictMarkersError, ParseError } from "../model/errors.js";

const SAMPLE = `---
id: GL-0013
type: task
title: "Mission re-run resets sequence tracking"
status: in_progress
project: global
targets: ["@mavlink:src/mission/**", "@comm:src/**"]
depends_on: [GL-0012]
parent: DE-0003
priority: 2
version: 7
created: 2026-09-20
updated: 2026-10-08
---

## Summary
...technical description...

## Simple
plain english

## Acceptance
- [ ] second AUTO run fires

## Log
- 2026-10-08T09:12Z claude-code@desktop#a1f3 claimed
`;

describe("parse/serialize round-trip", () => {
  it("is byte-identical for an unmodified file", () => {
    const doc = parseItemFile(SAMPLE);
    expect(doc.meta.id).toBe("GL-0013");
    expect(doc.sections.map((s) => s.heading)).toEqual([
      "Summary",
      "Simple",
      "Acceptance",
      "Log",
    ]);
    expect(serializeMarkdown(doc)).toBe(SAMPLE);
  });

  it("round-trips CRLF files byte-identically", () => {
    const crlf = SAMPLE.replace(/\n/g, "\r\n");
    const doc = parseItemFile(crlf);
    expect(serializeMarkdown(doc)).toBe(crlf);
    appendLog(doc, "- 2026-10-08T10:00Z devin log line");
    const out = serializeMarkdown(doc);
    expect(out).toContain("\r\n");
    expect(out).not.toMatch(/(?<!\r)\n/);
    expect(out).toContain("devin log line\r\n");
  });

  it("round-trips empty body and unicode", () => {
    const text = "---\nid: TE-0001\ntype: epic\ntitle: \"café — ünïcodé 日本語\"\nstatus: draft\nversion: 1\n---\n";
    const doc = parseItemFile(text);
    expect(doc.sections).toEqual([]);
    expect(serializeMarkdown(doc)).toBe(text);
    expect(doc.meta.title).toContain("日本語");
  });

  it("rejects missing frontmatter and unterminated frontmatter", () => {
    expect(() => parseItemFile("no frontmatter\n")).toThrow(ParseError);
    expect(() => parseItemFile("---\nid: X\n")).toThrow(ParseError);
  });

  it("rejects files with conflict markers, never parses them", () => {
    const conflicted = SAMPLE.replace(
      "## Summary\n",
      "## Summary\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n",
    );
    expect(() => parseItemFile(conflicted, "x.md")).toThrow(ConflictMarkersError);
  });
});

describe("sections", () => {
  it("getSection / setSection / appendLog", () => {
    const doc = parseItemFile(SAMPLE);
    expect(getSection(doc, "summary")!.trimEnd()).toBe("...technical description...");
    setSection(doc, "Summary", "new body\n");
    expect(getSection(doc, "Summary")).toBe("new body\n");
    appendLog(doc, "- 2026-10-08T10:00Z devin submitted");
    expect(getSection(doc, "Log")).toContain("claimed\n- 2026-10-08T10:00Z devin submitted\n");
    // untouched sections serialize verbatim
    const out = serializeMarkdown(doc);
    expect(out).toContain("## Simple\nplain english\n");
  });

  it("appendLog creates the Log section when missing", () => {
    const text = "---\nid: TE-0002\ntype: task\ntitle: t\nstatus: draft\nversion: 1\n---\n\n## Summary\nx\n";
    const doc = parseItemFile(text);
    appendLog(doc, "- first");
    const out = serializeMarkdown(doc);
    expect(out).toContain("## Log\n- first\n");
    expect(out.indexOf("## Summary")).toBeLessThan(out.indexOf("## Log"));
  });

  it("appendLog only adds lines at the end of ## Log", () => {
    const doc = parseItemFile(SAMPLE);
    const before = getSection(doc, "Log")!;
    appendLog(doc, "- tail");
    expect(getSection(doc, "Log")).toBe(before + "- tail\n");
  });
});

describe("artifacts", () => {
  const WITH_ARTIFACTS = SAMPLE.replace(
    "## Log\n",
    `## Artifacts
- andruav/an0133-v2-sms.png — SMS tab mockup
- webclient/wc0001-map.png — map view, 3d #webclient #map3d
- andruav/an0133-phone.png — real phone number shot !sensitive

## Log\n`,
  );

  it("parses plain, #tagged and !sensitive lines into item.artifacts", () => {
    const doc = parseItemFile(WITH_ARTIFACTS);
    expect(doc.artifacts).toEqual([
      {
        path: "andruav/an0133-v2-sms.png",
        caption: "SMS tab mockup",
        domains: [],
        sensitive: false,
      },
      {
        path: "webclient/wc0001-map.png",
        caption: "map view, 3d",
        domains: ["webclient", "map3d"],
        sensitive: false,
      },
      {
        path: "andruav/an0133-phone.png",
        caption: "real phone number shot",
        domains: [],
        sensitive: true,
      },
    ]);
  });

  it("a line with no #tags inherits the item's domains", () => {
    const text = WITH_ARTIFACTS.replace(
      "depends_on: [GL-0012]",
      "domains: [android, comm]\ndepends_on: [GL-0012]",
    );
    const doc = parseItemFile(text);
    expect(doc.artifacts[0].domains).toEqual(["android", "comm"]);
    expect(doc.artifacts[2].domains).toEqual(["android", "comm"]);
    // own #tags still win over the item's
    expect(doc.artifacts[1].domains).toEqual(["webclient", "map3d"]);
  });

  it("skips lines that do not match the format; no section → []", () => {
    const text = SAMPLE.replace(
      "## Log\n",
      "## Artifacts\nnot a list line\n- missingcaption.png\n- p/x.png — real line\n\n## Log\n",
    );
    const doc = parseItemFile(text);
    expect(doc.artifacts).toEqual([
      { path: "p/x.png", caption: "real line", domains: [], sensitive: false },
    ]);
    expect(parseItemFile(SAMPLE).artifacts).toEqual([]);
  });
});

describe("meta changes", () => {
  it("changed meta re-emits canonically with fixed key order and flow arrays", () => {
    const doc = parseItemFile(SAMPLE);
    doc.meta.status = "done";
    const out = serializeMarkdown(doc);
    const fm = out.slice(0, out.indexOf("\n## "));
    const keys = [...fm.matchAll(/^([a-z_]+):/gm)].map((m) => m[1]);
    expect(keys).toEqual([
      "id",
      "type",
      "title",
      "status",
      "project",
      "targets",
      "depends_on",
      "parent",
      "priority",
      "version",
      "created",
      "updated",
    ]);
    expect(fm).toContain('targets: ["@mavlink:src/mission/**", "@comm:src/**"]');
    expect(fm).toContain("status: done");
  });

  it("emitFrontmatter keeps unknown fields after known ones", () => {
    const fm = emitFrontmatter({ title: "t", id: "X-1", extra_z: 1, extra_a: 2 });
    expect(fm.indexOf("id:")).toBeLessThan(fm.indexOf("title:"));
    expect(fm.indexOf("extra_z")).toBeLessThan(fm.indexOf("extra_a"));
  });
});

describe("checks (GL-0348)", () => {
  const WITH_CHECKS = SAMPLE.replace(
    "## Log\n",
    `## Checks
- name: unit tests
  repo: droneengage_mavlink
  run: ctest -R mission_restart
  timeout: 120
  expect_exit: 0
- name: no-run check
  repo: droneengage_comm

## Log\n`,
  );

  it("parses a ## Checks section into item.checks", () => {
    const doc = parseItemFile(WITH_CHECKS);
    expect(doc.checks).toEqual([
      { name: "unit tests", repo: "droneengage_mavlink", run: "ctest -R mission_restart", timeout: 120, expect_exit: 0 },
      { name: "no-run check", repo: "droneengage_comm" },
    ]);
  });

  it("a file with no ## Checks loads with checks: []", () => {
    const doc = parseItemFile(SAMPLE);
    expect(doc.checks).toEqual([]);
  });

  it("renderChecks is the inverse of parseChecks", () => {
    const doc = parseItemFile(WITH_CHECKS);
    const rendered = renderChecks(doc.checks);
    expect(parseChecks(rendered)).toEqual(doc.checks);
  });

  it("parseChecks: absent, empty and null bodies give []", () => {
    expect(parseChecks(undefined)).toEqual([]);
    expect(parseChecks("")).toEqual([]);
    expect(parseChecks("   \n")).toEqual([]);
    expect(parseChecks("---\n")).toEqual([]);
  });

  it("parseChecks throws on a section that is not a YAML list", () => {
    expect(() => parseChecks("just some prose\n")).toThrow(ParseError);
    expect(() => parseChecks("name: build\n")).toThrow(ParseError);
  });

  it("parseChecks throws on YAML that does not parse", () => {
    expect(() => parseChecks("- name: [unclosed\n")).toThrow(ParseError);
  });

  it("parseChecks throws on an entry with an invalid field", () => {
    expect(() => parseChecks("- name: x\n  timeout: soon\n")).toThrow(ParseError);
    expect(() => parseChecks("- timeout: 5\n")).toThrow(ParseError);
  });
});

describe("union-merged item records (SC-11 / TE-0345)", () => {
  // the SL-0198 shape — a union merge kept both sides' lines: every key the
  // two machines changed lands twice, the higher-version side first here
  const UNIONED = `---
id: SL-0198
type: task
title: "Stage 1: select the critical sim and unit test set"
status: done
status: ready
project: simulation_land
domains: [simulation, studio, test]
depends_on: [SL-0190]
parent: SL-0189
priority: 2
version: 44
created: 2026-11-05T12:10:54.304Z
updated: 2026-11-26T00:21:15.079Z
version: 32
created: 2026-11-05T12:10:54.304Z
updated: 2026-11-26T07:38:47.191Z
source: simulation_land/TASK-180-stage-1-select-the-critical-sim-and-unit-test.md
question:
  text: how do runs 2 and 3 happen?
  asked_by: devin@mhefnyDT#a90a
  asked_at: 2026-11-23T16:22:19.980Z
---

## Summary
one record, both postimages' lines
`;

  it("loads a duplicate-key record, keeping the values of the highest version", () => {
    const doc = parseItemFile(UNIONED);
    // the v44 side won: its status, updated and version all come through
    expect(doc.meta.version).toBe(44);
    expect(doc.meta.status).toBe("done");
    expect(doc.meta.updated).toBe("2026-11-26T00:21:15.079Z");
    // single-occurrence keys and a nested map survive untouched
    expect(doc.meta.source).toBe("simulation_land/TASK-180-stage-1-select-the-critical-sim-and-unit-test.md");
    expect(doc.meta.question?.text).toBe("how do runs 2 and 3 happen?");
    expect(doc.unionedVersions).toEqual([44, 32]);
    // the body is kept verbatim — both postimages' sections stay
    expect(doc.sections.map((s) => s.heading)).toEqual(["Summary"]);
  });

  it("the store's next write normalises: a meta change re-emits unique keys", () => {
    const doc = parseItemFile(UNIONED);
    doc.meta.version += 1; // what writeItemDoc does on every mutation
    const out = serializeMarkdown(doc);
    const again = parseItemFile(out);
    expect(again.unionedVersions).toBeUndefined();
    expect(again.meta.version).toBe(45);
    expect(again.meta.status).toBe("done");
    expect(out.split("\n").filter((l) => l.startsWith("version:"))).toHaveLength(1);
  });

  it("keeps the last occurrence when no duplicated version can decide", () => {
    // the TE-0245 shape — both sides at version 10, only `updated` doubled
    const t = `---\nid: TE-0245\ntype: task\ntitle: x\nstatus: done\nversion: 10\ncreated: 2026-11-26T06:39:43.225Z\nupdated: 2026-11-26T17:56:54.779Z\nupdated: 2026-11-26T07:46:47.353Z\n---\n`;
    const doc = parseItemFile(t);
    expect(doc.meta.version).toBe(10);
    expect(doc.meta.updated).toBe("2026-11-26T07:46:47.353Z");
    expect(doc.unionedVersions).toEqual([10]);
  });

  it("picks the winning side per key — a duplicated nested map resolves whole", () => {
    const t = `---\nid: GL-0009\ntype: task\ntitle: x\nstatus: ready\nversion: 2\nquestion:\n  text: newer\n  asked_by: a@m#1\n  asked_at: 2026-11-01T00:00:00Z\nversion: 1\nquestion:\n  text: older\n  asked_by: a@m#1\n  asked_at: 2026-10-01T00:00:00Z\n---\n`;
    const doc = parseItemFile(t);
    expect(doc.meta.version).toBe(2);
    expect(doc.meta.question?.text).toBe("newer");
  });

  it("normalizedItemText emits the record with unique keys — strict YAML parses it", () => {
    const doc = parseItemFile(UNIONED);
    const out = normalizedItemText(doc);
    const again = parseItemFile(out);
    expect(again.unionedVersions).toBeUndefined();
    expect(again.meta.version).toBe(44);
    expect(again.meta.status).toBe("done");
    expect(again.meta.question?.text).toBe("how do runs 2 and 3 happen?");
    // the file the union produced holds no unique-keys violation now
    expect(out.split("\n").filter((l) => l.startsWith("version:"))).toHaveLength(1);
    // repair is a pure normalisation — no version bump, body verbatim
    expect(out).toContain("version: 44\n");
    expect(out.endsWith("one record, both postimages' lines\n")).toBe(true);
  });

  it("a file with conflict markers still throws — repair never touches it", () => {
    const conflicted = UNIONED.replace(
      "## Summary\n",
      "## Summary\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n",
    );
    expect(() => parseItemFile(conflicted)).toThrow(ConflictMarkersError);
  });
});
