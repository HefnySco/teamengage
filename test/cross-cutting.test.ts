import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Index } from "../src/core/index/index.js";
import { validate } from "../src/core/validate/validate.js";
import { findView, renderView } from "../src/core/pack/view.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { ForbiddenError } from "../src/core/model/errors.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0762 — the cross-cutting mark on the Touches line: '**Touches:**
 * cross-cutting — <reason>' says an item belongs to no single App on
 * purpose. The index derives `cross_cutting {reason}` (any case, three
 * separators), the K-b resolver never sees the mark as a key candidate,
 * a bare mark is a validate finding, an agent may write it on a draft but
 * never on a non-draft, and the pack's cross-cutting view lists the open
 * marked items with their reasons.
 */

let home: string;
let plans: string;
let root: string;

function item(id: string, type: string, status: string, extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function app(id: string, repo: string) {
  const abs = join(root, "apps", `${id}.app.md`);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(
    abs,
    `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\nrepo: ${repo}\n---\n\nthe app\n`,
  );
}

const touches = (entries: string) => `## Summary\nx\n\n**Touches:** ${entries}\n`;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-xcut-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage, apps]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );

  app("de_comm", "de_comm");

  item("WS-0001", "task", "ready", "", touches("cross-cutting — release notes for every module"));
  item("WS-0002", "task", "ready", "", touches("Cross-Cutting: shared docs"));
  item("WS-0003", "task", "ready", "", touches("cross-cutting"));
  item("WS-0004", "task", "ready", "", touches("de_comm: src/**"));
  item("WS-0005", "task", "done", "", touches("cross-cutting - old mark"));

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

async function load() {
  return Index.load(plans);
}

describe("cross-cutting mark — parse and derive (TE-0762)", () => {
  it("an item with '**Touches:** cross-cutting — <reason>' derives cross_cutting.reason", async () => {
    const idx = await load();
    expect(idx.get("WS-0001")!.cross_cutting).toEqual({
      reason: "release notes for every module",
    });
  });

  it("'Cross-Cutting: x' parses the same as 'cross-cutting: x' — case and separator convert", async () => {
    const idx = await load();
    expect(idx.get("WS-0002")!.cross_cutting).toEqual({ reason: "shared docs" });
    expect(idx.get("WS-0005")!.cross_cutting).toEqual({ reason: "old mark" });
  });

  it("a bare mark derives with no reason; an unmarked item derives nothing", async () => {
    const idx = await load();
    expect(idx.get("WS-0003")!.cross_cutting).toEqual({});
    expect(idx.get("WS-0004")!.cross_cutting).toBeUndefined();
  });

  it("the mark is no K-b key candidate — resolved.touches never holds it", async () => {
    const idx = await load();
    const r1 = idx.get("WS-0001")!.resolved?.touches ?? [];
    const r2 = idx.get("WS-0002")!.resolved?.touches ?? [];
    expect(r1).toEqual([]);
    expect(r2).toEqual([]);
    expect(idx.get("WS-0004")!.resolved?.touches?.[0]?.nodes).toEqual(["de_comm"]);
  });

  it("te validate reports no 'no match' finding for the mark, and a finding for a mark with no reason", async () => {
    const idx = await load();
    const findings = validate(idx);
    const unresolved = findings.filter((f) => f.kind === "unresolved_ref");
    expect(unresolved.filter((f) => f.item === "WS-0001" || f.item === "WS-0002")).toEqual([]);
    const bare = findings.filter((f) => f.kind === "cross_cutting");
    expect(bare.map((f) => f.item)).toEqual(["WS-0003"]);
    expect(bare[0]!.message).toContain("no reason");
  });

  it("the cross-cutting view lists open marked items with their reasons", async () => {
    const idx = await load();
    const packs = idx.loadedPacks();
    const resolved = findView(packs, "cross-cutting");
    expect(resolved).toBeDefined();
    const answer = renderView(idx, packs, resolved!, {});
    const rows = (answer.data as { rows?: Array<{ id: string; values?: Record<string, unknown> }> }).rows ?? [];
    expect(rows.map((r) => r.id).sort()).toEqual(["WS-0001", "WS-0002", "WS-0003"]);
    const r1 = rows.find((r) => r.id === "WS-0001")!;
    expect(r1.values?.cross_cutting).toBe("release notes for every module");
    // the done item and the unmarked item stay out
    expect(rows.map((r) => r.id)).not.toContain("WS-0004");
    expect(rows.map((r) => r.id)).not.toContain("WS-0005");
  });
});

/* ---- ops level: who may write the mark ---------------------------------- */

let home2: string;
let ops: WorkspaceOps;
let sessions: SessionRegistry;

beforeAll(async () => {
  home2 = mkdtempSync(join(tmpdir(), "te-xcut-ops-"));
  const root2 = join(home2, "Tasks");
  const plans2 = join(root2, ".teamengage");
  mkdirSync(join(plans2, "items"), { recursive: true });
  writeFileSync(
    join(plans2, "workspace.yaml"),
    "name: cc\nprefix: CC\nmode: overlay\ncommit: false\nprojects:\n  main: { prefix: MC }\n",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: root2 });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: root2 });
  execFileSync("git", ["config", "user.name", "t"], { cwd: root2 });
  execFileSync("git", ["add", "-A"], { cwd: root2 });
  execFileSync("git", ["commit", "-m", "init"], { cwd: root2 });

  const ws = resolveWorkspace(root2, { home: home2 });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home2, clock);
});

afterAll(() => rmSync(home2, { recursive: true, force: true }));

describe("cross-cutting mark — who may write it (TE-0762)", () => {
  it("an agent may write the mark on a draft; the human confirms by approving", async () => {
    const planner = sessions.hello("planner", { tier: "standard" });
    const r = await ops.propose(
      [{ type: "task", title: "marked draft", project: "main", touches: ["cross-cutting — release notes"], domains: ["test"] }],
      planner,
    );
    const id = r.ids[0];
    expect(ops.index.get(id)!.cross_cutting).toEqual({ reason: "release notes" });
  });

  it("an agent rescope that adds the mark to a ready item is refused", async () => {
    const planner = sessions.hello("planner2", { tier: "standard" });
    const r = await ops.propose(
      [{ type: "task", title: "ready item", project: "main", touches: ["main: src/**"], domains: ["test"] }],
      "human",
    );
    const id = r.ids[0];
    await ops.approve(id);
    expect(ops.index.get(id)!.meta.status).toBe("ready");
    await expect(
      ops.rescope(id, planner, { touches: ["cross-cutting — sneak it in"], reason: "try" }),
    ).rejects.toThrow(ForbiddenError);
    await expect(
      ops.rescope(id, planner, { touches: ["cross-cutting — sneak it in"], reason: "try" }),
    ).rejects.toThrow(/only the human sets it on a non-draft/);
    // and the stored Touches line is untouched
    expect(ops.index.get(id)!.meta.touches).toEqual(["main: src/**"]);
  });

  it("an agent edit that adds the mark to a ready item is refused; on a draft it is accepted", async () => {
    const planner = sessions.hello("planner3", { tier: "standard" });
    const r = await ops.propose(
      [
        { type: "task", title: "ready to mark", project: "main", touches: ["main: src/**"], domains: ["test"] },
        { type: "task", title: "draft to mark", project: "main", touches: ["main: src/**"], domains: ["test"] },
      ],
      "human",
    );
    const [readyId, draftId] = r.ids;
    await ops.approve(readyId);
    await expect(
      ops.editDraft(readyId, planner, {
        reason: "try",
        touches: ["cross-cutting — sneak it in"],
      }),
    ).rejects.toThrow(/only the human sets it on a non-draft/);
    await ops.editDraft(draftId, planner, {
      reason: "planner marks it",
      touches: ["cross-cutting — release notes for every module"],
    });
    expect(ops.index.get(draftId)!.cross_cutting).toEqual({
      reason: "release notes for every module",
    });
  });
});
