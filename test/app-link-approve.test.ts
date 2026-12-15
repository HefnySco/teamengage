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
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0764 / TE-0759: approval refuses an item with no App. The
 * approve_plan row carries `when: [app_linked]`; the ops layer answers
 * the kernel condition off the index — dormant without the apps pack,
 * the cross-cutting mark passes, every non-TBD Touches entry must
 * resolve to exactly one App, and a container passes on its derived
 * resolved_apps. The refusal names the item, the reason and the nearest
 * App. Fixture workspace: `packs: [teamengage, apps]`, two Apps, items
 * written straight to the plans dir (an unknown prefix can never pass
 * propose's own write-time rules).
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;

function item(id: string, type: string, status: string, extra = "", body = "## Summary\nx\n") {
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

const touches = (entries: string) => `## Summary\nx\n\n**Touches:** ${entries}\n`;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-app-link-"));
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

  // WS-0001: TBD Touches — the refusal names the nearest App
  item("WS-0001", "task", "draft", "domains: [mavlink]\nsource: tasks/WS-0001.md\n", touches("TBD"));
  doc(
    "tasks/WS-0001.md",
    "---\nte: WS-0001\n---\n# WS-0001 — mavlink work\n\n**Depends on:** nothing\n**Touches:** TBD\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // WS-0002: a prefix that resolves to one App — approve passes
  item(
    "WS-0002",
    "task",
    "draft",
    "domains: [mavlink]\nsource: tasks/WS-0002.md\n",
    touches("droneengage_mavlink: src/**"),
  );
  doc(
    "tasks/WS-0002.md",
    "---\nte: WS-0002\n---\n# WS-0002 — mavlink fix\n\n**Depends on:** nothing\n**Touches:** droneengage_mavlink: src/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // WS-0003: an unknown prefix — written straight to disk, propose would refuse it
  item(
    "WS-0003",
    "task",
    "draft",
    "domains: [mavlink]\nsource: tasks/WS-0003.md\n",
    touches("nosuchrepo: src/**"),
  );
  doc(
    "tasks/WS-0003.md",
    "---\nte: WS-0003\n---\n# WS-0003 — mystery work\n\n**Depends on:** nothing\n**Touches:** nosuchrepo: src/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // WS-0004: the cross-cutting mark — approve passes
  item(
    "WS-0004",
    "task",
    "draft",
    "domains: [mavlink]\nsource: tasks/WS-0004.md\n",
    touches("cross-cutting — release notes for every module"),
  );
  doc(
    "tasks/WS-0004.md",
    "---\nte: WS-0004\n---\n# WS-0004 — release notes\n\n**Depends on:** nothing\n**Touches:** cross-cutting — release notes for every module\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );
  // WS-0005: already ready with no App — approve is not its gate anymore
  item("WS-0005", "task", "ready", "domains: [mavlink]\n", touches("TBD"));
  // WS-0006: an ambiguous prefix both Apps claim
  item(
    "WS-0006",
    "task",
    "draft",
    "domains: [mavlink]\nsource: tasks/WS-0006.md\n",
    touches("sharedkey: src/**"),
  );
  doc(
    "tasks/WS-0006.md",
    "---\nte: WS-0006\n---\n# WS-0006 — shared work\n\n**Depends on:** nothing\n**Touches:** sharedkey: src/**\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n",
  );

  // EP-0001: TBD Touches, one child resolves, one does not — the cascade
  // approves the epic and the resolving child, skips the other
  item("EP-0001", "epic", "draft", "", touches("TBD"));
  item("WS-0011", "task", "draft", "parent: EP-0001\ndomains: [mavlink]\n", touches("droneengage_mavlink: src/**"));
  item("WS-0012", "task", "draft", "parent: EP-0001\ndomains: [mavlink]\n", touches("TBD"));
  // EP-0002: no child resolves an App — the epic itself is refused
  item("EP-0002", "epic", "draft", "", touches("TBD"));
  item("WS-0021", "task", "draft", "parent: EP-0002\ndomains: [mavlink]\n", touches("TBD"));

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

describe("approve — the app_linked gate (TE-0764)", () => {
  it("refuses a TBD Touches draft, naming the nearest App and the next steps", async () => {
    await expect(ops.approve("WS-0001")).rejects.toThrow(
      /WS-0001 has no App.*Touches is TBD.*nearest App: app-mavlink.*--app <id>.*cross-cutting/,
    );
    expect(ops.index.get("WS-0001")!.meta.status).toBe("draft");
  });

  it("approves a draft whose Touches prefix resolves to one App", async () => {
    const r = await ops.approve("WS-0002");
    expect(r.meta.status).toBe("ready");
    expect(ops.index.get("WS-0002")!.meta.status).toBe("ready");
  });

  it("refuses an unknown prefix and names it", async () => {
    await expect(ops.approve("WS-0003")).rejects.toThrow(
      /WS-0003 has no App.*prefix 'nosuchrepo' matches no App/,
    );
  });

  it("refuses an ambiguous prefix and counts the Apps", async () => {
    await expect(ops.approve("WS-0006")).rejects.toThrow(
      /prefix 'sharedkey' matches 2 Apps/,
    );
  });

  it("approves a draft carrying the cross-cutting mark", async () => {
    const r = await ops.approve("WS-0004");
    expect(r.meta.status).toBe("ready");
  });

  it("does not re-check an item that is already ready", async () => {
    // WS-0005 is ready with Touches TBD — approve_plan is a draft-row
    // action, so the refusal is the from-status one, never app_linked
    await expect(ops.approve("WS-0005")).rejects.toThrow(/cannot approve_plan from ready/);
    await expect(ops.approve("WS-0005")).rejects.not.toThrow(/no App/);
  });
});

describe("approve — containers derive their Apps (TE-0764)", () => {
  it("approves an epic whose children resolve, skipping the child that does not", async () => {
    const r = await ops.approve("EP-0001");
    expect(r.meta.status).toBe("ready");
    expect(ops.index.get("WS-0011")!.meta.status).toBe("ready");
    expect(ops.index.get("WS-0012")!.meta.status).toBe("draft");
    expect(r.skipped_children).toEqual([
      { id: "WS-0012", reason: expect.stringContaining("has no App") },
    ]);
  });

  it("refuses an epic with no resolving child", async () => {
    await expect(ops.approve("EP-0002")).rejects.toThrow(/EP-0002 has no App.*no child resolves an App/);
    expect(ops.index.get("EP-0002")!.meta.status).toBe("draft");
    expect(ops.index.get("WS-0021")!.meta.status).toBe("draft");
  });
});

describe("approve — dormant without the apps pack (TE-0764)", () => {
  it("behaves as before — a TBD Touches draft approves", async () => {
    const h = mkdtempSync(join(tmpdir(), "te-app-link-noapps-"));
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
      const ops2 = new WorkspaceOps(
        { ws, store } as WorkspaceRuntime,
        new SessionRegistry("test", undefined, new FakeClock()),
        undefined,
        h,
        new FakeClock(),
      );
      // no items at all — propose a draft, then approve it
      const p = await ops2.propose(
        [{ type: "task", title: "anything", touches: ["TBD"], domains: ["test"] }],
        "human",
      );
      const r = await ops2.approve(p.ids[0]);
      expect(r.meta.status).toBe("ready");
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });
});
