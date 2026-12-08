import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify from "fastify";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { PlansStore } from "../store/store.js";
import { resolveWorkspace } from "../../core/config/config.js";
import { SessionRegistry } from "../sessions/sessions.js";
import { WorkspaceOps } from "../api/ops.js";
import { registerApiRoutes } from "../api/api.js";
import { EventBus } from "../api/events.js";
import type { WorkspaceRuntime, DaemonCtx } from "../server/context.js";
import { planClashes, clashLines, syncNow } from "./sync.js";

/**
 * TE-0653 — two machines must not mint the same item id or task-file
 * number, and te sync reports a creation clash instead of overwriting.
 * Two overlay clones of one plans repo simulate the two machines; the
 * task files live beside .teamengage/ in the same git repo.
 */

let home: string;

function gitOk(args: string[], cwd: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return `${r.stdout}`;
}

function gitIn(repo: string, args: string[]): void {
  execFileSync("git", args, { cwd: repo });
}

function pushAll(repo: string, msg: string) {
  gitIn(repo, ["add", "-A"]);
  gitIn(repo, ["commit", "-m", msg]);
  gitIn(repo, ["push"]);
}

/** seed an overlay workspace root and push it to a fresh bare remote */
function seedOverlay(tag: string): { remote: string; seed: string } {
  const remote = join(home, `remote-${tag}.git`);
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: remote });
  const seed = join(home, `${tag}-seed`);
  mkdirSync(join(seed, ".teamengage", "items"), { recursive: true });
  mkdirSync(join(seed, "global"), { recursive: true });
  writeFileSync(
    join(seed, ".teamengage", "workspace.yaml"),
    "name: ws\nprefix: TK\nmode: overlay\nprojects:\n  global: { prefix: GL }\n",
  );
  writeFileSync(join(seed, "global", "TASK-01-seed.md"), "---\nte: GL-0000\n---\n# Seed task\n\nbody\n");
  gitIn(seed, ["init", "-b", "main"]);
  gitIn(seed, ["config", "user.email", "t@t"]);
  gitIn(seed, ["config", "user.name", "t"]);
  gitIn(seed, ["add", "-A"]);
  gitIn(seed, ["commit", "-m", "init"]);
  gitIn(seed, ["remote", "add", "origin", remote]);
  gitIn(seed, ["push", "-u", "origin", "main"]);
  return { remote, seed };
}

/** two clones of the seeded remote — machines A and B */
async function mkPair(tag: string) {
  const { remote } = seedOverlay(tag);
  const rootA = join(home, `${tag}-a`);
  const rootB = join(home, `${tag}-b`);
  execFileSync("git", ["clone", remote, rootA]);
  execFileSync("git", ["clone", remote, rootB]);
  for (const d of [rootA, rootB]) {
    gitIn(d, ["config", "user.email", "t@t"]);
    gitIn(d, ["config", "user.name", "t"]);
  }
  const mk = async (root: string, machine: string) => {
    const ws = resolveWorkspace(root, { home });
    const store = new PlansStore(ws, machine);
    await store.init();
    const sessions = new SessionRegistry(machine);
    const wsr = { ws, store } as WorkspaceRuntime;
    return { wsr, ops: new WorkspaceOps(wsr, sessions, undefined, home), root };
  };
  const a = await mk(rootA, `machine-${tag}-a`);
  const b = await mk(rootB, `machine-${tag}-b`);
  return { remote, a, b };
}

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-mint-"));
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("TE-0653 — mint above what remotes already took", () => {
  it("a propose on clone B after A pushed mints above A's highest id and file number", async () => {
    const { a, b } = await mkPair("order");
    // A proposes two items and pushes — the remote now holds GL-0001/GL-0002
    // and TASK-02/TASK-03 (TASK-01 is the seed file)
    const ar = await a.ops.propose(
      [
        { title: "first plan", project: "global", domains: ["sync"] },
        { title: "second plan", project: "global", domains: ["sync"] },
      ],
      "human",
    );
    expect(ar.ids).toEqual(["GL-0001", "GL-0002"]);
    pushAll(a.root, "a: propose");

    // B cloned before A pushed: its index and task-file scan are stale.
    // The propose fetches every remote and mints above what A took.
    const br = await b.ops.propose([{ title: "third plan", project: "global", domains: ["sync"] }], "human");
    expect(br.ids).toEqual(["GL-0003"]);
    expect(br.files[0]).toMatch(/global\/TASK-04-third-plan\.md$/);
    expect(existsSync(join(b.root, br.files[0]))).toBe(true);
  });

  it("an unreachable remote never blocks propose — the reply names the clash risk", async () => {
    const { a } = await mkPair("down");
    gitIn(a.root, ["remote", "set-url", "origin", join(home, "no-such-remote.git")]);
    const r = await a.ops.propose([{ title: "offline item", project: "global", domains: ["sync"] }], "human");
    expect(r.ids).toEqual(["GL-0001"]);
    expect(r.warn).toMatch(/remote unreachable \(origin\)/);
    expect(r.warn).toMatch(/may clash/);
  });
});

describe("TE-0653 — creation clashes", () => {
  it("te sync --dry-run reports the clash and changes nothing; sync refuses", async () => {
    const { a, b } = await mkPair("clash");
    // B proposes "remote wins" and pushes everything, task file included
    const br = await b.ops.propose([{ title: "remote wins", project: "global", domains: ["sync"] }], "human");
    expect(br.ids).toEqual(["GL-0001"]);
    pushAll(b.root, "b: propose");

    // A never fetched: bypass propose (it would fetch and renumber) and
    // mint the same id for a different title — the exact 2026-12-08
    // collision. Commit locally; the push stays with the human.
    const ar = await a.wsr.store.createItems(
      [{ type: "task", title: "local wins", project: "global", domains: ["sync"] }],
      { kind: "human", session: "human", machine: a.wsr.store.machine },
    );
    expect(ar.ids).toEqual(["GL-0001"]);
    gitIn(a.root, ["add", "-A"]);
    gitIn(a.root, ["commit", "-m", "a: propose"]);
    const headBefore = gitOk(["rev-parse", "HEAD"], a.root);

    // the dry-run report: fetch, then list clashes — changes nothing
    gitIn(a.root, ["fetch", "-q", "origin"]);
    const clashes = await planClashes(a.wsr, "origin/main");
    const lines = clashLines(clashes);
    expect(clashes).toHaveLength(1);
    expect(clashes[0].kind).toBe("item");
    expect(clashes[0].id).toBe("GL-0001");
    expect(lines[0]).toContain("GL-0001");
    expect(lines[0]).toContain("local wins");
    expect(lines[0]).toContain("remote wins");
    expect(lines[0]).toContain("te renumber GL-0001 GL-0002");
    // dry-run changed nothing
    expect(gitOk(["rev-parse", "HEAD"], a.root)).toBe(headBefore);
    expect(existsSync(join(a.root, "global", "TASK-02-local-wins.md"))).toBe(true);

    // the real sync refuses before any merge — the local record and task
    // file are never overwritten
    await expect(syncNow(a.wsr)).rejects.toThrow(/creation clash/);
    await expect(syncNow(a.wsr)).rejects.toThrow(/te renumber GL-0001 GL-0002/);
    expect(gitOk(["rev-parse", "HEAD"], a.root)).toBe(headBefore);
    expect(gitOk(["status", "--porcelain"], a.root).trim()).toBe("");
    const record = gitOk(["show", "HEAD:.teamengage/items/GL/GL-0001.md"], a.root);
    expect(record).toContain("title: local wins");
  });

  it("a task-file clash is reported by the dry-run sync route with both titles", async () => {
    const { a, b } = await mkPair("fileclash");
    // B proposes "remote wins" and pushes — GL-0001 + global/TASK-02-remote-wins.md
    const br = await b.ops.propose([{ title: "remote wins", project: "global", domains: ["sync"] }], "human");
    expect(br.ids).toEqual(["GL-0001"]);
    expect(br.files[0]).toMatch(/global\/TASK-02-remote-wins\.md$/);
    pushAll(b.root, "b: propose");

    // A never fetched: the same task-file path minted for a different title
    writeFileSync(
      join(a.root, "global", "TASK-02-remote-wins.md"),
      "---\nte: GL-0001\n---\n# local wins\n\nbody\n",
    );
    gitIn(a.root, ["add", "-A"]);
    gitIn(a.root, ["commit", "-m", "a: task file"]);
    const headBefore = gitOk(["rev-parse", "HEAD"], a.root);

    // the dry-run route reports the clash — both titles and the renumber fix
    const app = Fastify();
    const ctx: DaemonCtx = {
      home,
      machine: a.wsr.store.machine,
      workspaces: new Map([["ws", a.wsr]]),
      sessions: new SessionRegistry(a.wsr.store.machine),
      bus: new EventBus(),
    };
    registerApiRoutes(app, ctx);
    const res = await app.inject({
      method: "POST",
      url: "/api/sync-all?ws=ws",
      payload: { dryRun: true },
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    const body = res.json() as { plans: { clashes: string[] } };
    expect(body.plans.clashes).toHaveLength(1);
    expect(body.plans.clashes[0]).toContain("local wins");
    expect(body.plans.clashes[0]).toContain("remote wins");
    expect(body.plans.clashes[0]).toContain("te renumber GL-0001 GL-0002");
    // dry-run changed nothing
    expect(gitOk(["rev-parse", "HEAD"], a.root)).toBe(headBefore);
  });
});
