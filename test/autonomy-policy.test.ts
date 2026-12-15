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
import { readAllEvents } from "../src/core/events/log.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0798: the effective autonomy gates every daemon move. A solo
 * follow-up lands ready only at auto_approve/auto_accept — approve_each
 * leaves it a draft; auto-accept runs only at auto_accept; auto_approve
 * and auto_accept rules need auto_approve+; human_only bars every daemon
 * perform and every mandate power while the human's own actions never
 * stop. Each refusal writes one policy_refusal event naming the source.
 * Fixture: overlay workspace, autonomy solo, packs [teamengage, apps],
 * three Apps — studio approve_each, cam human_only, mavlink and pilot on
 * the solo default (auto_accept).
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;
let store: PlansStore;
let wsr: WorkspaceRuntime;
let sessions: SessionRegistry;

const human = { kind: "human" as const, session: "human", machine: "test" };

function item(id: string, status: string, extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function doc(rel: string, text: string) {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, text);
}

/** An overlay item whose Touches line lives in its task file. */
function itemWithTouches(id: string, status: string, touches: string) {
  item(id, status, `source: tasks/${id}.md\n`, "## Summary\nx\n");
  doc(
    `tasks/${id}.md`,
    `---\nte: ${id}\n---\n# ${id} — work\n\n**Depends on:** nothing\n**Touches:** ${touches}\n\n## Summary\nx\n\n## Acceptance\n- [ ] y\n`,
  );
}

const policyRefusals = async (id: string) => {
  const r = await readAllEvents(join(plans, "events"));
  return r.events.filter((e) => e.item === id && e.action === "policy_refusal");
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-autonomy-policy-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\n" +
      "prefix: WS\n" +
      "mode: overlay\n" +
      "commit: false\n" +
      "autonomy: solo\n" +
      "auto_accept_after: 1ms\n" +
      "packs: [teamengage, apps]\n" +
      "app_policies:\n" +
      "  droneengage_studio: {autonomy: approve_each}\n" +
      "  droneengage_cam: {autonomy: human_only}\n",
  );

  for (const [id, repo] of [
    ["droneengage_studio", "droneengage_studio"],
    ["droneengage_mavlink", "droneengage_mavlink"],
    ["droneengage_cam", "droneengage_cam"],
    ["droneengage_pilot", "droneengage_pilot"],
  ] as const) {
    doc(
      `apps/${id}.app.md`,
      `---\nid: ${id}\ntitle: ${id}\nstatus: active\nkind: module\n` +
        `repo: ${repo}\ndomains: [${id.split("_")[1]}]\n---\n\nthe ${id} app\n`,
    );
  }

  // WS-0001: approved base work the follow-ups depend on
  item("WS-0001", "ready");
  // WS-0010/0011/0012/0013: ready items on each App for the review sweeps
  itemWithTouches("WS-0010", "ready", "droneengage_studio: src/**");
  itemWithTouches("WS-0011", "ready", "droneengage_mavlink: src/**");
  itemWithTouches("WS-0012", "ready", "droneengage_cam: src/**");
  itemWithTouches("WS-0013", "ready", "droneengage_pilot: src/**");
  // WS-0014: a human_only draft — the human's approve must still work
  itemWithTouches("WS-0014", "draft", "droneengage_cam: src/**");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

/** claim → submit → ok review: the item sits in_review with a fresh ok. */
async function toReview(id: string, tag: string) {
  const agent = sessions.hello(`agent-${tag}`);
  const reviewer = sessions.hello(`reviewer-${tag}`);
  await ops.claim(id, agent);
  await ops.submit(id, agent, { what: "task done", how: "ran the steps" });
  await ops.review(id, reviewer, "ok", undefined, "verified the work");
}

describe("TE-0798 — effective autonomy gates daemon moves", () => {
  it("a solo follow-up lands ready only at auto_approve/auto_accept — approve_each stays draft", async () => {
    const agent = sessions.hello("fu-agent");
    const p = await ops.propose(
      [
        {
          title: "studio follow-up",
          depends_on: ["WS-0001"],
          touches: ["droneengage_studio: src/**"],
        },
        {
          title: "mavlink follow-up",
          depends_on: ["WS-0001"],
          touches: ["droneengage_mavlink: src/**"],
        },
      ],
      agent,
    );
    const [studio, mavlink] = p.ids;
    expect(store.idx.get(studio)!.meta.status).toBe("draft");
    expect(store.idx.get(mavlink)!.meta.status).toBe("ready");
    expect(p.ready).toEqual([mavlink]);

    // the refusal is one event naming the policy source
    const refusals = await policyRefusals(studio);
    expect(refusals).toHaveLength(1);
    expect(refusals[0]!.note).toContain("approve_plan");
    expect(refusals[0]!.note).toContain("approve_each");
    expect(refusals[0]!.note).toContain("app droneengage_studio");
    // the permitted item logs no refusal
    expect(await policyRefusals(mavlink)).toHaveLength(0);
  });

  it("auto-accept runs only at auto_accept — approve_each and human_only wait, the event names the source", async () => {
    for (const id of ["WS-0010", "WS-0011", "WS-0012"]) await toReview(id, id);
    const later = Date.now() + 3_600_000;

    // approve_each (studio) and human_only (cam) never become due
    expect(ops.autoAcceptAt(store.idx.get("WS-0010")!)).toBeUndefined();
    expect(ops.autoAcceptAt(store.idx.get("WS-0012")!)).toBeUndefined();
    expect(ops.autoAcceptDue(later)).not.toContain("WS-0010");
    expect(ops.autoAcceptDue(later)).not.toContain("WS-0012");
    // auto_accept (mavlink, the solo default) is due and accepts
    expect(ops.autoAcceptDue(later)).toContain("WS-0011");

    const done = await ops.autoAccept(later);
    expect(done).toContain("WS-0011");
    expect(done).not.toContain("WS-0010");
    expect(done).not.toContain("WS-0012");
    expect(store.idx.get("WS-0011")!.meta.status).toBe("done");
    expect(store.idx.get("WS-0010")!.meta.status).toBe("in_review");
    expect(store.idx.get("WS-0012")!.meta.status).toBe("in_review");

    // one refusal event per held-back item, each naming its source
    const studioRefusals = await policyRefusals("WS-0010");
    expect(studioRefusals).toHaveLength(1);
    expect(studioRefusals[0]!.note).toContain("accept");
    expect(studioRefusals[0]!.note).toContain("auto_accept");
    expect(studioRefusals[0]!.note).toContain("app droneengage_studio");
    const camRefusals = await policyRefusals("WS-0012");
    expect(camRefusals).toHaveLength(1);
    expect(camRefusals[0]!.note).toContain("app droneengage_cam");
  });

  it("auto_accept_rules apps: matches only items on the listed Apps", async () => {
    await toReview("WS-0013", "WS-0013");
    // WS-0011 is already done — review a fresh mavlink item instead
    const { ids } = await store.createItems(
      [{ type: "task", title: "mavlink review", touches: ["droneengage_mavlink: src/**"] }],
      human,
    );
    const mavlink = ids[0];
    await ops.approve(mavlink);
    await toReview(mavlink, "mav-new");

    const cfg = wsr.ws.config;
    const prevRules = cfg.auto_accept_rules;
    const prevAfter = cfg.auto_accept_after;
    cfg.auto_accept_after = "1ms";
    cfg.auto_accept_rules = [{ apps: ["droneengage_mavlink"], after: "5m" }];
    try {
      const mavAt = ops.autoAcceptAt(store.idx.get(mavlink)!);
      const pilotAt = ops.autoAcceptAt(store.idx.get("WS-0013")!);
      expect(mavAt).toBeTruthy();
      expect(pilotAt).toBeTruthy();
      // the rule's 5m delay vs the 1ms default — the App condition picked the rule
      const mavRv = Date.parse(store.idx.get(mavlink)!.meta.ai_review!.reviewed_at);
      const pilotRv = Date.parse(store.idx.get("WS-0013")!.meta.ai_review!.reviewed_at);
      expect(Date.parse(mavAt!) - mavRv).toBe(5 * 60_000);
      expect(Date.parse(pilotAt!) - pilotRv).toBeLessThan(60_000);
      expect((await ops.brief(mavlink)).autoAcceptRule).toContain("apps: droneengage_mavlink");
      expect((await ops.brief("WS-0013")).autoAcceptRule).not.toContain("rule #");
    } finally {
      cfg.auto_accept_rules = prevRules;
      cfg.auto_accept_after = prevAfter;
    }
  });

  it("human_only bars daemon moves and mandate powers — the human still acts, the event names the source", async () => {
    const cam = "WS-0012"; // in_review on droneengage_cam from the earlier test
    // the human's own approve is never blocked
    const r = await ops.approve("WS-0014");
    expect(r.meta.status).toBe("ready");

    // a mandate covering the item cannot spend an accept power on it
    const m = ops.mandates.propose(
      { request: "accept the cam review", scope: "*", powers: ["accept", "approve"] },
      { session: "human", machine: "test" },
    );
    ops.mandateConfirm(m.id);
    await expect(ops.accept(cam, "human", false, m.id)).rejects.toThrow(
      /human_only|policy/,
    );
    const refusals = await policyRefusals(cam);
    expect(refusals.some((e) => e.note.includes(m.id))).toBe(true);
    expect(refusals.at(-1)!.note).toContain("app droneengage_cam");

    // the human's plain accept still lands
    await ops.accept(cam);
    expect(store.idx.get(cam)!.meta.status).toBe("done");

    // daemonPerform blocks the archive sweep on the same item
    const cfg = wsr.ws.config;
    const prevArchive = cfg.auto_archive_after;
    cfg.auto_archive_after = "1ms";
    try {
      const due = ops.autoArchiveDue(Date.now() + 3_600_000);
      expect(due).toContain(cam);
      expect(due).toContain("WS-0011"); // mavlink, auto_accept — archives fine
      await ops.autoArchive(Date.now() + 3_600_000);
      expect(store.idx.get(cam)!.meta.archived).toBeFalsy();
      expect(store.idx.get("WS-0011")!.meta.archived).toBe(true);
    } finally {
      cfg.auto_archive_after = prevArchive;
    }
  });
});
