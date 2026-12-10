/**
 * Characterization: src/core/validate/validate.ts (TE-0263).
 * One fixture bank that triggers every FindingKind validate() itself can
 * produce; the findings it emits are recorded verbatim (paths normalized).
 * The FindingKind union also lists kinds this function never emits — they
 * come from daemon probes and ops checks; that gap is recorded too.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Index } from "../../src/core/index/index.js";
import { validate, type Finding, type FindingKind } from "../../src/core/validate/validate.js";

let dir: string;
let plans: string;
let contextDir: string;
let webDir: string;

function item(id: string, fields: Record<string, string> = {}) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  const meta = { type: "task", title: `"${id}"`, status: "ready", version: "1", ...fields };
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\n${Object.entries({ id, ...meta })
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n")}\n---\n\n## Summary\nx\n`,
  );
}

function claim(name: string, yaml: string) {
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(join(plans, "claims", `${name}.yaml`), yaml);
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "te-chval-"));
  plans = join(dir, ".teamengage");

  item("GL-0001", { status: "done" });
  item("GL-0002", { depends_on: "[GL-0001, GL-9999]" }); // dangling dep
  item("GL-0003", { status: "done", depends_on: "[GL-0002]" }); // done w/ open dep
  item("GL-0004", { status: "in_progress", depends_on: "[GL-0002]" }); // started on open dep
  item("GL-0005", { targets: '["@docs:../victim/**"]' }); // escapes the resource root
  item("GL-0006", { depends_on: '["mcp:SL-0007"]' }); // cross-workspace dep → cross_workspace_dep error (TE-0703)
  item("GL-0008");
  item("GL-0009");
  item("GL-0010");
  // TE-0346: a stale claim on a submission parked for the human reports
  // review_waiting (info), not stale_claim
  item("GL-0013", { status: "in_review" });
  // TE-0308 / K2: an idea carrying a claimable-only field → type_field;
  // every fixture item lacks `created` → required_field
  item("GL-0011", {
    type: "idea",
    ai_review: "{verdict: ok, reviewed_by: a@m#1, reviewed_at: '2026-01-01'}",
  });
  item("CY-0001", { depends_on: "[CY-0002]" });
  item("CY-0002", { depends_on: "[CY-0001]" });
  // duplicate id in a second file
  mkdirSync(join(plans, "items", "XX"), { recursive: true });
  writeFileSync(
    join(plans, "items", "XX", "XX-0001.md"),
    "---\nid: GL-0001\ntype: task\ntitle: dup\nstatus: done\nversion: 1\n---\n",
  );
  // invalid frontmatter
  writeFileSync(join(plans, "items", "XX", "XX-0002.md"), "---\nbad: [x\n---\n");
  // conflict markers
  writeFileSync(
    join(plans, "items", "XX", "XX-0003.md"),
    "---\nid: XX-0003\ntype: task\ntitle: x\n---\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n",
  );

  // claim on a missing item (also stale), a done item, a conflicted claim,
  // an unsynced claim and two claims with overlapping targets
  claim(
    "GHOST-1",
    "item: GHOST-1\nholder: a@m#1\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: ['@r:src/**']\n",
  );
  claim(
    "GL-0001",
    "item: GL-0001\nholder: b@m#2\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: ['@r:src/**']\n",
  );
  claim(
    "GL-0002",
    "item: GL-0002\nholder: c@m#3\nactor: agent\nmachine: m\nclaimed_at: now\nlast_seen: 2099-01-01T00:00:00Z\nconflicted: true\ntargets: ['@r:src/a/**']\n",
  );
  claim(
    "GL-0010",
    "item: GL-0010\nholder: d@m#4\nactor: agent\nmachine: m\nclaimed_at: now\nlast_seen: 2099-01-01T00:00:00Z\nunsynced: true\ntargets: []\n",
  );
  claim(
    "GL-0008",
    "item: GL-0008\nholder: e@m#5\nactor: agent\nmachine: m\nclaimed_at: now\nlast_seen: 2099-01-01T00:00:00Z\ntargets: ['@r:src/**']\n",
  );
  claim(
    "GL-0009",
    "item: GL-0009\nholder: f@m#6\nactor: agent\nmachine: m\nclaimed_at: now\nlast_seen: 2099-01-01T00:00:00Z\ntargets: ['@r:src/a/**']\n",
  );
  claim(
    "GL-0004",
    "item: GL-0004\nholder: g@m#7\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: []\n",
  );
  claim(
    "GL-0013",
    "item: GL-0013\nholder: h@m#8\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: []\n",
  );

  // a repo context card over the line limit
  contextDir = join(dir, "repos");
  mkdirSync(contextDir, { recursive: true });
  writeFileSync(join(contextDir, "big.context.md"), "# big\n" + "line\n".repeat(90));
  writeFileSync(join(contextDir, "small.context.md"), "# small\n");

  // a stale web bundle: source newer than dist/app.js
  webDir = join(dir, "web");
  mkdirSync(join(webDir, "dist"), { recursive: true });
  writeFileSync(join(webDir, "app.js"), "x");
  writeFileSync(join(webDir, "teamengage.css"), "x");
  writeFileSync(join(webDir, "dist", "app.js"), "x");
  utimesSync(join(webDir, "app.js"), new Date(3000), new Date(3000));
  utimesSync(join(webDir, "teamengage.css"), new Date(1000), new Date(1000));
  utimesSync(join(webDir, "dist", "app.js"), new Date(2000), new Date(2000));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function norm(findings: Finding[]): string[] {
  return findings
    .map((f) =>
      `${f.severity} ${f.kind} ${f.item ?? "-"} ${(f.message + (f.path ? ` | ${f.path}` : "")).replaceAll(dir, "<DIR>")}`,
    )
    .sort();
}

describe("every FindingKind validate() emits", () => {
  it("records the full findings list for the fixture bank", async () => {
    const idx = await Index.load(plans);
    const findings = validate(idx, {
      now: Date.parse("2026-10-08T00:00:00Z"),
      roots: { r: "/abs/root" },
      contextDir,
      reviewModels: { deep_from_tier: "heavy" },
      webDir,
    });
    expect(norm(findings)).toMatchSnapshot();
  });

  it("the set of emitted kinds matches the known list", async () => {
    const idx = await Index.load(plans);
    const kinds = new Set(
      validate(idx, {
        now: Date.parse("2026-10-08T00:00:00Z"),
        roots: { r: "/abs/root" },
        contextDir,
        reviewModels: { deep_from_tier: "heavy" },
        webDir,
      }).map((f) => f.kind),
    );
    expect([...kinds].sort()).toMatchSnapshot();
  });
});

describe("FindingKind members validate() never emits", () => {
  it("records the gap — those kinds come from daemon probes and ops checks", async () => {
    const union: FindingKind[] = [
      "dangling_ref",
      "cross_workspace_dep",
      "cycle",
      "done_with_open_deps",
      "started_on_open_dep",
      "duplicate_id",
      "invalid_frontmatter",
      "conflict_markers",
      "claim_on_missing",
      "claim_on_done",
      "overlapping_claims",
      "stale_claim",
      "review_waiting",
      "dead_claim",
      "unsynced_claim",
      "bad_target",
      "ops_playbook",
      "ops_machine",
      "ops_env",
      "ops_unit",
      "check",
      "ops_probe",
      "context_file",
      "review_models",
      "web_bundle",
      "untracked_task_file",
      "missing_source",
      "duplicate_tag",
      "unknown_tag",
    ];
    const idx = await Index.load(plans);
    const emitted = new Set(
      validate(idx, {
        now: Date.parse("2026-10-08T00:00:00Z"),
        roots: { r: "/abs/root" },
        contextDir,
        reviewModels: { deep_from_tier: "heavy" },
        webDir,
      }).map((f) => f.kind),
    );
    expect(union.filter((k) => !emitted.has(k))).toMatchSnapshot();
  });
});

describe("option switches", () => {
  it("webDir null disables the bundle check; review_models unset warns on both", async () => {
    const idx = await Index.load(plans);
    const off = validate(idx, { now: Date.parse("2026-10-08T00:00:00Z"), webDir: null });
    expect(norm(off.filter((f) => f.kind === "web_bundle"))).toEqual([]);
    const rm = validate(idx, {
      now: Date.parse("2026-10-08T00:00:00Z"),
      reviewModels: { quick: "sonnet", deep_from_tier: "heavy" },
      webDir: null,
    });
    expect(norm(rm.filter((f) => f.kind === "review_models"))).toMatchSnapshot();
    const rm2 = validate(idx, {
      now: Date.parse("2026-10-08T00:00:00Z"),
      reviewModels: { deep: "opus", deep_from_tier: "heavy" },
      webDir: null,
    });
    expect(norm(rm2.filter((f) => f.kind === "review_models"))).toMatchSnapshot();
  });
});
