import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Index } from "../index/index.js";
import { REQUIRED_GITATTRIBUTES_LINES } from "../files/gitattributes.js";
import { validate, webBundleStale, type FindingKind } from "./validate.js";

let dir: string;
let plans: string;

function item(id: string, fields: Record<string, string> = {}) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  const meta = { status: "ready", type: "task", title: `"${id}"`, version: "1", ...fields };
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\n${Object.entries({ id, ...meta })
      .map(([k, v]) => `${k}: ${v}`)
      .join("\n")}\n---\n\n## Summary\nx\n`,
  );
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "te-val-"));
  plans = join(dir, ".teamengage");
  item("GL-0001", { status: "done" });
  item("GL-0002", { depends_on: "[GL-0001, GL-9999]" }); // dangling
  item("GL-0003", { status: "done", depends_on: "[GL-0002]" }); // done w/ open dep
  item("GL-0006", { depends_on: '["mcp:SL-0007"]' }); // TE-0703: dep on another workspace
  item("GL-0007", { parent: "GL-9999", relates: "[mcp:SL-0007, GL-9998]" }); // missing parent/relates stay warnings
  item("GL-0004", { status: "in_progress" }); // stale claim — the holder must work
  item("GL-0005", { status: "in_review" }); // stale claim — waits on the human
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
    "---\nid: XX-0003\n---\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n",
  );
  mkdirSync(join(plans, "claims"), { recursive: true });
  // claim on missing item + stale + overlapping
  writeFileSync(
    join(plans, "claims", "GHOST-1.yaml"),
    "item: GHOST-1\nholder: a@m#1\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: ['@r:src/**']\n",
  );
  writeFileSync(
    join(plans, "claims", "GL-0002.yaml"),
    "item: GL-0002\nholder: a@m#1\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: ['@r:src/a/**']\n",
  );
  writeFileSync(
    join(plans, "claims", "GL-0001.yaml"),
    "item: GL-0001\nholder: b@m#2\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: ['@r:src/**']\n",
  );
  writeFileSync(
    join(plans, "claims", "GL-0004.yaml"),
    "item: GL-0004\nholder: c@m#3\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: []\n",
  );
  writeFileSync(
    join(plans, "claims", "GL-0005.yaml"),
    "item: GL-0005\nholder: d@m#4\nactor: agent\nmachine: m\nclaimed_at: old\nlast_seen: 2020-01-01T00:00:00Z\ntargets: []\n",
  );
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("validate", () => {
  it("reports every finding kind", async () => {
    const idx = await Index.load(plans);
    const kinds = new Set(validate(idx, { now: Date.now() }).map((f) => f.kind));
    const want: FindingKind[] = [
      "dangling_ref",
      "cross_workspace_dep",
      "cycle",
      "done_with_open_deps",
      "duplicate_id",
      "invalid_frontmatter",
      "conflict_markers",
      "claim_on_missing",
      "claim_on_done",
      "overlapping_claims",
      "stale_claim",
      "review_waiting",
    ];
    for (const k of want) expect(kinds, `missing ${k}`).toContain(k);
  });

  it("TE-0346: stale_claim warns only where the holder must work; in-review waits report as review_waiting info", async () => {
    const idx = await Index.load(plans);
    const findings = validate(idx, { now: Date.now() });
    // an old claim on an in-progress item still warns
    const stale = findings.find((f) => f.kind === "stale_claim" && f.item === "GL-0004");
    expect(stale?.severity).toBe("warning");
    // an old claim on an in-review item never warns — it waits on the human
    expect(findings.some((f) => f.kind === "stale_claim" && f.item === "GL-0005")).toBe(false);
    const waiting = findings.find((f) => f.kind === "review_waiting" && f.item === "GL-0005");
    expect(waiting?.severity).toBe("info");
    expect(waiting?.message).toMatch(/waits \d+[mhd] for review/);
    // a stale claim on a non-work item (ready, done, missing) reports nothing extra
    expect(findings.some((f) => f.kind === "stale_claim" && (f.item === "GL-0002" || f.item === "GL-0001" || f.item === "GHOST-1"))).toBe(false);
  });

  it("TE-0703: a ws:ID depends_on is a cross_workspace_dep error; a missing local dep is a dangling_ref error while missing parent/relates stay warnings", async () => {
    const idx = await Index.load(plans);
    const findings = validate(idx, { now: Date.now() });
    const cross = findings.find((f) => f.kind === "cross_workspace_dep" && f.item === "GL-0006");
    expect(cross?.severity).toBe("error");
    const depMiss = findings.find((f) => f.kind === "dangling_ref" && f.item === "GL-0002" && /GL-9999/.test(f.message));
    expect(depMiss?.severity).toBe("error");
    // reference-only fields keep the old warning and skip ws: refs entirely
    const loos = findings.filter((f) => f.kind === "dangling_ref" && f.item === "GL-0007");
    expect(loos).toHaveLength(2); // parent GL-9999 + relates GL-9998; mcp:SL-0007 skipped
    expect(loos.every((f) => f.severity === "warning")).toBe(true);
  });

  it("findings carry severity, item id, path, message", async () => {
    const idx = await Index.load(plans);
    for (const f of validate(idx)) {
      expect(f.severity).toMatch(/error|warning|info/);
      expect(f.message.length).toBeGreaterThan(0);
    }
  });

  it("overlap check honours resource roots + escaped targets are findings", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-valr-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    mkdirSync(join(p, "claims"), { recursive: true });
    const mk = (id: string, extra = "") =>
      writeFileSync(
        join(p, "items", "GL", `${id}.md`),
        `---\nid: ${id}\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n${extra}---\n`,
      );
    mk("GL-0001");
    mk("GL-0002");
    mk("GL-0003", 'targets: ["@docs:../victim/**"]\n'); // escapes the root
    const claim = (item: string, targets: string) =>
      writeFileSync(
        join(p, "claims", `${item}.yaml`),
        `item: ${item}\nholder: a@m#1\nactor: agent\nmachine: m\nclaimed_at: now\nlast_seen: 2099-01-01T00:00:00Z\ntargets: [${targets}]\n`,
      );
    claim("GL-0001", "'@r:sub/**'");
    claim("GL-0002", "'@r:/abs/root/sub/x'");
    const idx = await Index.load(p);
    // without roots the two claims don't textually overlap
    expect(validate(idx, { now: Date.now() }).filter((f) => f.kind === "overlapping_claims")).toHaveLength(0);
    // with roots they do
    const withRoots = validate(idx, { now: Date.now(), roots: { r: "/abs/root" } });
    expect(withRoots.some((f) => f.kind === "overlapping_claims")).toBe(true);
    // and the escaping target is flagged
    expect(withRoots.some((f) => f.kind === "bad_target" && f.item === "GL-0003")).toBe(true);
    rmSync(d, { recursive: true, force: true });
  });

  it("GL-0368: warns when web sources are newer than the dist bundle", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-web-"));
    const p = join(d, ".teamengage", "items");
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "GL-0001.md"), "---\nid: GL-0001\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n");
    const idx = await Index.load(join(d, ".teamengage"));

    const web = join(d, "web");
    mkdirSync(join(web, "dist"), { recursive: true });
    const srcApp = join(web, "app.js");
    const srcCss = join(web, "teamengage.css");
    const distApp = join(web, "dist", "app.js");
    writeFileSync(srcApp, "x");
    writeFileSync(srcCss, "x");
    writeFileSync(distApp, "x");
    const t = (f: string, s: number) => utimesSync(f, new Date(s), new Date(s));

    // fresh bundle — no finding
    t(srcApp, 1000); t(srcCss, 1000); t(distApp, 2000);
    expect(webBundleStale(web)).toBe(false);
    expect(validate(idx, { webDir: web }).some((f) => f.kind === "web_bundle")).toBe(false);

    // app.js newer than the bundle — warning
    t(srcApp, 3000);
    expect(webBundleStale(web)).toBe(true);
    const stale = validate(idx, { webDir: web });
    const wb = stale.find((f) => f.kind === "web_bundle");
    expect(wb?.severity).toBe("warning");
    expect(wb?.path).toBe(distApp);

    // css newer than the bundle — warning too
    t(srcApp, 1000); t(srcCss, 4000);
    expect(webBundleStale(web)).toBe(true);

    // DE-0163: an imported source file (dialogs.js / markdown.js) newer
    // than the bundle is stale too — app.js itself untouched
    const srcDlg = join(web, "dialogs.js");
    writeFileSync(srcDlg, "x");
    t(srcApp, 1000); t(srcCss, 1000); t(srcDlg, 5000);
    expect(webBundleStale(web)).toBe(true);
    expect(validate(idx, { webDir: web }).some((f) => f.kind === "web_bundle")).toBe(true);

    // missing bundle with sources present — stale
    rmSync(distApp);
    expect(webBundleStale(web)).toBe(true);

    // webDir: null disables the check entirely
    expect(validate(idx, { webDir: null }).some((f) => f.kind === "web_bundle")).toBe(false);

    // a dir that is not a web dir — no finding
    expect(webBundleStale(join(d, "nowhere"))).toBe(false);

    rmSync(d, { recursive: true, force: true });
  });

  it("SC-11: one warning per missing merge=union line in the repo .gitattributes", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-ga-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    writeFileSync(
      join(p, "items", "GL", "GL-0001.md"),
      "---\nid: GL-0001\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n",
    );
    execFileSync("git", ["init", "-b", "main"], { cwd: d });
    const idx = await Index.load(p);
    const attr = join(d, ".gitattributes");
    const gitattr = (v: ReturnType<typeof validate>) => v.filter((f) => f.kind === "gitattributes");

    // no .gitattributes → one warning per required line, each naming the line
    const missing = gitattr(validate(idx, { webDir: null, plansRepoRoot: d }));
    expect(missing).toHaveLength(REQUIRED_GITATTRIBUTES_LINES.length);
    for (const line of REQUIRED_GITATTRIBUTES_LINES) {
      expect(missing.some((f) => f.message.includes(line) && f.message.includes("te init"))).toBe(true);
    }
    expect(missing.every((f) => f.severity === "warning" && f.path === attr)).toBe(true);

    // one line missing → one finding naming it
    writeFileSync(attr, REQUIRED_GITATTRIBUTES_LINES.slice(1).join("\n") + "\n");
    const one = gitattr(validate(idx, { webDir: null, plansRepoRoot: d }));
    expect(one).toHaveLength(1);
    expect(one[0].message).toContain(REQUIRED_GITATTRIBUTES_LINES[0]);

    // all lines present → no finding
    writeFileSync(attr, "# comment kept\n*.bin binary\n" + REQUIRED_GITATTRIBUTES_LINES.join("\n") + "\n");
    expect(gitattr(validate(idx, { webDir: null, plansRepoRoot: d }))).toHaveLength(0);

    // no repo root passed → the check stays off
    expect(gitattr(validate(idx, { webDir: null }))).toHaveLength(0);

    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0308 / K2: reports a stored field outside its type's set and a missing required field", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-tf-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    const mk = (id: string, body: string) => writeFileSync(join(p, "items", "GL", `${id}.md`), body);
    // an idea carrying a claimable-only field — the parser keeps it, the
    // set refuses it; an ai_review object needs verdict/reviewed_by/reviewed_at
    mk(
      "GL-0001",
      "---\nid: GL-0001\ntype: idea\ntitle: x\nstatus: ready\nversion: 1\ncreated: 2026-01-01T00:00:00Z\nai_review: {verdict: ok, reviewed_by: a@m#1, reviewed_at: '2026-01-01'}\n---\n",
    );
    // a mistyped key on a task — passthrough keeps it, the set names it
    mk(
      "GL-0002",
      "---\nid: GL-0002\ntype: task\ntitle: x\nstatus: ready\nversion: 1\ncreated: 2026-01-01T00:00:00Z\ndepens_on: [GL-0001]\n---\n",
    );
    // a task missing the required `created`
    mk("GL-0003", "---\nid: GL-0003\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n");
    // work-order types carry Touches — the valid scope field never flags
    for (const [n, type] of [
      ["GL-0004", "task"],
      ["GL-0005", "bug"],
      ["GL-0006", "spike"],
      ["GL-0007", "epic"],
    ] as const) {
      const kernelWritten = type === "epic" ? "" : "governed_by: [GD-0001]\ndeliveries: [{feature: FT-0001, added: 1, updated: 2}]\n";
      mk(
        n,
        `---\nid: ${n}\ntype: ${type}\ntitle: x\nstatus: ready\nversion: 1\ncreated: 2026-01-01T00:00:00Z\ndepends_on: []\ntouches: ['self: src/**']\n${kernelWritten}---\n`,
      );
    }
    // a feature still may not carry Touches — the delivery-record rule stays
    mk(
      "GL-0008",
      "---\nid: GL-0008\ntype: feature\ntitle: x\nstatus: ready\nversion: 1\ncreated: 2026-01-01T00:00:00Z\ntouches: ['self: src/**']\n---\n",
    );
    const idx = await Index.load(p);
    const findings = validate(idx, { webDir: null });
    const tf = findings.filter((f) => f.kind === "type_field");
    const byItem = (id: string) => tf.find((x) => x.item === id);
    expect(tf).toHaveLength(3);
    expect(byItem("GL-0001")?.message).toContain("ai_review");
    expect(byItem("GL-0001")?.message).toContain("idea");
    expect(byItem("GL-0002")?.message).toContain("depens_on");
    expect(byItem("GL-0002")?.message).toContain("task");
    expect(byItem("GL-0008")?.message).toContain("touches");
    expect(byItem("GL-0008")?.message).toContain("feature");
    for (const id of ["GL-0004", "GL-0005", "GL-0006", "GL-0007"]) {
      expect(byItem(id), id).toBeUndefined();
    }
    const rq = findings.filter((f) => f.kind === "required_field");
    expect(rq.map((x) => x.item)).toEqual(["GL-0003"]);
    expect(rq[0].message).toContain("created");
    // and the stored key survives — a report, never a rewrite
    expect(idx.get("GL-0002")!.meta.depens_on).toEqual(["GL-0001"]);
    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0348: twin_items — one warning per open same-title pair, relates exempts", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-twin-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    const mk = (id: string, title: string, status = "ready", extra = "") =>
      writeFileSync(
        join(p, "items", "GL", `${id}.md`),
        `---\nid: ${id}\ntype: task\ntitle: "${title}"\nstatus: ${status}\nversion: 1\n${extra}---\n`,
      );
    mk("GL-0001", "Same work");
    mk("GL-0002", "same   work!", "in_progress"); // twin of GL-0001
    mk("GL-0003", "Same work", "done"); // terminal — never counted
    mk("GL-0004", "Other work");
    mk("GL-0005", "other work", "ready", "relates: [GL-0004]\n"); // names its twin — exempt
    mk("GL-0006", "Same work", "ready", "project: other\n"); // another project
    const idx = await Index.load(p);
    const twin = validate(idx, { webDir: null }).filter((f) => f.kind === "twin_items");
    expect(twin).toHaveLength(1);
    expect(twin[0].severity).toBe("warning");
    expect(twin[0].item).toBe("GL-0001");
    expect(twin[0].owner).toBe("human");
    expect(twin[0].fix).toBe("drop one item, or relate them");
    // the message names the two ids and their statuses
    expect(twin[0].message).toContain("GL-0001 (ready)");
    expect(twin[0].message).toContain("GL-0002 (in_progress)");
    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0534: twin_items — blank titles never compare and terminal state comes from the node pack", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-twin-ops-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "ops", "jobs", "machine"), { recursive: true });
    writeFileSync(join(p, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage, ops]\n");
    const job = (id: string, status: string) =>
      writeFileSync(
        join(p, "ops", "jobs", "machine", `${id}.yaml`),
        `id: ${id}\nmachine: machine\nplaybook: test\ntarget: machine\nstatus: ${status}\nstarted: '2026-01-01T00:00:00Z'\nsteps: []\n`,
      );
    job("JOB-0001", "succeeded");
    job("JOB-0002", "stopped");
    job("JOB-0003", "running");
    job("JOB-0004", "running");
    const idx = await Index.load(p);
    const twin = validate(idx, { webDir: null }).filter((f) => f.kind === "twin_items");
    expect(twin).toHaveLength(0);
    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0366: simple_missing — info for a draft or in_review item with no simple text, naming the simple call", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-smpl-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    const mk = (id: string, status: string, extra = "", body = "") =>
      writeFileSync(
        join(p, "items", "GL", `${id}.md`),
        `---\nid: ${id}\ntype: task\ntitle: x\nstatus: ${status}\nversion: 1\n${extra}---\n${body}`,
      );
    mk("GL-0001", "draft"); // flagged
    mk("GL-0002", "in_review"); // flagged
    mk("GL-0003", "ready"); // other statuses are not checked
    mk("GL-0004", "draft", "", "\n## Simple\nplain words here\n"); // inline section — has simple text
    mk("GL-0005", "in_review", 'simple_source: "items/GL/GL-0005.simple.md"\n'); // companion file — has simple text
    // overlay mode: the ## Simple section lives in the task file, not the record
    mkdirSync(join(d, "tasks"), { recursive: true });
    writeFileSync(join(d, "tasks", "TASK-6.md"), "# t\n\n## Simple\nplain words here\n");
    mk("GL-0006", "draft", 'source: "tasks/TASK-6.md"\n');
    mk("GL-0007", "draft", 'source: "tasks/TASK-7.md"\n'); // source without a Simple section — flagged
    writeFileSync(join(d, "tasks", "TASK-7.md"), "# t\n\n## Summary\nx\n");
    const idx = await Index.load(p);
    const sm = validate(idx, { webDir: null }).filter((f) => f.kind === "simple_missing");
    expect(sm.map((f) => f.item).sort()).toEqual(["GL-0001", "GL-0002", "GL-0007"]);
    for (const f of sm) {
      expect(f.severity).toBe("info");
      expect(f.fix).toBe(`simple ${f.item} {text}`);
      expect(f.message).toContain(`simple ${f.item} {text}`);
    }
    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0406: conflicting_decisions — a live conflicts_with pair on one plan reports once; a superseded side clears it", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-conf-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    mkdirSync(join(p, "decisions"), { recursive: true });
    const mk = (id: string, extra = "") =>
      writeFileSync(
        join(p, "items", "GL", `${id}.md`),
        `---\nid: ${id}\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n${extra}---\n`,
      );
    // a plan root + a child — the pair shares the root; a third item on its
    // own root must never join the pair
    mk("GL-0001");
    mk("GL-0002", "parent: GL-0001\n");
    mk("GL-0003");
    mk("GL-0004");
    const decision = (id: string, item: string, extra = "", body = "") =>
      writeFileSync(
        join(p, "decisions", `${id}.md`),
        `---\nid: ${id}\ntitle: ${id} answer\nitem: ${item}\ndecided_by: human\nmachine: m\ncreated: '2026-01-01'\nversion: 1\n${extra}---\n\n## Question\nSee ${item}.\n\n## Answer\n${id} answer\n${body}`,
      );
    decision("D-0001", "GL-0001", "conflicts_with: [D-0002]\n");
    decision("D-0002", "GL-0002", "conflicts_with: [D-0001]\n");
    // one direction is enough — D-0003 names D-0004, D-0004 names nothing,
    // but they sit on different plan roots: no finding
    decision("D-0003", "GL-0003", "conflicts_with: [D-0004]\n");
    decision("D-0004", "GL-0004");
    const pairsOf = (idx: Index) =>
      validate(idx, { webDir: null }).filter((f) => f.kind === "conflicting_decisions");

    let idx = await Index.load(p);
    let pairs = pairsOf(idx);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].severity).toBe("warning");
    expect(pairs[0].owner).toBe("human");
    expect(pairs[0].fix).toBe("supersede D-0001 or D-0002");
    expect(pairs[0].message).toContain("D-0001");
    expect(pairs[0].message).toContain("D-0002");

    // a supersede record on either side clears the pair
    decision(
      "D-0002",
      "GL-0002",
      "conflicts_with: [D-0001]\n",
      '\n## Corrections\n- 2026-01-02 human — supersedes "D-0002 answer" → new answer because wrong\n',
    );
    idx = await Index.load(p);
    pairs = pairsOf(idx);
    expect(pairs).toHaveLength(0);
    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0583: lesson_memory — an unknown kind or role names the lesson line", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-lmem-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    mkdirSync(join(p, "lessons"), { recursive: true });
    writeFileSync(
      join(p, "items", "GL", "GL-0001.md"),
      "---\nid: GL-0001\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n",
    );
    writeFileSync(
      join(p, "lessons", "bad.md"),
      [
        "# lessons — #bad",
        "",
        "- 2026-01-01 agent — a good memory (kind:preference; roles:[planner]; models:[opus])",
        "- 2026-01-02 agent — a bad memory (kind:weird; roles:[boss])",
        "",
      ].join("\n"),
    );
    const idx = await Index.load(p);
    const findings = validate(idx, { webDir: null }).filter((f) => f.kind === "lesson_memory");
    expect(findings).toHaveLength(2);
    for (const f of findings) {
      expect(f.severity).toBe("warning");
      expect(f.path).toBe(join("lessons", "bad.md"));
      expect(f.message).toContain("#bad:2");
    }
    expect(findings.some((f) => f.message.includes("kind 'weird'"))).toBe(true);
    expect(findings.some((f) => f.message.includes("role 'boss'"))).toBe(true);
    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0605: lesson_memory — unknown axis and unmatched repos globs name the line", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-lsel-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    mkdirSync(join(p, "lessons"), { recursive: true });
    writeFileSync(
      join(p, "items", "GL", "GL-0001.md"),
      "---\nid: GL-0001\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n",
    );
    writeFileSync(
      join(p, "lessons", "sel.md"),
      [
        "# lessons — #sel",
        "",
        "- 2026-01-01 agent — scoped to nothing real (for bogus:[x]; apps:[selfapp])",
        "- 2026-01-02 agent — repo glob misses (for repos:[ghost_*])",
        "- 2026-01-03 agent — path qualifier misses (for paths:[ghost:src/**])",
        "- 2026-01-04 agent — a good selector (for repos:[teamengage]; paths:[teamengage:src/**]; apps:[selfapp])",
        "- 2026-01-05 agent — prose (for example) stays quiet",
        "",
      ].join("\n"),
    );
    const idx = await Index.load(p);
    const findings = validate(idx, {
      webDir: null,
      repoNames: ["teamengage", "droneengage_mavlink"],
    }).filter((f) => f.kind === "lesson_memory");
    expect(findings).toHaveLength(3);
    const byLine = (n: number) =>
      findings.filter((f) => f.message.includes(`#sel:${n}`));
    expect(byLine(1).some((f) => f.message.includes("unknown selector axis 'bogus'"))).toBe(true);
    expect(byLine(2).some((f) => f.message.includes("repos glob 'ghost_*'"))).toBe(true);
    expect(byLine(3).some((f) => f.message.includes("repo glob 'ghost'"))).toBe(true);
    expect(byLine(4)).toHaveLength(0);
    expect(byLine(5)).toHaveLength(0);
    rmSync(d, { recursive: true, force: true });
  });

  it("runs on 500 items in < 200ms (median of 5)", async () => {
    const big = mkdtempSync(join(tmpdir(), "te-bigv-"));
    const bp = join(big, ".teamengage", "items", "GL");
    mkdirSync(bp, { recursive: true });
    for (let i = 1; i <= 500; i++) {
      writeFileSync(
        join(bp, `GL-${String(i).padStart(4, "0")}.md`),
        `---\nid: GL-${String(i).padStart(4, "0")}\ntype: task\ntitle: item ${i}\nstatus: ready\nversion: 1\n---\n`,
      );
    }
    const idx = await Index.load(join(big, ".teamengage"));
    validate(idx);
    const samples: number[] = [];
    for (let run = 0; run < 5; run++) {
      const t0 = performance.now();
      validate(idx);
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    expect(samples[2]).toBeLessThan(200);
    rmSync(big, { recursive: true, force: true });
  });

  it("TE-0656: status_mismatch reports a stored epic status on a different phase than its derived one", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-valsm-"));
    const p = join(d, ".teamengage");
    const mk = (id: string, type: string, status: string, extra = "") => {
      const prefix = id.split("-")[0];
      mkdirSync(join(p, "items", prefix), { recursive: true });
      writeFileSync(
        join(p, "items", prefix, `${id}.md`),
        `---\nid: ${id}\ntype: ${type}\ntitle: "${id}"\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\nx\n`,
      );
    };
    // SM-0001: stored ready, every child done → derived done (done vs ready phases)
    mk("SM-0001", "epic", "ready");
    mk("SM-0002", "task", "done", "parent: SM-0001\n");
    // SM-0003: stored done but a live child → derived in_progress — still a different phase, still a finding
    mk("SM-0003", "epic", "done");
    mk("SM-0004", "task", "ready", "parent: SM-0003\n");
    // SM-0005: stored in_progress, children none started → derived ready — same phase family? ready vs in_progress differ → finding
    mk("SM-0005", "epic", "in_progress");
    mk("SM-0006", "task", "ready", "parent: SM-0005\n");
    // SM-0007: stored hold (ready phase) with open children → derived ready — same phase, no finding
    mk("SM-0007", "epic", "hold");
    mk("SM-0008", "task", "ready", "parent: SM-0007\n");
    // SM-0009: a source type never reports — derived names are not pack statuses
    mk("SM-0009", "idea", "ready");
    const idx = await Index.load(p);
    const found = validate(idx).filter((f) => f.kind === "status_mismatch");
    const byItem = new Map(found.map((f) => [f.item, f]));
    expect(byItem.get("SM-0001")?.severity).toBe("warning");
    expect(byItem.get("SM-0001")?.message).toContain("derived 'done'");
    expect(byItem.has("SM-0003")).toBe(true);
    expect(byItem.has("SM-0005")).toBe(true);
    expect(byItem.has("SM-0007")).toBe(false); // hold and ready share the ready phase
    expect(byItem.has("SM-0009")).toBe(false);
    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0655: agent_models — a declared model that differs from the entry is reported; silence when neither side names one", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-am-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    writeFileSync(
      join(p, "items", "GL", "GL-0001.md"),
      "---\nid: GL-0001\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n",
    );
    const home = join(d, "home");
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "machine.yaml"),
      "name: test\nrun:\n  coder: devin -p --model swe-2-flash-medium --permission-mode accept-edits --\n  reviewer: claude -p \"$TE_PROMPT\" --model haiku --permission-mode acceptEdits\n",
    );
    const idx = await Index.load(p);
    const am = (sessions: { agent: string; model?: string }[] = []) =>
      validate(idx, { webDir: null, daemonHome: home, agentModels: { map: { "swe-2-1-high": ["devin*"] }, sessions } })
        .filter((f) => f.kind === "agent_models");

    // a live devin session declares a different model — warning
    let found = am([{ agent: "devin", model: "swe-2-flash-medium" }]);
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe("warning");
    expect(found[0].message).toContain("swe-2-1-high");
    expect(found[0].message).toContain("swe-2-flash-medium");

    // no session model — the run.coder --model answers instead
    found = am([{ agent: "devin" }]);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain("swe-2-flash-medium");

    // the entry matches the declared model — silent
    found = validate(idx, {
      webDir: null,
      daemonHome: home,
      agentModels: { map: { "swe-2-flash-medium": ["devin*"] }, sessions: [] },
    }).filter((f) => f.kind === "agent_models");
    expect(found).toHaveLength(0);

    // neither side names a model — silent
    const bare = mkdtempSync(join(tmpdir(), "te-am-bare-"));
    mkdirSync(join(bare, ".teamengage"), { recursive: true });
    found = validate(idx, {
      webDir: null,
      daemonHome: bare,
      agentModels: { map: { "swe-2-1-high": ["devin*"] }, sessions: [{ agent: "devin" }] },
    }).filter((f) => f.kind === "agent_models");
    expect(found).toHaveLength(0);
    rmSync(bare, { recursive: true, force: true });

    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0746: a skills/ folder with no SKILL.md or no name+description frontmatter is a workspace_skill finding", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-wskills-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    writeFileSync(
      join(p, "items", "GL", "GL-0001.md"),
      "---\nid: GL-0001\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n",
    );
    // taskRoot resolves to d — the skills dir sits beside .teamengage
    mkdirSync(join(d, "skills", "no-skillmd"), { recursive: true });
    mkdirSync(join(d, "skills", "no-frontmatter"), { recursive: true });
    mkdirSync(join(d, "skills", "half-frontmatter"), { recursive: true });
    mkdirSync(join(d, "skills", "good"), { recursive: true });
    writeFileSync(join(d, "skills", "no-frontmatter", "SKILL.md"), "# just a heading\n");
    writeFileSync(join(d, "skills", "half-frontmatter", "SKILL.md"), "---\nname: half\n---\n# x\n");
    writeFileSync(
      join(d, "skills", "good", "SKILL.md"),
      "---\nname: good\ndescription: a good skill\n---\n# x\n",
    );
    const idx = await Index.load(p);
    const found = validate(idx, { webDir: null }).filter((f) => f.kind === "workspace_skill");
    expect(found).toHaveLength(3);
    expect(found.every((f) => f.severity === "warning")).toBe(true);
    const byDir = (name: string) => found.find((f) => f.path?.includes(name));
    expect(byDir("no-skillmd")?.message).toContain("no SKILL.md");
    expect(byDir("no-frontmatter")?.message).toContain("name and description");
    expect(byDir("half-frontmatter")?.message).toContain("description");
    expect(byDir("good")).toBeUndefined();
    rmSync(d, { recursive: true, force: true });
  });

  it("TE-0847: profile section rules — absent or blank required headings report on a non-App pack, an edit clears them, shared headings dedup", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-prof-"));
    const p = join(d, ".teamengage");
    mkdirSync(p, { recursive: true });
    mkdirSync(join(d, "packs", "prof"), { recursive: true });
    mkdirSync(join(d, "specs"), { recursive: true });
    // a non-App pack: a `spec` document type whose `roles` field selects
    // profiles; common + role-specific headings union at validate time
    writeFileSync(
      join(d, "packs", "prof", "pack.yaml"),
      `name: prof
version: 0.0.1
phases: [ready, done]
statuses:
  - {id: ready, phase: ready}
  - {id: done, phase: done, terminal: true}
turn: {human: [ready], agent: [done]}
actors: [agent, human]
profiles:
  - {id: web,    note: "browser UI"}
  - {id: mobile, note: "mobile UI"}
  - {id: api,    note: "service contract"}
types:
  - {id: task, claimable: true}
  - id: spec
    claimable: false
    files: 'specs/*.spec.md'
    statuses: [ready]
    initial: ready
    fields: [id, title, status, roles]
    required: [id, title, status]
    profile_field: roles
    profile_sections:
      common:
        required: [Purpose, Design status]
        optional: [Verification]
      profiles:
        web:    {required: [UI surfaces]}
        mobile: {required: [UI surfaces, Client platform]}
        api:    {required: [Endpoints]}
transitions:
  - {action: complete, from: [ready], to: done, by: human, types: [task]}
fields:
  id:     {kind: string}
  type:   {kind: enum, values_ref: types}
  title:  {kind: string}
  status: {kind: enum, values_ref: statuses, default: ready}
  roles:  {kind: array, items: string, optional: true}
`,
    );
    writeFileSync(join(p, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [prof]\n");
    const spec = (id: string, fm: string, body: string) =>
      writeFileSync(join(d, "specs", `${id}.spec.md`), `---\n${fm}\n---\n\n${body}`);
    const base = (id: string, extra = "") =>
      `id: ${id}\ntype: spec\ntitle: ${id}\nstatus: ready\n${extra}`;
    // two profiles, three missing required headings (one shared none here)
    spec("SP-0001", base("SP-0001", "roles: [web, api]\n"), "## Purpose\nwhy\n");
    // web+mobile share 'UI surfaces' — one finding, not two; 'Client platform' adds one
    spec(
      "SP-0002",
      base("SP-0002", "roles: [web, mobile]\n"),
      "## Purpose\nx\n## Design status\ndraft\n",
    );
    // no profile selection — no section findings at all, body or not
    spec("SP-0003", base("SP-0003"), "");
    // case-insensitive heading match; a blank required section still reports;
    // the optional 'Verification' heading stays absent without a finding
    spec(
      "SP-0004",
      base("SP-0004", "roles: [api]\n"),
      "## Purpose\nx\n## Design Status\ndraft\n## endpoints\n\n",
    );
    // field rules still run beside the section rules — a missing required
    // meta field reports required_field while sections report missing_section
    spec("SP-0005", "id: SP-0005\ntype: spec\nstatus: ready\nroles: [web]\n", "## Purpose\nx\n");
    const miss = async () => {
      const idx = await Index.load(p);
      return {
        idx,
        findings: validate(idx, { webDir: null }).filter((f) => f.kind === "missing_section"),
      };
    };
    let { findings } = await miss();
    const byItem = (id: string) => findings.filter((f) => f.item === id);
    const msgs = (id: string) => byItem(id).map((f) => f.message);
    expect(msgs("SP-0001")).toHaveLength(3);
    expect(msgs("SP-0001").join("\n")).toContain("Design status");
    expect(msgs("SP-0001").join("\n")).toContain("Endpoints");
    expect(msgs("SP-0001").join("\n")).toContain("UI surfaces");
    expect(byItem("SP-0001")[0].severity).toBe("warning");
    // the shared 'UI surfaces' heading reports once for the web+mobile pair
    const sp2 = msgs("SP-0002");
    expect(sp2.filter((m) => m.includes("UI surfaces"))).toHaveLength(1);
    expect(sp2.join("\n")).toContain("Client platform");
    expect(sp2).toHaveLength(2);
    expect(byItem("SP-0003")).toHaveLength(0);
    // '## Design Status' satisfied 'Design status'; '## endpoints' is blank
    const sp4 = byItem("SP-0004");
    expect(sp4).toHaveLength(1);
    expect(sp4[0].message).toContain("Endpoints");
    expect(sp4[0].message).toContain("empty");
    // SP-0005: required_field fires on the missing title; sections still report
    const kinds = validate(await Index.load(p), { webDir: null });
    expect(kinds.some((f) => f.kind === "required_field" && f.item === "SP-0005")).toBe(true);
    expect(kinds.filter((f) => f.kind === "missing_section" && f.item === "SP-0005")).toHaveLength(2);
    // editing the document clears its findings — never a rewrite of the file
    spec(
      "SP-0001",
      base("SP-0001", "roles: [web, api]\n"),
      "## Purpose\nwhy\n## Design status\ndraft\n## UI surfaces\nscreens\n## Endpoints\napi\n",
    );
    ({ findings } = await miss());
    expect(byItem("SP-0001")).toHaveLength(0);
    rmSync(d, { recursive: true, force: true });
  });
});
