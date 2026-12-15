import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import { parseLessonScope, pendingLesson } from "../src/core/files/lessons.js";

/**
 * TE-0786: new knowledge binds to its App's Apps by default — each only
 * when the caller gives no value. A lesson answer on an item takes the
 * item's resolved Apps as its scope apps axis; remember from a session
 * holding a claim takes the claimed item's Apps (an explicit empty list
 * binds to none); an answer or recorded decision keeps the item's Apps
 * on the D-record; a discussion captured with relates takes the union
 * of their Apps. A cross-cutting item binds to no App.
 * Fixture workspace: overlay mode, `packs: [teamengage, apps]`, two Apps.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;
let sessions: SessionRegistry;

function item(id: string, status: string, extra = "", body = "## Summary\nx\n") {
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "items", "WS", `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\nsource: tasks/${id}.md\n${extra}---\n\n${body}`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function taskDoc(id: string, touches: string) {
  doc(
    `tasks/${id}.md`,
    `---\nte: ${id}\n---\n# ${id} — task\n\n**Depends on:** nothing\n**Touches:** ${touches}\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-apps-binding-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  doc(
    "apps/studio.app.md",
    "---\nid: droneengage_studio\ntitle: studio sim\nstatus: active\nkind: module\n" +
      "repo: droneengage_studio\naliases: [de_studio]\ndomains: [simulation]\n---\n\nthe studio app\n",
  );
  doc(
    "apps/mavlink.app.md",
    "---\nid: droneengage_mavlink\ntitle: mavlink module\nstatus: active\nkind: module\n" +
      "repo: droneengage_mavlink\ndomains: [mavlink]\n---\n\nthe mavlink app\n",
  );

  // claimable tasks — one per App, one cross-cutting, one waiting a question
  item("WS-0001", "ready", "domains: [simulation]\n");
  taskDoc("WS-0001", "droneengage_studio: src/**");
  item("WS-0002", "ready", "domains: [mavlink]\n");
  taskDoc("WS-0002", "droneengage_mavlink: src/**");
  item("WS-0003", "ready", "domains: [simulation]\n");
  taskDoc("WS-0003", "cross-cutting — shared infra");
  item(
    "WS-0004",
    "waiting",
    "domains: [simulation]\n" +
      "question:\n  text: which approach?\n  options: [a, b]\n  asked_by: x\n  asked_at: 2026-10-10T00:00:00Z\n",
  );
  taskDoc("WS-0004", "droneengage_studio: src/**");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("lesson answers bind the item's Apps (TE-0786)", () => {
  it("a lesson on a task touching droneengage_studio stores scope apps [droneengage_studio]", async () => {
    const s = sessions.hello("lessoner-studio");
    const r = await ops.lesson(s, "simulation", "run ./sim try before a suite", "WS-0001");
    expect(r.pending).toBeTypeOf("number");
    expect(r.apps).toEqual(["droneengage_studio"]);
    const p = (await pendingLesson(plans, r.pending!))!;
    expect(parseLessonScope(p.text)?.apps).toEqual(["droneengage_studio"]);
  });

  it("an explicit apps axis in the lesson text wins over the default", async () => {
    const s = sessions.hello("lessoner-explicit");
    const r = await ops.lesson(
      s,
      "simulation",
      "check the mavlink dialect first (for apps:[droneengage_mavlink])",
      "WS-0001",
    );
    expect(r.pending).toBeTypeOf("number");
    expect(r.apps).toBeUndefined();
    const p = (await pendingLesson(plans, r.pending!))!;
    expect(parseLessonScope(p.text)?.apps).toEqual(["droneengage_mavlink"]);
  });

  it("a cross-cutting item binds to no App", async () => {
    const s = sessions.hello("lessoner-xcut");
    const r = await ops.lesson(s, "simulation", "shared infra needs a second pair of eyes", "WS-0003");
    expect(r.pending).toBeTypeOf("number");
    expect(r.apps).toBeUndefined();
    const p = (await pendingLesson(plans, r.pending!))!;
    expect(parseLessonScope(p.text)?.apps).toBeUndefined();
  });
});

describe("remember binds the claimed item's Apps (TE-0786)", () => {
  it("remember from a session holding a claim stores the claimed item's Apps", async () => {
    const s = sessions.hello("rememberer");
    await ops.claim("WS-0002", s);
    const r = await ops.remember(s, { text: "mavlink retries need jitter", domain: "mavlink" });
    expect(r.pending).toBeTypeOf("number");
    expect(r.apps).toEqual(["droneengage_mavlink"]);
    const p = (await pendingLesson(plans, r.pending!))!;
    expect(p.scope?.apps).toEqual(["droneengage_mavlink"]);
  });

  it("remember with apps: [] stores no App binding", async () => {
    const s = sessions.hello("rememberer-empty");
    await ops.claim("WS-0001", s);
    const r = await ops.remember(s, {
      text: "a cross-program note",
      domain: "simulation",
      scope: { apps: [] },
    });
    expect(r.pending).toBeTypeOf("number");
    expect(r.apps).toBeUndefined();
    const p = (await pendingLesson(plans, r.pending!))!;
    expect(p.scope?.apps ?? []).toEqual([]);
  });

  it("remember from a session with no claim binds no App", async () => {
    const s = sessions.hello("rememberer-free");
    const r = await ops.remember(s, { text: "no claim no binding", domain: "simulation" });
    expect(r.pending).toBeTypeOf("number");
    expect(r.apps).toBeUndefined();
    const p = (await pendingLesson(plans, r.pending!))!;
    expect(p.scope?.apps ?? []).toEqual([]);
  });
});

describe("decisions bind the item's Apps (TE-0786)", () => {
  it("an answer on an item stores apps on the D-record", async () => {
    await ops.answer("WS-0004", "pick option a");
    const d = [...ops.index.decisions.values()].find((x) => x.meta.item === "WS-0004")!;
    expect(d.meta.apps).toEqual(["droneengage_studio"]);
    expect(readFileSync(d.path, "utf8")).toContain("apps:");
  });

  it("recordDecision stores apps on the D-record", async () => {
    await ops.recordDecision("WS-0002", "widen the retry window");
    const d = [...ops.index.decisions.values()].find(
      (x) => x.meta.item === "WS-0002" && x.meta.title === "widen the retry window",
    )!;
    expect(d.meta.apps).toEqual(["droneengage_mavlink"]);
  });
});

describe("capture binds the relates items' Apps (TE-0786)", () => {
  it("capture with relates stores the union of their Apps", async () => {
    const r = await ops.capture("human", {
      title: "cross-app chat",
      transcript_text: "we compared studio and mavlink\n",
      relates: ["WS-0001", "WS-0002"],
    });
    const it = ops.index.get(r.id)!;
    expect(it.meta.apps).toEqual(["droneengage_mavlink", "droneengage_studio"]);
    expect(r.apps).toEqual(["droneengage_mavlink", "droneengage_studio"]);
  });

  it("capture with apps: [] binds to no App even with relates", async () => {
    const r = await ops.capture("human", {
      title: "deliberately unbound chat",
      transcript_text: "no app here\n",
      relates: ["WS-0001"],
      apps: [],
    });
    const it = ops.index.get(r.id)!;
    expect(it.meta.apps ?? []).toEqual([]);
  });
});
