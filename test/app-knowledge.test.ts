import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, teHome } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import { appendLesson, liveLessonEntriesSync } from "../src/core/files/lessons.js";
import type { AppKnowledgeView } from "../src/daemon/api/ops.js";

/**
 * TE-0789: GET /api/apps/<id>/knowledge and the App page's Knowledge
 * section — everything an App teaches an agent in one read: the persona
 * skill, the bound rules/lessons/guidelines/decisions/ideas/discussions
 * and the scoped memory records, with stale/conflict/unused marks.
 * Fixture workspace: overlay mode, `packs: [teamengage, apps]`, two Apps
 * (one aliased, one with a persona skill), a guideline per App plus a
 * superseded one, decisions on both Apps with a conflicts_with pair, an
 * idea and a discussion bound by `apps:`, and lesson-file records of
 * every kind — fresh, stale, shown, unconfirmed and never-used.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;
let clock: FakeClock;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

const here = dirname(fileURLToPath(import.meta.url));
const appJs = readFileSync(join(here, "../web/app.js"), "utf8");

const NOW = "2026-06-15T00:00:00Z";
const OLD = "2026-01-01T00:00:00Z"; // >60d before NOW — stale and unused
const SHOWN_AT = "2026-06-01T00:00:00Z"; // inside lesson_unused_after's 60d

function item(id: string, type: string, status: string, extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id} ${type}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\nx\n`,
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

function decision(id: string, owner: string, extra = "") {
  writeFileSync(
    join(plans, "decisions", `${id}.md`),
    `---\nid: ${id}\ntitle: ${id} question\nitem: ${owner}\n` +
      `decided_by: human\nversion: 1\ncreated: 2026-02-0${id.slice(-1)}T00:00:00Z\n${extra}---\n\n` +
      `## Question\nSee ${owner}.\n\n## Answer\nthe ${id} answer\n`,
  );
}

function guideline(id: string, appliesTo: string, status = "active") {
  doc(
    `guidelines/${id}.guideline.md`,
    `---\nid: ${id}\ntitle: ${id} rule\nstatus: ${status}\nversion: 1\n` +
      `applies_to:\n${appliesTo}\n---\n\nthe ${id} text\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-knowledge-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n" +
      "lessons_stale_after: 30d\nlesson_unused_after: 60d\nmemory_review_after: 30d\n",
  );

  // the persona skill and the two Apps — mavlink carries an alias, a
  // repo key and a skill; studio is the negative fixture
  doc(
    "skills/de-mavlink-engineer/SKILL.md",
    "---\nname: de-mavlink-engineer\ndescription: The mavlink engineer.\n---\n# de-mavlink-engineer\n\nBody.\n",
  );
  doc(
    "apps/mavlink.app.md",
    "---\nid: app-mavlink\ntitle: mavlink module\nstatus: active\nkind: module\n" +
      "repo: droneengage_mavlink\naliases: [de_mavlink]\nskill: de-mavlink-engineer\ndomains: [mavlink]\n---\n\nthe mavlink app\n",
  );
  doc(
    "apps/studio.app.md",
    "---\nid: app-studio\ntitle: studio sim\nstatus: active\nkind: module\n" +
      "repo: droneengage_studio\ndomains: [simulation]\n---\n\nthe studio app\n",
  );

  // guidelines — one per App by node id, one by repo key, one superseded
  guideline("GD-0001", "  - app-mavlink\n");
  guideline("GD-0002", "  - droneengage_mavlink\n");
  guideline("GD-0003", "  - app-studio\n");
  guideline("GD-0004", "  - app-mavlink\n", "superseded");

  // tasks — WS-0001 resolves to app-mavlink, WS-0002 to app-studio
  item("WS-0001", "task", "ready", "source: tasks/WS-0001.md\ndomains: [mavlink]\n");
  taskDoc("WS-0001", "droneengage_mavlink: src/**");
  item("WS-0002", "task", "ready", "source: tasks/WS-0002.md\ndomains: [simulation]\n");
  taskDoc("WS-0002", "droneengage_studio: src/**");

  // ideas and discussions bind through the `apps:` field (TE-0768)
  item("WS-0010", "idea", "ready", "apps:\n  - de_mavlink\n");
  item("WS-0011", "discussion", "ready", "apps:\n  - droneengage_mavlink\n");
  item("WS-0012", "idea", "ready", "apps:\n  - app-studio\n");

  // decisions — owner binding, own `apps:` binding, a conflict pair,
  // and one on the studio task that must not leak into mavlink's view
  decision("D-0001", "WS-0001");
  decision("D-0002", "WS-0001", "apps:\n  - de_mavlink\n");
  decision("D-0003", "WS-0002");
  decision("D-0004", "WS-0001", "conflicts_with: [D-0005]\n");
  decision("D-0005", "WS-0001", "conflicts_with: [D-0004]\n");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock(NOW);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  const wsr: WorkspaceRuntime = { ws, store };
  const sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);

  // the lesson-file records — every kind, every mark, every binding form
  const L = (domain: string, at: string, text: string) =>
    appendLesson(plans, domain, "seed@test#0", text, at, { machine: "test" });
  await L("mavlink", "2026-06-10T00:00:00Z", "check the dialect before arming (for apps:[de_mavlink])");
  await L("mavlink", OLD, "the old lesson nobody confirmed (for apps:[app-mavlink])");
  await L("mavlink", OLD, "the old lesson a brief did show (for apps:[droneengage_mavlink])");
  await L("mavlink", "2026-06-12T00:00:00Z", "never bypass the preflight (for kind:rule; apps:[app-mavlink])");
  await L("mavlink", OLD, "the mavlink build takes a long time (for kind:fact; apps:[de_mavlink])");
  await L("studio", "2026-06-10T00:00:00Z", "the sim world resets on start (for apps:[app-studio])");
  await L("shared", "2026-06-10T00:00:00Z", "cross-cutting note with no app scope");

  // the shown counter for the third mavlink lesson — inside the 60d window
  const shownN = liveLessonEntriesSync(plans, "mavlink").find((e) =>
    e.rec.body.includes("a brief did show"),
  )!.n;
  const shownDir = join(teHome(home), "observed", "ws", "lesson_shown");
  mkdirSync(shownDir, { recursive: true });
  writeFileSync(
    join(shownDir, `mavlink#${shownN}.json`),
    JSON.stringify({
      value: { shown: 1, sessions: ["seed@test#0"], items: ["WS-0001"] },
      observed_at: SHOWN_AT,
    }) + "\n",
  );

  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions,
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

const mavlink = () => ops.appKnowledge("droneengage_mavlink");

describe("appKnowledge — the App's skill and document fields (TE-0789)", () => {
  it("resolves by repo name and reports the node id, repo, aliases and file", async () => {
    const k = await mavlink();
    expect(k.app.id).toBe("app-mavlink");
    expect(k.app.repo).toBe("droneengage_mavlink");
    expect(k.app.aliases).toContain("de_mavlink");
    expect(k.app.file).toBe("apps/mavlink.app.md");
  });

  it("resolves by node id and alias too", async () => {
    for (const ref of ["app-mavlink", "de_mavlink", "APP-MAVLINK"]) {
      expect((await ops.appKnowledge(ref)).app.id).toBe("app-mavlink");
    }
  });

  it("names the persona skill in its own case", async () => {
    const k = await mavlink();
    expect(k.skill?.name).toBe("de-mavlink-engineer");
  });

  it("an unknown App is a 404", async () => {
    await expect(ops.appKnowledge("no-such-app")).rejects.toThrow(/no app/);
  });
});

describe("appKnowledge — the bound knowledge (TE-0789)", () => {
  it("guidelines apply by node id and repo key; superseded and other-App ones stay out", async () => {
    const k = await mavlink();
    expect(k.guidelines.map((g) => g.ref).sort()).toEqual(["GD-0001", "GD-0002"]);
    expect(k.guidelines[0].item).toBe("GD-0001");
  });

  it("decisions bind through the owner's resolved Apps and their own apps: strings", async () => {
    const k = await mavlink();
    const ids = k.decisions.map((d) => d.ref).sort();
    // D-0001 (owner WS-0001), D-0002 (own apps: de_mavlink), D-0004+D-0005 (conflict pair)
    expect(ids).toEqual(["D-0001", "D-0002", "D-0004", "D-0005"]);
    expect(k.decisions.find((d) => d.ref === "D-0003")).toBeUndefined();
  });

  it("a conflicts_with pair carries the conflict mark and names the other side", async () => {
    const k = await mavlink();
    const d4 = k.decisions.find((d) => d.ref === "D-0004")!;
    const d5 = k.decisions.find((d) => d.ref === "D-0005")!;
    expect(d4.marks).toEqual(["conflict"]);
    expect(d4.note).toContain("D-0005");
    expect(d5.marks).toEqual(["conflict"]);
    expect(d5.note).toContain("D-0004");
  });

  it("ideas and discussions bound by apps: land in their own lists", async () => {
    const k = await mavlink();
    expect(k.ideas.map((i) => i.ref)).toEqual(["WS-0010"]);
    expect(k.discussions.map((d) => d.ref)).toEqual(["WS-0011"]);
  });

  it("lesson-file records split into rules, lessons and memory by kind", async () => {
    const k = await mavlink();
    expect(k.rules.map((r) => r.ref)).toHaveLength(1);
    expect(k.rules[0].kind).toBe("rule");
    expect(k.lessons).toHaveLength(3);
    expect(k.memory).toHaveLength(1);
    expect(k.memory[0].kind).toBe("fact");
  });

  it("stale, unused and unconfirmed marks ride the records", async () => {
    const k = await mavlink();
    const byText = (frag: string) =>
      [...k.rules, ...k.lessons, ...k.memory].find((e) => e.title.includes(frag))!;
    // fresh lesson — no marks
    expect(byText("dialect before arming").marks).toBeUndefined();
    // old and never shown — stale + unused
    expect(byText("old lesson nobody confirmed").marks).toEqual(["stale", "unused"]);
    // old but shown inside the window — stale only
    expect(byText("a brief did show").marks).toEqual(["stale"]);
    // old fact — memory_review_after marks it unconfirmed, and unused too
    expect(byText("build takes a long time").marks).toEqual(["unconfirmed", "unused"]);
    // the fresh rule — no marks
    expect(byText("preflight").marks).toBeUndefined();
  });

  it("records scoped to the other App or to none stay out", async () => {
    const k = await mavlink();
    const all = [...k.rules, ...k.lessons, ...k.guidelines, ...k.decisions, ...k.ideas, ...k.discussions, ...k.memory];
    expect(all.some((e) => e.title.includes("sim world resets"))).toBe(false);
    expect(all.some((e) => e.title.includes("cross-cutting note"))).toBe(false);
  });

  it("the studio App sees only its own bindings", async () => {
    const k = await ops.appKnowledge("app-studio");
    expect(k.app.id).toBe("app-studio");
    expect(k.skill).toBeUndefined();
    expect(k.guidelines.map((g) => g.ref)).toEqual(["GD-0003"]);
    expect(k.decisions.map((d) => d.ref)).toEqual(["D-0003"]);
    expect(k.ideas.map((i) => i.ref)).toEqual(["WS-0012"]);
    expect(k.lessons.map((l) => l.title)).toEqual(["the sim world resets on start"]);
  });
});

describe("GET /api/apps/:id/knowledge (TE-0789)", () => {
  it("answers the same view over HTTP, by repo name", async () => {
    const res = await api("/api/apps/droneengage_mavlink/knowledge");
    expect(res.status).toBe(200);
    const k = (await res.json()) as AppKnowledgeView;
    expect(k.app.id).toBe("app-mavlink");
    expect(k.skill?.name).toBe("de-mavlink-engineer");
    expect(k.guidelines.map((g) => g.ref).sort()).toEqual(["GD-0001", "GD-0002"]);
    expect(k.decisions.map((d) => d.ref)).toContain("D-0004");
  });

  it("an unknown App is a 404", async () => {
    const res = await api("/api/apps/no-such-app/knowledge");
    expect(res.status).toBe(404);
  });
});

describe("the App page's Knowledge section (TE-0789)", () => {
  it("fetches the endpoint and renders every group with marks and source links", () => {
    const start = appJs.indexOf("const OpsAppKnowledge = ");
    const end = appJs.indexOf("const OpsApp = ", start);
    expect(start).toBeGreaterThan(-1);
    const block = appJs.slice(start, end);
    for (const marker of [
      "/api/apps/${encodeURIComponent(id)}/knowledge",
      "k.skill",
      'group("rules"',
      'group("lessons"',
      'group("guidelines"',
      'group("decisions"',
      'group("ideas"',
      'group("discussions"',
      'group("memory"',
      "#/item/",
      "#/domains",
      "e.marks",
      "e.note",
      "conflict",
      "unused",
      "text-bg-warning",
      "text-bg-danger",
    ]) {
      expect(block, marker).toContain(marker);
    }
  });

  it("the detail page mounts the section", () => {
    const start = appJs.indexOf("const OpsApp = ");
    const block = appJs.slice(start);
    expect(block).toContain("<${OpsAppKnowledge} id=${lessonId} />");
  });
});
