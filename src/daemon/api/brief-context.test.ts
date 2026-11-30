import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { WorkspaceOps } from "./ops.js";
import type { WorkspaceRuntime } from "../server/context.js";
import type { DaemonCtx } from "../server/context.js";
import { briefBudget, BRIEF_BUDGET } from "../../mcp/format.js";
import { briefReply } from "../../mcp/tools/read.js";

/**
 * GL-0356 + TE-0405: the brief assembles context — the parent plan's goal
 * line, decisions of the item's chain ranked first, the ranked lessons and
 * similar done items (with the rejected options they kept), while the flat
 * domain list and the per-path history stay behind more= calls.
 */

let home: string;
let plans: string;
let ops: WorkspaceOps;
let ctx: DaemonCtx;

const writeItem = (id: string, status: string, body: string, meta = "") => {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: "${id} title"\nstatus: ${status}\npriority: 2\nversion: 1\ncreated: 2026-10-01\ndomains: [teamengage]\n${meta}---\n\n${body}`,
  );
};

const writeDecision = (id: string, item: string, title: string, extra = "") => {
  writeFileSync(
    join(plans, "decisions", `${id}.md`),
    `---\nid: ${id}\ntitle: "${title}"\nitem: ${item}\ndecided_by: human\n${extra}---\n\n## Decision\nx\n`,
  );
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-briefctx-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(plans, "lessons"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), `name: ws\nprefix: WS\n`);
  for (const a of [["init", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) {
    execFileSync("git", a, { cwd: plans });
  }

  writeItem(
    "WS-0001",
    "ready",
    `## Summary\ngive agents context from past work\n\n## Acceptance\n`,
  );
  writeItem(
    "WS-0002",
    "ready",
    `## Summary\na task\n\n**Touches:** teamengage: src/daemon/**\n`,
    `parent: WS-0001\ndepends_on: [WS-0003]\n`,
  );
  // the dependency — a done item on paths this task does not touch
  writeItem(
    "WS-0003",
    "done",
    `## Summary\nthe dependency\n\n**Touches:** other: lib/**\n\n## Log\n- 2026-10-05T00:00:00Z done\n`,
  );
  // done items on the same paths — newest (by ## Log date) first
  for (const [id, day] of [
    ["WS-0101", "2026-11-10"],
    ["WS-0102", "2026-11-11"],
    ["WS-0104", "2026-11-13"],
  ] as const) {
    writeItem(
      id,
      "done",
      `## Summary\nold work\n\n**Touches:** teamengage: src/daemon/**\n\n## For the human\n- what: did ${id}\n\n## Log\n- ${day}T00:00:00Z done\n`,
    );
  }
  // a similar done item that weighed and dropped an option (TE-0403)
  writeItem(
    "WS-0103",
    "done",
    `## Summary\nold work\n\n**Touches:** teamengage: src/daemon/**\n\n## For the human\n- what: did WS-0103\n\n## Log\n- 2026-11-12T00:00:00Z done\n\n## Thoughts\n- 2026-11-12T01:00:00Z a@test#01 rejected: the poll loop — drains the battery\n`,
  );
  // a done item on the same paths whose decision ranks 'same path' —
  // it stays out of the similar top 3 on its old date
  writeItem(
    "WS-0051",
    "done",
    `## Summary\nsibling work\n\n**Touches:** teamengage: src/daemon/**\n\n## For the human\n- what: did WS-0051\n\n## Log\n- 2026-10-02T00:00:00Z done\n`,
  );
  // a done item on other paths — out of history, same domain in `similar`
  writeItem("WS-0199", "done", `## Summary\nelsewhere\n\n**Touches:** teamengage: web/**\n`);
  // TE-0197: open bugs on the same paths; dropped and non-overlapping excluded
  const bugItem = (id: string, status: string, touches: string, extra = "type: bug") =>
    writeFileSync(
      join(plans, "items", "WS", `${id}.md`),
      `---\nid: ${id}\n${extra}\ntitle: "${id} bug"\nstatus: ${status}\npriority: 2\nversion: 1\ncreated: 2026-10-01\n---\n\n**Touches:** ${touches}\n\n## Summary\nx\n`,
    );
  bugItem("WS-0200", "ready", "teamengage: src/daemon/**");
  bugItem("WS-0201", "ready", "teamengage: src/daemon/**", "type: task\ndomains: [bug]");
  bugItem("WS-0202", "dropped", "teamengage: src/daemon/**");
  bugItem("WS-0203", "ready", "teamengage: web/**");
  // decision on the item itself → `decisions` relation 'this item'
  writeDecision("D-0007", "WS-0002", "own decision");
  // decision on the dependency → `decisions` relation 'dependency'
  writeDecision("D-0009", "WS-0003", "dep call", `question: "Ship the dep first?"\n`);
  // decision on the parent plan → `decisions` relation 'same plan'
  writeDecision("D-0010", "WS-0001", "plan call");
  // decision on a same-domain item with no other link → domain_decisions only
  writeItem("WS-0050", "done", `## Summary\nsibling\n\n**Touches:** teamengage: web/**\n`);
  writeDecision("D-0008", "WS-0050", "same-domain call");
  // decision on a same-path item → context_decisions, with its question
  writeDecision("D-0011", "WS-0051", "path call", `question: "Keep the flat list?"\n`);
  // lessons: a same-domain pair and a same-path one from another domain;
  // an unrelated line must stay out entirely
  writeFileSync(
    join(plans, "lessons", "teamengage.md"),
    `# lessons — #teamengage\n\n- 2026-10-01 a@test#01 — old domain lesson\n- 2026-11-20 a@test#01 — fresh domain lesson\n`,
  );
  writeFileSync(
    join(plans, "lessons", "other.md"),
    `# lessons — #other\n\n- 2026-10-05 a@test#01 — the daemon port probe races the store\n- 2026-10-06 a@test#01 — unrelated note about fonts\n`,
  );

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  ops = new WorkspaceOps({ ws, store } as WorkspaceRuntime, new SessionRegistry("test"));
  ctx = { home } as DaemonCtx;
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("brief: context from past work (GL-0356)", () => {
  it("shows the parent plan's goal line", async () => {
    const b = await ops.brief("WS-0002");
    expect(b.plan_goal).toBe("give agents context from past work");
  });

  it("history rows for the item's Touches, newest first + total (TE-0197: all rows, the renderer folds them)", async () => {
    const b = await ops.brief("WS-0002");
    expect(b.history_total).toBe(5);
    expect(b.history.map((r) => r.id)).toEqual([
      "WS-0104",
      "WS-0103",
      "WS-0102",
      "WS-0101",
      "WS-0051",
    ]);
    expect(b.history[0].what).toContain("did WS-0104");
  });

  it("open bugs overlapping the item's Touches (TE-0197): bug type or #bug domain, open only", async () => {
    const b = await ops.brief("WS-0002");
    expect(b.open_bugs.map((x) => x.id)).toEqual(["WS-0201", "WS-0200"]);
    expect(b.open_bugs[0]).toMatchObject({ status: "ready", title: "WS-0201 bug" });
    // dropped and non-overlapping bugs are absent
    expect(b.open_bugs.map((x) => x.id)).not.toContain("WS-0202");
    expect(b.open_bugs.map((x) => x.id)).not.toContain("WS-0203");
    // an item whose paths nothing buggy touches gets an empty list
    expect((await ops.brief("WS-0001")).open_bugs).toEqual([]);
  });
});

describe("brief: ranked context (TE-0405)", () => {
  it("decisions cover the item, its dependencies and the parent chain — relation tagged", async () => {
    const b = await ops.brief("WS-0002");
    expect(b.decisions.map((d) => `${d.meta.id}:${d.relation}`)).toEqual([
      "D-0007:this item",
      "D-0009:dependency",
      "D-0010:same plan",
    ]);
  });

  it("context_decisions ranks a same-path decision (with its question) over a domain-only one", async () => {
    const b = await ops.brief("WS-0002");
    expect(b.context_decisions.map((d) => `${d.id}:${d.reason}`)).toEqual([
      "D-0011:same path",
    ]);
    expect(b.context_decisions[0].question).toBe("Keep the flat list?");
    // a decision whose only link is the domain stays behind more=
    expect(b.domain_decisions.map((d) => d.id)).toEqual(["D-0008"]);
  });

  it("context_lessons ranks a same-path lesson over same-domain ones; unrelated lessons stay out", async () => {
    const b = await ops.brief("WS-0002");
    expect(b.context_lessons.map((l) => l.reason)).toEqual([
      "same path",
      "same domain",
      "same domain",
    ]);
    expect(b.context_lessons[0].line).toContain("the daemon port probe races the store");
    expect(b.context_lessons[0].line).toContain("[#other]");
    expect(b.context_lessons[1].line).toContain("fresh domain lesson");
    expect(b.context_lessons[2].line).toContain("old domain lesson");
    expect(b.context_lessons.map((l) => l.line).join("\n")).not.toContain("fonts");
  });

  it("similar ranks the dependency first, then same-path items newest first, with rejected options on top 3", async () => {
    const b = await ops.brief("WS-0002");
    expect(b.similar.slice(0, 3).map((s) => `${s.id}:${s.reason}`)).toEqual([
      "WS-0003:dependency",
      "WS-0104:same path",
      "WS-0103:same path",
    ]);
    expect(b.similar[2].rejected).toEqual(["the poll loop — drains the battery"]);
    // the rest of the ranked list keeps its place — domain-only items last
    expect(b.similar.map((s) => s.id)).toContain("WS-0051");
    expect(b.similar.map((s) => s.id).at(-1)).toBe("WS-0199");
  });
});

describe("brief render (TE-0405): the reply contract", () => {
  const linesOf = async (more?: string) =>
    (await briefReply(ops, ctx, await ops.brief("WS-0002"), more)).lines;

  it("the default brief folds domain_decisions and history behind more= calls", async () => {
    const lines = await linesOf();
    const text = lines.join("\n");
    expect(text).not.toContain("domain decision D-0008");
    expect(text).toContain("(1 domain_decisions — brief WS-0002 more=domain_decisions)");
    expect(text).toContain("(5 history — brief WS-0002 more=history)");
    // flat history rows stay out of the default reply — a similar row
    // ends with its reason tag, a history row does not
    const reason = /\((dependency|same plan|same path|same domain|title words|recent)\)$/;
    expect(lines.filter((l) => /^ {2}WS-\d{4} .*— /.test(l) && !reason.test(l))).toEqual([]);
  });

  it("decision lines carry the relation/reason tag; a context decision names its question", async () => {
    const lines = await linesOf();
    for (const [id, tag, title] of [
      ["D-0007", "this item", "own decision"],
      ["D-0009", "dependency", "dep call"],
      ["D-0010", "same plan", "plan call"],
    ] as const) {
      expect(
        lines.some((l) => l.startsWith(`decision ${id} [${tag}]: ${title}`)),
        `decision line ${id}`,
      ).toBe(true);
    }
    const d11 = lines.find((l) => l.startsWith("decision D-0011"));
    expect(d11).toContain("[same path]");
    expect(d11).toContain("— re: Keep the flat list?");
  });

  it("similar lines show the reason and the rejected options under the item", async () => {
    const lines = await linesOf();
    expect(lines.some((l) => l.startsWith("similar done items (top 3"))).toBe(true);

    const w103 = lines.find((l) => l.startsWith("  WS-0103 "));
    expect(w103).toContain("(same path)");
    expect(lines).toContain("    rejected: the poll loop — drains the battery");
  });

  it("more=domain_decisions and more=history print the folded lists", async () => {
    const dd = await linesOf("domain_decisions");
    expect(dd.some((l) => l.startsWith("domain decision D-0008: same-domain call"))).toBe(true);
    const hist = await linesOf("history");
    expect(hist.some((l) => l.startsWith("history (done items"))).toBe(true);
    // the similar rows and bug rows carry no ' — ' — only history rows do
    const reason = /\((dependency|same plan|same path|same domain|title words|recent)\)$/;
    expect(
      hist.filter((l) => /^ {2}WS-\d{4} .*— /.test(l) && !reason.test(l)).length,
    ).toBe(5);
  });
});

describe("briefBudget — the 120-line limit", () => {
  const base = Array.from({ length: 90 }, (_, i) => `fixed ${i}`);
  const decisions = {
    name: "decisions",
    count: 30,
    lines: Array.from({ length: 30 }, (_, i) => `domain decision D-${i}`),
  };

  it("a 30-decision brief stays under 120 lines and names the more call", () => {
    const out = briefBudget(base, [decisions], undefined, "WS-0002");
    expect(out.length).toBeLessThanOrEqual(BRIEF_BUDGET);
    expect(out.at(-1)).toBe("  (30 decisions — brief WS-0002 more=decisions)");
  });

  it("more=decisions prints all of them", () => {
    const out = briefBudget(base, [decisions], "decisions", "WS-0002");
    expect(out.filter((l) => l.startsWith("domain decision")).length).toBe(30);
  });

  it("blocks that fit still print", () => {
    const out = briefBudget(
      base,
      [{ name: "history", count: 4, lines: ["h1", "h2", "h3"] }, decisions],
      undefined,
      "WS-0002",
    );
    expect(out).toContain("h3");
    expect(out.at(-1)).toBe("  (30 decisions — brief WS-0002 more=decisions)");
  });
});
