import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { PlansWatcher } from "../src/daemon/watch/watch.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import { FakeClock } from "../src/core/clock/clock.js";
import { parseDuration } from "../src/core/model/workspace.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0310 / K3: the task-bank time rules — auto-accept, auto-archive,
 * auto-release, stale_after — read one injected clock. Each test pins the
 * clock and moves it to exactly the rule's boundary, so a rule can never
 * disagree with itself about "now".
 */

const T0 = "2026-11-29T00:00:00Z";

let home: string;
let plans: string;
let clock: FakeClock;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let watcher: PlansWatcher;

function item(id: string, status: string, type = "task", extra = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\nx\n`,
  );
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-sweeps-clock-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nautonomy: solo\nauto_accept_after: 1h\nauto_archive_after: 30d\nauto_release_after: 2h\nstale_after: 24h\nresources: {}\n",
  );

  // AA-0001 rides the claim→submit→review flow; AR-0001 is already done
  item("AA-0001", "ready");
  item("AR-0001", "done", "task", "finished_at: 2026-11-29T00:00:00Z\n");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock(T0);
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
  watcher = new PlansWatcher(store, { staleAfterMs: parseDuration(ws.config.stale_after) });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("auto-accept under one clock", () => {
  it("an ok review becomes due exactly at reviewed_at + auto_accept_after", async () => {
    clock.set(T0);
    const holder = sessions.hello("aa-worker");
    await ops.claim("AA-0001", holder);
    await ops.submit("AA-0001", holder, { summary: "did the work" });
    const reviewer = sessions.hello("aa-rev");
    await ops.review("AA-0001", reviewer, "ok", undefined, "verified the work");

    // the record the rule reads carries the clock's time — no second source
    const m = ops.index.get("AA-0001")!.meta;
    expect(m.ai_review?.reviewed_at).toBe(clock.iso());
    expect(ops.autoAcceptAt(ops.index.get("AA-0001")!)).toBe(
      new Date(Date.parse(T0) + parseDuration("1h")).toISOString(),
    );

    clock.advance(parseDuration("1h") - 1); // one ms before the boundary — not due
    expect(ops.autoAcceptDue()).not.toContain("AA-0001");
    clock.advance(1); // exactly at — due
    expect(ops.autoAcceptDue()).toContain("AA-0001");

    expect(await ops.autoAccept()).toContain("AA-0001");
    expect(ops.index.get("AA-0001")!.meta.status).toBe("done");
  });
});

describe("auto-archive under one clock", () => {
  it("a finished item is due exactly at finished_at + auto_archive_after", () => {
    clock.set(T0);
    expect(ops.autoArchiveDue()).not.toContain("AR-0001");
    clock.advance(parseDuration("30d") - 1);
    expect(ops.autoArchiveDue()).not.toContain("AR-0001");
    clock.advance(1); // exactly at — due
    expect(ops.autoArchiveDue()).toContain("AR-0001");
  });

  it("the archive action stamps the record from the same clock", async () => {
    await ops.autoArchive();
    const m = ops.index.get("AR-0001")!.meta;
    expect(m.archived).toBe(true);
    expect(m.archived_at).toBe(clock.iso());
  });
});

describe("auto-release under one clock", () => {
  it("a dead-holder claim is due strictly past last_seen + auto_release_after", async () => {
    // the early dead-holder bound (TE-0423) is covered below — this pins
    // the auto_release_after boundary itself
    wsr.ws.config.dead_session_release_after = "0";
    try {
    clock.set(T0);
    const holder = sessions.hello("rl-worker");
    const { ids } = await wsr.store.createItems([{ type: "task", title: "release edge" }], {
      kind: "human",
      session: "human",
      machine: "test",
    });
    const id = ids[0];
    await ops.approve(id);
    await ops.claim(id, holder);
    sessions.disconnect(holder.id); // dead holder — the age decides

    clock.advance(parseDuration("2h")); // exactly at — kept
    expect(ops.autoReleaseDue()).not.toContain(id);
    clock.advance(1); // strictly past — due
    expect(ops.autoReleaseDue()).toContain(id);

    const swept = await ops.autoRelease();
    expect(swept.map((s) => s.id)).toContain(id);
    expect(ops.index.get(id)!.meta.status).toBe("ready");
    } finally {
      wsr.ws.config.dead_session_release_after = "5m";
    }
  });
});

describe("dead-holder claims release early under one clock (TE-0423)", () => {
  const human = { kind: "human" as const, session: "human", machine: "test" };

  const claimedItem = async (title: string) => {
    const { ids } = await wsr.store.createItems([{ type: "task", title }], human);
    const id = ids[0];
    await ops.approve(id);
    return id;
  };

  it("an ended holder's claim sweeps at dead_session_release_after — any dead holder, cause last_seen stale", async () => {
    clock.set(T0);
    const holder = sessions.hello("ds-stale");
    const id = await claimedItem("dead session edge");
    await ops.claim(id, holder);
    sessions.disconnect(holder.id); // ended — the tombstone still says how it died
    const neverMinted = () => false;

    clock.advance(parseDuration("5m")); // exactly at — kept
    expect(ops.autoReleaseDue(clock.now(), undefined, neverMinted)).not.toContain(id);
    clock.advance(1); // strictly past — due early, long before auto_release_after
    expect(ops.autoReleaseDue(clock.now(), undefined, neverMinted)).toContain(id);

    const swept = await ops.autoRelease(clock.now(), undefined, neverMinted);
    const hit = swept.find((s) => s.id === id);
    expect(hit?.cause).toBe("last_seen stale");
    expect(ops.index.get(id)!.meta.status).toBe("ready");
    const logSec =
      ops.index.get(id)!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logSec).toContain("last_seen stale");
  });

  it("a minted id with no session at all still sweeps early — the daemon-restart case", async () => {
    clock.set(T0);
    const id = await claimedItem("restart edge");
    // a restart emptied the registry and the tombstones — the claim and the
    // persisted minted ids are all that is left
    const v = ops.index.get(id)!.meta.version;
    await wsr.store.perform(id, v, { kind: "agent", session: "coder@test#dead", machine: "test" }, {
      type: "claim",
      claim: {
        item: id,
        holder: "coder@test#dead",
        actor: "agent",
        machine: "test",
        targets: [],
        claimed_at: clock.iso(),
        last_seen: clock.iso(),
      },
    });
    const minted = new Set(["coder@test#dead"]);
    clock.advance(parseDuration("5m") + 1);
    expect(ops.autoReleaseDue(clock.now(), undefined, (h) => minted.has(h))).toContain(id);
    const swept = await ops.autoRelease(clock.now(), undefined, (h) => minted.has(h));
    expect(swept.find((s) => s.id === id)?.cause).toBe("last_seen stale");
  });

  it("a holder whose pid is gone sweeps early — cause pid gone", async () => {
    clock.set(T0);
    const holder = sessions.hello("ds-pid", { pid: 4_194_301 }); // a pid that cannot exist
    const id = await claimedItem("dead pid edge");
    await ops.claim(id, holder);

    clock.advance(parseDuration("5m") + 1);
    // autoRelease probes the pid itself — the probe prunes the session to a tombstone
    const swept = await ops.autoRelease(clock.now(), undefined, () => false);
    const hit = swept.find((s) => s.id === id);
    expect(hit?.cause).toBe("pid gone");
    const logSec =
      ops.index.get(id)!.sections.find((s) => s.heading.toLowerCase() === "log")?.body ?? "";
    expect(logSec).toContain("pid gone");
  });

  it("a holder with no session info keeps auto_release_after as its only bound", async () => {
    clock.set(T0);
    const id = await claimedItem("unknown holder edge");
    // claimed outside dispatch and never seen by this daemon — no session,
    // no tombstone, no minted id
    const v = ops.index.get(id)!.meta.version;
    await wsr.store.perform(id, v, { kind: "agent", session: "outside@test#zz99", machine: "test" }, {
      type: "claim",
      claim: {
        item: id,
        holder: "outside@test#zz99",
        actor: "agent",
        machine: "test",
        targets: [],
        claimed_at: clock.iso(),
        last_seen: clock.iso(),
      },
    });

    clock.advance(parseDuration("5m") + 1); // past the early bound — nothing proves it died
    expect(ops.autoReleaseDue(clock.now(), undefined, () => false)).not.toContain(id);
    clock.advance(parseDuration("2h") - parseDuration("5m") - 1); // exactly at the 2h bound — kept
    expect(ops.autoReleaseDue(clock.now(), undefined, () => false)).not.toContain(id);
    clock.advance(1);
    expect(ops.autoReleaseDue(clock.now(), undefined, () => false)).toContain(id);
  });

  it("a live holder's stale claim is not swept early", async () => {
    clock.set(T0);
    const holder = sessions.hello("ds-live");
    const id = await claimedItem("live holder edge");
    await ops.claim(id, holder);

    clock.advance(parseDuration("5m") + 1);
    expect(ops.autoReleaseDue(clock.now(), undefined, () => true)).not.toContain(id);
  });

  it("dead_session_release_after \"0\" keeps a dead holder's claim on auto_release_after", async () => {
    clock.set(T0);
    wsr.ws.config.dead_session_release_after = "0";
    try {
      const holder = sessions.hello("ds-off");
      const id = await claimedItem("early sweep off");
      await ops.claim(id, holder);
      sessions.disconnect(holder.id);

      clock.advance(parseDuration("5m") + 1);
      expect(ops.autoReleaseDue(clock.now(), undefined, () => true)).not.toContain(id);
      clock.advance(parseDuration("2h") - parseDuration("5m"));
      expect(ops.autoReleaseDue(clock.now(), undefined, () => true)).toContain(id);
    } finally {
      wsr.ws.config.dead_session_release_after = "5m";
    }
  });
});

describe("stale_after findings under one clock", () => {
  it("a claim is stale strictly past last_seen + stale_after", async () => {
    clock.set(T0);
    const holder = sessions.hello("st-worker");
    const { ids } = await wsr.store.createItems([{ type: "task", title: "stale edge" }], {
      kind: "human",
      session: "human",
      machine: "test",
    });
    const id = ids[0];
    await ops.approve(id);
    await ops.claim(id, holder);
    expect(ops.index.claims.get(id)!.last_seen).toBe(clock.iso());

    const stale = () => watcher.findings().filter((f) => f.kind === "stale_claim" && f.item === id);
    clock.advance(parseDuration("24h")); // exactly at — fresh
    expect(stale()).toHaveLength(0);
    clock.advance(1); // strictly past — stale
    expect(stale()).toHaveLength(1);
  });
});
