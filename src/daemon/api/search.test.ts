import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { WorkspaceOps } from "./ops.js";
import { focusAsk } from "./api.js";
import { loadPack } from "../../core/pack/index.js";
import type { WorkspaceRuntime } from "../server/context.js";
import type { IndexedItem } from "../../core/index/index.js";
import { makeSnippet, searchDocs, type SearchDoc } from "../../core/index/search.js";

/**
 * GL-0354: search {text, domain?, limit?} over finished items, decisions
 * and lessons. Every word must hit; ranked by match; ≤30-word snippet.
 */

let home: string;
let root: string;
let plans: string;
let ops: WorkspaceOps;

const writeItem = (id: string, status: string, body: string) => {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: "${id} title"\nstatus: ${status}\npriority: 2\nversion: 1\ncreated: 2026-10-01\ndomains: [teamengage]\n---\n\n${body}`,
  );
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-search-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(plans, "lessons"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\npacks: [teamengage, apps]\n`,
  );
  for (const a of [["init", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) {
    execFileSync("git", a, { cwd: plans });
  }

  writeItem(
    "WS-0001",
    "done",
    `## Summary\nrestart the daemon cleanly\n\n## For the human\n- what: te restart restarts teamengaged\n- how: it kills the pid and spawns\n`,
  );
  writeItem("WS-0002", "done", `## Summary\nsearch finished work and decisions\n`);
  writeItem("WS-0003", "ready", `## Summary\nrestart the daemon cleanly\n`);
  // TE-0843: an open task holding the document's phrase must stay out
  writeItem("WS-0004", "ready", `## Summary\nzebraquorum belongs to an open task\n`);
  writeFileSync(
    join(plans, "items", "WS", "WS-0005.md"),
    `---\nid: WS-0005\ntype: discussion\ntitle: "saved chat"\nstatus: ready\nversion: 1\ncreated: 2026-10-01\ndomains: [teamengage]\n---\n\n## What was said\nA normal distilled line.\n`,
  );
  // transcript-only text — reachable through in: transcript alone
  writeFileSync(
    join(plans, "items", "WS", "WS-0005.transcript.md"),
    `user: the quixotic transcript word\nassistant: noted\n`,
  );
  // TE-0843: an active App document — searchable by section text
  writeFileSync(
    join(root, "apps", "de_comm.app.md"),
    `---\nid: de_comm\ntitle: DE Comm module\nkind: module\nstatus: active\ndomains: [teamengage]\n---\n\n## Purpose\nThe comm server relay.\n\n## Open decisions\n- Pick the zebraquorum handshake for the link layer.\n\n## ملاحظات\n- استخدم بروتوكول الكرمة في الاختبارات.\n`,
  );
  writeFileSync(
    join(plans, "decisions", "D-0007.md"),
    `---\nid: D-0007\ntitle: "restart through the unit file when systemd exists"\nitem: WS-0001\ndecided_by: human\n---\n\n## Decision\nUse systemctl --user restart when the unit is installed.\n`,
  );
  writeFileSync(
    join(plans, "lessons", "teamengage.md"),
    `# lessons — #teamengage\n\n- 2026-11-13 a@b — a stale spawned daemon keeps port 4747 after a build — restart it\n`,
  );

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ops = new WorkspaceOps({ ws, store } as WorkspaceRuntime, new SessionRegistry("test"));
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("searchDocs helpers", () => {
  it("every word must occur; ranked by match count, title hits weigh more", () => {
    const doc = (id: string, title: string, text: string): SearchDoc => ({
      kind: "item",
      id,
      title,
      domains: [],
      date: "",
      text,
    });
    const hits = searchDocs(
      [
        doc("A", "daemon restart", "restart the daemon"),
        doc("B", "other", "restart restart restart the daemon daemon"),
        doc("C", "restart only", "restart alone"),
      ],
      "restart daemon",
    );
    expect(hits.map((h) => h.id)).not.toContain("C");
    expect(hits.map((h) => h.id).sort()).toEqual(["A", "B"]);
  });

  it("snippets stay under 31 words and mark trimmed edges", () => {
    const words = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
    const s = makeSnippet(`prefix ${words} needle tail`, ["needle"]);
    expect(s.split(/\s+/).filter((t) => t !== "…").length).toBeLessThanOrEqual(30);
    expect(s).toContain("…");
    expect(s).toContain("needle");
  });
});

describe("WorkspaceOps.search", () => {
  it("two words return the done items that hold both, with a snippet; open items excluded", async () => {
    const hits = await ops.search({ text: "restart daemon" });
    const ids = hits.filter((h) => h.kind === "item").map((h) => h.id);
    expect(ids).toContain("WS-0001");
    expect(ids).not.toContain("WS-0003");
    expect(hits[0].snippet.length).toBeGreaterThan(0);
  });

  it("a decision that holds the words is in the result with its id", async () => {
    const hits = await ops.search({ text: "systemd" });
    expect(hits.some((h) => h.kind === "decision" && h.id === "D-0007")).toBe(true);
  });

  it("lessons are searched too", async () => {
    const hits = await ops.search({ text: "stale spawned" });
    expect(hits.some((h) => h.kind === "lesson" && h.id === "#teamengage")).toBe(true);
  });

  it("the domain filter narrows results", async () => {
    const hits = await ops.search({ text: "restart daemon", domain: "other" });
    expect(hits.filter((h) => h.kind === "item")).toEqual([]);
    const hits2 = await ops.search({ text: "restart daemon", domain: "teamengage" });
    expect(hits2.some((h) => h.kind === "item")).toBe(true);
  });

  it("TE-0843: an active document section matches by text and names its heading", async () => {
    const hits = await ops.search({ text: "zebraquorum" });
    const hit = hits.find((h) => h.id === "de_comm");
    expect(hit?.kind).toBe("item");
    expect(hit?.section).toBe("Open decisions");
    expect(hit?.snippet).toContain("zebraquorum");
    expect(hit!.snippet.split(/\s+/).filter((t) => t !== "…").length).toBeLessThanOrEqual(30);
    // the open task holding the same word stays out
    expect(hits.some((h) => h.id === "WS-0004")).toBe(false);
  });

  it("TE-0843: domain, folder-set and limit filters still apply to document hits", async () => {
    expect(
      (await ops.search({ text: "zebraquorum", domain: "other" })).some((h) => h.id === "de_comm"),
    ).toBe(false);
    expect(
      (await ops.search({ text: "zebraquorum", domain: "teamengage" })).some(
        (h) => h.id === "de_comm",
      ),
    ).toBe(true);
    // document nodes are not folder-filed — a set selector narrows them out
    expect(
      (await ops.search({ text: "zebraquorum", set: "discussion_folders" })).some(
        (h) => h.id === "de_comm",
      ),
    ).toBe(false);
    expect(await ops.search({ text: "zebraquorum", limit: 1 })).toHaveLength(1);
  });

  it("TE-0843: a changed phrase replaces the old match after reload", async () => {
    const file = join(root, "apps", "de_comm.app.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("zebraquorum", "quokka"));
    await ops.store.idx.upsertFile(file);
    expect((await ops.search({ text: "zebraquorum" })).some((h) => h.id === "de_comm")).toBe(
      false,
    );
    const hits = await ops.search({ text: "quokka" });
    expect(hits.find((h) => h.id === "de_comm")?.section).toBe("Open decisions");
  });

  it("TE-0843: an Arabic phrase returns its correct source", async () => {
    const hits = await ops.search({ text: "بروتوكول الكرمة" });
    expect(hits.find((h) => h.id === "de_comm")?.section).toBe("ملاحظات");
  });

  it("TE-0843: transcript-only text still requires in: transcript", async () => {
    expect((await ops.search({ text: "quixotic" })).some((h) => h.id === "WS-0005")).toBe(false);
    const hits = await ops.search({ text: "quixotic", in: "transcript" });
    expect(hits.some((h) => h.id === "WS-0005")).toBe(true);
  });
});

/**
 * TE-0632: the Focus ask box. Fixed questions answer off the index —
 * waiting (awaiting flag + `for`), due today (the `due` date inside the
 * UTC day), done-for-a-name (done phase + `for`) — oldest first. Free
 * text word-matches items and notes through searchDocs, notes first on
 * an equal score. The demo Focus pack supplies the real type/status
 * specs; nodes are minimal IndexedItems.
 */
const FOCUS_PACK = loadPack(
  fileURLToPath(new URL("../../../demos/focus/packs/focus/pack.yaml", import.meta.url)),
  "focus",
);

const askNode = (
  id: string,
  type: string,
  title: string,
  status: string,
  fields: Record<string, unknown> = {},
  body = "",
): IndexedItem =>
  ({
    meta: { id, type, title, status, version: 1, created: "2026-01-01T00:00:00.000Z", ...fields },
    sections: body ? [{ heading: "Notes", body }] : [],
    preamble: "",
    artifacts: [],
    checks: [],
    path: "",
    blocked: false,
    paused: false,
    blocks: [],
    children: [],
    allocations: [],
    ready: false,
    turn: "human",
    found_here: [],
    date_flags: [],
  }) as unknown as IndexedItem;

const ASK_NOW = Date.UTC(2026, 5, 15, 12);
const ask = (nodes: IndexedItem[], q: string) =>
  focusAsk(nodes, () => FOCUS_PACK, q, { now: ASK_NOW });

const askItems = (): IndexedItem[] => [
  askNode("ITM-1", "item", "Chase the human", "waiting", {
    for: "me",
    created: "2026-01-01T00:00:00.000Z",
  }),
  askNode("ITM-2", "item", "Chase Sara", "waiting", {
    for: "Sara",
    created: "2026-01-02T00:00:00.000Z",
  }),
  askNode("ITM-3", "item", "Parked unnamed", "waiting", { created: "2026-01-03T00:00:00.000Z" }),
  askNode("ITM-4", "item", "Launch plan", "ready", { created: "2026-01-04T00:00:00.000Z" }),
  askNode("ITM-5", "item", "Due today", "ready", {
    due: "2026-06-15T08:00:00.000Z",
    created: "2026-01-05T00:00:00.000Z",
  }),
  askNode("ITM-6", "item", "Due tomorrow", "ready", {
    due: "2026-06-16T08:00:00.000Z",
    created: "2026-01-06T00:00:00.000Z",
  }),
  askNode("ITM-7", "item", "Sara report", "done", {
    for: "Sara",
    created: "2026-01-07T00:00:00.000Z",
  }),
  askNode("ITM-8", "item", "My report", "done", { for: "me", created: "2026-01-08T00:00:00.000Z" }),
];

describe("focusAsk fixed questions (TE-0632)", () => {
  it("'What is waiting on me?' returns awaiting items for me or unnamed, oldest first", () => {
    const a = ask(askItems(), "What is waiting on me?");
    expect(a.question).toBe("waiting_me");
    expect(a.results.map((h) => h.id)).toEqual(["ITM-1", "ITM-3"]);
    expect(a.results[0].reason).toContain("Waiting on");
  });

  it("'What is waiting on <name>?' matches the for name only", () => {
    const a = ask(askItems(), "what is waiting on sara?");
    expect(a.question).toBe("waiting_name");
    expect(a.results.map((h) => h.id)).toEqual(["ITM-2"]);
    expect(a.results[0].reason).toContain("Sara");
  });

  it("'What is due today?' returns only items due inside the UTC day", () => {
    const a = ask(askItems(), "What is due today?");
    expect(a.question).toBe("due_today");
    expect(a.results.map((h) => h.id)).toEqual(["ITM-5"]);
    expect(a.results[0].reason).toBe("Due today.");
  });

  it("'What did I do for <name>?' returns done items for that name", () => {
    const a = ask(askItems(), "What did I do for Sara?");
    expect(a.question).toBe("did_for");
    expect(a.results.map((h) => h.id)).toEqual(["ITM-7"]);
    expect(a.results[0].reason).toContain("Sara");
  });
});

/**
 * TE-0696: the person questions — "what do I need from <names>" reads the
 * `for` strings of awaiting items, "what do I owe <name>" the `about_person`
 * strings of open items. An asked name resolves against the person cards'
 * keys (id, name, aliases, emails) like the index's `resolve: keys`; an
 * unknown name keeps its literal match. PER nodes are minimal IndexedItems
 * of the pack's person type.
 */
const personItems = (): IndexedItem[] => [
  askNode("PER-1", "person", "Sara", "ready", {
    name: "Sara",
    keys: ["sara@focus.example", "sara jane"],
  }),
  askNode("PER-2", "person", "Omar", "ready", {
    name: "Omar",
    keys: ["omar@focus.example"],
  }),
  askNode("ITM-A", "item", "Sara's answer", "waiting", {
    for: "Sara",
    created: "2026-01-02T00:00:00.000Z",
  }),
  askNode("ITM-B", "item", "Sara by mail", "waiting", {
    for: "sara@focus.example",
    created: "2026-01-05T00:00:00.000Z",
  }),
  askNode("ITM-C", "item", "Omar call", "waiting", {
    for: "Omar",
    created: "2026-01-03T00:00:00.000Z",
  }),
  askNode("ITM-D", "item", "Nobody errand", "waiting", {
    for: "Nobody",
    created: "2026-01-04T00:00:00.000Z",
  }),
  askNode("ITM-E", "item", "Sara gift", "ready", {
    about_person: "Sara",
    created: "2026-01-06T00:00:00.000Z",
  }),
  askNode("ITM-F", "item", "Sara letter", "in_progress", {
    about_person: "sara jane",
    created: "2026-01-07T00:00:00.000Z",
  }),
  askNode("ITM-G", "item", "Sara old", "done", {
    about_person: "Sara",
    created: "2026-01-01T00:00:00.000Z",
  }),
  askNode("ITM-H", "item", "My chore", "ready", {
    for: "me",
    created: "2026-01-08T00:00:00.000Z",
  }),
];

describe("focusAsk person questions (TE-0696)", () => {
  it("'What do I need from Sara and Omar?' groups the waiting items per person, oldest first", () => {
    const a = ask(personItems(), "What do I need from Sara and Omar?");
    expect(a.question).toBe("need_from");
    expect(a.results.map((h) => h.id)).toEqual(["ITM-A", "ITM-B", "ITM-C"]);
    expect(a.results.map((h) => h.group)).toEqual(["Sara", "Sara", "Omar"]);
    expect(a.results[0].reason).toContain("Sara");
  });

  it("a person key answers the same as the name — alias and email", () => {
    const byMail = ask(personItems(), "what do i need from sara@focus.example?");
    expect(byMail.results.map((h) => h.id)).toEqual(["ITM-A", "ITM-B"]);
    const byAlias = ask(personItems(), "What do I need from sara jane?");
    expect(byAlias.results.map((h) => h.id)).toEqual(["ITM-A", "ITM-B"]);
    // two asked names resolving to the same person merge into one group
    const both = ask(personItems(), "What do I need from Sara and sara jane?");
    expect(both.results.map((h) => h.id)).toEqual(["ITM-A", "ITM-B"]);
  });

  it("an unknown name keeps its literal match; a name with no items answers empty", () => {
    const a = ask(personItems(), "What do I need from Nobody?");
    expect(a.results.map((h) => h.id)).toEqual(["ITM-D"]);
    expect(a.results[0].group).toBe("nobody");
    expect(ask(personItems(), "What do I owe Zed?").results).toEqual([]);
  });

  it("'What do I owe Sara?' returns only open items naming her", () => {
    const a = ask(personItems(), "What do I owe Sara?");
    expect(a.question).toBe("owe_name");
    // ITM-G is done, ITM-A/ITM-B wait on her (they owe me), ITM-H names nobody
    expect(a.results.map((h) => h.id)).toEqual(["ITM-E", "ITM-F"]);
    // a key answers the same as the name
    const byKey = ask(personItems(), "what do i owe sara@focus.example?");
    expect(byKey.results.map((h) => h.id)).toEqual(["ITM-E", "ITM-F"]);
  });
});

describe("focusAsk free text (TE-0632)", () => {
  it("matches open items and notes; a note wins an equal-score tie over a newer item", () => {
    const nodes = [
      // the item is newer — searchDocs' own tie-break would put it first
      askNode(
        "ITM-9",
        "item",
        "Orchard chore",
        "ready",
        { created: "2026-06-01T00:00:00.000Z" },
        "orchard",
      ),
      askNode(
        "NOT-1",
        "note",
        "Orchard spray",
        "ready",
        { created: "2026-01-01T00:00:00.000Z" },
        "the orchard spray runs weekly",
      ),
      // a routine is neither an item nor a note — out of scope
      askNode("RTN-1", "routine", "Orchard routine", "ready", {}, "orchard"),
    ];
    const a = ask(nodes, "orchard");
    expect(a.question).toBeUndefined();
    expect(a.results.map((h) => `${h.kind}:${h.id}`)).toEqual(["note:NOT-1", "item:ITM-9"]);
    expect(a.results[0].kind).toBe("note");
  });

  it("every query word must hit, like the deep search", () => {
    const nodes = [askNode("ITM-9", "item", "Orchard chore", "ready", {}, "orchard rows")];
    expect(ask(nodes, "orchard tractor").results).toEqual([]);
    expect(ask(nodes, "orchard rows").results.map((h) => h.id)).toEqual(["ITM-9"]);
  });
});
