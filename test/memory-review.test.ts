import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { appendLesson, TEAM_LESSON_DOMAIN } from "../src/core/files/lessons.js";
import { memoryBlockLines } from "../src/core/index/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0587 / MM5: a preference or fact gets review_by = its confirm date +
 * memory_review_after (default 60d). Past it the memory is still
 * delivered — the memory: block marks it (unconfirmed) — and the inbox
 * shows one memory_review finding per memory: te memory confirm moves
 * the confirm date, drop removes it. memory_review_after: 0 turns the
 * check off; domain lessons keep the lessons_stale_after rule.
 */

const NOW = "2026-12-05T00:00:00Z";
const OLD = "2026-10-05T00:00:00Z"; // 61 days before NOW — past the 60d default
const FRESH = "2026-12-01T00:00:00Z";

let home: string;
let clock: FakeClock;
let sessions: SessionRegistry;
let opsRev: WorkspaceOps;
let opsOff: WorkspaceOps;
let plansRev: string;

async function addWorkspace(
  key: string,
  prefix: string,
  extraYaml = "",
): Promise<{ plans: string; ops: WorkspaceOps }> {
  const root = join(home, key);
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ${key}\nprefix: ${prefix}\n${extraYaml}resources: {}\n`,
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  return { plans, ops: new WorkspaceOps(wsr, sessions, undefined, home, clock) };
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-memreview-"));
  clock = new FakeClock(NOW);
  sessions = new SessionRegistry("test", undefined, clock);

  // rev: default memory_review_after (60d) — an old preference, a fresh
  // fact, an old plain lesson (the stale rule's business, not memory's)
  const rev = await addWorkspace("rev", "MR");
  plansRev = rev.plans;
  opsRev = rev.ops;
  await appendLesson(plansRev, TEAM_LESSON_DOMAIN, "seed@test#1",
    "Prefer short STE commit messages", OLD, { machine: "test" },
    { kind: "preference" });
  await appendLesson(plansRev, TEAM_LESSON_DOMAIN, "seed@test#2",
    "The build host is rpi5.local", FRESH, { machine: "test" },
    { kind: "fact" });
  await appendLesson(plansRev, "dom", "seed@test#3",
    "a plain domain lesson keeps its own rule", OLD, { machine: "test" });
  mkdirSync(join(plansRev, "items", "MR"), { recursive: true });
  writeFileSync(
    join(plansRev, "items", "MR", "MR-0001.md"),
    "---\nid: MR-0001\ntype: task\ntitle: MR-0001\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n",
  );
  await opsRev.store.reindex();

  // off: memory_review_after: 0 — the same old preference stays clean
  const off = await addWorkspace("off", "MO", "memory_review_after: 0\n");
  await appendLesson(off.plans, TEAM_LESSON_DOMAIN, "seed@test#1",
    "Prefer short STE commit messages", OLD, { machine: "test" },
    { kind: "preference" });
  opsOff = off.ops;
}, 60_000);

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("memory review_by (TE-0587)", () => {
  it("a preference 61d old shows (unconfirmed) in the memory: block and one inbox finding", async () => {
    const memories = await opsRev.sessionMemories({});
    const old = memories.find((m) => m.text.includes("STE commit"));
    const fresh = memories.find((m) => m.text.includes("rpi5"));
    expect(old?.unconfirmed).toBe(true);
    expect(fresh?.unconfirmed).toBeUndefined();

    const block = memoryBlockLines(memories).join("\n");
    expect(block).toContain("(unconfirmed)");
    expect(block).toContain("preference: Prefer short STE commit messages");

    const findings = await opsRev.findings();
    const review = findings.filter((f) => f.kind === "memory_review");
    expect(review).toHaveLength(1);
    expect(review[0].ref).toBe("#_team:1");
    expect(review[0].fix).toContain("te memory confirm #_team:1");
    // the plain lesson is not a memory — no memory_review for it, and
    // 61d is under lessons_stale_after's 90d so no stale_lesson either
    expect(findings.filter((f) => f.kind === "stale_lesson")).toHaveLength(0);
  });

  it("a submit's lessons_used moves the confirm date — the mark and finding clear", async () => {
    const holder = sessions.hello("mr-holder");
    await opsRev.claim("MR-0001", holder);
    await opsRev.submit("MR-0001", holder, {
      summary: "used the memory",
      lessons_used: ["#_team:1"],
    });
    expect((await opsRev.findings()).filter((f) => f.kind === "memory_review")).toHaveLength(0);
    const memories = await opsRev.sessionMemories({});
    expect(memories.find((m) => m.text.includes("STE commit"))?.unconfirmed).toBeUndefined();
  });

  it("te memory confirm clears the finding and the mark", async () => {
    // a second memory goes past review — the human's confirm is
    // ops.confirmMemory, what POST /api/memory/confirm runs
    await appendLesson(plansRev, TEAM_LESSON_DOMAIN, "seed@test#4",
      "Keep commit subjects in STE", OLD, { machine: "test" },
      { kind: "preference" });
    expect((await opsRev.findings()).filter((f) => f.kind === "memory_review")).toHaveLength(1);
    const r = await opsRev.confirmMemory("#_team:3");
    expect(r.id).toBe("#_team:3");
    expect((await opsRev.findings()).filter((f) => f.kind === "memory_review")).toHaveLength(0);
    const memories = await opsRev.sessionMemories({});
    expect(memories.find((m) => m.text.includes("STE"))?.unconfirmed).toBeUndefined();
  });

  it("memory_review_after: 0 turns the check off", async () => {
    const memories = await opsOff.sessionMemories({});
    expect(memories.find((m) => m.text.includes("STE commit"))?.unconfirmed).toBeUndefined();
    expect(memoryBlockLines(memories).join("\n")).not.toContain("unconfirmed");
    expect((await opsOff.findings()).filter((f) => f.kind === "memory_review")).toHaveLength(0);
  });
});
