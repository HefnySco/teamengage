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
  rankContext,
  type ContextCandidate,
  type ContextItem,
} from "../src/core/index/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0783: the brief's context ranking carries an App signal — 'same app'
 * sits between 'same plan' and 'same path'. A candidate's Apps are its
 * owning item's resolved_apps plus its own `apps` field (decisions,
 * TE-0768) or a lesson scope's apps axis, all resolved to App node ids
 * (an alias names the same App as the id); the item's Apps are its
 * resolved Touches Apps. The reason line prints 'same app <id>'.
 * Fixture workspace: overlay mode, `packs: [teamengage, apps]`, two Apps.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;

function item(id: string, status: string, extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id} work\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

function decision(id: string, owner: string, extra = "") {
  writeFileSync(
    join(plans, "decisions", `${id}.md`),
    `---\nid: ${id}\ntitle: ${id} question\nitem: ${owner}\n` +
      `decided_by: human\nversion: 1\ncreated: 2026-01-0${id.slice(-1)}T00:00:00Z\n${extra}---\n\n` +
      `## Question\nSee ${owner}.\n\n## Answer\nthe ${id} answer\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-context-rank-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  mkdirSync(join(plans, "decisions"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\ncommit: false\npacks: [teamengage, apps]\n",
  );

  doc(
    "apps/mavlink.app.md",
    "---\nid: app-mavlink\ntitle: mavlink module\nstatus: active\nkind: module\n" +
      "repo: droneengage_mavlink\naliases: [de_mavlink]\ndomains: [mavlink]\n---\n\nthe mavlink app\n",
  );
  doc(
    "apps/studio.app.md",
    "---\nid: app-studio\ntitle: studio sim\nstatus: active\nkind: module\n" +
      "repo: droneengage_studio\ndomains: [simulation]\n---\n\nthe studio app\n",
  );

  // WS-0001 — the briefed task: resolves to app-mavlink, shares only the
  // 'shared' domain with WS-0003
  item(
    "WS-0001",
    "ready",
    "source: tasks/WS-0001.md\ndomains: [shared]\n",
    "## Summary\nx\n\n**Touches:** droneengage_mavlink: src/**\n",
  );
  doc(
    "tasks/WS-0001.md",
    "---\nte: WS-0001\n---\n# WS-0001 — mavlink task\n\n**Depends on:** nothing\n**Touches:** droneengage_mavlink: src/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // WS-0002 — done, same App, no shared domain: only 'same app' can rank it
  item(
    "WS-0002",
    "done",
    "source: tasks/WS-0002.md\ndomains: [mavlink]\n",
    "## Summary\nx\n\n**Touches:** droneengage_mavlink: src/core/**\n",
  );
  doc(
    "tasks/WS-0002.md",
    "---\nte: WS-0002\n---\n# WS-0002 — mavlink done\n\n**Depends on:** nothing\n**Touches:** droneengage_mavlink: src/core/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // WS-0003 — done, the other App, the shared domain
  item(
    "WS-0003",
    "done",
    "source: tasks/WS-0003.md\ndomains: [shared]\n",
    "## Summary\nx\n\n**Touches:** droneengage_studio: src/lib/**\n",
  );
  doc(
    "tasks/WS-0003.md",
    "---\nte: WS-0003\n---\n# WS-0003 — studio done\n\n**Depends on:** nothing\n**Touches:** droneengage_studio: src/lib/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );

  // D-0001 — owned by the mavlink task: 'same app' through the owner's
  // resolved_apps, no domain link at all
  decision("D-0001", "WS-0002");
  // D-0002 — owned by the studio task: 'same domain' only
  decision("D-0002", "WS-0003");
  // D-0003 — owned by the studio task but its own `apps:` names the
  // mavlink App through the de_mavlink alias: 'same app' again
  decision("D-0003", "WS-0003", "apps:\n  - de_mavlink\n");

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
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

/**
 * The ranker itself: 'same app' sits between 'same plan' and 'same
 * path'; the caller hands both sides App node ids — Touches, `apps`
 * fields and scope aliases are already resolved.
 */
describe("rankContext — the same-app signal (TE-0783)", () => {
  const ITEM: ContextItem = {
    id: "WS-0001",
    title: "assemble the brief context",
    domains: ["teamengage"],
    touches: [{ repo: "teamengage", path: "src/daemon/**" }],
    depends_on: ["WS-0000"],
    parent: "WS-0000",
    ancestors: ["WS-0000"],
    apps: ["app-mavlink"],
  };
  const decision = (id: string, item: string, extra: Partial<ContextCandidate> = {}): ContextCandidate => ({
    id,
    item,
    title: `${id} decision`,
    domains: [],
    ...extra,
  });

  it("a decision on the same App ranks 'same app', above a same-domain decision", () => {
    const same_app = decision("D-0001", "WS-0099", {
      apps: ["app-mavlink"],
      domains: ["other"],
      date: "2026-01-01",
    });
    const same_domain = decision("D-0002", "WS-0098", {
      domains: ["teamengage"],
      date: "2026-11-01",
    });
    const ranked = rankContext(ITEM, [same_domain, same_app]);
    expect(ranked.map((r) => r.candidate.id)).toEqual(["D-0001", "D-0002"]);
    expect(ranked[0].reason).toBe("same app");
    expect(ranked[0].app).toBe("app-mavlink");
    expect(ranked[1].reason).toBe("same domain");
  });

  it("a lesson line bound to the App ranks 'same app' — ahead of its path words", () => {
    const lesson: ContextCandidate = {
      id: "ops#1",
      title: "",
      domains: ["other"],
      text: "restart the daemon after a config edit",
      apps: ["app-mavlink"],
    };
    const ranked = rankContext(ITEM, [lesson]);
    expect(ranked[0].reason).toBe("same app");
    expect(ranked[0].app).toBe("app-mavlink");
  });

  it("dependency and same plan still outrank same app; a different App does not match", () => {
    const on_dep = decision("D-0001", "WS-0000", { apps: ["app-mavlink"] });
    const sibling = decision("D-0002", "WS-0003", { parent: "WS-0000", apps: ["app-mavlink"] });
    const other_app = decision("D-0003", "WS-0004", { apps: ["app-studio"], domains: ["other"] });
    const ranked = rankContext(ITEM, [other_app, sibling, on_dep]);
    expect(ranked.map((r) => r.candidate.id)).toEqual(["D-0001", "D-0002", "D-0003"]);
    expect(ranked[0].reason).toBe("dependency");
    expect(ranked[1].reason).toBe("same plan");
    expect(ranked[2].reason).toBe("recent");
  });

  it("an item with no Apps ranks exactly as before", () => {
    const same_app = decision("D-0001", "WS-0099", {
      apps: ["app-mavlink"],
      domains: ["teamengage"],
    });
    const ranked = rankContext({ ...ITEM, apps: undefined }, [same_app]);
    expect(ranked[0].reason).toBe("same domain");
    expect(ranked[0].app).toBeUndefined();
  });
});

describe("the brief ranks same-App knowledge first (TE-0783)", () => {
  it("the item's resolved_apps come from its Touches", () => {
    expect(ops.index.get("WS-0001")!.resolved_apps).toEqual(["app-mavlink"]);
    expect(ops.index.get("WS-0002")!.resolved_apps).toEqual(["app-mavlink"]);
    expect(ops.index.get("WS-0003")!.resolved_apps).toEqual(["app-studio"]);
  });

  it("a decision on the same App ranks 'same app <id>' above a same-domain one", async () => {
    const b = await ops.brief("WS-0001");
    const byId = new Map(b.context_decisions.map((d) => [d.id, d]));
    // D-0001 — the owner's resolved_apps match; no domain link at all
    expect(byId.get("D-0001")?.reason).toBe("same app app-mavlink");
    // D-0003 — the record's own apps: alias resolves to the same App
    expect(byId.get("D-0003")?.reason).toBe("same app app-mavlink");
    // D-0002 shares only the domain — it waits in domain_decisions
    expect(byId.has("D-0002")).toBe(false);
    expect(b.domain_decisions.map((d) => d.id)).toContain("D-0002");
    // and the same-App done item ranks 'same app' in similar too
    const sim = b.similar.find((s) => s.id === "WS-0002");
    expect(sim?.reason).toBe("same app app-mavlink");
    const simOther = b.similar.find((s) => s.id === "WS-0003");
    expect(simOther?.reason).toBe("same domain");
  });

  it("a lesson scoped to the App through an alias ranks 'same app <id>'", async () => {
    await appendLesson(
      plans,
      "mavlink",
      "seed@test#0",
      // the machines axis misses the item, so the lesson is no scoped
      // pick — the apps axis alone feeds the 'same app' rank
      "the mavlink telemetry frame drops under load (for apps:[de_mavlink]; machines:[ghost])",
      new Date().toISOString(),
      { machine: "test" },
    );
    const b = await ops.brief("WS-0001");
    const hit = b.context_lessons.find((l) => l.line.includes("telemetry frame"));
    expect(hit?.reason).toBe("same app app-mavlink");
  });
});
