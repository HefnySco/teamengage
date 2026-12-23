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
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0396 (K-f): the inherits construct — a guideline's `check` projects
 * onto every task whose `**Touches:**` resolves into its `applies_to`
 * scope, `te verify`'s check list carries it, the submit gate treats it
 * as an item check, a `waives` edge on the plan shows "waived" with the
 * reason, and only an active source projects. Fixture workspace:
 * `packs: [teamengage, apps]`, one App, two guidelines (active +
 * proposed), tasks in and out of the path scope.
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

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-kf-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, apps]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );

  // one App the tasks' Touches resolve to, one active + one proposed guideline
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
      "version: 1",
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
  doc(
    "guidelines/proposed.guideline.md",
    [
      "---",
      "id: GD-0002",
      "title: a draft rule",
      "status: proposed",
      "applies_to:",
      "  - to: selfapp",
      "    paths: 'src/guarded/**'",
      "check: {name: draft-check, run: 'echo no', repo: self}",
      "---",
      "",
      "still a draft",
    ].join("\n"),
  );

  // WS-0100 in scope, WS-0101 out of the path glob, WS-0102 in scope but
  // waived through its plan's waives edge, WS-0103 in scope with its own
  // ## Checks beside the inherited one
  item("WS-0100", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/guarded/a.ts\n");
  item("WS-0101", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/other/b.ts\n");
  item(
    "EP-0100",
    "ready",
    "epic",
    "waivers:\n  - {to: GD-0001, reason: 'vendored code — the rule does not apply'}\n",
  );
  item(
    "WS-0102",
    "ready",
    "task",
    "parent: EP-0100\n",
    "## Summary\nx\n\n**Touches:** self: src/guarded/c.ts\n",
  );
  item(
    "WS-0103",
    "ready",
    "task",
    "",
    "## Summary\nx\n\n**Touches:** self: src/guarded/d.ts\n\n## Checks\n- name: own\n  run: echo own\n  repo: self\n",
  );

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

describe("inherited checks (TE-0396 / K-f)", () => {
  it("lifts the **Touches:** line into the resolve field and resolves the App", async () => {
    const index = await Index.load(plans);
    const t = index.get("WS-0100")!;
    expect(t.meta.touches).toEqual(["self: src/guarded/a.ts"]);
    expect(t.resolved?.touches?.[0].nodes).toEqual(["selfapp"]);
    expect(t.resolved?.touches?.[0].path).toBe("src/guarded/a.ts");
  });

  it("an in-scope task inherits the active source's fields", async () => {
    const index = await Index.load(plans);
    const t = index.get("WS-0100")!;
    expect(t.inherited).toHaveLength(1);
    const proj = t.inherited![0];
    expect(proj.pack).toBe("apps");
    expect(proj.relation).toBe("applies_to");
    expect(proj.source).toBe("GD-0001");
    expect(proj.fields).toMatchObject({
      check: { name: "guard", run: "echo ok", repo: "self" },
      review_question: "did the change guard it?",
    });
    expect(t.exempted).toBeUndefined();
  });

  it("a task outside the path glob and a proposed source project nothing", async () => {
    const index = await Index.load(plans);
    expect(index.get("WS-0101")!.inherited).toBeUndefined();
    // GD-0002 is proposed — no task inherits its check even in scope
    for (const it of index.items.values()) {
      expect((it.inherited ?? []).every((p) => p.source !== "GD-0002")).toBe(true);
    }
  });

  it("a waives edge on the plan exempts its parts and keeps the reason", async () => {
    const index = await Index.load(plans);
    const t = index.get("WS-0102")!;
    expect(t.inherited).toBeUndefined();
    expect(t.exempted).toHaveLength(1);
    expect(t.exempted![0].source).toBe("GD-0001");
    expect(t.exempted![0].edge).toMatchObject({
      to: "GD-0001",
      reason: "vendored code — the rule does not apply",
    });
  });

  it("brief carries the inherited check named after its source, waived ones with the reason", async () => {
    const b = await ops.brief("WS-0100");
    const inherited = b.checks.filter((c) => c.inherited_from === "GD-0001");
    expect(inherited).toHaveLength(1);
    expect(inherited[0].name).toBe("GD-0001: guard");
    expect(inherited[0].run).toBe("echo ok");
    expect(inherited[0].inherited_title).toBe("guard the packs");
    expect(b.checks_waived).toEqual([]);

    const w = await ops.brief("WS-0102");
    expect(w.checks.filter((c) => c.inherited_from)).toEqual([]);
    expect(w.checks_waived).toEqual([
      {
        name: "GD-0001: guard",
        source: "GD-0001",
        title: "guard the packs",
        reason: "vendored code — the rule does not apply",
      },
    ]);

    // the item's own ## Checks and the inherited one sit side by side
    const both = await ops.brief("WS-0103");
    expect(both.checks.map((c) => c.name).sort()).toEqual(["GD-0001: guard", "own"]);
  });

  it("the submit gate treats an inherited check as an item check", async () => {
    const s = sessions.hello("gate-agent");
    await ops.claim("WS-0100", s);
    await expect(ops.submit("WS-0100", s, { summary: "the change" })).rejects.toThrow(
      "check 'GD-0001: guard' has no verify result — run te verify WS-0100 --ws ws (or",
    );
    // posting a failed result does not pass the gate
    await expect(
      ops.verifyResult("WS-0100", { check: "GD-0001: guard", exit_code: 1, passed: false }, s),
    ).resolves.toBeTruthy();
    await expect(ops.submit("WS-0100", s, { summary: "the change" })).rejects.toThrow(
      "check 'GD-0001: guard' did not pass",
    );
    // a passed result lets submit through
    await ops.verifyResult("WS-0100", { check: "GD-0001: guard", exit_code: 0, passed: true }, s);
    await expect(ops.submit("WS-0100", s, { summary: "the change" })).resolves.toBeTruthy();
  });
});
