import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { PlansWatcher, symlinkResolvesIntoWatchedRoot, type WatchEvent } from "./watch.js";

/**
 * DM-0002: the watcher must accept human edits as real writes, suppress the
 * daemon's own writes, surface unparseable files without rewriting them,
 * and track claim-file changes.
 */

let home: string;
let root: string;
let plans: string;
let store: PlansStore;
let watcher: PlansWatcher;
let events: WatchEvent[];

function item(id: string, status = "ready", extra = "") {
  return `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;
}

async function waitFor(fn: () => boolean, ms = 4000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-watch-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\nresources: {}\n");
  writeFileSync(join(plans, "items", "WS", "WS-0001.md"), item("WS-0001"));
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  store = new PlansStore(resolveWorkspace(root, { home }), "test");
  await store.init();
  events = [];
  watcher = new PlansWatcher(store, {
    debounceMs: 30,
    onEvent: (e) => events.push(e),
  });
  await watcher.start();
});

afterAll(async () => {
  await watcher.close();
  rmSync(home, { recursive: true, force: true });
});

describe("file watcher (DM-0002)", () => {
  it("a human edit re-indexes the item and bumps its version", async () => {
    const p = join(plans, "items", "WS", "WS-0001.md");
    writeFileSync(p, item("WS-0001", "in_progress", "assignee: sam\n"));
    await waitFor(() => events.some((e) => e.kind === "human_edit" && e.item === "WS-0001"));
    const it = store.idx.items.get("WS-0001");
    expect(it?.meta.status).toBe("in_progress");
    expect(it?.meta.version).toBe(2);
  });

  it("the daemon's own writes are suppressed", async () => {
    const p = join(plans, "items", "WS", "WS-0002.md");
    mkdirSync(join(plans, "items", "WS"), { recursive: true });
    events = [];
    // simulate a daemon write: mark the exact bytes, then write them
    const text = item("WS-0002");
    watcher.markOwnWrite(p, text);
    writeFileSync(p, text);
    await new Promise((r) => setTimeout(r, 600));
    expect(events.some((e) => e.item === "WS-0002" && e.kind === "human_edit")).toBe(false);
    rmSync(p, { force: true });
  });

  it("a duplicate fs event for one daemon write stays suppressed", async () => {
    // DE-0331: chokidar sometimes reports one atomic write as two add/change
    // events — a consumed mark must not turn the duplicate into a human edit
    const p = join(plans, "items", "WS", "WS-0006.md");
    events = [];
    const text = item("WS-0006");
    watcher.markOwnWrite(p, text);
    writeFileSync(p, text);
    await waitFor(() => store.idx.items.has("WS-0006"));
    await new Promise((r) => setTimeout(r, 600));
    // a second change event for the same content
    writeFileSync(p, text);
    await new Promise((r) => setTimeout(r, 600));
    expect(events.some((e) => e.item === "WS-0006" && e.kind === "human_edit")).toBe(false);
    expect(store.idx.items.get("WS-0006")!.meta.version).toBe(1);
    rmSync(p, { force: true });
  });

  it("an unlink+add pair for one daemon write stays suppressed", async () => {
    const p = join(plans, "items", "WS", "WS-0007.md");
    events = [];
    const text = item("WS-0007");
    watcher.markOwnWrite(p, text);
    writeFileSync(p, text);
    await waitFor(() => store.idx.items.has("WS-0007"));
    await new Promise((r) => setTimeout(r, 600));
    // rename-over surfaces as unlink+add on some setups — the add must still
    // match the mark the unlink left in place
    rmSync(p, { force: true });
    await waitFor(() => !store.idx.items.has("WS-0007"));
    writeFileSync(p, text);
    await waitFor(() => store.idx.items.has("WS-0007"));
    await new Promise((r) => setTimeout(r, 600));
    expect(events.some((e) => e.item === "WS-0007" && e.kind === "human_edit")).toBe(false);
    expect(store.idx.items.get("WS-0007")!.meta.version).toBe(1);
    rmSync(p, { force: true });
  });

  it("conflict-marker files are flagged invalid and never rewritten", async () => {
    const p = join(plans, "items", "WS", "WS-0003.md");
    const bad = `---\nid: WS-0003\ntype: task\nstatus: ready\nversion: 1\n---\n\n## Summary\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> other\n`;
    writeFileSync(p, bad);
    await waitFor(() => events.some((e) => e.kind === "invalid" && e.path === p));
    expect(store.idx.invalidFiles.has(p)).toBe(true);
    // untouched on disk
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(p, "utf8")).toBe(bad);
    rmSync(p, { force: true });
  });

  it("claim file changes update the index", async () => {
    mkdirSync(join(plans, "claims"), { recursive: true });
    const p = join(plans, "claims", "WS-0001.yaml");
    writeFileSync(
      p,
      "item: WS-0001\nholder: s1\nactor: agent\nmachine: m1\nclaimed_at: '2025-01-01T00:00:00Z'\nlast_seen: '2025-01-01T00:00:00Z'\n",
    );
    await waitFor(() => events.some((e) => e.kind === "claim_change" && e.item === "WS-0001"));
    expect(store.idx.claims.get("WS-0001")?.holder).toBe("s1");
    rmSync(p, { force: true });
    await waitFor(() => !store.idx.claims.has("WS-0001"));
  });

  it("deleting an item file removes it from the index", async () => {
    const p = join(plans, "items", "WS", "WS-0004.md");
    writeFileSync(p, item("WS-0004"));
    await waitFor(() => store.idx.items.has("WS-0004"));
    rmSync(p, { force: true });
    await waitFor(() => events.some((e) => e.kind === "removed" && e.path === p));
    expect(store.idx.items.has("WS-0004")).toBe(false);
  });

  it("a claim-file event queued behind a newer daemon write cannot regress the index (TE-0361)", async () => {
    // The http.test.ts 'bye … hello again resumes the claim' flake: the
    // watcher read a claim file outside the write queue and its stale parse
    // was applied after rebindClaims' setClaim — the holder flipped back to
    // the dead session and the resumed session's log got FORBIDDEN. The
    // blocker job below holds the queue so the handler's read reliably
    // lands before the queued rebind's write.
    mkdirSync(join(plans, "claims"), { recursive: true });
    const p = join(plans, "claims", "WS-0010.yaml");
    const s1 = "devin@test#aaaa";
    const s2 = "devin@test#bbbb";
    const now = new Date().toISOString();
    await store.rebindClaims(
      [
        {
          item: "WS-0010",
          holder: "seed",
          actor: "agent",
          machine: "test",
          claimed_at: now,
          last_seen: now,
        },
      ],
      s1,
    );
    expect(store.idx.claims.get("WS-0010")?.holder).toBe(s1);
    // a slow daemon write stands in for load; the hello-resume rebind queues behind it
    const blocker = store.enqueue(
      () => new Promise<void>((res) => setTimeout(res, 400)),
    );
    const rebind = store.rebindClaims([store.idx.claims.get("WS-0010")!], s2);
    // the fs event for the first write lands while the queue is held: the
    // handler still sees the s1 content and queues an apply behind the rebind
    await (watcher as unknown as { handle: (p: string) => Promise<void> }).handle(p);
    await Promise.all([blocker, rebind]);
    expect(store.idx.claims.get("WS-0010")?.holder).toBe(s2);
    rmSync(p, { force: true });
  });

  it("git stash/checkout restoring HEAD content is a resync, not a human edit", async () => {
    const p = join(plans, "items", "WS", "WS-0005.md");
    events = [];
    writeFileSync(p, item("WS-0005"));
    await waitFor(() => store.idx.items.has("WS-0005"));
    // commit whatever the human_edit handling left on disk — HEAD = on-disk
    execFileSync("git", ["add", "-A"], { cwd: plans });
    execFileSync("git", ["commit", "-m", "ws-0005"], { cwd: plans });
    const headVersion = store.idx.items.get("WS-0005")!.meta.version;

    // human edits the file (bumped, left uncommitted), then git restores HEAD
    events = [];
    const head = execFileSync("git", ["show", "HEAD:items/WS/WS-0005.md"], {
      cwd: plans,
      encoding: "utf8",
    });
    writeFileSync(p, head.replace("status: ready", "status: in_progress"));
    await waitFor(() => events.some((e) => e.kind === "human_edit" && e.item === "WS-0005"));
    expect(store.idx.items.get("WS-0005")!.meta.version).toBe(headVersion + 1);

    events = [];
    execFileSync("git", ["checkout", "--", "items/WS/WS-0005.md"], { cwd: plans });
    await waitFor(() => events.some((e) => e.item === "WS-0005"));
    // index re-read at HEAD content — no version bump, nothing left uncommitted
    expect(store.idx.items.get("WS-0005")!.meta.version).toBe(headVersion);
    expect(
      execFileSync("git", ["status", "--porcelain"], { cwd: plans, encoding: "utf8" }).trim(),
    ).toBe("");
  });

  it("a symlink loop is survived: one warning line, the rest still watched (TE-0755)", async () => {
    // the 2026-12-14 crash: a self-referential symlink made chokidar emit
    // 'error' (ELOOP) with no listener — Node killed the daemon
    const loop = join(plans, "loop-self");
    const lines: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return orig(chunk as never, ...(rest as never[]));
    }) as typeof process.stderr.write;
    try {
      symlinkSync("loop-self", loop);
      await waitFor(() => events.some((e) => e.kind === "watch_error"));
      // more fs activity must not repeat the warning for the same path
      writeFileSync(join(plans, "items", "WS", "WS-0008.md"), item("WS-0008"));
      await waitFor(() => store.idx.items.has("WS-0008"));
      await new Promise((r) => setTimeout(r, 400));
      expect(watcher.errors()).toHaveLength(1);
      expect(watcher.errors()[0]!.path).toBe(loop);
      expect(watcher.errors()[0]!.code).toBe("ELOOP");
      expect(
        lines.filter((l) => l.includes("loop-self") && l.includes("ELOOP")),
      ).toHaveLength(1);
      // a normal edit after the error is still picked up
      const p = join(plans, "items", "WS", "WS-0008.md");
      events = [];
      writeFileSync(p, item("WS-0008", "in_progress"));
      await waitFor(() => events.some((e) => e.kind === "human_edit" && e.item === "WS-0008"));
      expect(store.idx.items.get("WS-0008")!.meta.status).toBe("in_progress");
    } finally {
      process.stderr.write = orig;
      rmSync(loop, { force: true });
    }
  });
});

describe("TE-0824 document watch roots (standard mode)", () => {
  it("an App file change outside the plans dir emits a documents event", async () => {
    const h = mkdtempSync(join(tmpdir(), "te-watch-docs-"));
    const r = join(h, "ws");
    const plans = join(r, ".teamengage");
    mkdirSync(join(plans, "items", "WD"), { recursive: true });
    writeFileSync(
      join(plans, "workspace.yaml"),
      "name: wsd\nprefix: WD\nplans: .teamengage\npacks: [teamengage, apps]\n",
    );
    mkdirSync(join(r, "apps"), { recursive: true });
    const appFile = join(r, "apps", "de_comm.app.md");
    writeFileSync(appFile, "---\nid: de_comm\ntitle: Comm\nkind: module\nstatus: active\n---\n");
    const st = new PlansStore(resolveWorkspace(r, { home: h }), "test");
    await st.init();
    const evts: WatchEvent[] = [];
    const w = new PlansWatcher(st, { debounceMs: 30, onEvent: (e) => evts.push(e) });
    await w.start();
    try {
      writeFileSync(appFile, "---\nid: de_comm\ntitle: Comm v2\nkind: module\nstatus: active\n---\n");
      await waitFor(() => evts.some((e) => e.kind === "documents" && e.path === appFile));
    } finally {
      await w.close();
      rmSync(h, { recursive: true, force: true });
    }
  });
});

describe("symlinkResolvesIntoWatchedRoot (TE-0755)", () => {
  it("flags links that resolve inside the watched root, passes everything else", async () => {
    const { realpathSync } = await import("node:fs");
    const rootReal = realpathSync(plans);
    const inside = join(plans, "items");
    const dirLink = join(plans, "dir-link");
    const fileLink = join(inside, "file-link.md");
    const loop = join(plans, "loop-guard");
    const outside = join(home, "outside-target");
    mkdirSync(outside, { recursive: true });
    symlinkSync(inside, dirLink, "dir");
    symlinkSync(join(inside, "WS", "WS-0001.md"), fileLink);
    symlinkSync("loop-guard", loop);
    symlinkSync(outside, join(plans, "out-link"), "dir");
    try {
      expect(symlinkResolvesIntoWatchedRoot(dirLink, rootReal)).toBe(true);
      expect(symlinkResolvesIntoWatchedRoot(fileLink, rootReal)).toBe(true);
      // an unresolvable loop is left for chokidar to stat and report
      expect(symlinkResolvesIntoWatchedRoot(loop, rootReal)).toBe(false);
      // a link out of the tree is still followed
      expect(symlinkResolvesIntoWatchedRoot(join(plans, "out-link"), rootReal)).toBe(false);
      // a plain path is never a symlink
      expect(symlinkResolvesIntoWatchedRoot(inside, rootReal)).toBe(false);
    } finally {
      unlinkSync(dirLink);
      unlinkSync(fileLink);
      unlinkSync(loop);
      unlinkSync(join(plans, "out-link"));
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
