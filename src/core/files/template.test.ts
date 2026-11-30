import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renderTaskBody,
  renderTaskFile,
  slugify,
  nextTaskNumber,
  taskFileName,
  filePrefix,
  TEMPLATE_EXAMPLE,
} from "./template.js";
import { readTeTag } from "./source.js";
import { parseChecks } from "./markdown.js";
import { planImport } from "../../import/import.js";
import type { Pack } from "../pack/load.js";

describe("task template", () => {
  it("renders every required part, with honest defaults", () => {
    const body = renderTaskBody({ id: "GL-0001", type: "task", title: "Do the thing" });
    expect(body).toBe(
      [
        "# Do the thing",
        "",
        "**Depends on:** nothing",
        "**Touches:** TBD",
        "",
        "## Summary",
        "Do the thing",
        "",
        "## Acceptance",
        "- [ ] TBD — the human or the planner fills this in before approval",
        "",
        "## Artifacts",
        "",
        "## Notes",
        "",
        "## Thoughts",
        "",
      ].join("\n"),
    );
  });

  it("normalises acceptance items that already carry - [ ]", () => {
    const body = renderTaskBody({
      id: "GL-0001",
      type: "task",
      title: "T",
      acceptance: ["- [ ] already boxed", "- plain dash", "bare"],
    });
    expect(body).toContain("- [ ] already boxed\n- [ ] plain dash\n- [ ] bare\n");
  });

  it("ideas are lighter — no deps/touches/acceptance; relates is a line", () => {
    const body = renderTaskBody({
      id: "GL-0003",
      type: "idea",
      title: "A thought",
      summary: "what if missions were trees",
      relates: ["GL-0001"],
      depends_on: ["GL-0001"],
      parent: "GL-0009",
    });
    expect(body).toBe(
      [
        "# A thought",
        "",
        "**Relates:** GL-0001",
        "",
        "## Summary",
        "what if missions were trees",
        "",
        "## Artifacts",
        "",
        "## Notes",
        "",
      ].join("\n"),
    );
    const bare = renderTaskBody({ id: "GL-0004", type: "idea", title: "Bare" });
    expect(bare).not.toContain("**Depends on:**");
    expect(bare).not.toContain("**Relates:**");
    expect(bare).not.toContain("**Touches:**");
    expect(bare).not.toContain("## Acceptance");
    // a record is never worked — no managed thought log (TE-0403)
    expect(bare).not.toContain("## Thoughts");
    // work items keep their header and gain **Relates:** only when set
    const task = renderTaskBody({ id: "GL-0005", type: "task", title: "T", relates: ["GL-0003", "GL-0004"] });
    expect(task).toContain("**Depends on:** nothing\n**Relates:** GL-0003, GL-0004\n**Touches:** TBD\n");
  });

  it("features are delivery records — Summary + Simple, no work-order fields", () => {
    // propose refuses these fields on a feature (store.createItems); the
    // renderer drops them too so a feature file never shows a work order
    const body = renderTaskBody({
      id: "FE-0001",
      type: "feature",
      title: "Mesh failover",
      summary: "the customer gets failover between comm servers",
      simple: "if one server stops, another takes over",
      relates: ["IDEA-0001"],
      depends_on: ["GL-0001"],
      parent: "GL-0009",
      touches: ["repo: src/**"],
      acceptance: ["failover works"],
      checks: [{ name: "x", repo: "r", run: "true" }],
    });
    expect(body).toBe(
      [
        "# Mesh failover",
        "",
        "**Relates:** IDEA-0001",
        "",
        "## Summary",
        "the customer gets failover between comm servers",
        "",
        "## Simple",
        "if one server stops, another takes over",
        "",
        "## Artifacts",
        "",
        "## Notes",
        "",
      ].join("\n"),
    );
    const bare = renderTaskBody({ id: "FE-0002", type: "feature", title: "Bare" });
    expect(bare).not.toContain("**Depends on:**");
    expect(bare).not.toContain("**Touches:**");
    expect(bare).not.toContain("## Acceptance");
    expect(bare).not.toContain("## Checks");
  });

  it("discussions carry the distilled layer's ten sections, no work fields", () => {
    const body = renderTaskBody({
      id: "GL-0006",
      type: "discussion",
      title: "Strategy review",
      summary: "we reviewed the phase plans",
      relates: ["GL-0001"],
      depends_on: ["GL-0001"],
      sections: { Participants: "- the human\n- devin", "Key points": "- keep the kernel thin" },
    });
    expect(body).toBe(
      [
        "# Strategy review",
        "",
        "**Relates:** GL-0001",
        "",
        "## Summary",
        "we reviewed the phase plans",
        "",
        "## Participants",
        "- the human\n- devin",
        "",
        "## Context",
        "",
        "",
        "## Key points",
        "- keep the kernel thin",
        "",
        "## Decisions reached",
        "",
        "",
        "## Open questions",
        "",
        "",
        "## Guidelines",
        "",
        "",
        "## Actions",
        "",
        "",
        "## Artifacts",
        "",
        "## Notes",
        "",
      ].join("\n"),
    );
    const bare = renderTaskBody({ id: "GL-0007", type: "discussion", title: "Bare" });
    expect(bare).not.toContain("**Depends on:**");
    expect(bare).not.toContain("**Touches:**");
    expect(bare).not.toContain("## Acceptance");
  });

  it("tags the file and round-trips through the importer (title, deps, parent)", () => {
    const text = renderTaskFile({
      id: "GL-0002",
      type: "task",
      title: "TASK-02 — Second",
      depends_on: ["TASK-01"],
      parent: "GL-0009",
    });
    expect(readTeTag(text)).toBe("GL-0002");
    const plan = planImport(
      [
        { path: "TASK-01-first.md", content: renderTaskBody({ id: "x", type: "task", title: "TASK-01 — First" }) },
        { path: "TASK-02-second.md", content: text },
      ],
      { prefix: "GL" },
    );
    const [first, second] = plan.items;
    expect(second.title).toBe("TASK-02 — Second");
    expect(second.depends_on).toEqual([first.suggestedId]);
    expect(first.depends_on).toEqual([]); // "nothing" means none
    expect(plan.ambiguities.filter((a) => a.kind === "unresolved_dep")).toEqual([]);
  });

  it("te template example uses the same renderer", () => {
    expect(TEMPLATE_EXAMPLE).toContain("## Acceptance\n- [ ] a second AUTO run");
    expect(TEMPLATE_EXAMPLE).toContain("**Touches:** droneengage_mavlink: src/mission/**");
  });
});

describe("checks section (GL-0348)", () => {
  it("renders a ## Checks section between Acceptance and Artifacts", () => {
    const body = renderTaskBody({
      id: "GL-0001",
      type: "task",
      title: "Test task",
      acceptance: ["it works"],
      checks: [{ name: "unit tests", repo: "teamengage", run: "npm test", timeout: 120, expect_exit: 0 }],
    });
    const at = body.indexOf("## Checks");
    expect(at).toBeGreaterThan(body.indexOf("## Acceptance"));
    expect(at).toBeLessThan(body.indexOf("## Artifacts"));
    expect(body).toContain("- name: unit tests");
    expect(body).toContain("repo: teamengage");
    expect(body).toContain("run: npm test");
  });

  it("no checks, no section; ideas never get one", () => {
    expect(renderTaskBody({ id: "GL-0002", type: "task", title: "T" })).not.toContain("## Checks");
    expect(
      renderTaskBody({
        id: "GL-0003",
        type: "idea",
        title: "I",
        checks: [{ name: "x", repo: "r", run: "true" }],
      }),
    ).not.toContain("## Checks");
  });

  it("the rendered section parses back with parseChecks", () => {
    const checks = [
      { name: "unit tests", repo: "teamengage", run: "npm test", timeout: 120, expect_exit: 0 },
      { name: "typecheck", repo: "teamengage", run: "npm run typecheck" },
    ];
    const body = renderTaskBody({ id: "GL-0004", type: "task", title: "T", checks });
    const section = body.slice(body.indexOf("## Checks") + 10, body.indexOf("## Artifacts"));
    expect(parseChecks(section)).toEqual(checks);
  });
});

describe("pack-declared node sections (TE-0422)", () => {
  // a fabricated pack — the brainstorm shape: a claimable type carrying
  // its own ## sections; everything else stays the kernel's set
  const bsPack = {
    types: [
      { id: "spark", display: { kind: "task" }, sections: ["Options", "Weighing"] },
      { id: "seed", source: true },
    ],
  } as unknown as Pack;

  it("a declared type's file carries its sections between Summary and Acceptance", () => {
    const body = renderTaskBody(
      {
        id: "BS-0001",
        type: "spark",
        title: "weigh a fake idea",
        sections: { Options: "- alpha\n- beta", Weighing: "beta wins on cost" },
      },
      bsPack,
    );
    expect(body.indexOf("## Options")).toBeGreaterThan(body.indexOf("## Summary"));
    expect(body.indexOf("## Options")).toBeLessThan(body.indexOf("## Acceptance"));
    expect(body).toContain("## Options\n- alpha\n- beta\n");
    expect(body).toContain("## Weighing\nbeta wins on cost\n");
  });

  it("a declared section with no fill renders as an empty heading", () => {
    const body = renderTaskBody({ id: "BS-0002", type: "spark", title: "T" }, bsPack);
    expect(body).toContain("## Options\n\n\n## Weighing\n");
  });

  it("a type with no list keeps the kernel's own section set", () => {
    const body = renderTaskBody({ id: "BS-0003", type: "seed", title: "a captured seed" }, bsPack);
    expect(body).toContain("## Summary");
    expect(body).not.toContain("## Options");
    expect(body).not.toContain("## Weighing");
    expect(body).toContain("## Notes");
  });
});

describe("file naming", () => {
  it("slugify: lowercase words, ascii, ≤48 chars on a word boundary", () => {
    expect(slugify("Mission re-run: reset seq!")).toBe("mission-re-run-reset-seq");
    expect(slugify("Ünïcode — café")).toBe("unicode-cafe");
    expect(slugify("!!!")).toBe("task");
    const long = slugify("a very long title that keeps going well past the forty eight character limit");
    expect(long.length).toBeLessThanOrEqual(48);
    expect(long.endsWith("-")).toBe(false);
    expect(long).toBe("a-very-long-title-that-keeps-going-well-past-the");
  });

  it("epics are PHASE, ideas are IDEA, discussions are DISC, everything else TASK", () => {
    expect(filePrefix("epic")).toBe("PHASE");
    expect(filePrefix("idea")).toBe("IDEA");
    expect(filePrefix("discussion")).toBe("DISC");
    expect(filePrefix("feature")).toBe("FE");
    expect(filePrefix("bug")).toBe("TASK");
    expect(taskFileName("TASK", 7, "Fix it")).toBe("TASK-07-fix-it.md");
    expect(taskFileName("TASK", 123, "Fix it")).toBe("TASK-123-fix-it.md");
    // a numbered title doesn't repeat its number in the slug
    expect(taskFileName("TASK", 14, "TASK-14 — Clear latched events when a mission restarts")).toBe(
      "TASK-14-clear-latched-events-when-a-mission-restarts.md",
    );
    expect(taskFileName("PHASE", 2, "PHASE-2: Onboard supervisor")).toBe("PHASE-02-onboard-supervisor.md");
    expect(taskFileName("TASK", 3, "TASK-02.1 geofence")).toBe("TASK-03-geofence.md");
    expect(taskFileName("TASK", 4, "Task list cleanup")).toBe("TASK-04-task-list-cleanup.md");
  });

  it("nextTaskNumber: highest anywhere under the folder (done/ too) + batch numbers", () => {
    const dir = mkdtempSync(join(tmpdir(), "te-tpl-"));
    try {
      expect(nextTaskNumber(join(dir, "missing"), "TASK")).toBe(1);
      mkdirSync(join(dir, "done"), { recursive: true });
      writeFileSync(join(dir, "TASK-03-a.md"), "");
      writeFileSync(join(dir, "TASK-02.1-sub.md"), "");
      writeFileSync(join(dir, "done", "TASK-11-old.md"), "");
      writeFileSync(join(dir, "PHASE-04-x.md"), "");
      writeFileSync(join(dir, "task-01-lower.md"), "");
      expect(nextTaskNumber(dir, "TASK")).toBe(12);
      expect(nextTaskNumber(dir, "TASK", [12, 13])).toBe(14);
      expect(nextTaskNumber(dir, "PHASE")).toBe(5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
