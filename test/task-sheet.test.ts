import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
// web/task-sheet.js is a plain ES module (no types) — vitest imports it as-is
import { taskSheet, documentBodyText } from "../web/task-sheet.js";
import { setPackData } from "../web/pack.js";

const here = dirname(fileURLToPath(import.meta.url));

// TE-0715 — the simple task sheet's model. The fixtures below are
// fictional (a boatyard ledger, never a real task file); the pack payload
// mirrors the shipped teamengage spellings the helpers look up, with no
// labels — statusLabel then returns the id itself.
setPackData({
  primary: "ledger",
  packs: {
    ledger: {
      name: "ledger",
      phases: ["draft", "ready", "in_progress", "in_review", "done", "closed"],
      statuses: [
        { id: "draft", phase: "draft" },
        { id: "ready", phase: "ready" },
        { id: "hold", phase: "ready", flag: "pauses" },
        { id: "in_progress", phase: "in_progress" },
        { id: "waiting", phase: "in_progress", flag: "awaiting" },
        { id: "in_review", phase: "in_review" },
        { id: "done", phase: "done", terminal: true },
        { id: "dropped", phase: "closed", terminal: true },
      ],
      types: [
        { id: "task", claimable: true },
        { id: "idea", claimable: false },
      ],
    },
  },
  kernel: { finding_states: ["done", "skipped"] },
});

const item = (meta: Record<string, unknown>, sections: { heading: string; body: string }[] = []) => ({
  meta: { id: "XJ-0101", type: "task", ...meta },
  sections,
});

const forHuman = (body: string) => [{ heading: "For the human", body }];

describe("task-sheet module", () => {
  it("keeps the model builder DOM-free", () => {
    const source = readFileSync(join(here, "../web/task-sheet.js"), "utf8");
    for (const dom of ["document", "window", "HTMLElement"]) {
      expect(source).not.toMatch(new RegExp(`\\b${dom}\\b`));
    }
  });
});

describe("the draft sheet (approved order, TE-0713)", () => {
  const draft = item(
    {
      status: "draft",
      title: "Polish the canopy latch",
      touches: ["teamengage:web/app.js", "teamengage:web/i18n.js"],
    },
    forHuman("- summary: a latch guide for the cover"),
  );

  it("leads with the id and the point in history", () => {
    const s = taskSheet({ it: draft, simple: "Add a latch guide so the cover closes flush." });
    expect(s.id).toBe("XJ-0101");
    expect(s.kind).toBe("approve");
    expect(s.place).toBe("draft, waits for your approval");
  });

  it("puts the plain statement on the body and the approve/refuse line last", () => {
    const s = taskSheet({ it: draft, simple: "Add a latch guide so the cover closes flush." });
    expect(s.body).toBe("Add a latch guide so the cover closes flush.");
    expect(s.lines).toHaveLength(1);
    expect(s.lines[0]).toContain("Approve and an agent builds it");
    expect(s.lines[0]).toContain("2 path(s) in teamengage");
    expect(s.lines[0]).toContain("Refuse and nothing changes.");
  });

  it("keeps the same order without a scope — approve, then the refusal cost", () => {
    const s = taskSheet({
      it: item({ status: "draft", title: "Rename the rigging ledger" }),
      simple: "Give the ledger a clearer name.",
    });
    expect(s.lines[0]).toBe("Approve and an agent builds it. Refuse and nothing changes.");
  });

  it("an unclaimable draft promises no agent — approve, or nothing changes", () => {
    const s = taskSheet({
      it: item({ status: "draft", type: "idea", title: "A brass nameplate" }),
      simple: "Cast a brass nameplate for the shed door.",
    });
    expect(s.lines[0]).toBe("Approve. Refuse and nothing changes.");
  });
});

describe("the plain-statement fallback", () => {
  const draft = { status: "draft", title: "Re-varnish the tiller" };

  it("simple text wins, then the for-the-human summary, then the what, then the title", () => {
    const sections = forHuman("- summary: sand and re-varnish\n- what: two coats of spar varnish");
    expect(taskSheet({ it: item(draft, sections), simple: "the simple line" }).body).toBe("the simple line");
    expect(taskSheet({ it: item(draft, sections) }).body).toBe("sand and re-varnish");
    expect(taskSheet({ it: item(draft, forHuman("- what: two coats of spar varnish")) }).body).toBe(
      "two coats of spar varnish",
    );
    expect(taskSheet({ it: item(draft) }).body).toBe("Re-varnish the tiller");
  });

  it("shows no author command when every text source is missing", () => {
    const s = taskSheet({ it: item({ status: "done", title: "Re-varnish the tiller" }) });
    expect(JSON.stringify(s)).not.toMatch(/te\s+(approve|simple|answer)/);
  });
});

describe("the question sheet", () => {
  const asked = item({
    status: "waiting",
    title: "Keel mould pour",
    question: {
      text: "Pour the keel mould in one go or in two?",
      context: "Two pours add a day but halve the scrap rate.",
      options: ["one pour — faster, more scrap", "two pours — a day slower"],
      asked_by: "foundry-agent",
    },
  });

  it("waits on the human with one decision — question text, then the problem", () => {
    const s = taskSheet({ it: asked });
    expect(s.kind).toBe("ask");
    expect(s.place).toBe("waits on you: one decision");
    expect(s.body).toBe("Pour the keel mould in one go or in two?");
    expect(s.rows[0]).toEqual({ k: "problem", text: "Two pours add a day but halve the scrap rate." });
    expect(s.slot).toBe("answer");
  });

  it("marks itself as consuming the question so the page never draws it twice", () => {
    expect(taskSheet({ it: asked }).consumesQuestion).toBe(true);
  });

  it("a question aimed at a peer is not the human's to answer", () => {
    const s = taskSheet({
      it: item({
        status: "waiting",
        title: "Keel mould pour",
        question: { text: "Send me your pour plan", to: "peer", asked_by: "foundry-agent" },
      }),
    });
    expect(s.kind).not.toBe("ask");
    expect(s.consumesQuestion).toBe(false);
    expect(s.slot).toBeNull();
  });
});

describe("the in-review sheet", () => {
  const reviewing = item(
    {
      status: "in_review",
      title: "Latch guide",
      ai_review: {
        verdict: "issues",
        summary: "a test is missing",
        ask_human: { problem: "the latch guide has no test", recommendation: "send it back for the test" },
      },
    },
    [
      { heading: "For the human", body: "- summary: the cover now closes flush\n- what: a guide block on the latch" },
      { heading: "Evidence", body: "- outside scope: web/i18n.js needed one extra string" },
    ],
  );

  it("names the decision, the problem, the recommendation and the scope leak", () => {
    const s = taskSheet({ it: reviewing, submitted: true, workspace: "boatyard" });
    expect(s.kind).toBe("accept");
    expect(s.place).toBe("in review, waits on your call");
    expect(s.body).toBe("the cover now closes flush");
    expect(s.rows.map((r) => r.k)).toEqual(["problem", "recommended", "outside scope", "no commits"]);
    expect(s.rows[0].text).toBe("the latch guide has no test");
    expect(s.rows[1].text).toBe("send it back for the test");
    expect(s.rows[2].text).toBe("web/i18n.js needed one extra string");
    // TE-0806: the no-commit hint names te done and reject, each with its condition
    expect(s.rows[3].text).toContain("te done XJ-0101 --ws boatyard");
    expect(s.rows[3].text).toContain("reject");
    expect(s.slot).toBe("accept");
  });

  it("a green review recommends accept without inventing a problem", () => {
    const s = taskSheet({
      it: item({
        status: "in_review",
        title: "Latch guide",
        ai_review: { verdict: "ok", summary: "all green" },
      }),
      submitted: true,
    });
    expect(s.rows.map((r) => r.k)).toEqual(["recommended", "no commits"]);
    expect(s.rows[0].text).toBe("accept");
  });

  it("a submission whose Evidence lists a commit gets no no-commits hint", () => {
    const s = taskSheet({
      it: item(
        { status: "in_review", title: "Latch guide", ai_review: { verdict: "ok" } },
        [{ heading: "Evidence", body: "- commit teamengage@abc1234 — the change" }],
      ),
      submitted: true,
    });
    expect(s.rows.map((r) => r.k)).toEqual(["recommended"]);
  });

  it("a review that left the human a bare verdict still recommends a direction", () => {
    const s = taskSheet({
      it: item({ status: "in_review", title: "Latch guide", ai_review: { verdict: "issues", summary: "scope crept" } }),
      submitted: true,
    });
    expect(s.rows.find((r) => r.k === "recommended")?.text).toBe("send back");
  });

  it("solo autonomy replaces the call with the daemon's own accept time", () => {
    const s = taskSheet({ it: reviewing, submitted: true, autoAcceptAt: "2099-01-01T00:00:00Z", autoAcceptText: "in 2 h" });
    expect(s.place).toBe("in review — the daemon accepts in 2 h unless you stop it");
  });
});

describe("unresolved objections and gaps stay visible", () => {
  const submittedIt = item(
    {
      status: "in_review",
      title: "Latch guide",
      findings: [
        { severity: "must", text: "add the latch test", where: "test/latch.test.ts" },
        { severity: "may", text: "name the guide constant", state: "done" },
        { severity: "may", text: "drop the debug log", state: "skipped", reason: "still useful" },
      ],
      unverified_reason: "the bench had no display",
    },
    forHuman("- summary: the cover now closes flush"),
  );

  it("unanswered findings name themselves; settled ones stay out of the way", () => {
    const s = taskSheet({ it: submittedIt, submitted: true });
    const limits = s.rows.filter((r) => r.k === "limit").map((r) => r.text);
    expect(limits).toEqual([
      "must: add the latch test (test/latch.test.ts)",
      "the bench had no display",
    ]);
  });

  it("a missing check, a failed check and a stale result each leave a line", () => {
    const s = taskSheet({
      it: submittedIt,
      submitted: true,
      checks: ["unit tests", "parity"],
      verify: [{ check: "unit tests", passed: false }],
      verifyStale: true,
    });
    const limits = s.rows.filter((r) => r.k === "limit").map((r) => r.text);
    expect(limits).toContain("task-level check parity has no result");
    expect(limits).toContain("task-level check unit tests failed");
    expect(limits).toContain("a check result is stale");
  });

  it("checks are not demanded of work nobody submitted", () => {
    const s = taskSheet({
      it: { ...item({ status: "in_progress", title: "Latch guide" }), claim: { holder: "rigger@fern" } },
      checks: ["unit tests"],
      verify: [],
    });
    expect(s.rows.filter((r) => r.k === "limit")).toHaveLength(0);
  });
});

describe("the done sheet", () => {
  it("says the result, the limit, then that nothing is left to decide", () => {
    const s = taskSheet({
      it: item(
        {
          status: "done",
          title: "Latch guide",
          findings: [{ severity: "must", text: "add the latch test" }],
        },
        forHuman("- summary: the cover now closes flush"),
      ),
      submitted: true,
      checks: ["unit tests"],
      verify: [{ check: "unit tests", passed: false }],
    });
    expect(s.kind).toBe("finished");
    expect(s.rows[0]).toEqual({ k: "result", text: "the cover now closes flush" });
    expect(s.rows.slice(1).every((r) => r.k === "limit")).toBe(true);
    expect(s.settle).toBe("Nothing to decide.");
  });
});

describe("the gate-result sheet (TE-0721)", () => {
  const rehearsalSections = [
    {
      heading: "Notes",
      body: `**2026-12-10 23:24 · devin-night@fern#aa**

The first rehearsal found blockers.

NO-GO: the camera process cannot read frames, and the phone check is open.

**2026-12-10 23:26 · devin-night@fern#aa**

NO-GO: the strict version check also fails.`,
    },
    {
      heading: "Rehearsal rerun 2026-12-11 morning (devin@fern#bb)",
      body: `The unit-side release rehearsal is green, but the launch gate still fails.

NO-GO — the airgap configuration check fails.`,
    },
    {
      heading: "Final verdict 2026-12-11 (devin@fern#bb)",
      body: `The blocking bugs are fixed. The unit-side release rehearsal needs no further changes.

GO — every acceptance item passes or is verified by direct evidence.`,
    },
  ];
  const rehearsalItem = item(
    { status: "done", title: "GO gate: rehearse the full 20261210 release on rpi5.local" },
    rehearsalSections,
  );

  it("shows the newer result first, with its source, scope and change", () => {
    const s = taskSheet({
      it: rehearsalItem,
      submitted: true,
      dependents: [{ ref: "GL-0445", status: "ready", title: "Deploy 20261210 binaries to production" }],
    });
    expect(s.rows[0]).toEqual({ k: "result", text: "GO — 2026-12-11" });
    expect(s.rows[1].k).toBe("source");
    expect(s.rows[1].text).toBe("Final verdict 2026-12-11 (devin@fern#bb)");
    expect(s.rows[2]).toEqual({ k: "scope", text: "rehearse the full 20261210 release on rpi5.local" });
    expect(s.rows[3].k).toBe("change");
    expect(s.rows[3].text).toContain("NO-GO on 2026-12-11");
    expect(s.rows[3].text).toContain("GO on 2026-12-11");
    expect(s.rows[4].k).toBe("limit");
    expect(s.rows[4].text).toContain("rehearse the full 20261210 release on rpi5.local");
    expect(s.rows[4].text).toContain("GL-0445 — Deploy 20261210 binaries to production");
  });

  it("a missing scope does not become a green release claim", () => {
    const s = taskSheet({
      it: item(
        { status: "done", title: "Boat launch checklist" },
        [{ heading: "Final verdict 2026-12-11", body: "Every listed check passes.\n\nGO — every listed check passes." }],
      ),
      submitted: true,
    });
    expect(s.rows[0].k).toBe("result");
    expect(s.rows[0].text).not.toContain("GO");
    expect(s.rows.some((r) => r.k === "scope")).toBe(false);
    expect(s.rows.at(-1).text).toContain("not a green release claim");
  });

  it("an ambiguous or undated verdict does not become a green release claim", () => {
    const ambiguous = taskSheet({
      it: item(
        { status: "done", title: "GO gate: rehearse the launch" },
        [{ heading: "Final verdict 2026-12-11", body: "The rehearsal is uncertain.\n\nGO — perhaps every rehearsal check passes." }],
      ),
      submitted: true,
    });
    expect(ambiguous.rows.some((r) => r.text.startsWith("GO —"))).toBe(false);
    expect(ambiguous.rows.at(-1).text).toContain("not a green release claim");

    const undated = taskSheet({
      it: item(
        { status: "done", title: "GO gate: rehearse the launch" },
        [{ heading: "Final verdict", body: "The rehearsal passes.\n\nGO — every rehearsal check passes." }],
      ),
      submitted: true,
    });
    expect(undated.rows.some((r) => r.text.startsWith("GO —"))).toBe(false);
    expect(undated.rows.at(-1).text).toContain("not a green release claim");
  });

  it("an ordinary task with no gate record keeps the existing rows", () => {
    const s = taskSheet({
      it: item({ status: "done", title: "Latch guide" }, forHuman("- summary: the cover now closes flush")),
      submitted: true,
    });
    expect(s.rows[0]).toEqual({ k: "result", text: "the cover now closes flush" });
    expect(s.rows.some((r) => r.k === "scope" || r.k === "change" || r.k === "source")).toBe(false);
  });
});

describe("evidence provenance on the sheet (TE-0722)", () => {
  it("shows a passed task-level check and a failed workspace validation with separate scopes", () => {
    const s = taskSheet({
      it: item({ status: "in_review", title: "Harbor ledger rehearsal" }, forHuman("- summary: the rehearsal record is ready")),
      submitted: true,
      checks: [
        { name: "skill links", run: "node scripts/check-skills" },
        { name: "workspace validation", run: "te validate --ws harbor" },
      ],
      verify: [
        { check: "skill links", passed: true },
        {
          check: "workspace validation",
          passed: false,
          output_tail: "checking the harbor ledger\nERROR harbor ledger: duplicate task XJ-0101\nworkspace validation failed",
        },
      ],
      artifacts: [],
      evidence_records: [],
      machine: "workbench",
    });
    const texts = s.rows.map((row) => row.text);
    expect(texts).toContain("task-level check skill links passed");
    const workspace_failure = texts.find((text) => text.startsWith("workspace check workspace validation failed"));
    expect(workspace_failure).toContain("ERROR harbor ledger: duplicate task XJ-0101");
  });

  it("keeps another host, no recorded artifact and a failed check visibly distinct", () => {
    const remote = taskSheet({
      it: item({ status: "in_review", title: "Harbor ledger rehearsal" }),
      submitted: true,
      checks: ["unit tests"],
      verify: [{ check: "unit tests", passed: false, output_tail: "ERROR one unit test failed" }],
      artifacts: [
        { item: "XJ-0101", path: "harbor/rehearsal.html", caption: "harbor rehearsal report", local: false, machine: "harbor" },
      ],
      evidence_records: [],
      machine: "workbench",
      artifact_href: (path) => `/record/${path}`,
    });
    const remote_proof = remote.rows.find((row) => row.k === "proof");
    expect(remote_proof.text).toBe("harbor rehearsal report is recorded on harbor; this machine cannot read it");
    expect(remote.rows.some((row) => row.text.startsWith("task-level check unit tests failed"))).toBe(true);

    const empty = taskSheet({
      it: item({ status: "in_review", title: "Harbor ledger rehearsal" }),
      submitted: true,
      checks: ["unit tests"],
      verify: [{ check: "unit tests", passed: false }],
      artifacts: [],
      evidence_records: [],
      machine: "workbench",
    });
    expect(empty.rows.some((row) => row.k === "proof" && row.text === "no recorded artifact")).toBe(true);
    expect(empty.rows.some((row) => row.text.startsWith("task-level check unit tests failed"))).toBe(true);
  });

  it("never treats a path on another host as verified proof", () => {
    const s = taskSheet({
      it: item({ status: "done", title: "Harbor ledger rehearsal" }, forHuman("- summary: the rehearsal finished")),
      submitted: true,
      artifacts: [],
      evidence_records: [
        {
          machine: "harbor",
          body: "- tests: the reviewer wrote the results in var/results/sl-0098/index.html",
          fields: {},
        },
      ],
      machine: "workbench",
    });
    const proof = s.rows.find((row) => row.k === "proof");
    expect(proof.text).toContain("proof is recorded on harbor; this machine cannot read it");
    expect(proof.text).toContain("A path in text is not verified proof");
  });

  it("links a local artifact record and marks an older record without a location unknown", () => {
    const s = taskSheet({
      it: item({ status: "done", title: "Harbor ledger rehearsal" }),
      submitted: true,
      artifacts: [
        { item: "XJ-0101", path: "harbor/rehearsal.html", caption: "harbor rehearsal report", local: true, machine: "workbench" },
        { item: "XJ-0101", path: "harbor/old-report.html", caption: "old rehearsal report", local: false },
      ],
      evidence_records: [],
      machine: "workbench",
      artifact_href: (path) => `/api/artifacts/file?path=${encodeURIComponent(path)}`,
    });
    const local = s.rows.find((row) => row.text === "harbor rehearsal report is readable on this machine");
    expect(local.k).toBe("proof");
    expect(local.href).toBe("/api/artifacts/file?path=harbor%2Frehearsal.html");
    const old = s.rows.find((row) => row.text === "old rehearsal report has unknown proof location");
    expect(old.k).toBe("proof");
    expect(old.href).toBeUndefined();
  });
});

describe("documentBodyText — the item page's technical tab for document nodes (TE-0841)", () => {
  // a pack document node carries the indexed preamble; an overlay task item
  // never does, so the helper stays out of the source-file path
  const doc = (preamble: string, sections: { heading: string; body: string }[]) => ({
    meta: { id: "web", type: "app", status: "active" },
    preamble,
    sections,
  });

  it("a normal task item (no preamble) gets no document text — the source file path wins", () => {
    expect(documentBodyText({ meta: { id: "XJ-0101" }, sections: [{ heading: "Purpose", body: "x" }] })).toBeUndefined();
    expect(documentBodyText(undefined)).toBeUndefined();
  });

  it("a document from another pack shows Purpose, Technology and Open decisions in source order", () => {
    const text = documentBodyText(
      doc("\nIntro line.\n", [
        { heading: "Purpose", body: "Customer-facing ticket UI.\n" },
        { heading: "Technology", body: "Preact and Node.js — وواجهة عربية\n" },
        { heading: "Open decisions", body: "- Which schema owns ticket state?\n" },
      ]),
    );
    expect(text).toBeDefined();
    const order = ["Intro line.", "## Purpose", "## Technology", "## Open decisions"].map((s) => text!.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(text).toContain("وواجهة عربية");
  });

  it("Notes, Thoughts, Log, Simple, Walkthrough and Evidence stay out — the page draws them elsewhere", () => {
    const text = documentBodyText(
      doc("", [
        { heading: "Purpose", body: "the point\n" },
        { heading: "Notes", body: "agent note\n" },
        { heading: "Thoughts", body: "- weighed\n" },
        { heading: "Log", body: "- did a thing\n" },
        { heading: "Simple", body: "plain words\n" },
        { heading: "Walkthrough", body: "what changed\n" },
        { heading: "Evidence", body: "- commit x@y\n" },
      ]),
    );
    expect(text).toContain("## Purpose");
    for (const gone of ["agent note", "weighed", "did a thing", "plain words", "what changed", "commit x@y"]) {
      expect(text).not.toContain(gone);
    }
  });

  it("a repeated page-owned heading keeps its later occurrences — the first-match lookup never shows them", () => {
    const text = documentBodyText(
      doc("", [
        { heading: "Notes", body: "first\n" },
        { heading: "Purpose", body: "the point\n" },
        { heading: "Notes", body: "second\n" },
      ]),
    );
    expect(text).toContain("## Purpose");
    expect(text).toContain("second");
    expect(text).not.toContain("first");
  });

  it("a document with no design sections keeps the caller's fallback", () => {
    expect(
      documentBodyText(doc("", [
        { heading: "Summary", body: "the summary\n" },
        { heading: "Acceptance", body: "- done when\n" },
      ])),
    ).toBeUndefined();
    expect(documentBodyText(doc("", [{ heading: "Notes", body: "only notes\n" }]))).toBeUndefined();
    // a YAML-form document has no markdown body at all
    expect(documentBodyText(doc("", []))).toBeUndefined();
  });

  it("a refreshed document renders its new sections — the text is derived, never cached", () => {
    const before = documentBodyText(doc("", [{ heading: "Purpose", body: "old\n" }]));
    const after = documentBodyText(doc("", [{ heading: "Purpose", body: "new\n" }]));
    expect(before).toContain("old");
    expect(after).toContain("new");
    expect(after).not.toContain("old");
  });

  it("app.js wires the document text under the source-file path and keeps the simple tab", () => {
    const src = readFileSync(join(here, "../web/app.js"), "utf8");
    expect(src).toContain("documentBodyText(it)");
    expect(src).toMatch(/b\.source\s*\?\s*b\.source\.text/);
    expect(src).toContain('tab === "simple"');
    expect(src).toContain('sec("Simple")');
  });
});

describe("the open and ended sheets", () => {
  it("a dropped item still closes — nothing to decide", () => {
    const s = taskSheet({ it: item({ status: "dropped", title: "Canvas deck chair" }), simple: "Sew a deck chair." });
    expect(s.kind).toBe("ended");
    expect(s.body).toBe("Sew a deck chair.");
    expect(s.settle).toBe("Nothing to decide.");
  });

  it("a held item says it is on hold", () => {
    expect(taskSheet({ it: item({ status: "hold", title: "t" }) }).place).toBe("on hold");
  });

  it("a claimed item names its holder; an unclaimed ready item waits for one", () => {
    const held = taskSheet({
      it: { ...item({ status: "in_progress", title: "t" }), claim: { holder: "rigger@fern", dead: false } },
    });
    expect(held.place).toBe("in progress — rigger@fern holds it");
    expect(taskSheet({ it: item({ status: "ready", title: "t" }) }).place).toBe(
      "ready — waits for an agent to claim it",
    );
  });
});
