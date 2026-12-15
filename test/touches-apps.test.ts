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

/**
 * TE-0766 / TE-0759: the Touches→App write-time rules. propose, edit and
 * rescope resolve each stored prefix through the K-b resolver — an
 * unknown or ambiguous prefix refuses naming the nearest App, a
 * case-only miss stores the App key's own case, and empty/TBD Touches
 * without a cross-cutting mark only warns (approval refuses it later).
 * Dormant without the apps pack. Fixture workspace: overlay mode,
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
  home = mkdtempSync(join(tmpdir(), "te-touches-apps-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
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

  // a draft task for the edit/rescope rules
  item(
    "WS-0001",
    "draft",
    "task",
    "source: tasks/WS-0001.md\n",
    "## Summary\nx\n\n**Touches:** TBD\n",
  );
  // its task file — overlay items carry their content there
  doc(
    "tasks/WS-0001.md",
    "---\nte: WS-0001\n---\n# WS-0001 — draft task\n\n**Depends on:** nothing\n**Touches:** TBD\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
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

describe("propose — Touches prefix rules (TE-0766)", () => {
  it("refuses an unknown prefix and names the nearest App", async () => {
    await expect(
      ops.propose(
        [{ type: "task", title: "studio sim fix", touches: ["nosuchrepo: src/**"], domains: ["simulation"] }],
        "human",
      ),
    ).rejects.toThrow(/matches no App.*nearest App: app-studio/);
  });

  it("accepts a case-only miss and stores the App key's own case", async () => {
    const r = await ops.propose(
      [{ type: "task", title: "mavlink work", touches: ["DroneEngage_Mavlink: src/**"], domains: ["mavlink"] }],
      "human",
    );
    expect(r.warnings ?? []).toHaveLength(0);
    const it = ops.index.get(r.ids[0])!;
    expect(it.meta.touches).toEqual(["droneengage_mavlink: src/**"]);
    const src = it.meta.source!;
    expect(readFileSync(join(root, src), "utf8")).toContain("droneengage_mavlink: src/**");
  });

  it("accepts TBD Touches and warns, naming the nearest App", async () => {
    const r = await ops.propose(
      [{ type: "task", title: "studio sim fix", touches: ["TBD"], domains: ["simulation"] }],
      "human",
    );
    expect(r.ids).toHaveLength(1);
    expect(r.warnings?.[0]).toMatch(/approval will refuse it.*nearest App: app-studio/);
  });

  it("refuses an ambiguous prefix and names both Apps", async () => {
    await expect(
      ops.propose(
        [{ type: "task", title: "shared work", touches: ["sharedkey: src/**"], domains: ["test"] }],
        "human",
      ),
    ).rejects.toThrow(/matches 2 Apps \(app-mavlink, app-studio\)/);
  });

  it("warns on missing Touches entirely, not only TBD", async () => {
    const r = await ops.propose(
      [{ type: "task", title: "untouched studio work", domains: ["simulation"] }],
      "human",
    );
    expect(r.ids).toHaveLength(1);
    expect(r.warnings?.[0]).toMatch(/approval will refuse it/);
  });

  it("accepts a cross-cutting mark with no warning", async () => {
    const r = await ops.propose(
      [
        {
          type: "task",
          title: "release notes",
          touches: ["cross-cutting — notes for every module"],
          domains: ["test"],
        },
      ],
      "human",
    );
    expect(r.ids).toHaveLength(1);
    expect(r.warnings ?? []).toHaveLength(0);
  });

  it("does not warn for a container — its Apps derive from children", async () => {
    const r = await ops.propose(
      [{ type: "epic", title: "a plan", touches: ["TBD"], domains: ["test"] }],
      "human",
    );
    expect(r.ids).toHaveLength(1);
    expect(r.warnings ?? []).toHaveLength(0);
  });
});

describe("edit and rescope — the same rules (TE-0766)", () => {
  it("edit refuses an unknown prefix", async () => {
    await expect(
      ops.editDraft("WS-0001", "human", { reason: "r", touches: ["nosuchrepo: src/**"] }),
    ).rejects.toThrow(/matches no App/);
  });

  it("edit converts case and rescope warns on TBD", async () => {
    const e = await ops.editDraft("WS-0001", "human", {
      reason: "r",
      touches: ["DroneEngage_Mavlink: src/**"],
    });
    expect(e.warnings ?? []).toHaveLength(0);
    expect(ops.index.get("WS-0001")!.meta.touches).toEqual(["droneengage_mavlink: src/**"]);

    const r = await ops.rescope("WS-0001", "human", {
      reason: "r",
      touches: ["TBD"],
    });
    expect(r.warnings?.[0]).toMatch(/approval will refuse it/);
  });
});

describe("dormant without the apps pack (TE-0766)", () => {
  it("propose behaves as before — no refusal, no warning", async () => {
    const h = mkdtempSync(join(tmpdir(), "te-touches-noapps-"));
    try {
      const r2 = join(h, "ws");
      const p2 = join(r2, ".teamengage");
      mkdirSync(join(p2, "claims"), { recursive: true });
      writeFileSync(
        join(p2, "workspace.yaml"),
        "name: ws2\nprefix: W2\nmode: overlay\ncommit: false\npacks: [teamengage]\n",
      );
      execFileSync("git", ["init", "-b", "main"], { cwd: p2 });
      execFileSync("git", ["config", "user.email", "t@t"], { cwd: p2 });
      execFileSync("git", ["config", "user.name", "t"], { cwd: p2 });
      execFileSync("git", ["add", "-A"], { cwd: p2 });
      execFileSync("git", ["commit", "-m", "init"], { cwd: p2 });
      const ws = resolveWorkspace(r2, { home: h });
      const store = new PlansStore(ws, "test", new FakeClock());
      await store.init();
      const ops2 = new WorkspaceOps({ ws, store }, new SessionRegistry("test", undefined, new FakeClock()), undefined, h, new FakeClock());
      const r = await ops2.propose(
        [{ type: "task", title: "anything", touches: ["nosuchrepo: src/**"], domains: ["test"] }],
        "human",
      );
      expect(r.ids).toHaveLength(1);
      expect(r.warnings ?? []).toHaveLength(0);
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });
});
