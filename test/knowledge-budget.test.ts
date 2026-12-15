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
import type { WorkspaceRuntime, DaemonCtx } from "../src/daemon/server/context.js";
import type { Session } from "../src/core/model/session.js";
import { briefReply } from "../src/mcp/tools/read.js";
import {
  KNOWLEDGE_BUDGET_DEFAULT,
  fillKnowledgeBudget,
  knowledgeBudgetChars,
  knowledgeLineChars,
  type KnowledgeCandidate,
} from "../src/core/index/context.js";

/**
 * TE-0788: one character budget over the brief's knowledge blocks —
 * rules and the item's own decisions are spent first and never cut;
 * the ranked candidates (lessons, context decisions, the similar top
 * 3) fill what is left by rank, title line first. What does not fit
 * waits behind `more=knowledge`, which pages every candidate in fill
 * order; the header's pack section shows `knowledge <used>/<budget>`.
 * `brief_knowledge_budget` sets the flat chars (default 4000) and
 * `brief_knowledge_budget_by_tier` overrides it per session tier.
 */

let home: string;
let plans: string;
let ops: WorkspaceOps;
let ctx: DaemonCtx;
let sessions: SessionRegistry;
let standard: Session;
let light: Session;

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
  home = mkdtempSync(join(tmpdir(), "te-knowbudget-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(plans, "lessons"), { recursive: true });
  // a small flat budget plus a tighter light-tier override — the
  // overflow paths stay cheap to reach; the default-4000 read is a
  // unit test below
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\nbrief_knowledge_budget: 800\nbrief_knowledge_budget_by_tier:\n  light: 400\n`,
  );
  for (const a of [["init", "-b", "main"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) {
    execFileSync("git", a, { cwd: plans });
  }

  // the briefed item — same domain and paths as the knowledge below
  writeItem(
    "WS-0001",
    "ready",
    `## Summary\nassemble the brief context\n\n**Touches:** teamengage: src/daemon/**\n`,
  );
  // done items on the same paths — the similar candidates (top 3 shown)
  for (const [id, day] of [
    ["WS-0101", "2026-11-10"],
    ["WS-0102", "2026-11-11"],
    ["WS-0103", "2026-11-12"],
    ["WS-0104", "2026-11-13"],
    ["WS-0105", "2026-11-14"],
  ] as const) {
    writeItem(
      id,
      "done",
      `## Summary\nold work ${id}\n\n**Touches:** teamengage: src/daemon/**\n\n## For the human\n- what: did ${id}\n\n## Log\n- ${day}T00:00:00Z done\n`,
    );
  }
  // ranked decisions of other items — same-path so they beat the
  // domain-only fold
  writeItem(
    "WS-0051",
    "done",
    `## Summary\nsibling\n\n**Touches:** teamengage: src/daemon/**\n\n## For the human\n- what: did WS-0051\n\n## Log\n- 2026-10-02T00:00:00Z done\n`,
  );
  writeDecision("D-0011", "WS-0051", "path call", `question: "Keep the flat list?"\n`);
  writeDecision("D-0012", "WS-0104", "second path call", `question: "Rank by tier?"\n`);
  // enough same-domain lessons to overflow the 800-char budget
  const lessonLines = Array.from(
    { length: 14 },
    (_, i) => `- 2026-11-${String(i + 1).padStart(2, "0")} a@test#01 — domain lesson number ${i + 1} about the brief's knowledge budget and its ranked fill order`,
  );
  writeFileSync(
    join(plans, "lessons", "teamengage.md"),
    `# lessons — #teamengage\n\n${lessonLines.join("\n")}\n`,
  );

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test", new FakeClock());
  await store.init();
  sessions = new SessionRegistry("test");
  ops = new WorkspaceOps({ ws, store } as WorkspaceRuntime, sessions, undefined, home);
  ctx = { home, machine: "test", sessions } as DaemonCtx;
  standard = sessions.hello("budget-test", { tier: "standard" });
  light = sessions.hello("budget-test-light", { tier: "light" });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

const reply = async (more?: string, session: Session = standard, page?: number) =>
  briefReply(ops, ctx, await ops.brief("WS-0001"), more, session, { page });

describe("knowledgeBudgetChars — the configured budget", () => {
  it("defaults to 4000 with no setting; the flat value and the tier override apply", () => {
    expect(KNOWLEDGE_BUDGET_DEFAULT).toBe(4000);
    expect(knowledgeBudgetChars({})).toBe(4000);
    expect(
      knowledgeBudgetChars({
        brief_knowledge_budget: 800,
        brief_knowledge_budget_by_tier: { light: 400 },
      }),
    ).toBe(800);
    expect(
      knowledgeBudgetChars(
        {
          brief_knowledge_budget: 800,
          brief_knowledge_budget_by_tier: { light: 400 },
        },
        "light",
      ),
    ).toBe(400);
    // a tier with no override reads the flat value
    expect(
      knowledgeBudgetChars(
        {
          brief_knowledge_budget: 800,
          brief_knowledge_budget_by_tier: { light: 400 },
        },
        "heavy",
      ),
    ).toBe(800);
  });
});

describe("fillKnowledgeBudget — the ranked fill", () => {
  const cand = (key: string, tier: number, date: string, n = 1): KnowledgeCandidate => ({
    key,
    tier,
    date,
    lines: Array.from({ length: n }, (_, i) => `  ${key} line ${i}`),
  });

  it("fixedChars is spent first and never cut — over budget, every candidate waits", () => {
    const fill = fillKnowledgeBudget(100, 150, [cand("a", 0, "2026-01-01")]);
    expect(fill.used).toBe(150);
    expect(fill.entries).toEqual([]);
    expect(fill.left).toBe(1);
  });

  it("a candidate shows its title line first, then body lines while budget lasts", () => {
    // title ~14 chars, each body line ~14 — budget fits title + one body
    const c = cand("k", 0, "2026-01-01", 3);
    const titleCost = knowledgeLineChars(c.lines[0]);
    const bodyCost = knowledgeLineChars(c.lines[1]);
    const fill = fillKnowledgeBudget(titleCost + bodyCost, 0, [c]);
    expect(fill.entries).toHaveLength(1);
    expect(fill.entries[0].shown).toBe(2);
    expect(fill.entries[0].mode).toBe("title");
    expect(fill.left).toBe(1);
    // the rest of the budget goes to the next candidate's title — k's
    // third line is too long to fit beside it
    const c3: KnowledgeCandidate = { ...c, lines: [...c.lines.slice(0, 2), "x".repeat(50)] };
    const next = cand("next", 1, "2026-01-02");
    const fill2 = fillKnowledgeBudget(
      titleCost + bodyCost + knowledgeLineChars(next.lines[0]),
      0,
      [c3, next],
    );
    expect(fill2.entries.map((e) => e.candidate.key)).toEqual(["k", "next"]);
    expect(fill2.entries[1].shown).toBe(1);
    expect(fill2.left).toBe(1);
  });

  it("candidates keep the caller's rank order; one that does not fit is skipped, not the fill", () => {
    const big = cand("big", 0, "2026-01-01", 1);
    big.lines = ["x".repeat(500)];
    const small = cand("small", 1, "2026-01-02");
    const fill = fillKnowledgeBudget(100, 0, [big, small]);
    expect(fill.entries.map((e) => e.candidate.key)).toEqual(["small"]);
    expect(fill.left).toBe(1);
  });
});

describe("brief knowledge budget — the reply (TE-0788)", () => {
  it("the knowledge blocks share one budget; the header shows the use", async () => {
    const r = await reply();
    const header = r.lines.find((l) => /^knowledge \d+\/\d+$/.test(l));
    expect(header).toBeDefined();
    const used = Number(/knowledge (\d+)\//.exec(header!)![1]);
    const budget = Number(/\/(\d+)$/.exec(header!)![1]);
    expect(budget).toBe(800);
    // nothing fixed was spent — every shown char is a candidate line
    expect(used).toBeLessThanOrEqual(budget);
    expect(used).toBeGreaterThan(0);
  });

  it("overflow prints the count-left line naming more=knowledge", async () => {
    const r = await reply();
    const marker = r.lines.find((l) => l.includes("knowledge left"));
    expect(marker).toBeDefined();
    expect(marker).toContain("more=knowledge");
    const left = Number(/\((\d+) knowledge left/.exec(marker!)![1]);
    expect(left).toBeGreaterThan(0);
    // candidates that fit are printed across the blocks
    expect(r.lines.some((l) => l.includes("domain lesson number"))).toBe(true);
    expect(r.lines.some((l) => l.startsWith("decision D-0011"))).toBe(true);
    expect(r.lines.some((l) => l.startsWith("  WS-0104 "))).toBe(true);
  });

  it("more=knowledge pages every candidate in fill order", async () => {
    const r = await reply("knowledge");
    const page = r.lines.find((l) => l.startsWith("knowledge — page"));
    expect(page).toBeDefined();
    expect(page).toContain("chars used");
    // every lesson candidate is in the page — the fold only hid them
    // from the budgeted blocks, it did not drop them. Count inside the
    // knowledge section only: shown candidates also print in their own
    // block above it.
    const at = r.lines.findIndex((l) => l.startsWith("knowledge — page"));
    const pageLines = r.lines.slice(at);
    const lessonLines = pageLines.filter((l) => l.includes("domain lesson number"));
    expect(lessonLines.length).toBe(14);
    expect(r.lines.some((l) => l.startsWith("decision D-0011"))).toBe(true);
    expect(r.lines.some((l) => l.startsWith("  WS-0104 "))).toBe(true);
  });

  it("a light-tier session gets the tier override budget", async () => {
    const r = await reply(undefined, light);
    const header = r.lines.find((l) => /^knowledge \d+\/\d+$/.test(l));
    expect(header).toMatch(/^knowledge \d+\/400$/);
    const marker = r.lines.find((l) => l.includes("knowledge left"));
    expect(marker).toBeDefined();
    const leftLight = Number(/\((\d+) knowledge left/.exec(marker!)![1]);
    const rStd = await reply();
    const leftStd = Number(
      /\((\d+) knowledge left/.exec(
        rStd.lines.find((l) => l.includes("knowledge left"))!,
      )![1],
    );
    expect(leftLight).toBeGreaterThan(leftStd);
  });
});
