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
import { appendLesson } from "../src/core/files/lessons.js";
import {
  CONTEXT_TIER,
  rankContext,
  type ContextCandidate,
  type ContextItem,
} from "../src/core/index/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0784: the brief's context ranking carries a 'used app' signal — a
 * tier just below 'same app'. The item's Apps are its resolved Touches
 * Apps; the used Apps are the Apps those Apps name on the apps pack's
 * `uses` edges, followed knowledge_uses_hops deep (default 1, 0 off).
 * The reason line prints 'used app <id> (used by <via>)'. TE-0788
 * replaced the flat five-line cap: every ranked candidate reaches the
 * brief data and the renderer fills one character budget by rank.
 *
 * Fixture: three workspaces over the same plans — default hops, hops 0
 * and hops 2. Apps: app-mavlink uses app-common (by node id), app-common
 * uses app-deep (by alias, so the K-b key fallback answers).
 */

interface Fixture {
  ops: WorkspaceOps;
  home: string;
  plans: string;
}

const homes: string[] = [];

async function setup(name: string, yamlExtra = ""): Promise<Fixture> {
  const home = mkdtempSync(join(tmpdir(), `te-used-app-${name}-`));
  homes.push(home);
  const root = join(home, "ws");
  const plans = join(root, ".teamengage");
  const doc = (rel: string, text: string) => {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, text);
  };
  const item = (id: string, status: string, extra = "", body = "## Summary\nx\n") => {
    const prefix = id.split("-")[0];
    mkdirSync(join(plans, "items", prefix), { recursive: true });
    writeFileSync(
      join(plans, "items", prefix, `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: ${id} work\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
    );
    doc(
      `tasks/${id}.md`,
      `---\nte: ${id}\n---\n# ${id} — work\n\n**Depends on:** nothing\n**Touches:** ${body.match(/\*\*Touches:\*\* (.*)/)?.[1] ?? ""}\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`,
    );
  };
  const appDoc = (id: string, repo: string, extra = "") =>
    doc(
      `apps/${id}.app.md`,
      `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\nrepo: ${repo}\n${extra}---\n\nthe ${id} app\n`,
    );

  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  mkdirSync(join(plans, "lessons"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n${yamlExtra}`,
  );

  appDoc("app-mavlink", "droneengage_mavlink", "aliases: [de_mavlink]\nuses:\n  - app-common\n");
  appDoc("app-common", "droneengage_common", "aliases: [de_common]\nuses:\n  - de_deep\n");
  appDoc("app-deep", "droneengage_deep", "aliases: [de_deep]\n");

  // WS-0001 — the briefed task: resolves to app-mavlink only
  item(
    "WS-0001",
    "ready",
    "source: tasks/WS-0001.md\ndomains: [shared]\n",
    "## Summary\nx\n\n**Touches:** droneengage_mavlink: src/**\n",
  );
  // WS-0002 — done on the used App: 'used app' through app-mavlink's edge
  item(
    "WS-0002",
    "done",
    "source: tasks/WS-0002.md\ndomains: [shared]\n",
    "## Summary\nx\n\n**Touches:** droneengage_common: src/**\n",
  );
  // WS-0003 — done on the two-hop App: reached only at hops >= 2
  item(
    "WS-0003",
    "done",
    "source: tasks/WS-0003.md\ndomains: [deep]\n",
    "## Summary\nx\n\n**Touches:** droneengage_deep: src/**\n",
  );
  // WS-0010..WS-0016 — seven more done items on the used App: they
  // overflowed the old five-line used-App cap; TE-0788's budget decides
  // what the reply prints, so the brief data carries them all
  for (let n = 10; n <= 16; n++) {
    const id = `WS-00${n}`;
    item(
      id,
      "done",
      `source: tasks/${id}.md\ndomains: [shared]\n`,
      `## Summary\nx\n\n**Touches:** droneengage_common: src/lib${n}/**\n`,
    );
  }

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
  const sessions = new SessionRegistry("test", undefined, clock);
  return { ops: new WorkspaceOps(wsr, sessions, undefined, home, clock), home, plans };
}

let def: Fixture;
let off: Fixture;
let two: Fixture;

beforeAll(async () => {
  def = await setup("default");
  off = await setup("off", "knowledge_uses_hops: 0\n");
  two = await setup("two", "knowledge_uses_hops: 2\n");
  // one scoped-to-the-used-App lesson in each workspace — the machines
  // axis misses the item, so it is no scoped pick and its apps axis
  // feeds the rank
  for (const f of [def, off, two]) {
    await appendLesson(
      f.plans,
      "shared",
      "seed@test#0",
      "the common bus drops frames under load (for apps:[de_common]; machines:[ghost])",
      new Date().toISOString(),
      { machine: "test" },
    );
  }
});

afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

describe("rankContext — the used-app signal (TE-0784)", () => {
  const ITEM: ContextItem = {
    id: "WS-0001",
    title: "assemble the brief context",
    domains: ["teamengage"],
    touches: [{ repo: "teamengage", path: "src/daemon/**" }],
    depends_on: [],
    ancestors: [],
    apps: ["app-mavlink"],
    used_apps: [{ id: "app-common", via: "app-mavlink" }],
  };
  const candidate = (id: string, extra: Partial<ContextCandidate> = {}): ContextCandidate => ({
    id,
    title: `${id} record`,
    domains: [],
    ...extra,
  });

  it("a candidate on a used App ranks 'used app' between 'same app' and 'same path'", () => {
    const used = candidate("D-1", { apps: ["app-common"], domains: ["other"] });
    const same_path = candidate("D-2", {
      touches: [{ repo: "teamengage", path: "src/daemon/api/**" }],
    });
    const ranked = rankContext(ITEM, [same_path, used]);
    expect(ranked.map((r) => r.candidate.id)).toEqual(["D-1", "D-2"]);
    expect(ranked[0].reason).toBe("used app");
    expect(ranked[0].tier).toBe(CONTEXT_TIER["used app"]);
    expect(ranked[0].app).toBe("app-common");
    expect(ranked[0].via).toBe("app-mavlink");
    expect(ranked[1].reason).toBe("same path");
    expect(CONTEXT_TIER["used app"]).toBeGreaterThan(CONTEXT_TIER["same app"]);
    expect(CONTEXT_TIER["used app"]).toBeLessThan(CONTEXT_TIER["same path"]);
  });

  it("'same app' still wins over 'used app'; an App outside the used set does not match", () => {
    const same = candidate("D-1", { apps: ["app-mavlink"] });
    const other = candidate("D-2", { apps: ["app-deep"], domains: ["teamengage"] });
    const ranked = rankContext(ITEM, [other, same]);
    expect(ranked[0].reason).toBe("same app");
    expect(ranked[1].reason).toBe("same domain");
  });
});

/** Every ranked knowledge row's reason across the three brief blocks. */
const usedAppReasons = (b: {
  context_decisions: { reason: string }[];
  context_lessons: { reason: string }[];
  similar: { reason: string }[];
}) =>
  [...b.context_decisions, ...b.context_lessons, ...b.similar]
    .map((r) => r.reason)
    .filter((r) => r.startsWith("used app"));

describe("the brief brings used-App knowledge one hop (TE-0784)", () => {
  it("a lesson scoped to the used App ranks 'used app <id> (used by <via>)'", async () => {
    const b = await def.ops.brief("WS-0001");
    const hit = b.context_lessons.find((l) => l.line.includes("common bus"));
    expect(hit?.reason).toBe("used app app-common (used by app-mavlink)");
  });

  it("a done item on the used App ranks 'used app' in similar", async () => {
    const b = await def.ops.brief("WS-0001");
    const sim = b.similar.find((s) => s.id === "WS-0002");
    expect(sim?.reason).toBe("used app app-common (used by app-mavlink)");
  });

  it("a two-hop App is not reached with the default setting", async () => {
    const b = await def.ops.brief("WS-0001");
    // WS-0003 sits on app-deep — app-common's own use, two hops out
    expect(b.similar.find((s) => s.id === "WS-0003")).toBeUndefined();
    expect(usedAppReasons(b).some((r) => r.includes("app-deep"))).toBe(false);
  });

  it("knowledge_uses_hops: 0 turns the signal off", async () => {
    const b = await off.ops.brief("WS-0001");
    const hit = b.context_lessons.find((l) => l.line.includes("common bus"));
    expect(hit?.reason).toBe("same domain");
    const sim = b.similar.find((s) => s.id === "WS-0002");
    expect(sim?.reason).toBe("same domain");
    expect(usedAppReasons(b)).toEqual([]);
  });

  it("knowledge_uses_hops: 2 reaches the second hop and names the direct user", async () => {
    const b = await two.ops.brief("WS-0001");
    const sim = b.similar.find((s) => s.id === "WS-0003");
    expect(sim?.reason).toBe("used app app-deep (used by app-common)");
  });

  it("used-App candidates all reach the brief data — the budget, not a flat cap, cuts the reply (TE-0788)", async () => {
    const b = await def.ops.brief("WS-0001");
    const used = usedAppReasons(b);
    // the scoped lesson plus the eight done items on the used App
    expect(used).toHaveLength(9);
    const lessonHits = b.context_lessons.filter((l) => l.reason.startsWith("used app"));
    const doneHits = b.similar.filter((s) => s.reason.startsWith("used app"));
    expect(lessonHits).toHaveLength(1);
    expect(doneHits).toHaveLength(8);
  });
});
