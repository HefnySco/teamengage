import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { readLessons } from "../src/core/files/lessons.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0406: memory hygiene — a lesson with no confirm inside
 * lessons_stale_after is stale (validate finding, dropped from brief);
 * a submit's lessons_used moves its confirm date. A conflicts_with pair
 * of live decisions surfaces as a finding and marks the brief lines. A
 * superseded idea derives its mark from a newer source's `supersedes` or
 * from every referrer being closed.
 */

const T0 = "2026-11-01T00:00:00Z";

let home: string;
let plans: string;
let clock: FakeClock;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;
let sessions: SessionRegistry;

function item(id: string, status: string, type = "task", extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\nx\n`,
  );
}

function decision(id: string, itemId: string, extra = "") {
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "decisions", `${id}.md`),
    `---\nid: ${id}\ntitle: ${id} answer\nitem: ${itemId}\ndecided_by: human\nmachine: test\ncreated: '2026-10-01'\nversion: 1\n${extra}---\n\n## Question\nSee ${itemId}.\n\n## Answer\n${id} answer\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-memhyg-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: MH\nlessons_stale_after: 30d\nresources: {}\n",
  );

  // MH-0001 submits lessons_used; MH-0002/MH-0003 (parent → child) carry
  // the conflicting decisions; the MH-001x ideas cover the superseded mark
  item("MH-0001", "ready", "task", "domains: [dom]\n");
  item("MH-0002", "ready");
  item("MH-0003", "ready", "task", "parent: MH-0002\n");
  item("MH-0010", "ready", "idea");
  item("MH-0011", "ready", "idea", "supersedes: [MH-0010]\n");
  item("MH-0012", "ready", "idea");
  item("MH-0013", "dropped", "task", "relates: [MH-0012]\n");
  item("MH-0014", "ready", "idea");

  decision("D-0001", "MH-0002", "conflicts_with: [D-0002]\n");
  decision("D-0002", "MH-0003", "conflicts_with: [D-0001]\n");
  decision("D-0005", "MH-0002");
  decision("D-0006", "MH-0003");

  // one stale lesson + one fresh one, same domain
  mkdirSync(join(plans, "lessons"), { recursive: true });
  writeFileSync(
    join(plans, "lessons", "dom.md"),
    "- 2026-10-01 a@test#0001 — the old lesson nobody confirmed\n" +
      "- 2026-11-14 a@test#0001 — the fresh lesson\n",
  );

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock(T0);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("stale lessons (TE-0406)", () => {
  it("a stale lesson is flagged and a submit's lessons_used clears it", async () => {
    clock.set("2026-12-05T00:00:00Z"); // 34d past the stale lesson's date
    const stale = (await ops.findings()).filter((f) => f.kind === "stale_lesson");
    expect(stale).toHaveLength(1);
    expect(stale[0].message).toContain("#dom:1");
    expect(stale[0].fix).toContain("lessons_used");

    // the submit names the lesson by its #domain:n ref — the confirm
    // date moves to now and the finding clears
    const holder = sessions.hello("mh-holder");
    await ops.claim("MH-0001", holder);
    const r = await ops.submit("MH-0001", holder, {
      summary: "did the work",
      lessons_used: ["#dom:1", "no lesson says this"],
    });
    expect(r.warnings).toContain("lessons_used: no lesson matches 'no lesson says this'");

    const lines = await readLessons(plans, "dom");
    expect(lines[0]).toContain("2026-12-05");
    expect(lines[0]).toContain("the old lesson nobody confirmed");
    expect((await ops.findings()).filter((f) => f.kind === "stale_lesson")).toHaveLength(0);
  });

  it("a stale lesson drops out of brief; a fresh one stays", async () => {
    // the first test refreshed the stale line's date — re-seed the file
    writeFileSync(
      join(plans, "lessons", "dom.md"),
      "- 2026-10-01 a@test#0001 — the old lesson nobody confirmed\n" +
        "- 2026-11-14 a@test#0001 — the fresh lesson\n",
    );
    clock.set("2026-11-15T00:00:00Z"); // 45d on the old lesson, 1d on the fresh
    const b = await ops.brief("MH-0001");
    const lessonLines = (b.context_lessons ?? []).map((l) => l.line);
    expect(lessonLines.some((l) => l.includes("the old lesson nobody confirmed"))).toBe(false);
    expect(lessonLines.some((l) => l.includes("the fresh lesson"))).toBe(true);
  });
});

describe("conflicting decisions (TE-0406)", () => {
  it("a stored conflicts_with pair surfaces as a finding and marks the brief lines", async () => {
    const pairs = (await ops.findings()).filter((f) => f.kind === "conflicting_decisions");
    const stored = pairs.filter((f) => f.message.includes("D-0001"));
    expect(stored).toHaveLength(1);
    expect(stored[0].message).toContain("D-0002");

    const b = await ops.brief("MH-0003");
    const d2 = b.decisions.find((d) => d.meta.id === "D-0002");
    expect(d2?.conflicts).toEqual(["D-0001"]);
    const b2 = await ops.brief("MH-0002");
    const d1 = b2.decisions.find((d) => d.meta.id === "D-0001");
    expect(d1?.conflicts).toEqual(["D-0002"]);
  });

  it("conflict writes conflicts_with on both sides; either direction lands", async () => {
    const s = sessions.hello("mh-spotter");
    // the spotter is not the holder — no claim needed
    const r = await ops.conflictDecisions("d-0005", "D-0006", s);
    expect(r.decisions).toEqual(["D-0005", "D-0006"]);

    const f5 = readFileSync(join(plans, "decisions", "D-0005.md"), "utf8");
    const f6 = readFileSync(join(plans, "decisions", "D-0006.md"), "utf8");
    expect(f5).toContain("D-0006");
    expect(f6).toContain("D-0005");

    const pairs = (await ops.findings()).filter(
      (f) => f.kind === "conflicting_decisions" && f.message.includes("D-0005"),
    );
    expect(pairs).toHaveLength(1);
    expect(pairs[0].message).toContain("D-0006");

    // idempotent — a second mark adds no duplicate
    await ops.conflictDecisions("D-0005", "D-0006", s);
    expect(readFileSync(join(plans, "decisions", "D-0005.md"), "utf8").match(/D-0006/g)).toHaveLength(1);
  });
});

describe("the superseded idea mark (TE-0406)", () => {
  it("a newer source's supersedes names it; every referrer closed marks it too", () => {
    expect(ops.index.get("MH-0010")!.idea_superseded).toBe(true);
    expect(ops.index.get("MH-0012")!.idea_superseded).toBe(true);
    expect(ops.index.get("MH-0014")!.idea_superseded).toBeUndefined();
    expect(ops.index.get("MH-0011")!.idea_superseded).toBeUndefined();
  });
});
