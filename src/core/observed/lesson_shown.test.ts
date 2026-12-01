import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeClock } from "../clock/clock.js";
import { teHome, resolveWorkspace } from "../config/config.js";
import { PlansStore } from "../../daemon/store/store.js";
import { SessionRegistry } from "../../daemon/sessions/sessions.js";
import { WorkspaceOps } from "../../daemon/api/ops.js";
import { briefReply } from "../../mcp/tools/read.js";
import type { DaemonCtx } from "../../daemon/server/context.js";
import {
  LessonShownStore,
  lessonRefsShown,
  lessonShownKey,
  lessonShownRef,
} from "./lesson_shown.js";

/**
 * TE-0429: the machine-local lesson-use counters — a brief showing a
 * lesson counts once per session, the count and last-shown stamp live
 * under ~/.teamengage/observed/<ws>/, never the plans repo.
 */

const T0 = "2026-12-01T00:00:00Z";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "te-lsn-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("LessonShownStore", () => {
  it("counts one brief show per session and refreshes the last-shown stamp", () => {
    const clock = new FakeClock(T0);
    const store = new LessonShownStore({ workspace: "ws", home, clock });

    store.record("teamengage#3", "devin@m#aaa", "TE-0001");
    // a repeat brief in the same session does not count
    store.record("teamengage#3", "devin@m#aaa", "TE-0001");
    expect(store.get("teamengage#3")?.value.shown).toBe(1);

    // a second session counts — the item set dedups too
    store.record("teamengage#3", "claude@m#bbb", "TE-0001");
    const v = store.get("teamengage#3")!.value;
    expect(v.shown).toBe(2);
    expect(v.sessions.sort()).toEqual(["claude@m#bbb", "devin@m#aaa"]);
    expect(v.items).toEqual(["TE-0001"]);

    // a later show by a counted session moves only the stamp — and joins
    // the item it saw the lesson on this time
    clock.advance(3_600_000);
    const later = store.record("teamengage#3", "devin@m#aaa", "TE-0002");
    expect(later.value.shown).toBe(2);
    expect(later.value.items).toEqual(["TE-0001", "TE-0002"]);
    expect(Date.parse(later.observed_at)).toBe(clock.now());
  });

  it("keeps state under the local observed dir, never the plans dir", () => {
    const store = new LessonShownStore({ workspace: "ws", home });
    store.record("teamengage#3", "s@m#1", "TE-0001");
    const dir = store.dir();
    expect(dir).toBe(join(teHome(home), "observed", "ws", "lesson_shown"));
    expect(readdirSync(dir)).toEqual(["teamengage#3.json"]);
  });

  it("lists every stored counter and skips a corrupt file", () => {
    const store = new LessonShownStore({ workspace: "ws", home });
    store.record("teamengage#3", "s@m#1", "TE-0001");
    store.record("web#1", "s@m#2", "TE-0002");
    expect([...store.list().keys()].sort()).toEqual(["teamengage#3", "web#1"]);
  });
});

describe("lesson ref and key", () => {
  it("converts between the store key and the #domain:n ref", () => {
    expect(lessonShownRef("teamengage#3")).toBe("#teamengage:3");
    expect(lessonShownKey("#teamengage:3")).toBe("teamengage#3");
    expect(lessonShownKey(lessonShownRef("teamengage#3"))).toBe("teamengage#3");
  });
});

describe("lessonRefsShown", () => {
  const entries = [
    { ref: "#teamengage:3", line: "[#teamengage] 2026-11-13 devin@m#1 — kill the stale daemon" },
    { ref: "#teamengage:7", line: "[#teamengage] 2026-11-20 claude@m#2 — verify needs SITL first" },
  ];

  it("picks the lesson lines the reply printed — the folded tail counts none", () => {
    const reply = [
      "lessons (ranked for this item — each line names why):",
      "  - [#teamengage] 2026-11-13 devin@m#1 — kill the stale daemon (same path)",
      "  … (1 more — brief TE-0001 more=lessons)",
    ].join("\n");
    expect(lessonRefsShown(entries, reply)).toEqual(["#teamengage:3"]);
  });

  it("counts every line a full reply or a more=lessons page printed", () => {
    const reply = entries.map((l) => `  - ${l.line} (same domain)`).join("\n");
    expect(lessonRefsShown(entries, reply)).toEqual(["#teamengage:3", "#teamengage:7"]);
    expect(lessonRefsShown(entries, "no lessons here")).toEqual([]);
  });
});

describe("brief counts a shown lesson (TE-0429)", () => {
  it("one session counts once; a second session counts again", async () => {
    const clock = new FakeClock(T0);
    const root = join(home, "ws");
    const plans = join(root, ".teamengage");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    mkdirSync(join(plans, "lessons"), { recursive: true });
    writeFileSync(
      join(plans, "workspace.yaml"),
      "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
    );
    writeFileSync(
      join(plans, "items", "WS", "WS-0001.md"),
      "---\nid: WS-0001\ntype: task\ntitle: lesson task\nstatus: ready\nversion: 1\ndomains: [test-domain]\n---\n\n## Summary\nx\n",
    );
    writeFileSync(
      join(plans, "lessons", "test-domain.md"),
      "# lessons — #test-domain\n\n- 2026-11-13 devin@m#15b8 — kill the stale daemon\n",
    );
    execFileSync("git", ["init", "-q"], { cwd: plans });
    execFileSync("git", ["add", "-A"], { cwd: plans });
    execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], {
      cwd: plans,
    });

    const ws = resolveWorkspace(root, { home });
    const store = new PlansStore(ws, "test", clock);
    await store.init();
    const ops = new WorkspaceOps(
      { ws, store },
      new SessionRegistry("test", undefined, clock),
      undefined,
      home,
      clock,
    );

    // the brief ranks the lesson for the item's domain and names its ref
    const b = await ops.brief("WS-0001");
    expect(b.context_lessons.map((l) => l.ref)).toEqual(["#test-domain:1"]);
    const reply = await briefReply(ops, { home } as DaemonCtx, b);
    const text = reply.lines.join("\n");
    expect(text).toContain("kill the stale daemon");
    // the reply hands the handler the merged entries — context lessons here
    expect(reply.lessons.map((l) => l.ref)).toEqual(["#test-domain:1"]);

    // the same brief for the same session counts once — a second session adds one
    ops.noteLessonsShown(reply.lessons, text, "devin@m#aaa", "WS-0001");
    ops.noteLessonsShown(reply.lessons, text, "devin@m#aaa", "WS-0001");
    ops.noteLessonsShown(reply.lessons, text, "claude@m#bbb", "WS-0001");
    const shown = new LessonShownStore({ workspace: "ws", home }).get("test-domain#1")!;
    expect(shown.value.shown).toBe(2);
    expect(shown.value.items).toEqual(["WS-0001"]);

    // a session-less caller (the UI path) records nothing
    ops.noteLessonsShown(reply.lessons, text, undefined, "WS-0001");
    expect(new LessonShownStore({ workspace: "ws", home }).get("test-domain#1")!.value.shown).toBe(2);
  });
});
