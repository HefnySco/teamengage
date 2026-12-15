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
import { contextEnvFor, relationContextLines } from "../src/core/pack/context.js";
import { validate } from "../src/core/validate/validate.js";

/**
 * TE-0768 / TE-0759: ideas, discussions and decisions name their Apps.
 * capture/propose/promote accept `apps` — App names or keys resolved
 * through the K-b rules (unknown refuses naming the nearest App, case
 * converts to the key's spelling). A promoted decision keeps the Apps
 * on its D-record. A task's brief lists the sources bound to its
 * resolved Apps — one line each, newest first, at most five per App.
 * `te validate` flags a stored value that resolves to nothing — on an
 * item through the K-b pass, on a decision record through
 * decisionAppsFindings. Fixture workspace: overlay mode,
 * `packs: [teamengage, apps]`, two Apps.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;

function item(id: string, status: string, type = "task", extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-apps-field-"));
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
      "repo: droneengage_mavlink\naliases: [de_mavlink, sharedkey]\ndomains: [mavlink]\n---\n\nthe mavlink app\n",
  );
  doc(
    "apps/studio.app.md",
    "---\nid: app-studio\ntitle: studio sim\nstatus: active\nkind: module\n" +
      "repo: droneengage_studio\naliases: [sharedkey]\ndomains: [simulation]\n---\n\nthe studio app\n",
  );

  // a ready task touching the mavlink App — its brief lists the bound sources
  item(
    "WS-0001",
    "ready",
    "task",
    "source: tasks/WS-0001.md\n",
    "## Summary\nx\n\n**Touches:** droneengage_mavlink: src/**\n",
  );
  doc(
    "tasks/WS-0001.md",
    "---\nte: WS-0001\n---\n# WS-0001 — mavlink task\n\n**Depends on:** nothing\n**Touches:** droneengage_mavlink: src/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );

  // hand-written bad values for the validate findings — an idea whose
  // apps string resolves to nothing, and a decision record the same way
  item(
    "WS-0002",
    "ready",
    "idea",
    "apps:\n  - nosuchapp\n",
    "## Summary\nx\n",
  );
  writeFileSync(
    join(plans, "decisions", "D-0099.md"),
    "---\nid: D-0099\ntitle: a hand-written decision\nitem: WS-0001\n" +
      "decided_by: human\nversion: 1\napps:\n  - nosuchapp\n---\n\n## Question\nSee WS-0001.\n\n## Answer\na hand-written decision\n",
  );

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

describe("capture and propose — the apps field (TE-0768)", () => {
  it("capture with apps stores the field on the discussion", async () => {
    const r = await ops.capture("human", {
      title: "mavlink telemetry chat",
      transcript_text: "we picked grpc for telemetry\n",
      domains: ["mavlink"],
      apps: ["droneengage_mavlink"],
      sections: { "Decisions reached": "- pick grpc for telemetry" },
    });
    const it = ops.index.get(r.id)!;
    expect(it.meta.type).toBe("discussion");
    expect(it.meta.apps).toEqual(["droneengage_mavlink"]);
    // the stored value resolves to the App node
    expect(it.resolved?.app_names?.[0]?.nodes).toEqual(["app-mavlink"]);
  });

  it("propose type idea accepts apps and converts case to the App key", async () => {
    const r = await ops.propose(
      [{ type: "idea", title: "studio idea", apps: ["DRONEENGAGE_STUDIO"], domains: ["simulation"] }],
      "human",
    );
    const it = ops.index.get(r.ids[0])!;
    expect(it.meta.type).toBe("idea");
    expect(it.meta.apps).toEqual(["droneengage_studio"]);
  });

  it("capture with an unknown App is refused and names the nearest App", async () => {
    await expect(
      ops.capture("human", {
        title: "mavlink misc chat",
        transcript_text: "hello\n",
        domains: ["mavlink"],
        apps: ["nosuchapp"],
      }),
    ).rejects.toThrow(/matches no App.*nearest App: app-mavlink/);
  });

  it("an ambiguous App name is refused naming both Apps", async () => {
    await expect(
      ops.capture("human", {
        title: "shared chat",
        transcript_text: "hello\n",
        domains: ["test"],
        apps: ["sharedkey"],
      }),
    ).rejects.toThrow(/matches 2 Apps \(app-mavlink, app-studio\)/);
  });
});

describe("promote — the decision record keeps the Apps (TE-0768)", () => {
  it("promote to decision with apps stores it on the D-record", async () => {
    const disc = [...ops.index.items.values()].find(
      (i) => i.meta.type === "discussion" && i.meta.title === "mavlink telemetry chat",
    )!;
    const p = await ops.promote("human", {
      id: disc.meta.id,
      section: "decisions",
      line: "pick grpc for telemetry",
      to: "decision",
      apps: ["droneengage_mavlink"],
    });
    expect(p.promotion.apps).toEqual(["droneengage_mavlink"]);
    await ops.settlePromotion(disc.meta.id, p.promotion.n as number, "approved");
    const decisions = [...ops.index.decisions.values()];
    const d = decisions.find((x) => x.meta.item === disc.meta.id)!;
    expect(d.meta.apps).toEqual(["droneengage_mavlink"]);
    expect(readFileSync(d.path, "utf8")).toContain("apps:");
  });

  it("promote without apps inherits the discussion's own apps", async () => {
    const disc = [...ops.index.items.values()].find(
      (i) => i.meta.type === "discussion" && i.meta.title === "mavlink telemetry chat",
    )!;
    const p = await ops.promote("human", {
      id: disc.meta.id,
      section: "decisions",
      line: "pick grpc for telemetry",
      to: "decision",
    });
    // the stored discussion apps flow through the same check and win
    expect(p.promotion.apps).toEqual(["droneengage_mavlink"]);
  });
});

describe("the task brief lists the bound sources (TE-0768)", () => {
  it("lists the bound discussion and decision, one line each", async () => {
    const env = contextEnvFor(ops.wsr, home);
    const task = ops.index.get("WS-0001")!;
    expect(task.resolved_apps).toEqual(["app-mavlink"]);
    const lines = relationContextLines(env, ops.index.items, task, "brief").filter((l) =>
      l.startsWith("apps "),
    );
    // lines read: apps <appId> <sourceId> <title>
    const bound = lines.map((l) => ({ app: l.split(" ")[1], id: l.split(" ")[2] }));
    const disc = [...ops.index.items.values()].find(
      (i) => i.meta.type === "discussion" && i.meta.title === "mavlink telemetry chat",
    )!;
    const d = [...ops.index.decisions.values()].find((x) => x.meta.item === disc.meta.id)!;
    expect(bound.some((b) => b.app === "app-mavlink" && b.id === disc.meta.id)).toBe(true);
    expect(bound.some((b) => b.app === "app-mavlink" && b.id === d.meta.id)).toBe(true);
    // the idea bound to the studio App does not leak into the mavlink list
    expect(bound.every((b) => b.app === "app-mavlink")).toBe(true);
    // at most five per App — only two sources exist here
    expect(bound.length).toBeLessThanOrEqual(5);
  });
});

describe("te validate flags an apps value that does not resolve (TE-0768)", () => {
  it("flags the idea's bad apps string and the decision record's", async () => {
    const findings = validate(ops.index).filter(
      (f) => f.kind === "unresolved_ref" && f.message.includes("nosuchapp"),
    );
    expect(findings.length).toBeGreaterThanOrEqual(2);
    expect(findings.some((f) => f.item === "WS-0002")).toBe(true);
    expect(findings.some((f) => f.message.includes("D-0099"))).toBe(true);
  });
});
