import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { parseClaimFile } from "../../core/claims/claims.js";
import { WorkspaceOps } from "./ops.js";
import { FakeClock } from "../../core/clock/clock.js";
import type { WorkspaceRuntime } from "../server/context.js";

/**
 * TE-0550: findings() is cached per workspace until the index, the claim
 * set, the event tree, the overlay findings or the one-minute clock bucket
 * changes — two inbox requests with nothing between them validate once.
 */

let home: string;
let plans: string;
let wsr: WorkspaceRuntime;
let store: PlansStore;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let clock: FakeClock;

function item(id: string, status: string, type = "task", extra = "", body = "## Summary\nx\n") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: ${type}\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n${body}`,
  );
}

function claimFile(id: string, lastSeen: string) {
  const text = [
    `item: ${id}`,
    "holder: human",
    "actor: human",
    "machine: test",
    `claimed_at: ${lastSeen}`,
    `last_seen: ${lastSeen}`,
    "targets: []",
    "",
  ].join("\n");
  const path = join(plans, "claims", `${id}.yaml`);
  writeFileSync(path, text);
  return path;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-findings-cache-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\ndomains:\n  teamengage: { keywords: [teamengage] }\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );
  item("WS-0001", "in_progress");
  item("WS-0002", "ready");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  clock = new FakeClock("2026-12-01T00:00:00Z");
  store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("findings cache (TE-0550)", () => {
  it("serves the cached list while nothing changed — a fresh WorkspaceOps hits the same entry", async () => {
    const a = await ops.findings();
    // opsFor() builds a new WorkspaceOps per request; the cache keys on the runtime
    const ops2 = new WorkspaceOps(wsr, sessions, undefined, home, clock);
    const b = await ops2.findings();
    expect(b).toBe(a);
  });

  it("an item edit recomputes the findings at the next request", async () => {
    const before = await ops.findings();
    // a second file declaring WS-0001's id — the duplicate_id finding appears
    const dir = join(plans, "items", "WS");
    writeFileSync(
      join(dir, "WS-0001-copy.md"),
      "---\nid: WS-0001\ntype: task\ntitle: copy\nstatus: ready\nversion: 1\n---\n\n## Summary\nx\n",
    );
    await ops.index.upsertFile(join(dir, "WS-0001-copy.md"));
    const after = await ops.findings();
    expect(after).not.toBe(before);
    expect(after.some((f) => f.kind === "duplicate_id" && f.item === "WS-0001")).toBe(true);
    // clean up so later tests see the original set — the copy shadowed
    // WS-0001's index slot, so re-upsert the real file after removing it
    rmSync(join(dir, "WS-0001-copy.md"));
    await ops.index.removeFile(join(dir, "WS-0001-copy.md"));
    await ops.index.upsertFile(join(dir, "WS-0001.md"));
  });

  it("a claim change recomputes the findings at the next request", async () => {
    const before = await ops.findings();
    // a claim on a missing item is a claim_on_missing error finding
    const path = claimFile("WS-9999", clock.iso());
    await ops.index.setClaim(parseClaimFile(readFileSync(path, "utf8"), path));
    const after = await ops.findings();
    expect(after).not.toBe(before);
    expect(after.some((f) => f.kind === "claim_on_missing" && f.item === "WS-9999")).toBe(true);
    await ops.index.setClaim(null, "WS-9999");
    rmSync(path);
  });

  it("a new event recomputes the findings at the next request", async () => {
    const before = await ops.findings();
    await store.logEvent({
      ts: clock.iso(),
      actor: "test",
      action: "test_event",
      note: "cache key check",
    });
    const after = await ops.findings();
    expect(after).not.toBe(before);
  });

  it("a stale_after finding appears within one minute of its time, with no other change", async () => {
    clock.set("2026-12-01T00:00:00Z");
    // WS-0001 (in_progress) claimed by a human; last_seen sits 45 s short of
    // the 24 h stale_after bound — stale at T+45 s, inside the next bucket
    const lastSeen = new Date(clock.now() - 86_400_000 + 45_000).toISOString();
    const path = claimFile("WS-0001", lastSeen);
    await ops.index.setClaim(parseClaimFile(readFileSync(path, "utf8"), path));

    const before = await ops.findings();
    expect(before.some((f) => f.kind === "stale_claim" && f.item === "WS-0001")).toBe(false);

    clock.advance(61_000); // past the stale bound and into the next minute bucket
    const after = await ops.findings();
    expect(after.some((f) => f.kind === "stale_claim" && f.item === "WS-0001")).toBe(true);
    clock.resume();
  });
});
