import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";

/**
 * TEO-0016 (DISC-26) — batch growth: a bug found by a member joins the
 * open batch, a dependency a member needs joins too, and the chain is
 * transitive. The growth and depth limits hold extras for the human.
 */

type Draft = Parameters<WorkspaceOps["propose"]>[0][number];

type Fixture = {
  home: string;
  root: string;
  plans: string;
  clock: FakeClock;
  store: PlansStore;
  ops: WorkspaceOps;
  sessions: SessionRegistry;
};

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const itemText = (id: string, type: string, status: string) => `---
id: ${id}
type: ${type}
title: ${id} title
status: ${status}
domains: [teamengage]
version: 1
created: 2026-12-20T00:00:00.000Z
updated: 2026-12-20T00:00:00.000Z
---

## Summary
${id} summary.

## Acceptance
- [ ] it works
`;

function writeItem(plans: string, id: string, type: string, status: string) {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(join(plans, "items", prefix, `${id}.md`), itemText(id, type, status));
}

async function growthFixture(): Promise<Fixture> {
  const home = mkdtempSync(join(tmpdir(), "te-batch-growth-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage]\n");

  writeItem(plans, "WS-0001", "task", "ready");
  writeItem(plans, "WS-0002", "task", "draft");
  writeItem(plans, "WS-0003", "task", "ready");
  writeItem(plans, "WS-0004", "epic", "ready");
  writeItem(plans, "WS-0005", "idea", "ready");
  writeItem(plans, "WS-0006", "discussion", "ready");

  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
  ] as const) {
    execFileSync("git", [...args], { cwd: plans });
  }
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock("2026-12-24T00:00:00.000Z");
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const sessions = new SessionRegistry("test", undefined, clock);
  const ops = new WorkspaceOps({ ws, store }, sessions, undefined, home, clock);
  return { home, root, plans, clock, store, ops, sessions };
}

const batchActor = { session: "night@test#0001", machine: "test" };

async function openBatch(f: Fixture, limits?: { max_grown?: number; max_depth?: number }) {
  await f.ops.batchPropose(
    {
      seeds: [
        { id: "WS-0001", reason: "the first seed" },
        { id: "WS-0002", reason: "the second seed" },
      ],
      end_rules: { on_empty: true },
      ...(limits ? { limits } : {}),
    },
    batchActor,
  );
  await f.ops.batchConfirm("B-0001", batchActor);
  f.clock.advance(1_000);
}

async function proposeBatch(f: Fixture, limits?: { max_grown?: number; max_depth?: number }) {
  await f.ops.batchPropose(
    {
      seeds: [
        { id: "WS-0001", reason: "the first seed" },
        { id: "WS-0002", reason: "the second seed" },
      ],
      end_rules: { on_empty: true },
      ...(limits ? { limits } : {}),
    },
    batchActor,
  );
  f.clock.advance(1_000);
}

async function proposeOne(f: Fixture, draft: Draft): Promise<string> {
  const r = await f.ops.propose([{ domains: ["teamengage"], ...draft }], "human");
  expect(r.ids).toHaveLength(1);
  return r.ids[0];
}

const memberOf = (f: Fixture, id: string) => f.ops.batches.require("B-0001").members.find((m) => m.id === id);

describe("TEO-0016 — found_by growth", () => {
  it("a propose whose found_by names a member joins as grown, with source and depth 1", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const id = await proposeOne(f, { type: "bug", title: "the seed found this bug", found_by: ["WS-0001"] });

    const member = memberOf(f, id);
    expect(member).toMatchObject({ id, kind: "grown", source: "WS-0001", depth: 1 });
    expect(member?.reason).toContain("WS-0001");
    const batch = f.ops.batches.require("B-0001");
    expect(batch.history).toHaveLength(1);
    expect(batch.history[0]).toMatchObject({ action: "join", member: id, kind: "grown" });
  });

  it("a bug found by a grown item joins one depth deeper — the rule is transitive", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const first = await proposeOne(f, { type: "bug", title: "first grown bug", found_by: ["WS-0001"] });
    const second = await proposeOne(f, { type: "bug", title: "second grown bug", found_by: [first] });

    expect(memberOf(f, first)).toMatchObject({ source: "WS-0001", depth: 1 });
    expect(memberOf(f, second)).toMatchObject({ source: first, depth: 2 });
  });

  it("several member sources give the item the shallowest depth", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const first = await proposeOne(f, { type: "bug", title: "the deeper source", found_by: ["WS-0001"] });
    const id = await proposeOne(f, { type: "bug", title: "found through two members", found_by: [first, "WS-0001"] });

    expect(memberOf(f, id)).toMatchObject({ source: "WS-0001", depth: 1 });
  });

  it("a draft edit that adds found_by runs the sweep at once", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const id = await proposeOne(f, { type: "bug", title: "linked after propose" });
    expect(memberOf(f, id)).toBeUndefined();

    await f.ops.editDraft(id, "human", {
      reason: "the seed found it",
      found_by: ["WS-0001"],
    });

    expect(memberOf(f, id)).toMatchObject({ kind: "grown", source: "WS-0001", depth: 1 });
  });

  it("the human found_by edit runs the sweep at once", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const id = await proposeOne(f, { type: "bug", title: "linked by the human" });
    expect(memberOf(f, id)).toBeUndefined();

    await f.ops.setFoundBy(id, ["WS-0001"]);

    expect(memberOf(f, id)).toMatchObject({ kind: "grown", source: "WS-0001", depth: 1 });
  });
});

describe("TEO-0016 — depends_on growth", () => {
  it("an edit that gives a member a new depends_on on a post-open item adds that item as grown", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const dep = await proposeOne(f, { type: "task", title: "prerequisite task" });
    expect(memberOf(f, dep)).toBeUndefined();

    await f.ops.editDraft("WS-0002", "human", {
      reason: "the member needs the prerequisite first",
      depends_on: [dep],
    });

    expect(memberOf(f, dep)).toMatchObject({ kind: "grown", source: "WS-0002", depth: 1 });
  });

  it("a propose that gives a joining member a depends_on adds the dependency as grown", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const dep = await proposeOne(f, { type: "task", title: "dependency named at propose" });
    const bug = await proposeOne(f, {
      type: "bug",
      title: "grown bug with a prerequisite",
      found_by: ["WS-0001"],
      depends_on: [dep],
    });

    expect(memberOf(f, bug)).toMatchObject({ source: "WS-0001", depth: 1 });
    expect(memberOf(f, dep)).toMatchObject({ source: bug, depth: 2 });
  });

  it("one propose call can carry the joining member and its dependency with # refs", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const r = await f.ops.propose(
      [
        { type: "task", title: "dependency inside one propose", domains: ["teamengage"] },
        {
          type: "bug",
          title: "bug inside one propose",
          domains: ["teamengage"],
          found_by: ["WS-0001"],
          depends_on: ["#0"],
        },
      ],
      "human",
    );
    const [dep, bug] = r.ids;

    expect(memberOf(f, bug)).toMatchObject({ source: "WS-0001", depth: 1 });
    expect(memberOf(f, dep)).toMatchObject({ source: bug, depth: 2 });
  });

  it("the human dependency edit on a ready member also grows the batch", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const dep = await proposeOne(f, { type: "task", title: "ready member prerequisite" });
    await f.ops.setDepends("WS-0001", [dep]);

    expect(memberOf(f, dep)).toMatchObject({ kind: "grown", source: "WS-0001", depth: 1 });
  });
});

describe("TEO-0016 — removed members stay out", () => {
  it("a removed grown member does not rejoin on a later write, and the human can add it again", async () => {
    const f = await growthFixture();
    await openBatch(f);
    const human = { session: "human", machine: "test" };

    const id = await proposeOne(f, { type: "bug", title: "removed by the human", found_by: ["WS-0001"] });
    expect(memberOf(f, id)).toMatchObject({ kind: "grown" });

    await f.ops.batchRemoveMember("B-0001", id, human, "the human took it out");
    expect(memberOf(f, id)).toBeUndefined();

    await proposeOne(f, { type: "task", title: "an unrelated later write" });
    let batch = f.ops.batches.require("B-0001");
    expect(batch.members.some((m) => m.id === id)).toBe(false);
    expect(batch.history.map((h) => h.action)).toEqual(["join", "remove"]);

    await f.ops.batchAddMember("B-0001", { id, reason: "the human chose it again" }, human);
    batch = f.ops.batches.require("B-0001");
    expect(batch.members.find((m) => m.id === id)).toMatchObject({ kind: "seed", depth: 0 });
    expect(batch.history.map((h) => h.action)).toEqual(["join", "remove", "add"]);
  });
});

describe("TEO-0016 — exclusions", () => {
  it("relates-only links, epics, ideas, discussions and pre-open items do not join", async () => {
    const f = await growthFixture();
    await openBatch(f);

    const related = await proposeOne(f, { type: "task", title: "only related", relates: ["WS-0001"] });
    const epic = await proposeOne(f, { type: "epic", title: "epic found by a member", found_by: ["WS-0001"] });
    const idea = await proposeOne(f, { type: "idea", title: "idea found by a member", found_by: ["WS-0001"] });
    const discussion = await proposeOne(f, {
      type: "discussion",
      title: "discussion found by a member",
      found_by: ["WS-0001"],
    });

    await f.ops.editDraft("WS-0002", "human", {
      reason: "the prerequisite existed before the batch opened",
      depends_on: ["WS-0003"],
    });

    const batch = f.ops.batches.require("B-0001");
    for (const id of [related, epic, idea, discussion, "WS-0003"]) {
      expect(batch.members.some((m) => m.id === id)).toBe(false);
    }
  });
});

describe("TEO-0016 — growth limits hold items for the human", () => {
  it("above max_grown the item does not join; it is marked for the human and listed as held", async () => {
    const f = await growthFixture();
    await openBatch(f, { max_grown: 1, max_depth: 5 });

    const first = await proposeOne(f, { type: "bug", title: "the one grown item", found_by: ["WS-0001"] });
    const held = await proposeOne(f, { type: "bug", title: "one grown item too many", found_by: ["WS-0001"] });

    const batch = f.ops.batches.require("B-0001");
    expect(memberOf(f, first)).toMatchObject({ depth: 1 });
    expect(batch.members.some((m) => m.id === held)).toBe(false);
    expect(batch.held).toHaveLength(1);
    expect(batch.held[0]).toMatchObject({ id: held, source: "WS-0001", depth: 1 });
    expect(batch.held[0].reason).toContain("max_grown");
    expect(batch.history.map((h) => h.action)).toEqual(["join", "hold"]);
    expect(batch.history[1]).toMatchObject({ action: "hold", member: held, kind: "grown" });

    const question = f.store.idx.get(held)?.meta.question;
    expect(question).toBeDefined();
    expect(question?.text).toContain("B-0001");

    await proposeOne(f, { type: "task", title: "an unrelated later write" });
    expect(f.ops.batches.require("B-0001").history.map((h) => h.action)).toEqual(["join", "hold"]);
  });

  it("above max_depth the item does not join; it is marked for the human and listed as held", async () => {
    const f = await growthFixture();
    await openBatch(f, { max_grown: 10, max_depth: 1 });

    const first = await proposeOne(f, { type: "bug", title: "depth one bug", found_by: ["WS-0001"] });
    const held = await proposeOne(f, { type: "bug", title: "depth two bug", found_by: [first] });

    const batch = f.ops.batches.require("B-0001");
    expect(batch.members.some((m) => m.id === held)).toBe(false);
    expect(batch.held).toHaveLength(1);
    expect(batch.held[0]).toMatchObject({ id: held, source: first, depth: 2 });
    expect(batch.held[0].reason).toContain("max_depth");
    expect(batch.history.map((h) => h.action)).toEqual(["join", "hold"]);
    expect(f.store.idx.get(held)?.meta.question?.text).toContain("B-0001");
  });

  it("a held item with an open question keeps that question and the mark names the batch", async () => {
    const f = await growthFixture();
    await openBatch(f, { max_grown: 0, max_depth: 5 });

    const held = await proposeOne(f, { type: "bug", title: "already has a question" });
    await f.store.annotate(held, {
      heading: "Log",
      lines: ["- test question"],
      metaPatch: {
        question: {
          text: "Which part is broken?",
          asked_by: "human",
          asked_at: f.clock.iso(),
        },
      },
    });

    await f.ops.editDraft(held, "human", {
      reason: "the seed found it",
      found_by: ["WS-0001"],
    });

    const batch = f.ops.batches.require("B-0001");
    expect(batch.held).toHaveLength(1);
    expect(batch.held[0]).toMatchObject({ id: held });
    const question = f.store.idx.get(held)?.meta.question;
    expect(question?.text).toBe("Which part is broken?");
    expect(question?.context).toContain("Batch B-0001 holds this item");
    expect(question?.context).toContain("max_grown 0 is full");
  });
});

describe("TEO-0016 — lifecycle gate", () => {
  it("nothing joins while the batch is only proposed, and nothing joins after close", async () => {
    const f = await growthFixture();
    await proposeBatch(f);

    const whileProposed = await proposeOne(f, { type: "bug", title: "too early to grow", found_by: ["WS-0001"] });
    expect(memberOf(f, whileProposed)).toBeUndefined();

    await f.ops.batchConfirm("B-0001", batchActor);
    await f.ops.batchClose("B-0001", "manual", batchActor);
    f.clock.advance(1_000);
    const afterClose = await proposeOne(f, { type: "bug", title: "too late to grow", found_by: ["WS-0001"] });

    const batch = f.ops.batches.require("B-0001");
    expect(batch.state).toBe("closed");
    expect(batch.members).toHaveLength(2);
    expect(batch.members.some((m) => m.id === afterClose)).toBe(false);
    expect(batch.history).toHaveLength(0);
  });
});
