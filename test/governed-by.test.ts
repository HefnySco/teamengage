import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { Index } from "../src/core/index/index.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { contextEnvFor, relationContextLines } from "../src/core/pack/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0397 (K-f): the claim pins the rule set — a claim on an in-scope
 * task writes one `governed_by` edge per projecting guideline with the
 * `version` pin copied at write (a `writes` relation firing on the
 * phase's `write_claim`), brief/claim show the guideline title and the
 * pin — a later version bump marks it "changed" — and a review must
 * answer each inherited `review_question`, refusing a missing one with
 * the question text. Fixture workspace: `packs: [teamengage, apps]`,
 * one App, one active guideline at version 3, tasks in scope, out of
 * scope and waived.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;
let sessions: SessionRegistry;

function item(id: string, status: string, type = "task", extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

async function contextLines(id: string, surface: "brief" | "claim"): Promise<string[]> {
  const index = await Index.load(plans);
  const it = index.get(id)!;
  const env = contextEnvFor({ ws: { plansDir: plans, name: "ws" }, store: { machine: "test" } });
  // the touches context renders beside governed_by — filter the relation under test
  return relationContextLines(env, index.items, it, surface).filter((l) =>
    l.startsWith("governed_by "),
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-gb-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, apps]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );

  // one App the tasks' Touches resolve to, one active guideline at version 3
  doc(
    "apps/self.app.md",
    "---\nid: selfapp\ntitle: self app\nstatus: active\nkind: server\nrepo: self\n---\n\nthe app\n",
  );
  doc(
    "guidelines/guard.guideline.md",
    [
      "---",
      "id: GD-0001",
      "title: guard the packs",
      "status: active",
      "version: 3",
      "applies_to:",
      "  - to: selfapp",
      "    paths: 'src/guarded/**'",
      "check: {name: guard, run: 'echo ok', repo: self}",
      "review_question: did the change guard it?",
      "---",
      "",
      "the rule",
    ].join("\n"),
  );

  // WS-0200 in scope, WS-0201 out of the path glob, WS-0202 waived
  // through its plan's waives edge, WS-0203 in scope for the review gate
  item("WS-0200", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/guarded/a.ts\n");
  item("WS-0201", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/other/b.ts\n");
  item(
    "EP-0200",
    "ready",
    "epic",
    "waivers:\n  - {to: GD-0001, reason: 'vendored code — the rule does not apply'}\n",
  );
  item(
    "WS-0202",
    "ready",
    "task",
    "parent: EP-0200\n",
    "## Summary\nx\n\n**Touches:** self: src/guarded/c.ts\n",
  );
  item("WS-0203", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/guarded/d.ts\n");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("governed_by — the claim pins the guideline version (TE-0397 / K-f)", () => {
  it("a claim on an in-scope task writes the pinned edge, one per in-scope source", async () => {
    const s = sessions.hello("holder");
    await ops.claim("WS-0200", s);
    const index = await Index.load(plans);
    const t = index.get("WS-0200")!;
    expect(t.meta.governed_by).toEqual([{ to: "GD-0001", version: 3 }]);
  });

  it("an out-of-scope and a waived task write no governed_by edge", async () => {
    const s = sessions.hello("holder-2");
    await ops.claim("WS-0201", s);
    await ops.claim("WS-0202", s);
    const index = await Index.load(plans);
    expect(index.get("WS-0201")!.meta.governed_by).toBeUndefined();
    expect(index.get("WS-0202")!.meta.governed_by).toBeUndefined();
  });

  it("brief and claim show the guideline title and the pinned version", async () => {
    for (const surface of ["brief", "claim"] as const) {
      const lines = await contextLines("WS-0200", surface);
      expect(lines).toEqual(['governed_by GD-0001 title="guard the packs" version=3']);
    }
  });

  it("a pin that differs from the current version shows as changed", async () => {
    // bump the guideline's stored version — the claim's pin stays
    doc(
      "guidelines/guard.guideline.md",
      [
        "---",
        "id: GD-0001",
        "title: guard the packs",
        "status: active",
        "version: 4",
        "applies_to:",
        "  - to: selfapp",
        "    paths: 'src/guarded/**'",
        "check: {name: guard, run: 'echo ok', repo: self}",
        "review_question: did the change guard it?",
        "---",
        "",
        "the rule",
      ].join("\n"),
    );
    const lines = await contextLines("WS-0200", "brief");
    expect(lines).toEqual([
      'governed_by GD-0001 title="guard the packs" version=3 changed (current 4)',
    ]);
  });

  it("brief lists the inherited review_question for the reviewer", async () => {
    const b = await ops.brief("WS-0203");
    expect(b.review_questions).toEqual([
      { source: "GD-0001", title: "guard the packs", question: "did the change guard it?" },
    ]);
  });

  it("a review with a missing answer is refused with the question text", async () => {
    const holder = sessions.hello("holder-3");
    const reviewer = sessions.hello("reviewer");
    await ops.claim("WS-0203", holder);
    await ops.submit("WS-0203", holder, {
      summary: "the change",
      unverified_reason: "test — no runner here",
    });
    await expect(ops.review("WS-0203", reviewer, "ok", undefined, "checked")).rejects.toThrow(
      'did the change guard it?',
    );
    await expect(
      ops.review("WS-0203", reviewer, "ok", undefined, "checked", undefined, undefined, undefined, undefined, [
        { source: "GD-0001", answer: "yes — the guarded paths pass the check" },
      ]),
    ).resolves.toBeTruthy();
    const index = await Index.load(plans);
    expect(index.get("WS-0203")!.meta.ai_review?.answers).toEqual([
      { source: "GD-0001", answer: "yes — the guarded paths pass the check" },
    ]);
  });
});
