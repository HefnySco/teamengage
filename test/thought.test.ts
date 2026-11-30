import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime, DaemonCtx } from "../src/daemon/server/context.js";
import { EventBus } from "../src/daemon/api/events.js";
import { FakeClock } from "../src/core/clock/clock.js";
import {
  readRecords,
  sectionRecords,
  recordView,
  stripTrailer,
  trailerOf,
} from "../src/core/files/records.js";
import { parseItemFile } from "../src/core/files/markdown.js";
import { briefReply } from "../src/mcp/tools/read.js";

/**
 * TE-0403: the `think` call — one weighed option lands as a record in the
 * managed `## Thoughts` section (the task file in overlay mode, the item
 * file in standard), with actor, time and basis. No claim is needed; the
 * option and the reason take 40 words at most. Brief shows the rejected
 * options as one block, newest first.
 */

let home: string;
let root: string;
let plans: string;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let clock: FakeClock;
let ctx: DaemonCtx;

const NOW = "2026-12-01T10:00:00.000Z";

/** the `## Thoughts` body of the task file (overlay) or item file (standard) */
function thoughtsBody(id: string): string {
  const prefix = id.split("-")[0];
  const file = join(plans, "items", prefix, `${id}.md`);
  const doc = parseItemFile(readFileSync(file, "utf8"), file);
  const overlay = doc.sections.find((s) => s.heading === "Thoughts")?.body;
  if (overlay !== undefined) return overlay;
  const src = doc.meta.source as string | undefined;
  if (!src) return "";
  return (
    readFileSync(join(root, src), "utf8")
      .split(/^## /m)
      .find((part) => part.startsWith("Thoughts"))
      ?.replace(/^Thoughts\n/, "") ?? ""
  );
}

function taskFile(id: string): string {
  const file = join(plans, "items", id.split("-")[0], `${id}.md`);
  const doc = parseItemFile(readFileSync(file, "utf8"), file);
  return readFileSync(join(root, doc.meta.source as string), "utf8");
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-thought-"));
  root = join(home, "Tasks");
  plans = join(root, ".teamengage");
  mkdirSync(join(root, "global"), { recursive: true });
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: tasks\nprefix: WS\nmode: overlay\ncommit: false\n",
  );
  // an overlay item — the thought lands on the task file
  writeFileSync(
    join(root, "global", "TASK-01-weigh.md"),
    "---\nte: WS-0001\n---\n# TASK-01: Weigh the sync design\n\n**Depends on:** nothing\n**Touches:** teamengage: src/sync/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] a\n\n## Artifacts\n\n## Notes\n\n## Thoughts\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0001.md"),
    "---\nid: WS-0001\ntype: task\ntitle: weigh the sync design\nstatus: in_progress\nversion: 1\nsource: global/TASK-01-weigh.md\n---\n\n## Summary\nx\n",
  );
  // a standard-mode item — no source, the thought lands on the item file
  writeFileSync(
    join(plans, "items", "WS", "WS-0002.md"),
    "---\nid: WS-0002\ntype: task\ntitle: a standard task\nstatus: in_progress\nversion: 1\n---\n\n## Summary\nx\n",
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: root });
  for (const a of [
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", a, { cwd: root });
  }
  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock(NOW);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["tasks", wsr]]),
    sessions,
    bus: new EventBus(),
  };
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("think — the thought log", () => {
  it("stores one entry in the task file's ## Thoughts with its actor and time (overlay)", async () => {
    const s = sessions.hello("weigher");
    const r = await ops.think("WS-0001", s, {
      option: "a shared ledger",
      verdict: "rejected",
      reason: "sync conflicts on two machines",
    });
    expect(r.path).toBe("global/TASK-01-weigh.md");
    const body = thoughtsBody("WS-0001");
    const line = body.trim().split("\n").find((l) => l.startsWith("- "))!;
    expect(stripTrailer(line)).toBe(
      `- ${NOW} ${s.id} rejected: a shared ledger — sync conflicts on two machines`,
    );
    const t = trailerOf(line);
    expect(t).toMatchObject({
      at: NOW,
      session: s.id,
      basis: { kind: "item", ref: "WS-0001" },
    });
    // the record reads back with its typed fields
    const recs = readRecords("thought", body, "WS-0001");
    expect(recs).toHaveLength(1);
    expect(recs[0].fields).toMatchObject({
      verdict: "rejected",
      option: "a shared ledger",
      reason: "sync conflicts on two machines",
    });
  });

  it("stores on the item file in a standard item — no claim needed", async () => {
    const s = sessions.hello("chooser");
    await ops.think("WS-0002", s, {
      option: "the UDP bus",
      verdict: "chosen",
      reason: "it already carries every module",
    });
    const body = thoughtsBody("WS-0002");
    const recs = readRecords("thought", body, "WS-0002");
    expect(recs).toHaveLength(1);
    expect(recs[0].fields).toMatchObject({
      verdict: "chosen",
      option: "the UDP bus",
    });
    // the section streams read picks it up like every managed section
    const itemDoc = parseItemFile(
      readFileSync(join(plans, "items", "WS", "WS-0002.md"), "utf8"),
      "x",
    );
    expect(sectionRecords(itemDoc.sections, "WS-0002").some((r) => r.stream === "thought")).toBe(
      true,
    );
  });

  it("brief shows the rejected options as one block, newest first, no trailers", async () => {
    const s = sessions.hello("weigher");
    await ops.think("WS-0001", s, {
      option: "a poll loop",
      verdict: "rejected",
      reason: "drains the battery",
    });
    await ops.think("WS-0001", s, {
      option: "the UDP bus",
      verdict: "chosen",
      reason: "already everywhere",
    });
    const b = await ops.brief("WS-0001");
    const { sections, lines } = await briefReply(ops, ctx, b);
    const block = sections.find((x) => x.name === "thoughts")!;
    expect(block.lines[0]).toBe("rejected options (newest first):");
    expect(block.lines).toEqual([
      "rejected options (newest first):",
      "  - a poll loop — drains the battery",
      "  - a shared ledger — sync conflicts on two machines",
    ]);
    // the rendered brief carries it, and never a raw trailer
    const text = lines.join("\n");
    expect(text).toContain("rejected options (newest first):");
    expect(text).not.toContain("te:rec");
    // the record view of the stored section shows each line's provenance
    expect(recordView("thought", thoughtsBody("WS-0001"), "WS-0001")).toContain(
      "rejected: a poll loop — drains the battery",
    );
  });

  it("a text over 40 words refuses with a reason; empty and bad verdicts refuse", async () => {
    const s = sessions.hello("weigher");
    const long = Array.from({ length: 41 }, (_, i) => `w${i}`).join(" ");
    await expect(
      ops.think("WS-0001", s, { option: long, verdict: "rejected", reason: "x" }),
    ).rejects.toThrow(/over 40 words/);
    await expect(
      ops.think("WS-0001", s, { option: "x", verdict: "rejected", reason: long }),
    ).rejects.toThrow(/over 40 words/);
    await expect(
      ops.think("WS-0001", s, { option: "", verdict: "rejected", reason: "x" }),
    ).rejects.toThrow(/\{option, verdict, reason\}/);
    await expect(
      ops.think("WS-0001", s, { option: "x", verdict: "maybe", reason: "y" }),
    ).rejects.toThrow(/rejected\|chosen/);
    // a capitalized verdict is converted, not refused
    await expect(
      ops.think("WS-0001", s, { option: "upcased", verdict: "Rejected", reason: "still fine" }),
    ).resolves.toBeDefined();
    const recs = readRecords("thought", thoughtsBody("WS-0001"), "WS-0001");
    expect(recs.at(-1)!.fields.verdict).toBe("rejected");
  });

  it("the task file keeps the managed section empty-shaped; the item doc only logs the write", async () => {
    const text = taskFile("WS-0001");
    expect(text).toContain("## Thoughts\n");
    // every stored line is a `- ` record start — the section holds no prose
    const body = thoughtsBody("WS-0001");
    expect(
      body
        .trim()
        .split("\n")
        .filter(Boolean)
        .every((l) => l.startsWith("- ")),
    ).toBe(true);
  });
});
