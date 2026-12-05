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
import { appendLesson } from "../src/core/files/lessons.js";

/**
 * TE-0606 / RL2: a lesson record of kind `rule` is served in the brief's
 * `rules:` block — selected by the same scope axes as scoped lessons plus
 * the session's role/model/kind — instead of ranking as a domain lesson.
 * The block caps at 15 lines / 1500 chars with an overflow line naming
 * GET /agent/rules?item=<id>; GET /agent/rule/<id> prints the text and
 * its see: file; a claim records the served set so the review brief marks
 * what changed since; the session dedupe prints `rules: unchanged`.
 */

let home: string;
let plans: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;
let baselineToken: string;
let baselineBrief: string;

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

async function hello(agent: string, role?: string): Promise<string> {
  const r = await call("POST", "/agent/hello", {
    body: { agent, ...(role ? { role } : {}) },
  });
  expect(r.status).toBe(200);
  const token = /^token (\S+)/.exec(r.text)?.[1];
  expect(token).toBeDefined();
  return token!;
}

const ops = () =>
  new WorkspaceOps(ctx.workspaces.get("ws")!, ctx.sessions, ctx.workspaces.get("ws")!.links, home);

const NOW = () => new Date().toISOString();

const item = (id: string, title: string, touches: string, domains = "") =>
  `---\nid: ${id}\ntype: task\ntitle: ${title}\nstatus: ready\nversion: 1${domains ? `\ndomains: [${domains}]` : ""}\n---\n\n## Summary\nx\n\n**Touches:** ${touches}\n`;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-rules-brief-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "RB"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: RB\npacks: [teamengage, ops, apps]\n" +
      "resources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // RB-0001/0005 touch fx_a (the fx_* rule's repos glob reaches them),
  // RB-0002 touches a repo outside the glob, RB-0003 nothing matches,
  // RB-0004 is the roles-rule target, RB-0006 carries the bulk domain
  writeFileSync(join(plans, "items", "RB", "RB-0001.md"), item("RB-0001", "fx item", "fx_a: src/**"));
  writeFileSync(join(plans, "items", "RB", "RB-0002.md"), item("RB-0002", "other item", "other: src/**"));
  writeFileSync(join(plans, "items", "RB", "RB-0003.md"), item("RB-0003", "plain item", "zzz: src/**"));
  writeFileSync(join(plans, "items", "RB", "RB-0004.md"), item("RB-0004", "role item", "plain: src/**"));
  writeFileSync(join(plans, "items", "RB", "RB-0005.md"), item("RB-0005", "claim item", "fx_a: src/**"));
  writeFileSync(join(plans, "items", "RB", "RB-0006.md"), item("RB-0006", "bulk item", "bulk: src/**", "bulk"));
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

describe("rules in the brief (TE-0606 / RL2)", () => {
  it("baseline: with zero rules in the workspace the brief is the pre-RL2 shape", async () => {
    // no lessons exist yet — RB-0003's brief is the byte-equal reference
    // the last test compares against once rules live in the workspace
    baselineToken = await hello("rb-baseline");
    const b = await call("GET", "/agent/brief/RB-0003?full=true", { token: baselineToken });
    expect(b.status).toBe(200);
    baselineBrief = b.text;
  });

  it("a repos-scoped rule shows in the brief of an item it matches, not others", async () => {
    mkdirSync(join(plans, "rule-details"), { recursive: true });
    writeFileSync(
      join(plans, "rule-details", "fx-rule.md"),
      Array.from({ length: 125 }, (_, i) => `see line ${i + 1}`).join("\n") + "\n",
    );
    await appendLesson(
      plans,
      "fx",
      "seed@test#0",
      "always run the fx gate before merge (for kind:rule; repos:[fx_*]; see:rule-details/fx-rule.md)",
      NOW(),
      { machine: "test" },
    );
    const t = await hello("rb-coder");
    const hit = await call("GET", "/agent/brief/RB-0001", { token: t });
    expect(hit.status).toBe(200);
    expect(hit.text).toContain("rules:\n  - #fx:1 v1 — always run the fx gate before merge");
    // the rule is not also a ranked domain lesson
    expect(hit.text.match(/always run the fx gate before merge/g)?.length).toBe(1);

    const miss = await call("GET", "/agent/brief/RB-0002", { token: t });
    expect(miss.status).toBe(200);
    expect(miss.text).not.toContain("#fx:1");
    expect(miss.text).not.toContain("always run the fx gate");
  });

  it("the session dedupe prints 'rules: unchanged (<hash>)' on a repeat brief", async () => {
    const t = await hello("rb-dedupe");
    const first = await call("GET", "/agent/brief/RB-0001", { token: t });
    expect(first.text).toContain("#fx:1 v1");
    const second = await call("GET", "/agent/brief/RB-0001", { token: t });
    expect(second.status).toBe(200);
    expect(second.text).toContain("rules: unchanged (");
    expect(second.text).not.toContain("#fx:1");
    expect(second.text).not.toContain("always run the fx gate");
  });

  it("a roles-scoped rule shows only in a reviewer session's brief", async () => {
    await appendLesson(
      plans,
      "roles",
      "seed@test#0",
      "never approve a review you submitted (for kind:rule; roles:[reviewer])",
      NOW(),
      { machine: "test" },
    );
    const reviewer = await hello("rb-reviewer", "reviewer");
    const rbrief = await call("GET", "/agent/brief/RB-0004", { token: reviewer });
    expect(rbrief.status).toBe(200);
    expect(rbrief.text).toContain("#roles:1 v1 — never approve a review you submitted");

    const coder = await hello("rb-coder-2");
    const cbrief = await call("GET", "/agent/brief/RB-0004", { token: coder });
    expect(cbrief.status).toBe(200);
    expect(cbrief.text).not.toContain("#roles:1");
    expect(cbrief.text).not.toContain("never approve a review you submitted");
  });

  it("past 15 lines the block folds to an overflow line naming GET /agent/rules?item=", async () => {
    for (let i = 1; i <= 20; i++) {
      await appendLesson(
        plans,
        "bulk",
        "seed@test#0",
        `bulk rule ${i} — keep the fixture green (for kind:rule; domains:[bulk])`,
        NOW(),
        { machine: "test" },
      );
    }
    const t = await hello("rb-bulk");
    const brief = await call("GET", "/agent/brief/RB-0006", { token: t });
    expect(brief.status).toBe(200);
    const rulesStart = brief.text.indexOf("\nrules:\n");
    expect(rulesStart).toBeGreaterThanOrEqual(0);
    const after = brief.text.slice(rulesStart + 1).split("\n");
    const blockEnd = after.findIndex(
      (l, i) => i > 0 && !(l.startsWith("  - ") || /^\d+ more — /.test(l)),
    );
    const blockLines = after.slice(0, blockEnd === -1 ? undefined : blockEnd);
    const itemLines = blockLines.filter((l) => /^ {2}- #bulk:\d+ v\d+ —/.test(l));
    expect(itemLines.length).toBe(13);
    expect(blockLines).toContain("7 more — GET /agent/rules?item=RB-0006");
    // head + 13 items + the overflow line = the 15-line cap
    expect(blockLines.length).toBe(15);

    const list = await call("GET", "/agent/rules?item=RB-0006", { token: t });
    expect(list.status).toBe(200);
    expect(list.text).toContain("rules for RB-0006:");
    expect(list.text.match(/ {2}- #bulk:\d+ v\d+ —/g)?.length).toBe(20);
  });

  it("GET /agent/rule/<id> prints the text and its see: file, capped at 120 lines", async () => {
    const t = await hello("rb-rule-detail");
    const r = await call("GET", "/agent/rule/%23fx:1", { token: t });
    expect(r.status).toBe(200);
    expect(r.text).toContain("#fx:1 v1 — always run the fx gate before merge");
    expect(r.text).toContain("see: rule-details/fx-rule.md (125 lines — first 120 shown)");
    expect(r.text).toContain("see line 120");
    expect(r.text).not.toContain("see line 121");

    const missing = await call("GET", "/agent/rule/%23fx:99", { token: t });
    expect(missing.status).toBe(404);
  });

  it("a see: path cannot escape its repository root (TE-0611)", async () => {
    const root = join(home, "ws");
    writeFileSync(join(root, "outside-plans.md"), "OUTSIDE-PLANS-SECRET\n");
    writeFileSync(join(home, "abs-secret.md"), "ABS-SECRET\n");
    const rule = (see: string) =>
      `escape rule (for kind:rule; machines:[ghost-box]; see:${see})`;
    await appendLesson(plans, "escape", "seed@test#0", rule("../outside-plans.md"), NOW(), {
      machine: "test",
    });
    await appendLesson(
      plans,
      "escape",
      "seed@test#0",
      rule(join(home, "abs-secret.md")),
      NOW(),
      { machine: "test" },
    );
    await appendLesson(plans, "escape", "seed@test#0", rule("self:../abs-secret.md"), NOW(), {
      machine: "test",
    });
    await appendLesson(
      plans,
      "escape",
      "seed@test#0",
      rule("self:.teamengage/rule-details/fx-rule.md"),
      NOW(),
      { machine: "test" },
    );
    const t = await hello("rb-escape");
    // #escape:1 — `..` out of the plans repo; #escape:2 — absolute path;
    // #escape:3 — `repo:path` escaping the named repo root. None may serve.
    for (const [ref, secret] of [
      ["%23escape:1", "OUTSIDE-PLANS-SECRET"],
      ["%23escape:2", "ABS-SECRET"],
      ["%23escape:3", "ABS-SECRET"],
    ] as const) {
      const r = await call("GET", `/agent/rule/${ref}`, { token: t });
      expect(r.status).toBe(200);
      expect(r.text).not.toContain(secret);
      expect(r.text).toContain("file not found");
    }
    // #escape:4 — a repo:path inside the named root still serves
    const ok = await call("GET", "/agent/rule/%23escape:4", { token: t });
    expect(ok.status).toBe(200);
    expect(ok.text).toContain("see line 1");
    expect(ok.text).not.toContain("file not found");
  });

  it("the claim records the served rules; a review brief marks what changed since", async () => {
    const coder = await hello("rb-claim");
    const claim = await call("POST", "/agent/claim/RB-0005", { token: coder });
    expect(claim.text).toMatch(/^claimed/);
    const submit = await call("POST", "/agent/submit/RB-0005", {
      token: coder,
      body: { summary: "made the change", tests: "n/a" },
    });
    expect(submit.status).toBe(200);

    const reviewer = await hello("rb-review-2", "reviewer");
    const before = await call("GET", "/agent/brief/RB-0005", { token: reviewer });
    expect(before.status).toBe(200);
    expect(before.text).toContain("rules served at claim");
    expect(before.text).toContain("#fx:1 v1 — always run the fx gate before merge");
    expect(before.text).not.toContain("changed since claim");

    // supersede the served rule — the review brief marks it changed
    await ops().supersede("#fx", "human", {
      stream: "lesson",
      line: "always run the fx gate before merge",
      correct:
        "always run the fx gate and the deploy check (for kind:rule; repos:[fx_*]; see:rule-details/fx-rule.md)",
      reason: "the deploy check gates the merge too",
    });

    const after = await call("GET", "/agent/brief/RB-0005", { token: reviewer });
    expect(after.status).toBe(200);
    expect(after.text).toContain("changed since claim — served v1");
    expect(after.text).toContain("#fx:1 v2 — always run the fx gate and the deploy check");
  });

  it("an item no rule matches keeps a byte-equal brief", async () => {
    const b = await call("GET", "/agent/brief/RB-0003?full=true", { token: baselineToken });
    expect(b.status).toBe(200);
    expect(b.text).toBe(baselineBrief);
    expect(b.text).not.toContain("#fx:1");
  });
});
