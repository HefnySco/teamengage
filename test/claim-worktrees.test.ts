import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace, type LoadedWorkspace } from "../src/core/config/config.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import type { Session } from "../src/core/model/session.js";
import { worktreePath } from "../src/daemon/effects/effects.js";
import { git, worktreeList } from "../src/resources/git/git.js";

/**
 * TE-0654 spike: a `resources:` git entry gives every claim its own worktree
 * on branch te/<ID>-<holder>, and accept merges that branch into base then
 * removes the worktree. Two git resources (like teamengage_os's teamengage +
 * strategy-engage) prove parallel claims stay isolated per repo.
 */

let home: string;
let plans: string;
let ws: LoadedWorkspace;
let wsr: WorkspaceRuntime;
let ops: WorkspaceOps;
let repoA: string;
let repoB: string;

function gitRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), `# ${dir}\n`);
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-wt-"));
  const root = join(home, "ws");
  plans = join(root, ".teamengage");
  repoA = join(home, "repos", "alpha");
  repoB = join(home, "repos", "beta");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "claims"), { recursive: true });
  gitRepo(repoA);
  gitRepo(repoB);
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\nsync: manual\nresources:\n` +
      `  alpha: { kind: git, path: ${repoA}, base: main }\n` +
      `  beta: { kind: git, path: ${repoB}, base: main }\n`,
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  ws = resolveWorkspace(root, { home });

  // three ready items: two on alpha in non-overlapping globs, one on beta
  for (const [id, tgt] of [
    ["WS-0001", "@alpha:src/a/**"],
    ["WS-0002", "@beta:src/b/**"],
    ["WS-0003", "@alpha:src/c/**"],
  ] as const) {
    writeFileSync(
      join(plans, "items", "WS", `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\ntargets: ["${tgt}"]\n---\n\n## Summary\n${id}\n`,
    );
  }
  const store = new PlansStore(ws, "test");
  await store.init();
  wsr = { ws, store };
  ops = new WorkspaceOps(wsr, new SessionRegistry("test"), undefined, home);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

async function branches(repo: string): Promise<string[]> {
  const out = await git(repo, ["branch", "--list", "te/*"]);
  return out.split("\n").map((s) => s.trim()).filter(Boolean);
}

describe("worktree per claim (TE-0654)", () => {
  it("claims get worktrees; accept merges into base and removes them", async () => {
    const s1 = (await ops.hello("agent-one")).session;
    const s2 = (await ops.hello("agent-two")).session;
    const s3 = (await ops.hello("agent-three")).session;
    const sessions: Record<string, Session> = { "WS-0001": s1, "WS-0002": s2, "WS-0003": s3 };

    // three concurrent claims — each must land in its own worktree
    await Promise.all([
      ops.claim("WS-0001", s1),
      ops.claim("WS-0002", s2),
      ops.claim("WS-0003", s3),
    ]);

    for (const [id, res] of [
      ["WS-0001", "alpha"],
      ["WS-0002", "beta"],
      ["WS-0003", "alpha"],
    ] as const) {
      const wt = worktreePath(ws, id, res);
      expect(existsSync(wt), `${id} worktree`).toBe(true);
      const head = execFileSync("git", ["branch", "--show-current"], { cwd: wt })
        .toString()
        .trim();
      expect(head).toMatch(new RegExp(`^te/${id}-`));
    }

    // repo alpha hosts two claim worktrees side by side, beta one
    const alphaWts = (await worktreeList(repoA)).map((w) => w.path);
    expect(alphaWts).toContain(worktreePath(ws, "WS-0001", "alpha"));
    expect(alphaWts).toContain(worktreePath(ws, "WS-0003", "alpha"));
    expect(await branches(repoA)).toHaveLength(2);
    expect(await branches(repoB)).toHaveLength(1);

    // each claim commits real work inside its own worktree
    for (const [wt, file, msg] of [
      [worktreePath(ws, "WS-0001", "alpha"), "src/a/one.ts", "WS-0001 work"],
      [worktreePath(ws, "WS-0002", "beta"), "src/b/two.ts", "WS-0002 work"],
      [worktreePath(ws, "WS-0003", "alpha"), "src/c/three.ts", "WS-0003 work"],
    ] as const) {
      mkdirSync(join(wt, file, ".."), { recursive: true });
      writeFileSync(join(wt, file), `export const x = "${msg}";\n`);
      execFileSync("git", ["add", "-A"], { cwd: wt });
      execFileSync("git", ["commit", "-m", msg], { cwd: wt });
    }

    for (const id of ["WS-0001", "WS-0002", "WS-0003"]) {
      await ops.submit(id, sessions[id], { what: `${id} done`, how: "committed in worktree" });
    }

    const r1 = await ops.accept("WS-0001");
    const r3 = await ops.accept("WS-0003");
    expect(r1.merged).toHaveLength(1);
    expect(r3.merged).toHaveLength(1);

    // merged into main of repo alpha; the accepted worktrees and branches are gone
    const log = execFileSync("git", ["log", "main", "--oneline"], { cwd: repoA }).toString();
    expect(log).toContain("te: WS-0001 merge");
    expect(log).toContain("te: WS-0003 merge");
    expect(readFileSync(join(repoA, "src/a/one.ts"), "utf8")).toContain("WS-0001 work");
    expect(readFileSync(join(repoA, "src/c/three.ts"), "utf8")).toContain("WS-0003 work");
    expect(existsSync(worktreePath(ws, "WS-0001", "alpha"))).toBe(false);
    expect(existsSync(worktreePath(ws, "WS-0003", "alpha"))).toBe(false);
    expect(await branches(repoA)).toHaveLength(0);
    expect((await worktreeList(repoA)).map((w) => w.path)).not.toContain(
      worktreePath(ws, "WS-0001", "alpha"),
    );

    // the still-claimed beta item keeps its worktree and branch
    expect(existsSync(worktreePath(ws, "WS-0002", "beta"))).toBe(true);
    expect(await branches(repoB)).toHaveLength(1);
    expect(wsr.store.idx.get("WS-0002")!.meta.status).toBe("in_review");
  });
});
