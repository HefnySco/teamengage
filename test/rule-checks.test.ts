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
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { appendLesson } from "../src/core/files/lessons.js";
import { rulesBlockLines } from "../src/core/index/context.js";
import { verifyCmd } from "../src/cli/commands/verify.js";
import { Index } from "../src/core/index/index.js";
import { validate } from "../src/core/validate/validate.js";

/**
 * TE-0608 / RL4: a rule record's `check:<name>` selector adds the
 * workspace `rule_checks.<name>` run to every item the rule's scope
 * matches — once per touched repo the scope selects. The check verifies
 * and gates submit exactly like an item's own ## Checks entry; a
 * `changed_only` spec exports TE_BASE (the merge base of the item
 * branch); a `quiet:true` rule stays out of the rules: block, which
 * counts it on one line; te validate reports a check: name with no
 * rule_checks entry.
 */

let home: string;
let root: string;
let plans: string;
let repoFx: string;
let repoOther: string;
let ctx: DaemonCtx;
let daemon: DaemonHandle;
let watcher: PlansWatcher;

const NOW = () => new Date().toISOString();

const item = (id: string, touches: string) =>
  `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n\n**Touches:** ${touches}\n`;

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  try {
    return { code: await fn(), text: lines.join("\n") };
  } finally {
    console.log = origLog;
  }
}

const ops = () =>
  new WorkspaceOps(
    ctx.workspaces.get("ws")!,
    ctx.sessions,
    ctx.workspaces.get("ws")!.links,
    home,
  );

const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd }).toString().trim();

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-rule-checks-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  repoFx = join(home, "fx_a");
  repoOther = join(home, "other");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(repoFx, { recursive: true });
  mkdirSync(repoOther, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    [
      "name: ws",
      "prefix: WS",
      "resources:",
      `  fx_a: { kind: git, path: ${JSON.stringify(repoFx)}, base: main }`,
      `  other: { kind: git, path: ${JSON.stringify(repoOther)} }`,
      "rule_checks:",
      "  style: { run: \"grep -q '^ok' marker.txt\" }",
      "  probe: { run: 'echo TE_BASE=$TE_BASE', changed_only: true }",
      "  gate: { run: 'echo gate-ran; exit 1' }",
      "",
    ].join("\n"),
  );

  // fx_a: main holds the base commit; the checked-out `item` branch adds
  // one — the merge base of HEAD and main is the main commit, not HEAD
  git(repoFx, ["init", "-b", "main"]);
  git(repoFx, ["config", "user.email", "t@t"]);
  git(repoFx, ["config", "user.name", "t"]);
  writeFileSync(join(repoFx, "marker.txt"), "ok\n");
  git(repoFx, ["add", "-A"]);
  git(repoFx, ["commit", "-m", "base"]);
  git(repoFx, ["checkout", "-b", "item"]);
  writeFileSync(join(repoFx, "item.txt"), "item work\n");
  git(repoFx, ["add", "-A"]);
  git(repoFx, ["commit", "-m", "item work"]);
  git(repoOther, ["init", "-b", "main"]);
  git(repoOther, ["config", "user.email", "t@t"]);
  git(repoOther, ["config", "user.name", "t"]);
  writeFileSync(join(repoOther, "marker.txt"), "ok\n");
  git(repoOther, ["add", "-A"]);
  git(repoOther, ["commit", "-m", "init"]);

  // WS-0100/0103 touch fx_a (the fx_* rules reach them), WS-0101 touches
  // `other` (its own rule), WS-0102 touches a repo no rule selects
  writeFileSync(join(plans, "items", "WS", "WS-0100.md"), item("WS-0100", "fx_a: src/**"));
  writeFileSync(join(plans, "items", "WS", "WS-0101.md"), item("WS-0101", "other: src/**"));
  writeFileSync(join(plans, "items", "WS", "WS-0102.md"), item("WS-0102", "plain: src/**"));
  writeFileSync(join(plans, "items", "WS", "WS-0103.md"), item("WS-0103", "fx_a: src/**"));

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  // the rules — appended after the store exists, like rules-brief.test.ts
  await appendLesson(
    plans,
    "fx",
    "seed@test#0",
    "always run the fx gate (for kind:rule; check:style; repos:[fx_*])",
    NOW(),
    { machine: "test" },
  );
  await appendLesson(
    plans,
    "fx",
    "seed@test#0",
    "fx items also run the changed-files probe (for kind:rule; check:probe; quiet:true; repos:[fx_*])",
    NOW(),
    { machine: "test" },
  );
  await appendLesson(
    plans,
    "other",
    "seed@test#0",
    "the other repo always fails its gate (for kind:rule; check:gate; repos:[other])",
    NOW(),
    { machine: "test" },
  );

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
  daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("a rule carries a check (TE-0608 / RL4)", () => {
  it("check:<name> lands on the items the rule's scope matches, once per selected repo", async () => {
    const hit = await ops().brief("WS-0100");
    const byName = new Map(hit.checks.map((c) => [c.name, c]));
    const style = byName.get("style")!;
    expect(style).toBeDefined();
    expect(style.repo).toBe("fx_a");
    expect(style.run).toBe("grep -q '^ok' marker.txt");
    expect(style.rule_id).toBe("#fx:1");
    expect(style.rule_text).toContain("always run the fx gate");
    const probe = byName.get("probe")!;
    expect(probe).toBeDefined();
    expect(probe.changed_only).toBe(true);
    expect(probe.rule_id).toBe("#fx:2");

    // the `other` rule reaches only its own repo's item
    const other = await ops().brief("WS-0101");
    expect(other.checks.map((c) => c.name)).toEqual(["gate"]);
    expect(other.checks[0].rule_id).toBe("#other:1");

    // no rule's scope reaches an item touching only `plain`
    const miss = await ops().brief("WS-0102");
    expect(miss.checks).toHaveLength(0);
  });

  it("a quiet rule with a check is not printed in the rules: block — the count line shows instead", async () => {
    const o = ops();
    const served = await o.rulesForItem(o.item("WS-0100"), undefined);
    expect(served.map((r) => r.id)).toEqual(expect.arrayContaining(["#fx:1", "#fx:2"]));
    const lines = rulesBlockLines(served, "WS-0100");
    const text = lines.join("\n");
    expect(text).toContain("#fx:1 v1 — always run the fx gate");
    expect(text).not.toContain("changed-files probe");
    expect(text).not.toContain("#fx:2");
    expect(lines).toContain("1 more rules are enforced by checks");
  });

  it("te verify runs the rule checks; changed_only exports the merge base as TE_BASE", async () => {
    const head = git(repoFx, ["rev-parse", "HEAD"]);
    const mergeBase = git(repoFx, ["merge-base", "HEAD", "main"]);
    expect(mergeBase).not.toBe(head);
    const { code, text } = await capture(() => verifyCmd(["WS-0100", "--json"], home));
    expect(code).toBe(0);
    const data = JSON.parse(text);
    const names = data.results.map((r: { name: string }) => r.name).sort();
    expect(names).toEqual(["probe", "style"]);
    const style = data.results.find((r: { name: string }) => r.name === "style");
    expect(style.passed).toBe(true);
    const probe = data.results.find((r: { name: string }) => r.name === "probe");
    expect(probe.passed).toBe(true);
    expect(probe.output).toContain(`TE_BASE=${mergeBase}`);
  });

  it("a failed rule check's output starts with the rule id and text", async () => {
    const { code, text } = await capture(() => verifyCmd(["WS-0101"], home));
    expect(code).toBe(1);
    expect(text).toContain("gate: not passed (exit 1, want 0)");
    expect(text).toContain("rule #other:1 — the other repo always fails its gate");
    expect(text).toContain("gate-ran");
  });

  it("submit is refused on a missing or failed rule-check result and passes once every check passed at HEAD", async () => {
    const o = ops();
    const s = ctx.sessions.hello("rl4-agent");
    await o.claim("WS-0103", s);
    await expect(o.submit("WS-0103", s, { summary: "the change" })).rejects.toThrow(
      /check '.*' has no verify result/,
    );
    const v = await capture(() => verifyCmd(["WS-0103"], home));
    expect(v.code).toBe(0);
    await expect(o.submit("WS-0103", s, { summary: "the change" })).resolves.toBeTruthy();

    // the always-failing rule check keeps its item out of review
    const s2 = ctx.sessions.hello("rl4-agent-2");
    await o.claim("WS-0101", s2);
    await capture(() => verifyCmd(["WS-0101"], home));
    await expect(o.submit("WS-0101", s2, { summary: "the change" })).rejects.toThrow(
      "check 'gate' did not pass",
    );
  });
});

describe("te validate on rule checks (TE-0608 / RL4)", () => {
  it("a check:<name> with no rule_checks entry reports a finding naming the line", async () => {
    const d = mkdtempSync(join(tmpdir(), "te-rl4-val-"));
    const p = join(d, ".teamengage");
    mkdirSync(join(p, "items", "GL"), { recursive: true });
    mkdirSync(join(p, "lessons"), { recursive: true });
    writeFileSync(
      join(p, "items", "GL", "GL-0001.md"),
      "---\nid: GL-0001\ntype: task\ntitle: x\nstatus: ready\nversion: 1\n---\n",
    );
    writeFileSync(
      join(p, "lessons", "fx.md"),
      [
        "# lessons — #fx",
        "",
        "- 2026-01-01 agent — a rule with a real check (for kind:rule; check:style)",
        "- 2026-01-02 agent — a rule with a ghost check (for kind:rule; check:ghost)",
        "",
      ].join("\n"),
    );
    const idx = await Index.load(p);
    const findings = validate(idx, { webDir: null, ruleCheckNames: ["style"] }).filter(
      (f) => f.kind === "lesson_memory",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain("#fx:2");
    expect(findings[0].message).toContain("check 'ghost' has no rule_checks entry");
    rmSync(d, { recursive: true, force: true });
  });
});
