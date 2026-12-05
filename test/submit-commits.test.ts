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
import { evidenceCommits } from "../src/core/index/history.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0552: submit commit evidence must land as `- commit repo@sha` —
 * evidenceCommits skips bare-sha lines, so a bare sha made accept fail
 * with "no merged work found". A bare sha now resolves against the repos
 * the item names (Touches + targets): one hit rewrites the line to
 * repo@sha, zero or several hits refuse and name the format. Fixture:
 * `code` and `code2` repos (two `repos:` entries) holding the identical
 * commit; items touch them through `**Touches:**`.
 */

let home: string;
let plans: string;
let root: string;
let ops: WorkspaceOps;
let sessions: SessionRegistry;
let wsr: WorkspaceRuntime;
let codeSha: string;

function item(id: string, status: string, touches = "") {
  const prefix = id.split("-")[0];
  mkdirSync(join(plans, "items", prefix), { recursive: true });
  writeFileSync(
    join(plans, "items", prefix, `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n---\n\n## Summary\n${id}\n\n${touches}`,
  );
}

/** one identical commit in each repo — same tree, dates and message give the same sha */
function seedRepo(dir: string) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
  writeFileSync(join(dir, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  const env = {
    ...process.env,
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir }).toString().trim();
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-sc-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "claims"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\npacks: [teamengage]\nrepos:\n  - code\n  - code2\nresources:\n  self: { kind: git, path: ., worktree: false }\n",
  );

  codeSha = seedRepo(join(root, "code"));
  expect(seedRepo(join(root, "code2"))).toBe(codeSha);

  item("WS-0300", "ready", "**Touches:** code: src/x.ts\n");
  item("WS-0301", "ready", "**Touches:** code: src/y.ts\n");
  item("WS-0302", "ready", "**Touches:** code: a.ts; code2: b.ts\n");
  item("WS-0303", "ready", "**Touches:** code: src/z.ts\n");
  item("WS-0304", "ready", "**Touches:** code: src/w.ts\n");
  item("WS-0305", "ready", "**Touches:** code: src/v.ts\n");

  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const clock = new FakeClock();
  const store = new PlansStore(ws, "test", clock);
  await store.init();
  wsr = { ws, store };
  sessions = new SessionRegistry("test", undefined, clock);
  ops = new WorkspaceOps(wsr, sessions, undefined, home, clock);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("submit commit evidence — bare shas resolve to repo@sha (TE-0552)", () => {
  it("a bare sha that one named repo holds is written as repo@sha and parses", async () => {
    const s = sessions.hello("holder-1");
    await ops.claim("WS-0300", s);
    const short = codeSha.slice(0, 7);
    const r = await ops.submit("WS-0300", s, {
      commits: [short],
      summary: "the change landed on the code repo",
    });
    expect(r.meta.status).toBe("in_review");
    const it = wsr.store.idx.get("WS-0300")!;
    const ev = it.sections.find((x) => x.heading.toLowerCase() === "evidence")?.body ?? "";
    expect(ev).toContain(`- commit code@${short}`);
    // the line evidenceCommits reads — accept can now find the work
    expect(evidenceCommits(it)).toEqual([{ repo: "code", shas: [short] }]);
  });

  it("a bare sha in none of the item's repos is refused naming repo@sha", async () => {
    const s = sessions.hello("holder-2");
    await ops.claim("WS-0301", s);
    await expect(
      ops.submit("WS-0301", s, { commits: ["deadbeef"], summary: "the change" }),
    ).rejects.toThrow(/repo@sha/);
    expect(wsr.store.idx.get("WS-0301")!.meta.status).not.toBe("in_review");
  });

  it("a bare sha held by several named repos is refused — pass repo@sha to say which", async () => {
    const s = sessions.hello("holder-3");
    await ops.claim("WS-0302", s);
    await expect(
      ops.submit("WS-0302", s, { commits: [codeSha.slice(0, 7)], summary: "the change" }),
    ).rejects.toThrow(/several repos/);
    expect(wsr.store.idx.get("WS-0302")!.meta.status).not.toBe("in_review");
  });
});

describe("submit commit evidence — tagged repo@sha is verified (TE-0613)", () => {
  it("a tagged sha the named repo holds is accepted", async () => {
    const s = sessions.hello("holder-4");
    await ops.claim("WS-0303", s);
    const r = await ops.submit("WS-0303", s, {
      commits: [`code@${codeSha}`],
      summary: "the change landed on the code repo",
    });
    expect(r.meta.status).toBe("in_review");
    const it = wsr.store.idx.get("WS-0303")!;
    const ev = it.sections.find((x) => x.heading.toLowerCase() === "evidence")?.body ?? "";
    expect(ev).toContain(`- commit code@${codeSha}`);
  });

  it("a tagged sha the named repo does not hold is refused naming the commit", async () => {
    const s = sessions.hello("holder-5");
    await ops.claim("WS-0304", s);
    const bad = "f".repeat(40);
    await expect(
      ops.submit("WS-0304", s, { commits: [`code@${bad}`], summary: "the change" }),
    ).rejects.toThrow(new RegExp(`code@${bad}`));
    expect(wsr.store.idx.get("WS-0304")!.meta.status).not.toBe("in_review");
  });

  it("a `+ sha` extra the named repo does not hold is refused too", async () => {
    const s = sessions.hello("holder-6");
    await ops.claim("WS-0305", s);
    const bad = "e".repeat(40);
    await expect(
      ops.submit("WS-0305", s, {
        commits: [`code@${codeSha} + ${bad}`],
        summary: "the change",
      }),
    ).rejects.toThrow(new RegExp(`code@${bad}`));
    expect(wsr.store.idx.get("WS-0305")!.meta.status).not.toBe("in_review");
  });
});
