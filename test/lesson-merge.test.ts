import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerAgentRoutes, SESSION_HEADER } from "../src/agent/http.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { readLessonSightings } from "../src/core/files/lessons.js";
import { WorkspaceConfig } from "../src/core/model/workspace.js";

/**
 * TE-0774: a near-duplicate lesson proposal (word-set similarity at or
 * above lesson_merge_similarity, default 0.6) merges instead of queueing —
 * into a live lesson as a TE-0430 sighting, into an open pending proposal
 * as a repeat with its session and source. The merge reads the proposal's
 * own domain and the domain-free _team file.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;

const url = (p: string) => `${daemon.url}${p}`;

async function call(
  method: "GET" | "POST",
  path: string,
  opts: { token?: string; body?: unknown } = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(url(path), {
    method,
    headers: { ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, text: await res.text() };
}

async function hello(agent: string): Promise<string> {
  const r = await call("POST", "/agent/hello", { body: { agent } });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

const ops = () =>
  new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions, ctx.workspaces.get("ws")!.links, home);

const SUBMIT = { summary: "made the change", tests: "n/a" };
const AH = {
  problem: "the work misses the checks",
  recommendation: "fix and resubmit",
  options: ["send it back", "I will check"],
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-lesson-merge-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "LM"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: LM\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  writeFileSync(
    join(plans, "items", "LM", "LM-0001.md"),
    "---\nid: LM-0001\ntype: task\ntitle: merge 0001\nstatus: ready\nversion: 1\ndomains: [mem]\n---\n\n## Summary\nx\n",
  );
  for (const a of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
    ["add", "-A"],
    ["commit", "-m", "init"],
  ]) {
    execFileSync("git", a, { cwd: plans });
  }
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  watcher = new PlansWatcher(store, { debounceMs: 50 });
  ctx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store, watcher }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  await watcher.start();
  daemon = await startDaemon({
    home,
    register: (app) => registerAgentRoutes(app, ctx),
  });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("lesson_merge_similarity config (TE-0774)", () => {
  it("absent from workspace.yaml the threshold is 0.6; a set value parses", () => {
    expect(WorkspaceConfig.parse({ name: "x", prefix: "X" }).lesson_merge_similarity).toBe(0.6);
    expect(
      WorkspaceConfig.parse({ name: "x", prefix: "X", lesson_merge_similarity: 0.4 })
        .lesson_merge_similarity,
    ).toBe(0.4);
  });
});

describe("near-duplicate merge — pending proposals (TE-0774)", () => {
  it("a similar remember folds into the open proposal — repeat, session, no new row", async () => {
    const a = ctx.sessions.hello("merge-p1");
    const r1 = await ops().remember(a, {
      text: "always run npm run parity before you submit the work",
      domain: "mem",
    });
    expect("pending" in r1 && typeof r1.pending === "number").toBe(true);
    const count = (await ops().pendingLessons()).length;

    const b = ctx.sessions.hello("merge-p2");
    const r2 = await ops().remember(b, {
      text: "always run npm run parity before submitting the work",
      domain: "mem",
    });
    // ~0.7 word-set similarity — above the 0.6 default
    expect(r2).toMatchObject({ merged: `pending #${(r1 as { pending: number }).pending}` });
    expect((await ops().pendingLessons()).length).toBe(count);
    const p = (await ops().pendingLessons()).find(
      (x) => x.n === (r1 as { pending: number }).pending,
    );
    expect(p?.repeats).toBe(1);
    expect(p?.sessions).toEqual([b.id]);
  });

  it("the remember reply names the merged record", async () => {
    const t = await hello("merge-http");
    const r = await call("POST", "/agent/remember", {
      token: t,
      body: {
        text: "always run npm run parity before you send the work",
        domain: "mem",
      },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("near-duplicate of pending #");
  });

  it("a proposal below the threshold queues a new pending row as before", async () => {
    // ~0.56 similarity — under the 0.6 default
    const a = ctx.sessions.hello("merge-b1");
    const r1 = await ops().remember(a, {
      text: "review the diff before you approve the change",
      domain: "mem",
    });
    const count = (await ops().pendingLessons()).length;
    const b = ctx.sessions.hello("merge-b2");
    const r2 = await ops().remember(b, {
      text: "review the diff carefully before approving the change",
      domain: "mem",
    });
    expect("pending" in r2 && r2.pending !== (r1 as { pending: number }).pending).toBe(true);
    expect((await ops().pendingLessons()).length).toBe(count + 1);
    const p2 = (await ops().pendingLessons()).find(
      (x) => x.n === (r2 as { pending: number }).pending,
    );
    expect(p2?.repeats).toBeUndefined();
  });

  it("a domain proposal also matches the domain-free _team records", async () => {
    const t1 = ctx.sessions.hello("merge-t1");
    const r1 = await ops().remember(t1, {
      text: "commit plan files only through the store never by hand",
    });
    expect(r1.domain).toBe("_team");
    const t2 = ctx.sessions.hello("merge-t2");
    const r = await ops().lesson(
      t2,
      "mem",
      "commit plan files only through the store not by hand",
    );
    // ~0.8 similarity — the _team pending proposal absorbs it
    expect(r).toMatchObject({ domain: "_team", pending: (r1 as { pending: number }).pending });
    const p = (await ops().pendingLessons()).find(
      (x) => x.n === (r1 as { pending: number }).pending,
    );
    expect(p?.repeats).toBe(1);
    expect(p?.sessions).toEqual([t2.id]);
  });
});

describe("near-duplicate merge — live lessons (TE-0774)", () => {
  it("a similar proposal records a sighting on the live lesson — no pending row", async () => {
    const s = ctx.sessions.hello("merge-live1");
    const prop = await ops().remember(s, {
      text: "restart the daemon before you trust a new pack",
      domain: "mem",
    });
    const pn = (prop as { pending: number }).pending;
    await ops().settleLesson(pn, "approved");
    const count = (await ops().pendingLessons()).length;

    const s2 = ctx.sessions.hello("merge-live2");
    const r = await ops().remember(s2, {
      text: "restart the daemon before you trust the new pack",
      domain: "mem",
    });
    // ~0.89 similarity — the reply names the live record
    expect(r).toMatchObject({ merged: "#mem:1" });
    expect((await ops().pendingLessons()).length).toBe(count);

    const sightings = await readLessonSightings(plans);
    const hit = [...sightings.values()].find((x) => x.domain === "mem");
    expect(hit?.repeats).toBe(1);
    expect(hit?.sessions).toEqual([s2.id]);
  });

  it("the HTTP reply names the merged live record", async () => {
    const t = await hello("merge-live-http");
    const r = await call("POST", "/agent/remember", {
      token: t,
      body: {
        text: "restart the daemon before you trust a new package",
        domain: "mem",
      },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("near-duplicate of #mem:1");
  });
});

describe("near-duplicate merge — submit and review answers (TE-0774)", () => {
  it("the reviewer's similar answer folds into the submitter's pending; a different one is kept", async () => {
    const holder = await hello("lm-holder");
    const reviewer = await hello("lm-reviewer");
    expect((await call("POST", "/agent/claim/LM-0001", { token: holder })).text).toMatch(/^claimed/);
    const sub = await call("POST", "/agent/submit/LM-0001", {
      token: holder,
      body: {
        ...SUBMIT,
        lesson: {
          text: "the claim sweep needs the session registry not just the file",
          domain: "mem",
        },
      },
    });
    expect(sub.status).toBe(200);
    const first = (await ops().pendingLessons()).find((x) =>
      x.text.includes("session registry not just the file"),
    );
    expect(first).toBeDefined();
    const count = (await ops().pendingLessons()).length;

    // the reviewer's similar answer merges — same item, one more repeat
    const rv = await call("POST", "/agent/review/LM-0001", {
      token: reviewer,
      body: {
        verdict: "issues",
        summary: "The change misses the check.",
        ask_human: AH,
        lesson: {
          text: "the claim sweep needs the session registry not just a file",
          domain: "mem",
        },
      },
    });
    expect(rv.status).toBe(200);
    expect((await ops().pendingLessons()).length).toBe(count);
    const merged = (await ops().pendingLessons()).find((x) => x.n === first!.n);
    expect(merged?.repeats).toBe(1);
    expect(merged?.sessions?.some((s) => s.includes("lm-reviewer"))).toBe(true);
    // the source item is the same — it stays the single `source`
    expect(merged?.sources ?? []).toHaveLength(0);

    // the resubmit's different lesson is kept as its own row
    const sub2 = await call("POST", "/agent/submit/LM-0001", {
      token: holder,
      body: {
        ...SUBMIT,
        lesson: { text: "the release notes page needs a shorter title", domain: "mem" },
      },
    });
    expect(sub2.status).toBe(200);
    expect((await ops().pendingLessons()).length).toBe(count + 1);
  });
});
