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
import {
  liveLessonEntries,
  lessonTextOf,
  parseLessonScope,
} from "../src/core/files/lessons.js";
import { liveBody } from "../src/core/files/records.js";
import { runMemoryBindApps } from "../src/cli/commands/memory.js";

/**
 * TE-0787: `te memory bind-apps` backfills the Apps binding on records
 * written before the TE-0786 default — every live lesson-file record and
 * every live decision with no apps axis gets a proposal from its source
 * item's resolved Apps; the human reviews, then --apply writes only the
 * confirmed entries. Record text never changes: a lesson gains the apps
 * axis on its selector suffix, a decision gains `apps:` on the
 * frontmatter. Fixture workspace: overlay mode, `packs: [teamengage,
 * apps]`, two Apps.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;
let sessions: SessionRegistry;

const LESSONS = join("lessons", "simulation.md");

function item(id: string, status: string, extra = "") {
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "items", "WS", `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\nsource: tasks/${id}.md\n${extra}---\n\n## Summary\nx\n`,
  );
}

function taskDoc(id: string, touches: string) {
  const abs = join(root, "tasks", `${id}.md`);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(
    abs,
    `---\nte: ${id}\n---\n# ${id} — task\n\n**Depends on:** nothing\n**Touches:** ${touches}\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`,
  );
}

function decision(id: string, itemId: string, title: string, apps?: string) {
  writeFileSync(
    join(plans, "decisions", `${id}.md`),
    `---\nid: ${id}\ntitle: ${title}\nitem: ${itemId}\ndecided_by: human\ncreated: 2026-01-10\nversion: 1\n` +
      (apps ? `apps: [${apps}]\n` : "") +
      `---\n\n## Question\nwhich way?\n\n## Answer\n${title}\n`,
  );
}

const lessonLine = (n: number) => {
  const text = readFileSync(join(plans, LESSONS), "utf8").split("\n");
  let seen = 0;
  return text.find((l) => l.startsWith("- ") && ++seen === n)!;
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-bind-apps-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(plans, "lessons"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  const doc = (rel: string, text: string) => {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  };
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

  item("WS-0001", "ready", "domains: [simulation]\n");
  taskDoc("WS-0001", "droneengage_studio: src/**");
  item("WS-0002", "ready", "domains: [mavlink]\n");
  taskDoc("WS-0002", "droneengage_mavlink: src/**");
  item("WS-0003", "ready", "domains: [simulation]\n");
  taskDoc("WS-0003", "cross-cutting — shared infra");

  writeFileSync(
    join(plans, LESSONS),
    "# lessons — #simulation\n\n" +
      "- 2026-01-01 sess-a — run ./sim try before a suite <!-- te:rec 2026-01-01T00:00:00Z sess-a machine item:WS-0001 -->\n" +
      "- 2026-01-02 sess-a — never force-push the plans repo (for kind:rule) <!-- te:rec 2026-01-02T00:00:00Z sess-a machine item:WS-0002 -->\n" +
      "- 2026-01-03 sess-a — already bound (for apps:[droneengage_mavlink]) <!-- te:rec 2026-01-03T00:00:00Z sess-a machine item:WS-0001 -->\n" +
      "- 2026-01-04 sess-a — orphan lesson, no source <!-- te:rec 2026-01-04T00:00:00Z sess-a machine - -->\n" +
      "- 2026-01-05 sess-a — cross-cutting lesson <!-- te:rec 2026-01-05T00:00:00Z sess-a machine item:WS-0003 -->\n",
  );

  decision("D-0001", "WS-0002", "pick the mavlink retry window");
  decision("D-0002", "WS-0003", "cross-cutting decision");
  decision("D-0003", "WS-0001", "already bound decision", "droneengage_studio");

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

describe("bindAppsProposals (TE-0787)", () => {
  it("proposes Apps for unbound live records and counts the rest — writing nothing", async () => {
    const lessonsBefore = readFileSync(join(plans, LESSONS), "utf8");
    const d1Before = readFileSync(join(plans, "decisions", "D-0001.md"), "utf8");

    const plan = await ops.bindAppsProposals();
    const byRef = new Map(plan.proposals.map((p) => [p.ref, p]));

    expect(byRef.get("#simulation:1")).toMatchObject({
      kind: "lesson",
      apps: ["droneengage_studio"],
      item: "WS-0001",
    });
    expect(byRef.get("#simulation:2")).toMatchObject({
      kind: "rule",
      apps: ["droneengage_mavlink"],
      item: "WS-0002",
    });
    expect(byRef.get("D-0001")).toMatchObject({
      kind: "decision",
      apps: ["droneengage_mavlink"],
      item: "WS-0002",
    });
    // already-bound records and records with no resolvable App stay out
    expect(byRef.has("#simulation:3")).toBe(false);
    expect(byRef.has("D-0003")).toBe(false);
    // orphan lesson, cross-cutting lesson, cross-cutting decision → no proposal
    expect(plan.unbound).toBe(3);
    expect(plan.proposals).toHaveLength(3);

    expect(readFileSync(join(plans, LESSONS), "utf8")).toBe(lessonsBefore);
    expect(readFileSync(join(plans, "decisions", "D-0001.md"), "utf8")).toBe(d1Before);
  });
});

describe("bindAppsApply (TE-0787)", () => {
  it("binds only the given entries — selector gains apps, record text is unchanged", async () => {
    const proseBefore = lessonTextOf(liveBody((await liveLessonEntries(plans, "simulation"))[0].rec));
    const d1BodyBefore = readFileSync(join(plans, "decisions", "D-0001.md"), "utf8").split("---").slice(2).join("---");

    const r = await ops.bindAppsApply([
      { ref: "#simulation:1", kind: "lesson", apps: ["droneengage_studio"] },
      { ref: "D-0001", kind: "decision", apps: ["droneengage_mavlink"] },
      { ref: "#simulation:99", kind: "lesson", apps: ["droneengage_studio"] },
    ]);
    expect(r.bound).toHaveLength(2);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].ref).toBe("#simulation:99");

    const entries = await liveLessonEntries(plans, "simulation");
    const l1 = entries.find((e) => e.n === 1)!.rec;
    expect(parseLessonScope(liveBody(l1))?.apps).toEqual(["droneengage_studio"]);
    // the visible text is byte-identical — only the selector suffix changed
    expect(lessonTextOf(liveBody(l1))).toBe(proseBefore);
    // the trailer survived the rewrite
    expect(lessonLine(1)).toContain("te:rec");
    expect(lessonLine(1)).toContain("item:WS-0001");

    // the untouched records keep no binding
    expect(parseLessonScope(liveBody(entries.find((e) => e.n === 2)!.rec))?.apps).toBeUndefined();

    const d1 = ops.index.decisions.get("D-0001")!;
    expect(d1.meta.apps).toEqual(["droneengage_mavlink"]);
    const d1Text = readFileSync(d1.path, "utf8");
    expect(d1Text).toContain("apps:");
    // the decision body re-serializes byte-identical — only frontmatter changed
    expect(d1Text.split("---").slice(2).join("---")).toBe(d1BodyBefore);
  });

  it("a second scan drops the bound records; --all style apply binds the rest", async () => {
    const plan = await ops.bindAppsProposals();
    expect(plan.proposals.map((p) => p.ref)).not.toContain("#simulation:1");
    expect(plan.proposals.map((p) => p.ref)).not.toContain("D-0001");

    const r = await ops.bindAppsApply(
      plan.proposals.map((p) => ({ ref: p.ref, kind: p.kind, apps: p.apps })),
    );
    expect(r.failed).toHaveLength(0);
    expect(r.bound).toHaveLength(plan.proposals.length);

    const after = await ops.bindAppsProposals();
    expect(after.proposals).toHaveLength(0);
    expect(after.unbound).toBe(3);

    const entries = await liveLessonEntries(plans, "simulation");
    expect(parseLessonScope(liveBody(entries.find((e) => e.n === 2)!.rec))?.apps).toEqual([
      "droneengage_mavlink",
    ]);
    // the rule's kind:rule selector survived the apps axis join
    expect(entries.find((e) => e.n === 2)!.rec.fields.kind).toBe("rule");
  });
});

describe("runMemoryBindApps (TE-0787)", () => {
  it("refuses an agent session before any daemon call", async () => {
    let calls = 0;
    const api = async () => {
      calls += 1;
      return { proposals: [], unbound: 0 };
    };
    const [code, text] = await runMemoryBindApps([], api, { TE_SESSION: "tok" });
    expect(code).toBe(1);
    expect(text).toContain("FORBIDDEN");
    expect(calls).toBe(0);
  });

  it("dry run prints proposals and changes nothing; --from binds only the file's lines", async () => {
    const plan = {
      proposals: [
        { ref: "#mavlink:1", kind: "lesson", apps: ["droneengage_mavlink"], item: "WS-0002", text: "a lesson" },
        { ref: "D-0009", kind: "decision", apps: ["droneengage_studio"], item: "WS-0001", text: "a decision" },
      ],
      unbound: 2,
    };
    const posts: { path: string; body: unknown }[] = [];
    const api = async (m: string, p: string, b?: unknown) => {
      if (m === "GET") return plan;
      posts.push({ path: p, body: b });
      return { bound: (b as { entries: unknown[] }).entries.map((e) => ({ ref: (e as { ref: string }).ref, apps: (e as { apps: string[] }).apps })), failed: [] };
    };

    const [dry, dryText] = await runMemoryBindApps([], api, {});
    expect(dry).toBe(0);
    expect(dryText).toContain("bind #mavlink:1 lesson apps:[droneengage_mavlink] item:WS-0002");
    expect(dryText).toContain("2 record(s) with no proposal");
    expect(posts).toHaveLength(0);

    const file = join(home, "props.txt");
    writeFileSync(
      file,
      "# my reviewed list\n" +
        "bind #mavlink:1 lesson apps:[droneengage_mavlink,droneengage_studio] item:WS-0002 — a lesson\n" +
        "this line is not a proposal\n",
    );
    const [code, text] = await runMemoryBindApps(["--apply", "--from", file], api, {});
    expect(code).toBe(0);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({
      entries: [{ ref: "#mavlink:1", kind: "lesson", apps: ["droneengage_mavlink", "droneengage_studio"] }],
    });
    expect(text).toContain("1 bound, 0 failed");
    expect(text).toContain("skipped unparseable line");

    const [usage] = await runMemoryBindApps(["--apply"], api, {});
    expect(usage).toBe(2);
  });
});
