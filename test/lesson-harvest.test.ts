import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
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

/**
 * TE-0404: the harvest question — submit and review carry an optional
 * `lesson {text, domain?}` answer; a retried task or an issues verdict is
 * refused until it answers ('none' is legal). The answer becomes a pending
 * lesson candidate with the item as its source; the human settles it.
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

const QUESTION = "What cost you time, or what surprised you?";
const NONE = { text: "none" };
const SUBMIT = { summary: "made the change", tests: "n/a" };
const AH = {
  problem: "the work misses the checks",
  recommendation: "fix and resubmit",
  options: ["send it back", "I will check"],
};

const claimSubmit = async (id: string, agent: string, body: Record<string, unknown> = {}) => {
  const t = await hello(agent);
  expect((await call("POST", `/agent/claim/${id}`, { token: t })).text).toMatch(/^claimed/);
  return call("POST", `/agent/submit/${id}`, { token: t, body: { ...SUBMIT, ...body } });
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-lesson-harvest-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "LH"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: LH\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // LH-0001 easy (first try), LH-0002 carries a domain, LH-0003/LH-0004 get
  // retried inside the tests, LH-0005 is the reviewer's target.
  for (const [n, extra] of [
    ["0001", ""],
    ["0002", "domains: [harvest]\n"],
    ["0003", "domains: [harvest]\n"],
    ["0004", "domains: [harvest]\n"],
    ["0005", "domains: [harvest]\n"],
    ["0006", ""],
    ["0007", "domains: [harvest]\n"],
    ["0008", "domains: [harvest]\n"],
    ["0009", "domains: [harvest]\n"],
  ] as const) {
    const id = `LH-${n}`;
    writeFileSync(
      join(plans, "items", "LH", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: harvest ${n}\nstatus: ready\nversion: 1\n${extra}targets: ["@self:src/f${n}.ts"]\n---\n\n## Summary\nx\n`,
    );
  }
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

describe("the harvest question on submit (TE-0404)", () => {
  it("a first-attempt submit with no lesson field passes with no question", async () => {
    const r = await claimSubmit("LH-0001", "easy-holder");
    expect(r.status).toBe(200);
    expect(r.text).toMatch(/^in_review/);
    expect(r.text).not.toContain(QUESTION);
  });

  it("submit with a lesson stores one pending candidate with the item as source; the file does not change", async () => {
    const r = await claimSubmit("LH-0002", "taught-holder", {
      lesson: { text: "the watcher needs a settle before the brief reads fresh" },
    });
    expect(r.status).toBe(200);
    expect(r.text).toContain("waits in the inbox for the human");
    const p = (await ops().pendingLessons()).find((x) => x.text.includes("watcher needs a settle"));
    // no domain given — the item's first domain is the default
    expect(p?.domain).toBe("harvest");
    expect(p?.source).toBe("LH-0002");
    expect(existsSync(join(plans, "lessons", "harvest.md"))).toBe(false);
  });

  it("a submit on an item with an issues verdict behind it is refused with the question; 'none' stores nothing", async () => {
    const holder = await hello("hard-holder");
    const reviewer = await hello("hard-rev");
    expect((await call("POST", "/agent/claim/LH-0003", { token: holder })).text).toMatch(/^claimed/);
    expect(
      (await call("POST", "/agent/submit/LH-0003", { token: holder, body: SUBMIT })).status,
    ).toBe(200);
    const rv = await call("POST", "/agent/review/LH-0003", {
      token: reviewer,
      body: {
        verdict: "issues",
        summary: "The change misses the check.",
        ask_human: AH,
        lesson: NONE,
      },
    });
    expect(rv.status).toBe(200);

    // the resubmit must answer first — no lesson field, refused
    const refused = await call("POST", "/agent/submit/LH-0003", {
      token: holder,
      body: SUBMIT,
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).toContain(QUESTION);

    // 'none' is a legal answer — the submit lands, no candidate recorded
    const before = (await ops().pendingLessons()).length;
    const ok = await call("POST", "/agent/submit/LH-0003", {
      token: holder,
      body: { ...SUBMIT, lesson: NONE },
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toMatch(/^in_review/);
    expect((await ops().pendingLessons()).length).toBe(before);
  });

  it("a handoff also makes the next submit answer; a real answer records the candidate", async () => {
    const stuck = await hello("stuck-holder");
    expect((await call("POST", "/agent/claim/LH-0004", { token: stuck })).text).toMatch(/^claimed/);
    const h = await call("POST", "/agent/handoff/LH-0004", {
      token: stuck,
      body: { problem: "stuck on X", tried: "approach Y", next: "try Z" },
    });
    expect(h.status).toBe(200);

    const next = await hello("next-holder");
    expect((await call("POST", "/agent/claim/LH-0004", { token: next })).text).toMatch(/^claimed/);
    const refused = await call("POST", "/agent/submit/LH-0004", {
      token: next,
      body: SUBMIT,
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).toContain(QUESTION);

    const ok = await call("POST", "/agent/submit/LH-0004", {
      token: next,
      body: { ...SUBMIT, lesson: { text: "the handoff note named the missing index" } },
    });
    expect(ok.status).toBe(200);
    const p = (await ops().pendingLessons()).find((x) => x.text.includes("missing index"));
    expect(p?.source).toBe("LH-0004");
    expect(p?.domain).toBe("harvest");
  });

  it("an unknown lesson domain refuses before the action runs", async () => {
    const r = await claimSubmit("LH-0006", "bad-domain", {
      lesson: { text: "x", domain: "no-such-domain" },
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.text).toContain("INVALID");
    // nothing submitted — still held in progress
    expect(ops().index.get("LH-0006")?.meta.status).toBe("in_progress");
  });
});

describe("the harvest question on review (TE-0404)", () => {
  it("an issues verdict without a lesson is refused; an ok verdict never asks", async () => {
    const holder = await hello("rev-holder");
    const reviewer = await hello("rev-peer");
    expect((await call("POST", "/agent/claim/LH-0005", { token: holder })).text).toMatch(/^claimed/);
    expect(
      (await call("POST", "/agent/submit/LH-0005", { token: holder, body: SUBMIT })).status,
    ).toBe(200);

    const refused = await call("POST", "/agent/review/LH-0005", {
      token: reviewer,
      body: { verdict: "issues", summary: "The check is missing.", ask_human: AH },
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).toContain(QUESTION);

    // the same verdict with a real answer records the candidate
    const rv = await call("POST", "/agent/review/LH-0005", {
      token: reviewer,
      body: {
        verdict: "issues",
        summary: "The check is missing.",
        ask_human: AH,
        lesson: { text: "a missing check hides in the acceptance list" },
      },
    });
    expect(rv.status).toBe(200);
    expect(rv.text).toContain("sent back");
    const p = (await ops().pendingLessons()).find((x) =>
      x.text.includes("missing check hides"),
    );
    expect(p?.source).toBe("LH-0005");
  });
});

describe("the 'none' answer guard (TE-0822)", () => {
  it("a submit harvest answer 'none — explanation' is refused before the submit runs; exact 'None' still passes", async () => {
    const holder = await hello("none-dash-holder");
    const reviewer = await hello("none-dash-rev");
    expect((await call("POST", "/agent/claim/LH-0007", { token: holder })).text).toMatch(/^claimed/);
    expect(
      (await call("POST", "/agent/submit/LH-0007", { token: holder, body: SUBMIT })).status,
    ).toBe(200);
    const rv = await call("POST", "/agent/review/LH-0007", {
      token: reviewer,
      body: { verdict: "issues", summary: "The change is broken.", ask_human: AH, lesson: NONE },
    });
    expect(rv.status).toBe(200);

    const before = (await ops().pendingLessons()).length;
    const refused = await call("POST", "/agent/submit/LH-0007", {
      token: holder,
      body: { ...SUBMIT, lesson: { text: "none — nothing surprised me" } },
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).toContain("exact 'none'");
    expect(refused.text).toContain("remove the 'none' prefix");
    // the submit never ran — the item is still with its holder
    expect(ops().index.get("LH-0007")?.meta.status).toBe("in_progress");
    expect((await ops().pendingLessons()).length).toBe(before);

    // exact 'none' in another case is still the legal no-lesson answer
    const ok = await call("POST", "/agent/submit/LH-0007", {
      token: holder,
      body: { ...SUBMIT, lesson: { text: "None" } },
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toMatch(/^in_review/);
    expect((await ops().pendingLessons()).length).toBe(before);
  });

  it("a review harvest answer 'none: explanation' is refused before the review runs", async () => {
    const holder = await hello("none-colon-holder");
    const reviewer = await hello("none-colon-rev");
    expect((await call("POST", "/agent/claim/LH-0008", { token: holder })).text).toMatch(/^claimed/);
    expect(
      (await call("POST", "/agent/submit/LH-0008", { token: holder, body: SUBMIT })).status,
    ).toBe(200);

    const before = (await ops().pendingLessons()).length;
    const refused = await call("POST", "/agent/review/LH-0008", {
      token: reviewer,
      body: {
        verdict: "issues",
        summary: "The change is broken.",
        ask_human: AH,
        lesson: { text: "none: nothing to add" },
      },
    });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).toContain("exact 'none'");
    expect(refused.text).toContain("remove the 'none' prefix");
    // the review never ran — the submission still waits in review
    expect(ops().index.get("LH-0008")?.meta.status).toBe("in_review");
    expect((await ops().pendingLessons()).length).toBe(before);
  });

  it("a real lesson that starts with 'none of the tests' still becomes a pending lesson", async () => {
    const holder = await hello("none-real-holder");
    const reviewer = await hello("none-real-rev");
    expect((await call("POST", "/agent/claim/LH-0009", { token: holder })).text).toMatch(/^claimed/);
    expect(
      (await call("POST", "/agent/submit/LH-0009", { token: holder, body: SUBMIT })).status,
    ).toBe(200);
    expect(
      (
        await call("POST", "/agent/review/LH-0009", {
          token: reviewer,
          body: { verdict: "issues", summary: "The change is broken.", ask_human: AH, lesson: NONE },
        })
      ).status,
    ).toBe(200);

    const ok = await call("POST", "/agent/submit/LH-0009", {
      token: holder,
      body: {
        ...SUBMIT,
        lesson: { text: "none of the tests caught it — the fixture lied about the port" },
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.text).toMatch(/^in_review/);
    const p = (await ops().pendingLessons()).find((x) => x.text.includes("none of the tests"));
    expect(p?.source).toBe("LH-0009");
    expect(p?.domain).toBe("harvest");
  });
});

describe("the human settles the candidate (TE-0404)", () => {
  it("accept lands the line in lessons/<domain>.md; drop leaves no line; metrics counts both", async () => {
    const o = ops();
    const pending = await o.pendingLessons();
    const keep = pending.find((x) => x.text.includes("watcher needs a settle"))!;
    const drop = pending.find((x) => x.text.includes("missing index"))!;

    const accepted = await o.settleLesson(keep.n, "approved");
    expect(accepted.domain).toBe("harvest");
    const file = readFileSync(join(plans, "lessons", "harvest.md"), "utf8");
    expect(file).toContain("the watcher needs a settle before the brief reads fresh");

    const dropped = await o.settleLesson(drop.n, "rejected");
    expect(dropped.verdict).toBe("rejected");
    expect(readFileSync(join(plans, "lessons", "harvest.md"), "utf8")).not.toContain(
      "missing index",
    );

    const m = await o.metrics();
    expect(m.lessons).toBeDefined();
    // the two submit/review answers plus the settled states
    expect(m.lessons!.accepted).toBe(1);
    expect(m.lessons!.dropped).toBe(1);
    expect(m.lessons!.harvested).toBeGreaterThanOrEqual(3);
  });
});
