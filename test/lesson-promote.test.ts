import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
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
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { adviceGroups } from "../src/cli/commands/advise.js";
import YAML from "yaml";

/**
 * TE-0430: a harvested candidate that duplicates an accepted lesson merges
 * into the line and counts as one more sighting. At lesson_promote_after
 * sightings (default 3) the inbox and `te advise` show one promote
 * suggestion; the human's OK writes guidelines/<slug>.guideline.md in
 * state proposed with derived_from naming the lesson ref and its source
 * items. A lesson that already has a guideline gets no second suggestion.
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
    headers: {
      // /api/* wants the daemon's bearer; /agent/* takes the session header
      authorization: `Bearer ${daemon.token}`,
      "content-type": "application/json",
      ...(opts.token ? { [SESSION_HEADER]: opts.token } : {}),
    },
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

/** One harvest lesson from an agent — same call the submit/review answer takes. */
const offerLesson = (token: string, text: string, source?: string) =>
  call("POST", "/agent/lesson", {
    token,
    body: { domain: "repeat", text, ...(source ? { source } : {}) },
  });

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-lesson-promote-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "LP"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: LP\npacks: [teamengage, apps]\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  // LP-0001…3 are the lesson's source items; the domain tag makes #repeat known
  for (const id of ["LP-0001", "LP-0002", "LP-0003"]) {
    writeFileSync(
      join(plans, "items", "LP", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: repeat source\nstatus: ready\nversion: 1\ndomains: [repeat]\ntargets: ["@self:src/f1.ts"]\n---\n\n## Summary\nx\n`,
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
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await watcher.close();
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("lesson sightings and the promote suggestion (TE-0430)", () => {
  const LESSON = "the daemon needs a restart before a new pack loads";
  const LESSON2 = "the watcher debounce eats a same-tick write";

  it("a duplicate candidate merges into the line — no second line, one more sighting", async () => {
    const t = await hello("teacher");

    // the first offer lands as a pending candidate — the human accepts it
    const first = await offerLesson(t, LESSON, "LP-0001");
    expect(first.status).toBe(200);
    expect(first.text).toContain("waits in the inbox");
    const settled = await ops().settleLesson(1, "approved");
    expect(settled.domain).toBe("repeat");

    // the same lesson offered again merges — the file keeps one line
    const dup = await offerLesson(t, ` ${LESSON} `, "LP-0002");
    expect(dup.status).toBe(200);
    expect(dup.text).toContain("refreshed");
    const lines = readFileSync(join(plans, "lessons", "repeat.md"), "utf8")
      .split("\n")
      .filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(LESSON);

    // below the threshold — nothing suggests yet (line = 1, merge = 2)
    expect(await ops().lessonPromotions()).toHaveLength(0);
  });

  it("at lesson_promote_after sightings the inbox and te advise show one promote suggestion", async () => {
    const t = await hello("teacher2");

    // the second repeat — the lesson has been seen 3 times
    const dup = await offerLesson(t, LESSON, "LP-0003");
    expect(dup.status).toBe(200);
    expect(dup.text).toContain("refreshed");

    const promos = await ops().lessonPromotions();
    expect(promos).toHaveLength(1);
    expect(promos[0]).toMatchObject({
      domain: "repeat",
      n: 1,
      ref: "#repeat:1",
      text: LESSON,
      sightings: 3,
      sources: ["LP-0001", "LP-0002", "LP-0003"],
    });

    // the inbox carries it
    const inbox = await call("GET", "/api/inbox");
    const lessonPromotions = (JSON.parse(inbox.text) as { lesson_promotions?: unknown[] })
      .lesson_promotions;
    expect(lessonPromotions).toHaveLength(1);

    // te advise prints it in the promote group — adviceGroups orders it
    // with the served records, a label of its own action name
    const grouped = await ops().adviceAll();
    expect(grouped.promote).toHaveLength(1);
    expect(grouped.promote[0].item).toBe("#repeat:1");
    const groups = adviceGroups(grouped, new Map());
    expect(groups.some((g) => g.label === "promote")).toBe(true);
  });

  it("an agent cannot settle a promote suggestion — human-only", async () => {
    const t = await hello("impostor");
    const r = await call("POST", "/api/lessons/promote", {
      token: t,
      body: { domain: "repeat", line: 1, verdict: "approved" },
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(existsSync(join(home, "ws", "guidelines"))).toBe(false);
  });

  it("the approved suggestion writes guidelines/<slug>.guideline.md in state proposed with derived_from filled", async () => {
    const r = await call("POST", "/api/lessons/promote", {
      body: { domain: "repeat", line: 1, verdict: "approved" },
    });
    expect(r.status).toBe(200);
    const reply = JSON.parse(r.text) as { guideline: string; file: string };
    expect(reply.guideline).toMatch(/^the-daemon-needs-a-restart/);
    expect(reply.file).toBe(`guidelines/${reply.guideline}.guideline.md`);

    const abs = join(home, "ws", reply.file);
    expect(existsSync(abs)).toBe(true);
    const raw = readFileSync(abs, "utf8");
    const fm = /^---\n([\s\S]*?)\n---\n/.exec(raw)?.[1];
    expect(fm).toBeDefined();
    const meta = YAML.parse(fm!) as Record<string, unknown>;
    expect(meta.status).toBe("proposed");
    expect(meta.id).toBe(reply.guideline);
    expect(meta.derived_from).toEqual(["#repeat:1", "LP-0001", "LP-0002", "LP-0003"]);
    expect(readFileSync(abs, "utf8")).toContain(LESSON);

    // the suggestion is gone — the lesson has a guideline now
    expect(await ops().lessonPromotions()).toHaveLength(0);
    const inbox = await call("GET", "/api/inbox");
    expect(
      (JSON.parse(inbox.text) as { lesson_promotions?: unknown[] }).lesson_promotions,
    ).toHaveLength(0);

    // a second settle refuses — no second guideline for the same lesson
    const again = await call("POST", "/api/lessons/promote", {
      body: { domain: "repeat", line: 1, verdict: "approved" },
    });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(
      readdirSync(join(home, "ws", "guidelines")).filter((f) => f.endsWith(".guideline.md")),
    ).toHaveLength(1);
  });

  it("a dismissed suggestion never returns and writes nothing", async () => {
    const t = await hello("teacher3");

    // a second lesson repeated to the threshold
    await offerLesson(t, LESSON2);
    await ops().settleLesson(2, "approved");
    await offerLesson(t, LESSON2);
    await offerLesson(t, LESSON2);

    const promos = await ops().lessonPromotions();
    expect(promos).toHaveLength(1);
    expect(promos[0].ref).toBe("#repeat:2");

    const r = await call("POST", "/api/lessons/promote", {
      body: { domain: "repeat", line: 2, verdict: "rejected" },
    });
    expect(r.status).toBe(200);
    expect(await ops().lessonPromotions()).toHaveLength(0);

    // another repeat raises the count but the suggestion stays away
    await offerLesson(t, LESSON2);
    expect(await ops().lessonPromotions()).toHaveLength(0);
    expect(
      readdirSync(join(home, "ws", "guidelines")).filter((f) => f.endsWith(".guideline.md")),
    ).toHaveLength(1);
  });

  it("a lesson a human-written guideline already names gets no second suggestion", async () => {
    const t = await hello("teacher4");
    const lesson3 = "a dirty shared checkout makes the kernel guard fail";

    // a third accepted lesson, repeated once — one sighting short of the threshold
    await offerLesson(t, lesson3, "LP-0001");
    await ops().settleLesson(3, "approved");
    await offerLesson(t, lesson3, "LP-0002");

    // the human wrote the rule doc by hand — no `promoted` mark exists on
    // the sighting, so only the doc's derived_from ref can suppress the card
    const dir = join(home, "ws", "guidelines");
    mkdirSync(dir, { recursive: true });
    const abs = join(dir, "manual-repeat-rule.guideline.md");
    writeFileSync(
      abs,
      `---\nid: manual-repeat-rule\ntitle: manual repeat rule\nstatus: proposed\nversion: 1\nderived_from: ["#repeat:3"]\n---\n# manual repeat rule\n\n${lesson3}\n`,
    );
    await ops().index.upsertFile(abs);

    // the third sighting crosses the threshold, yet the existing guideline
    // keeps the suggestion off the inbox list
    await offerLesson(t, lesson3, "LP-0003");
    expect(await ops().lessonPromotions()).toHaveLength(0);
    const inbox = await call("GET", "/api/inbox");
    expect(
      (JSON.parse(inbox.text) as { lesson_promotions?: unknown[] }).lesson_promotions,
    ).toHaveLength(0);
  });

  it("a human merge of a pending candidate counts as a sighting of its target lesson", async () => {
    const t = await hello("teacher5");
    const lesson4 = "a fresh daemon process must load the new pack";
    const variant = "the new pack only loads after the daemon process starts again";

    // the accepted target is sighting one; the variant is only a pending
    // candidate because its words differ, so the human merges it by hand
    await offerLesson(t, lesson4, "LP-0001");
    await ops().settleLesson(4, "approved");
    await offerLesson(t, variant, "LP-0002");
    const merged = await ops().mergeLesson(5, "#repeat:4");
    expect(merged.verdict).toBe("merged");

    // one exact repeat after the merge reaches three sightings only when the
    // merge counted — without it the card stays below the threshold
    await offerLesson(t, lesson4, "LP-0003");
    const promos = await ops().lessonPromotions();
    expect(promos).toHaveLength(1);
    expect(promos[0]).toMatchObject({
      ref: "#repeat:4",
      sightings: 3,
      sources: ["LP-0001", "LP-0002", "LP-0003"],
    });
  });
});
