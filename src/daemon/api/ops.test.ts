import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { parseClaimFile } from "../../core/claims/claims.js";
import { WorkspaceOps } from "./ops.js";
import { featureQuality } from "../../core/index/feature.js";
import { FakeClock } from "../../core/clock/clock.js";
import type { WorkspaceRuntime } from "../server/context.js";

/**
 * TE-0173: sources (idea/discussion) finish themselves — the daemon sweep
 * sets status done once every live referrer is done, the planner pool
 * offers only ready unreferenced sources, and a finished source archives
 * under auto_archive_after like any item.
 */

let home: string;
let plans: string;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let clock: FakeClock;

function item(id: string, status: string, type = "task", extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-ops-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nauto_archive_after: 30d\ndomains:\n  teamengage: { keywords: [teamengage, daemon] }\n  build: {}\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );

  // planner pool fixtures
  item("ID-0100", "draft", "idea");
  item("ID-0101", "ready", "idea");
  item("ID-0102", "ready", "idea");
  item("WS-0002", "ready", "task", 'relates: ["ID-0102"]\n');
  item("ID-0103", "ready", "idea");
  item("WS-0003", "dropped", "task", 'relates: ["ID-0103"]\n');
  item("DC-0100", "draft", "discussion");
  item("WS-0010", "draft", "task", "authored_tier: light\n");
  item("WS-0011", "draft", "task", "authored_tier: light\nvetted_by: human\n");

  // auto-complete fixtures
  item("ID-0200", "draft", "idea");
  item("WS-0020", "done", "task", 'relates: ["ID-0200"]\n');
  item("WS-0021", "done", "task", 'relates: ["ID-0200"]\n');
  item("WS-0022", "dropped", "task", 'relates: ["ID-0200"]\n');
  item("ID-0201", "ready", "idea");
  item("WS-0023", "done", "task", 'relates: ["ID-0201"]\n');
  item("WS-0024", "ready", "task", 'relates: ["ID-0201"]\n');
  item("ID-0202", "ready", "idea");
  item("DC-0200", "draft", "discussion");
  item("WS-0025", "done", "task", 'relates: ["DC-0200"]\n');
  item("ID-0203", "ready", "idea");
  item("EP-0200", "ready", "epic", 'relates: ["ID-0203"]\n');
  item("EP-0201", "done", "task", "parent: EP-0200\n");
  item("EP-0202", "dropped", "task", "parent: EP-0200\n");

  // archive fixture — a source already done for longer than auto_archive_after
  item("ID-0300", "done", "idea", "finished_at: 2020-01-01T00:00:00Z\n");

  // feature fixtures (TE-0174): FE-0001's parts are all done; FE-0002's are
  // done but a bug found under its plan stays open
  item("FE-0001", "ready", "feature");
  item("EP-0001", "ready", "epic", "feature: FE-0001\n");
  item("TS-0001", "done", "task", "parent: EP-0001\n");
  item("TS-0002", "done", "task", "parent: EP-0001\n");
  item("FE-0002", "ready", "feature");
  item("EP-0002", "ready", "epic", "feature: FE-0002\n");
  item("TS-0003", "done", "task", "parent: EP-0002\n");
  item("TS-0004", "dropped", "task", "parent: EP-0002\n");
  item("BG-0001", "ready", "bug", 'found_by: ["EP-0002"]\n');
  item("FE-0003", "ready", "feature");
  item("EP-0003", "ready", "epic", "feature: FE-0003\n");
  item("TS-0005", "done", "task", "parent: EP-0003\n");
  item("TS-0006", "in_progress", "task", "parent: EP-0003\n");

  // feature quality fixtures (TE-0254): FE-0010 has no linked epic;
  // FE-0011 only ready parts; FE-0012 finished parts plus a ready one;
  // FE-0013 a part in flight; FE-0014 only unrunnable parts — draft,
  // waiting, held, dep-blocked, paused; FE-0016 an unfinished bug part;
  // FE-0017 a problem naming a part in found_by; FE-0018 all finished
  item("FE-0010", "ready", "feature");
  item("FE-0011", "ready", "feature");
  item("EP-0011", "ready", "epic", "feature: FE-0011\n");
  item("TS-0011", "ready", "task", "parent: EP-0011\n");
  item("TS-0012", "ready", "task", "parent: EP-0011\n");
  item("FE-0012", "ready", "feature");
  item("EP-0012", "ready", "epic", "feature: FE-0012\n");
  item("TS-0013", "done", "task", "parent: EP-0012\n");
  item("TS-0014", "dropped", "task", "parent: EP-0012\n");
  item("TS-0015", "ready", "task", "parent: EP-0012\n");
  item("FE-0013", "ready", "feature");
  item("EP-0013", "ready", "epic", "feature: FE-0013\n");
  item("TS-0016", "done", "task", "parent: EP-0013\n");
  item("TS-0017", "in_progress", "task", "parent: EP-0013\n");
  item("TS-0027", "in_review", "task", "parent: EP-0013\n");
  item("FE-0014", "ready", "feature");
  item("EP-0014", "ready", "epic", "feature: FE-0014\n");
  item("TS-0018", "draft", "task", "parent: EP-0014\n");
  item("TS-0019", "waiting", "task", "parent: EP-0014\n");
  item("TS-0020", "hold", "task", "parent: EP-0014\n");
  item("TS-0021", "ready", "task", 'parent: EP-0014\ndepends_on: ["TS-0018"]\n');
  item("EP-0015", "hold", "epic", "feature: FE-0014\n");
  item("TS-0022", "ready", "task", "parent: EP-0015\n");
  item("FE-0016", "ready", "feature");
  item("EP-0016", "ready", "epic", "feature: FE-0016\n");
  item("TS-0023", "done", "task", "parent: EP-0016\n");
  item("BG-0016", "ready", "bug", "parent: EP-0016\n");
  item("FE-0017", "ready", "feature");
  item("EP-0017", "ready", "epic", "feature: FE-0017\n");
  item("TS-0024", "done", "task", "parent: EP-0017\n");
  item("BG-0017", "ready", "bug", 'found_by: ["TS-0024"]\n');
  item("FE-0018", "ready", "feature");
  item("EP-0018", "ready", "epic", "feature: FE-0018\n");
  item("TS-0025", "done", "task", "parent: EP-0018\n");
  item("TS-0026", "dropped", "task", "parent: EP-0018\n");

  // brief fixtures (TE-0179): parent-epic context, a relates source's
  // digest, the item's own submission record, and the inherit line cap
  mkdirSync(join(plans, "decisions"), { recursive: true });
  item(
    "EP-0400",
    "ready",
    "epic",
    "",
    "## Summary\nFirst goal line.\nSecond goal line.\n\n## Architecture\nlayer one\nlayer two\n",
  );
  writeFileSync(
    join(plans, "decisions", "D-0400.md"),
    `---\nid: D-0400\ntitle: "epic call"\nitem: EP-0400\ndecided_by: human\n---\n\n## Decision\nx\n`,
  );
  item(
    "DC-0400",
    "ready",
    "discussion",
    "",
    "## Summary\ntalked about cache keys\n\n## Key points\n- keys derive from the session\n\n## Decisions reached\n- keep the two-line format\n",
  );
  item("WS-0040", "ready", "task", 'parent: EP-0400\nrelates: ["DC-0400"]\n');
  item(
    "WS-0041",
    "in_review",
    "task",
    "",
    "## Summary\nsubmitted work\n\n## Evidence\n- commit abc123\n- tests: pass\n\n## For the human\n- summary: did the thing\n\n## Walkthrough\n### 2026-11-20 devin@x\n\nhow it works\n\n## Review\n- 2026-11-20T10:00:00Z rev@y issues — first pass\n  findings:\n  1. [must] fix the loop\n- 2026-11-21T10:00:00Z rev@y ok — second pass looks right\n",
  );
  item(
    "ID-0400",
    "ready",
    "idea",
    "",
    `## Summary\n${Array.from({ length: 70 }, (_, i) => `line ${i + 1}`).join("\n")}\n`,
  );
  item("WS-0042", "ready", "task", 'relates: ["ID-0400"]\n');

  // lessons fixture (TE-0182): a discussion whose ## Guidelines the
  // promote tests number, and a lessons file at the 25-line cap
  item(
    "DC-0500",
    "ready",
    "discussion",
    "domains: [teamengage]\n",
    "## Summary\ntalked about tests\n\n## Guidelines\n- always run typecheck first\n- keep tests hermetic\n- never push from an agent\n",
  );
  mkdirSync(join(plans, "lessons"), { recursive: true });
  writeFileSync(
    join(plans, "lessons", "teamengage.md"),
    `# lessons — #teamengage\n\n${Array.from({ length: 25 }, (_, i) => `- 2026-01-01 a@x — old lesson ${i + 1}`).join("\n")}\n`,
  );

  // extra_touches fixtures (TE-0183): WS-0061's claim locks src/locked.ts
  item("WS-0060", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/a.ts\n");
  item("WS-0061", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/locked.ts\n");
  item("WS-0062", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/b.ts\n");
  item("WS-0063", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/c.ts\n");

  // TE-0192: finished items must not keep claim files — one per path plus a
  // done item that gets a leftover claim file written by hand in the test
  item("WS-0070", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/o1.ts\n");
  item("WS-0071", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/o2.ts\n");
  item("WS-0072", "ready", "task", "", "## Summary\nx\n\n**Touches:** self: src/o3.ts\n");
  item("WS-0073", "done", "task", "", "## Summary\nx\n\n**Touches:** self: src/o4.ts\n");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  // TE-0310: store, sessions and ops share one clock — the sweep tests pin it
  clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("planner pool (next with role=planner)", () => {
  it("offers only ready unreferenced sources plus unvetted light drafts", () => {
    const planner = sessions.hello("planner", { role: "planner" });
    const ids = ops.next(50, undefined, planner).map((i) => i.meta.id);
    expect(ids).toContain("ID-0101"); // ready, no referrers
    expect(ids).toContain("ID-0103"); // its only referrer is dropped
    expect(ids).toContain("ID-0202"); // ready, no referrers
    expect(ids).toContain("ID-0100"); // TE-0299: stored draft migrated to ready at init
    expect(ids).toContain("DC-0100"); // same for the stored draft discussion
    expect(ids).not.toContain("ID-0102"); // live work references it
    expect(ids).not.toContain("ID-0200"); // finished referrers still reference it
    expect(ids).not.toContain("ID-0201"); // a referrer is still open
    expect(ids).toContain("WS-0010"); // unvetted light draft
    expect(ids).not.toContain("WS-0011"); // already vetted
  });

  it("a stored draft source lands ready at init — no approve step (TE-0299)", async () => {
    // ID-0100 and DC-0100 were written at status draft; the one-time
    // migration performed source_ready on each (version 1 → 2)
    for (const id of ["ID-0100", "DC-0100"]) {
      const m = ops.index.get(id)!.meta;
      expect(m.status).toBe("ready");
      expect(m.version).toBe(2);
    }
    // sources never take approve_plan — there is no draft to approve
    await expect(ops.approve("ID-0100")).rejects.toThrow(/cannot approve_plan/);
    // and a second init finds nothing to move
    const again = new PlansStore(wsr.ws, "test");
    await again.init();
    expect(again.idx.get("ID-0100")!.meta.version).toBe(2);
  });
});

describe("autoCompleteSources", () => {
  it("marks a source done once every live referrer is done", async () => {
    const due = ops.autoCompleteSourcesDue();
    expect(due).toContain("ID-0200"); // stored draft migrated to ready; two done referrers
    expect(due).toContain("DC-0200"); // migrated draft discussion, done referrer
    expect(due).toContain("ID-0203"); // epic referrer whose leaves are finished
    expect(due).not.toContain("ID-0201"); // a referrer is still open
    expect(due).not.toContain("ID-0202"); // no referrers — left for the planner
    expect(due).not.toContain("ID-0101"); // no referrers either

    const done = await ops.autoCompleteSources();
    expect(done).toEqual(expect.arrayContaining(["ID-0200", "DC-0200", "ID-0203"]));
    for (const id of ["ID-0200", "DC-0200", "ID-0203"]) {
      expect(ops.index.get(id)!.meta.status).toBe("done");
    }
    expect(ops.index.get("ID-0201")!.meta.status).toBe("ready");
    expect(ops.index.get("ID-0202")!.meta.status).toBe("ready");
  });
});

describe("auto_archive on a finished source", () => {
  it("a done source older than auto_archive_after is archived like any item", async () => {
    expect(ops.autoArchiveDue()).toContain("ID-0300");
    await ops.autoArchive();
    expect(ops.index.get("ID-0300")!.meta.archived).toBe(true);
  });
});

describe("featureStatus (TE-0174)", () => {
  it("a feature with all parts done and 0 open problems is done", async () => {
    expect(await ops.featureStatus(ops.index.get("FE-0001")!)).toBe("done");
  });

  it("a feature with all parts finished but an open problem stays in_progress", async () => {
    expect(await ops.featureStatus(ops.index.get("FE-0002")!)).toBe("in_progress");
  });

  it("a feature with open parts stays in_progress, and none at all stays planned", async () => {
    expect(await ops.featureStatus(ops.index.get("FE-0003")!)).toBe("in_progress");
  });
});

describe("featureQuality (TE-0254)", () => {
  const q = (id: string) => featureQuality(ops.index.get(id)!, ops.index.items);

  it("a feature with no linked epic is unplanned and idle", () => {
    const r = q("FE-0010");
    expect(r.completion).toBe("unplanned");
    expect(r.activity).toBe("idle");
    expect(r.progress).toEqual({ done: 0, total: 0 });
    expect(r.headline).toBe("unplanned");
  });

  it("a linked epic with only ready parts gives completion planned", () => {
    const r = q("FE-0011");
    expect(r.completion).toBe("planned");
    expect(r.activity).toBe("idle");
  });

  it("finished parts plus a ready unfinished part give incomplete and idle", () => {
    const r = q("FE-0012");
    expect(r.completion).toBe("incomplete");
    expect(r.activity).toBe("idle");
    expect(r.progress).toEqual({ done: 2, total: 3 });
    expect(r.unfinished_parts.map((p) => p.id)).toEqual(["TS-0015"]);
  });

  it("a part in flight makes the feature active and the headline says in_progress", () => {
    const r = q("FE-0013");
    expect(r.activity).toBe("active");
    expect(r.headline).toContain("in_progress");
    // in_progress and in_review both count active
    expect(r.unfinished_parts.find((p) => p.id === "TS-0017")?.state).toBe("active");
    expect(r.unfinished_parts.find((p) => p.id === "TS-0027")?.state).toBe("active");
  });

  it("unfinished parts that are all draft, blocked, waiting, held or paused give activity blocked", () => {
    const r = q("FE-0014");
    expect(r.activity).toBe("blocked");
    expect(r.unfinished_parts.map((p) => p.state).sort()).toEqual([
      "blocked",
      "draft",
      "held",
      "held",
      "waiting",
    ]);
  });

  it("an open problem gives correctness buggy even when the parts are done", () => {
    const r = q("FE-0002"); // TS-0003 done, TS-0004 dropped, BG-0001 open
    expect(r.completion).toBe("complete");
    expect(r.correctness).toBe("buggy");
    expect(r.open_problems.map((p) => p.id)).toEqual(["BG-0001"]);
  });

  it("an unfinished bug under the feature gives a headline with buggy and incomplete", () => {
    const r = q("FE-0016");
    expect(r.correctness).toBe("buggy");
    expect(r.completion).toBe("incomplete");
    expect(r.headline).toContain("buggy");
    expect(r.headline).toContain("incomplete");
  });

  it("a problem item linked only through found_by still affects correctness", () => {
    const r = q("FE-0017"); // BG-0017 names the part TS-0024, not the epic
    expect(r.open_problems.map((p) => p.id)).toEqual(["BG-0017"]);
    expect(r.correctness).toBe("buggy");
    expect(r.completion).toBe("complete");
  });

  it("all parts finished and no open problem is complete, clean, headline complete", () => {
    const r = q("FE-0018");
    expect(r.completion).toBe("complete");
    expect(r.correctness).toBe("clean");
    expect(r.headline).toBe("complete");
  });

  it("featureStatus maps the roll-up — done is complete and clean, nothing else", async () => {
    expect(await ops.featureStatus(ops.index.get("FE-0001")!)).toBe("done");
    expect(await ops.featureStatus(ops.index.get("FE-0002")!)).toBe("in_progress"); // complete but buggy
    expect(await ops.featureStatus(ops.index.get("FE-0010")!)).toBe("planned"); // unplanned
    expect(await ops.featureStatus(ops.index.get("FE-0012")!)).toBe("in_progress");
  });

  it("featureView exposes the roll-up", async () => {
    const view = await ops.featureView(ops.index.get("FE-0018")!);
    expect(view.quality.headline).toBe("complete");
    expect(view.quality.completion).toBe("complete");
  });
});

describe("brief: own record and inherited context (TE-0179)", () => {
  it("an in_review item's brief carries its Evidence and its latest Review", async () => {
    const b = await ops.brief("WS-0041");
    expect(b.submission?.evidence).toContain("commit abc123");
    expect(b.submission?.for_human).toContain("did the thing");
    expect(b.submission?.walkthrough).toContain("how it works");
    expect(b.submission?.latest_review).toContain("second pass looks right");
    expect(b.submission?.latest_review).not.toContain("first pass");
  });

  it("a task under an epic gets the full Summary, Architecture and the epic's decisions", async () => {
    const b = await ops.brief("WS-0040");
    expect(b.plan?.id).toBe("EP-0400");
    expect(b.plan?.summary).toContain("First goal line.");
    expect(b.plan?.summary).toContain("Second goal line.");
    expect(b.plan?.architecture).toContain("layer two");
    expect(b.plan?.decisions.map((d) => d.id)).toContain("D-0400");
  });

  it("a relates discussion gives its summary, key points and decisions reached", async () => {
    const b = await ops.brief("WS-0040");
    const r = b.relates.find((x) => x.ref === "DC-0400");
    expect(r?.digest).toContain("talked about cache keys");
    expect(r?.digest).toContain("keys derive from the session");
    expect(r?.digest).toContain("keep the two-line format");
  });

  it("inherited text stops at brief_inherit_lines and shows a more hint", async () => {
    const b = await ops.brief("WS-0042");
    const r = b.relates.find((x) => x.ref === "ID-0400");
    expect(r?.digest).toContain("line 60");
    expect(r?.digest).not.toContain("line 61");
    expect(r?.digest).toContain("10 more lines — brief ID-0400");
  });
});

describe("capture: the caller owns the ready transition (TE-0180)", () => {
  const eventLines = () =>
    readdirSync(join(plans, "events", "test")).flatMap((f) =>
      readFileSync(join(plans, "events", "test", f), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { item?: string; action: string; actor: string }),
    );

  it("an agent capture writes no event with the human as actor", async () => {
    const s = sessions.hello("capturer");
    const r = await ops.capture(s, {
      title: "chat about ops",
      transcript_text: "## user\n\nhi\n\n## assistant\n\nhello\n",
    });
    const mine = eventLines().filter((e) => e.item === r.id);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((e) => e.actor !== "human")).toBe(true);
    expect(mine.find((e) => e.action === "source_ready")?.actor).toBe(s.id);
    // and the record still lands ready
    expect(ops.index.get(r.id)!.meta.status).toBe("ready");
  });

  it("a captured discussion whose summary names a known domain gets that #domain", async () => {
    const s = sessions.hello("capturer2");
    const r = await ops.capture(s, {
      title: "a chat",
      summary: "how the teamengage daemon indexes the items",
      transcript_text: "x",
    });
    expect(ops.index.get(r.id)!.meta.domains).toContain("teamengage");
  });

  it("keep_raw writes the untouched export gzipped outside the plans folder (TE-0181)", async () => {
    const s = sessions.hello("capturer3");
    const r = await ops.capture(s, {
      title: "raw chat",
      transcript_text: "user: hi\nassistant: hello\n",
      keep_raw: true,
    });
    expect(r.raw_store).toBeDefined();
    expect(r.raw_store!.startsWith(plans)).toBe(false);
    // DE-0248: the raw export lands under the temp home, never the real one
    expect(r.raw_store!.startsWith(join(home, ".teamengage", "transcripts"))).toBe(true);
    expect(gunzipSync(readFileSync(r.raw_store!)).toString()).toBe(
      "user: hi\nassistant: hello\n",
    );
  });

  it("transcript paging and in:transcript search work on a stripped capture (TE-0181)", async () => {
    const s = sessions.hello("capturer4");
    const jsonl = [
      JSON.stringify({
        type: "user",
        message: { role: "user", content: "zebra question" },
      }),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "checking that" },
            { type: "tool_use", name: "Bash", input: { command: "ls" } },
          ],
        },
      }),
    ].join("\n");
    const r = await ops.capture(s, { title: "paged chat", transcript_text: jsonl });
    const t = ops.discussionTranscript(r.id, 1);
    expect(t.text).toContain("zebra question");
    expect(t.text).toContain("### tool: Bash —");
    const hits = await ops.search({ text: "zebra", in: "transcript" });
    expect(hits.map((h) => h.id)).toContain(r.id);
  });
});

describe("propose: sections keys name declared headings only (TE-0534)", () => {
  it("an unknown sections key is refused with the valid set, not dropped", async () => {
    const s = sessions.hello("sec-refuse");
    await expect(
      ops.propose(
        [
          {
            type: "discussion",
            title: "chat with stray sections",
            sections: { "What changed": "lost text" },
          },
        ],
        s,
      ),
    ).rejects.toThrow(/unknown sections 'What changed'/);
  });

  it("a kernel-managed heading is refused with the managed message", async () => {
    const s = sessions.hello("sec-managed");
    await expect(
      ops.propose(
        [
          {
            type: "discussion",
            title: "chat stuffing Notes",
            sections: { Notes: "not yours" },
          },
        ],
        s,
      ),
    ).rejects.toThrow(/kernel-managed/);
  });

  it("a case-variant key normalizes to the canonical heading", async () => {
    const s = sessions.hello("sec-case");
    const r = await ops.propose(
      [
        {
          type: "discussion",
          title: "chat with lowercase sections",
          sections: { "key points": "the substance" },
        },
      ],
      s,
    );
    const itemPath = ops.index.get(r.ids[0])!.path;
    const file = readFileSync(join(plans, itemPath), "utf8");
    expect(file).toContain("## Key points\nthe substance");
  });

  it("capture with an unknown sections key fails instead of writing an empty skeleton", async () => {
    const s = sessions.hello("sec-capture");
    const before = existsSync(join(plans, "items"))
      ? readdirSync(join(plans, "items")).length
      : 0;
    await expect(
      ops.capture(s, {
        title: "chat that would lose sections",
        sections: { "Facts worth keeping": "lost" },
        transcript_text: "user: hi\nassistant: ok\n",
      }),
    ).rejects.toThrow(/unknown sections/);
    // nothing was created — the item count is unchanged
    const after = existsSync(join(plans, "items"))
      ? readdirSync(join(plans, "items")).length
      : 0;
    expect(after).toBe(before);
  });
});

describe("curated domain lessons (TE-0182)", () => {
  it("an agent lesson does not change the file until the human accepts it", async () => {
    const s = sessions.hello("lessoner");
    const r = await ops.lesson(s, "build", "run the daemon build before route changes");
    expect(r).toMatchObject({ domain: "build" });
    expect(r.pending).toBeTypeOf("number");
    const file = join(plans, "lessons", "build.md");
    expect(existsSync(file)).toBe(false);
    const pending = await ops.pendingLessons();
    expect(pending.map((p) => p.text)).toContain(
      "run the daemon build before route changes",
    );
    await ops.settleLesson(r.pending!, "approved");
    expect(readFileSync(file, "utf8")).toContain("run the daemon build");
  });

  it("promote with a bullet number promotes that bullet", async () => {
    const r = await ops.promote("human", {
      id: "DC-0500",
      section: "guidelines",
      line: "2",
      to: "lesson",
    });
    expect((r.promotion as Record<string, unknown>).line).toBe("keep tests hermetic");
  });

  it("a duplicate lesson merges into the existing line", async () => {
    const s = sessions.hello("lessoner2");
    const file = join(plans, "lessons", "build.md");
    const first = await ops.lesson(s, "build", "git needs user.email set in fixtures");
    await ops.settleLesson(first.pending!, "approved");
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("- "));
    const second = await ops.lesson(s, "build", "  git needs   user.email set in fixtures  ");
    expect(second.merged).toBe(lines.length);
    const after = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("- "));
    expect(after.length).toBe(lines.length);
    expect(after[after.length - 1]).toContain("git needs user.email set in fixtures");
    expect(after[after.length - 1]).toContain(new Date().toISOString().slice(0, 10));
  });

  it("a repeat of a pending lesson refreshes its date, never a second entry (TE-0186)", async () => {
    const s = sessions.hello("lessoner-dup");
    const first = await ops.lesson(s, "build", "never edit a te colon line by hand");
    expect(first.pending).toBeTypeOf("number");
    const firstEntry = (await ops.pendingLessons()).find((p) => p.n === first.pending)!;
    // same lesson in different case and spacing — no second inbox entry
    await new Promise((r) => setTimeout(r, 10));
    const second = await ops.lesson(s, "build", "  NEVER   edit a TE colon line   by hand ");
    expect(second.pending).toBe(first.pending);
    const pendingAfter = await ops.pendingLessons();
    expect(pendingAfter.filter((p) => p.domain === "build" && p.text.toLowerCase().includes("te colon line"))).toHaveLength(1);
    expect(pendingAfter.find((p) => p.n === first.pending)!.at > firstEntry.at).toBe(true);
    // a different text still queues as before
    const third = await ops.lesson(s, "build", "run npm ci before a bisect");
    expect(third.pending).toBeGreaterThan(first.pending!);
  });

  it("a 'none' answer never becomes a lesson; 'none of the tests' still queues (TE-0822)", async () => {
    const s = sessions.hello("none-lesson");
    for (const text of ["none", "None", "  NONE  "]) {
      await expect(ops.lesson(s, "build", text)).rejects.toThrow(/not a lesson/);
    }
    const before = (await ops.pendingLessons()).length;
    await expect(ops.lesson(s, "build", "none — nothing surprised me")).rejects.toThrow(
      /remove the 'none' prefix/,
    );
    await expect(ops.lesson(s, "build", "none: nothing to add")).rejects.toThrow(
      /remove the 'none' prefix/,
    );
    expect((await ops.pendingLessons()).length).toBe(before);
    const r = await ops.lesson(s, "build", "none of the tests caught it — check the fixture first");
    expect(r.pending).toBeTypeOf("number");
    expect((await ops.pendingLessons()).find((p) => p.n === r.pending)?.text).toContain(
      "none of the tests",
    );
  });

  it("a 26th lesson stays pending and needs the human's drop line", async () => {
    const s = sessions.hello("lessoner3");
    const file = join(plans, "lessons", "teamengage.md");
    const count = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("- ")).length;
    const r = await ops.lesson(s, "teamengage", `overflow lesson ${count + 1}`);
    expect(r.pending).toBeTypeOf("number");
    expect(readFileSync(file, "utf8")).not.toContain(`overflow lesson ${count + 1}`);
    await expect(ops.settleLesson(r.pending!, "approved")).rejects.toThrow(/cap/);
    await expect(ops.settleLesson(r.pending!, "approved", 999)).rejects.toThrow(/no lesson 999/);
    const settled = await ops.settleLesson(r.pending!, "approved", 1);
    expect(settled.verdict).toBe("approved");
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("- "));
    expect(lines.length).toBe(count);
    expect(lines[0]).not.toContain("old lesson 1");
    expect(lines[lines.length - 1]).toContain(`overflow lesson ${count + 1}`);
  });
});

describe("extra_touches on submit (TE-0183)", () => {
  it("a declared outside-scope file lands in Evidence with its reason", async () => {
    const s = sessions.hello("xsubmit1");
    await ops.claim("WS-0060", s);
    await ops.submit("WS-0060", s, {
      summary: "the change plus one helper file",
      commits: ["abc123"],
      extra_touches: ["self: src/helper.ts"],
      extra_touches_reason: "the helper the change calls",
    });
    const file = readFileSync(join(plans, "items", "WS", "WS-0060.md"), "utf8");
    expect(file).toContain(
      "- outside scope: self: src/helper.ts — the helper the change calls",
    );
  });

  it("three extra_touches paths fail with a clear message", async () => {
    const s = sessions.hello("xsubmit2");
    await ops.claim("WS-0062", s);
    await expect(
      ops.submit("WS-0062", s, {
        summary: "x",
        commits: ["abc123"],
        extra_touches: ["self: x1.ts", "self: x2.ts", "self: x3.ts"],
        extra_touches_reason: "needed",
      }),
    ).rejects.toThrow(/at most 2/);
  });

  it("an extra_touches path inside another live claim is refused", async () => {
    const holder = sessions.hello("xholder");
    await ops.claim("WS-0061", holder); // locks self: src/locked.ts
    const s = sessions.hello("xsubmit3");
    await ops.claim("WS-0063", s);
    await expect(
      ops.submit("WS-0063", s, {
        summary: "x",
        commits: ["abc123"],
        extra_touches: ["self: src/locked.ts"],
        extra_touches_reason: "needed",
      }),
    ).rejects.toThrow(/WS-0061.*live claim/);
  });
});

describe("claim files on finished items (TE-0192)", () => {
  const claimFile = (id: string) => join(plans, "claims", `${id}.yaml`);

  it("accept, auto-accept and drop each leave no claim file", async () => {
    // accept: claim → submit → ok review → human accept
    const a = sessions.hello("orph-a");
    await ops.claim("WS-0070", a);
    expect(existsSync(claimFile("WS-0070"))).toBe(true);
    await ops.submit("WS-0070", a, { summary: "did the work" });
    const rev = sessions.hello("orph-rev");
    await ops.review("WS-0070", rev, "ok", undefined, "verified the work");
    await ops.accept("WS-0070");
    expect(ops.index.get("WS-0070")!.meta.status).toBe("done");
    expect(existsSync(claimFile("WS-0070"))).toBe(false);

    // auto-accept under autonomy: solo
    const prevAutonomy = wsr.ws.config.autonomy;
    const prevDelay = wsr.ws.config.auto_accept_after;
    wsr.ws.config.autonomy = "solo";
    wsr.ws.config.auto_accept_after = "30m";
    try {
      const b = sessions.hello("orph-b");
      await ops.claim("WS-0071", b);
      await ops.submit("WS-0071", b, { summary: "did the work" });
      await ops.review("WS-0071", rev, "ok", undefined, "verified the work");
      const accepted = await ops.autoAccept(Date.now() + 3_600_000);
      expect(accepted).toContain("WS-0071");
      expect(ops.index.get("WS-0071")!.meta.status).toBe("done");
      expect(existsSync(claimFile("WS-0071"))).toBe(false);
    } finally {
      wsr.ws.config.autonomy = prevAutonomy;
      wsr.ws.config.auto_accept_after = prevDelay;
    }

    // drop on a claimed in_progress item
    const c = sessions.hello("orph-c");
    await ops.claim("WS-0072", c);
    await ops.drop("WS-0072", "not needed");
    expect(ops.index.get("WS-0072")!.meta.status).toBe("dropped");
    expect(existsSync(claimFile("WS-0072"))).toBe(false);
  });

  it("the sweep removes a claim file left on a done item", async () => {
    const yaml = [
      "item: WS-0073",
      "holder: old@otherbox#aa11",
      "actor: agent",
      "machine: otherbox",
      "targets: []",
      "claimed_at: '2026-01-01T00:00:00Z'",
      "last_seen: '2026-01-01T00:00:00Z'",
      "",
    ].join("\n");
    writeFileSync(claimFile("WS-0073"), yaml);
    // the file watcher is what loads claims in production; the test feeds the
    // index the same parsed claim
    const claim = parseClaimFile(yaml);
    wsr.store.index.setClaim(claim);
    expect(ops.index.get("WS-0073")!.claim).toBeTruthy();

    expect(ops.orphanedClaims()).toContain("WS-0073");
    const dropped = await ops.dropOrphanedClaims();
    expect(dropped).toContain("WS-0073");
    expect(existsSync(claimFile("WS-0073"))).toBe(false);
    expect(ops.index.get("WS-0073")!.claim).toBeUndefined();
    // item itself untouched
    expect(ops.index.get("WS-0073")!.meta.status).toBe("done");
  });
});

describe("solo: a bug found in known work lands ready (TE-0199)", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };

  it("found_by an existing item lands ready under solo; light-tier and strict stay drafts; found_by adds no ordering", async () => {
    const { ids } = await wsr.store.createItems(
      [{ type: "task", title: "Solo base" }],
      human,
    );
    const [base] = ids;
    await ops.approve(base);
    const agent = sessions.hello("fb-agent");

    // strict (default): the bug stays a draft
    const strict = await ops.propose(
      [{ type: "bug", title: "Bug in base", found_by: [base] }],
      agent,
    );
    expect(strict.ready).toEqual([]);
    expect(ops.index.get(strict.ids[0])!.meta.status).toBe("draft");

    const prevAutonomy = wsr.ws.config.autonomy;
    wsr.ws.config.autonomy = "solo";
    try {
      // a light-authored proposal is vetted first — stays a draft
      const light = sessions.hello("fb-light", { tier: "light" });
      const lp = await ops.propose(
        [{ type: "bug", title: "Light bug in base", found_by: [base] }],
        light,
      );
      expect(lp.ready).toEqual([]);
      expect(ops.index.get(lp.ids[0])!.meta.status).toBe("draft");

      // found_by a dropped item is not "known work" — stays a draft
      const dp = await ops.propose(
        [{ type: "bug", title: "Bug in dropped work", found_by: ["WS-0003"] }],
        agent,
      );
      expect(dp.ready).toEqual([]);
      expect(ops.index.get(dp.ids[0])!.meta.status).toBe("draft");

      // the bug lands ready and the reply lists it — while its source is
      // still in_progress (found_by orders nothing)
      const holder = sessions.hello("fb-holder");
      await ops.claim(base, holder);
      const p = await ops.propose(
        [{ type: "bug", title: "Solo bug in base", found_by: [base] }],
        agent,
      );
      expect(p.ready).toEqual(p.ids);
      const bug = p.ids[0];
      expect(ops.index.get(bug)!.meta.status).toBe("ready");

      // found_by adds no gate: claimable while the source is in_progress
      const worker = sessions.hello("fb-worker");
      await ops.claim(bug, worker);
      expect(ops.index.get(bug)!.claim).toBeTruthy();
    } finally {
      wsr.ws.config.autonomy = prevAutonomy;
    }
  });
});

describe("auto-sweep claims nobody handles (TE-0207)", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };

  async function freshClaimed(title: string, holder: Parameters<typeof ops.claim>[1]) {
    const { ids } = await wsr.store.createItems([{ type: "task", title }], human);
    const id = ids[0];
    await ops.approve(id);
    await ops.claim(id, holder);
    return id;
  }

  beforeEach(() => {
    clock.set("2026-11-24T00:00:00Z");
    wsr.ws.config.auto_release_after = "2h";
    // TE-0423's early dead-holder bound is covered in sweeps-clock — these
    // tests pin the auto_release_after window itself
    wsr.ws.config.dead_session_release_after = "0";
  });
  afterEach(() => {
    clock.resume();
    wsr.ws.config.dead_session_release_after = "5m";
  });

  it("a dead-holder claim sweeps past the window — claim_swept event, Log line, item back to ready", async () => {
    const dead = sessions.hello("sweep-dead");
    const id = await freshClaimed("dead work", dead);
    sessions.disconnect(dead.id);

    // inside the window the claim stays
    clock.set("2026-11-24T01:59:00Z");
    expect(ops.autoReleaseDue()).not.toContain(id);

    clock.set("2026-11-24T02:01:00Z");
    const swept = await ops.autoRelease();
    const hit = swept.find((s) => s.id === id);
    expect(hit).toBeTruthy();
    expect(hit!.why).toBe("dead");
    expect(hit!.holder).toBe(dead.id);
    expect(hit!.ageMin).toBeGreaterThanOrEqual(120);

    const it2 = wsr.store.idx.get(id)!;
    expect(it2.meta.status).toBe("ready");
    expect(wsr.store.idx.claims.get(id)).toBeUndefined();
    // the file stays put — release keeps the branch and the worktree
    expect(existsSync(join(plans, it2.path))).toBe(true);
    const logSec = it2.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logSec).toContain(`dead holder ${dead.id}`);
    expect(logSec).toContain("last touch");

    const { readAllEvents } = await import("../../core/events/log.js");
    const r = await readAllEvents(join(plans, "events"));
    const ev = r.events.find((e) => e.item === id && e.action === "claim_swept");
    expect(ev?.actor).toBe("daemon");
    expect(ev?.note).toContain(dead.id);
  });

  it("a live holder with a stale claim sweeps — the adopted-phantom case", async () => {
    const live = sessions.hello("sweep-live");
    const id = await freshClaimed("phantom work", live);

    clock.set("2026-11-24T03:00:00Z");
    sessions.touch(live.id); // holder still live — only the claim went stale
    expect(sessions.isLive(live.id)).toBe(true);

    const swept = await ops.autoRelease();
    const hit = swept.find((s) => s.id === id);
    expect(hit?.why).toBe("idle");
    expect(wsr.store.idx.get(id)!.meta.status).toBe("ready");
    expect(wsr.store.idx.claims.get(id)).toBeUndefined();
  });

  it("a claim touched within the window is never swept", async () => {
    const holder = sessions.hello("sweep-fresh");
    const id = await freshClaimed("fresh work", holder);

    clock.set("2026-11-24T01:59:00Z");
    sessions.touch(holder.id);
    expect(ops.autoReleaseDue()).not.toContain(id);
    // a dead holder inside the window keeps the claim too — hello adoption
    // after a daemon restart must not lose fresh work
    sessions.disconnect(holder.id);
    expect(ops.autoReleaseDue()).not.toContain(id);
  });

  it("the sweep fires only strictly past the window — a claim exactly at it is kept", async () => {
    const holder = sessions.hello("sweep-edge");
    const id = await freshClaimed("edge work", holder);
    sessions.disconnect(holder.id); // dead holder — only the age decides

    clock.advance(2 * 60 * 60_000); // last_seen + auto_release_after, exactly
    expect(ops.autoReleaseDue()).not.toContain(id);
    clock.advance(1);
    expect(ops.autoReleaseDue()).toContain(id);
  });

  it("auto_release_after defaults to 2h and '0' disables the sweep", async () => {
    expect(wsr.ws.config.auto_release_after).toBe("2h");
    const dead = sessions.hello("sweep-cfg");
    const id = await freshClaimed("cfg work", dead);
    sessions.disconnect(dead.id);

    clock.set("2026-11-24T03:00:00Z");
    expect(ops.autoReleaseDue()).toContain(id);
    wsr.ws.config.auto_release_after = "0";
    expect(ops.autoReleaseDue()).not.toContain(id);
  });
});

describe("a claim on a ready item (TE-0808)", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };
  const claimFile = (id: string) => join(plans, "claims", `${id}.yaml`);

  // the wedge state: the item is ready but a claim file still locks it —
  // the agent API refuses every call on it, so only the sweep can free it
  async function readyWithClaim(title: string, holder: string) {
    const { ids } = await wsr.store.createItems([{ type: "task", title }], human);
    const id = ids[0];
    await ops.approve(id);
    const yaml = [
      `item: ${id}`,
      `holder: ${holder}`,
      "actor: agent",
      "machine: test",
      "targets: []",
      `claimed_at: '${clock.iso()}'`,
      `last_seen: '${clock.iso()}'`,
      "",
    ].join("\n");
    writeFileSync(claimFile(id), yaml);
    wsr.store.index.setClaim(parseClaimFile(yaml));
    return id;
  }

  beforeEach(() => {
    clock.set("2026-12-01T00:00:00Z");
    wsr.ws.config.auto_release_after = "2h";
  });
  afterEach(() => {
    clock.resume();
    wsr.ws.config.dead_session_release_after = "5m";
  });

  it("a dead holder's claim on a ready item sweeps early — the item stays ready", async () => {
    const dead = sessions.hello("ready-dead");
    const id = await readyWithClaim("wedged ready work", dead.id);
    sessions.disconnect(dead.id);

    clock.set("2026-12-01T00:05:01Z"); // past dead_session_release_after (5m)
    expect(ops.autoReleaseDue(clock.now(), undefined, () => false)).toContain(id);

    const swept = await ops.autoRelease(clock.now(), undefined, () => false);
    const hit = swept.find((s) => s.id === id);
    expect(hit).toBeTruthy();
    expect(hit!.why).toBe("dead");
    expect(wsr.store.idx.get(id)!.meta.status).toBe("ready");
    expect(wsr.store.idx.claims.get(id)).toBeUndefined();
    expect(existsSync(claimFile(id))).toBe(false);

    const { readAllEvents } = await import("../../core/events/log.js");
    const r = await readAllEvents(join(plans, "events"));
    const ev = r.events.find((e) => e.item === id && e.action === "claim_swept");
    expect(ev?.actor).toBe("daemon");
    expect(ev?.note).toContain(dead.id);
  });

  it("a live holder's claim on a ready item is kept", async () => {
    const live = sessions.hello("ready-live");
    const id = await readyWithClaim("live ready claim", live.id);

    clock.set("2026-12-01T03:00:00Z"); // past auto_release_after — the claim is stale
    sessions.touch(live.id); // the holder itself is still live
    expect(sessions.isLive(live.id)).toBe(true);
    expect(ops.autoReleaseDue()).not.toContain(id);

    const swept = await ops.autoRelease();
    expect(swept.find((s) => s.id === id)).toBeUndefined();
    expect(wsr.store.idx.claims.get(id)).toBeTruthy();
    expect(existsSync(claimFile(id))).toBe(true);
  });
});
