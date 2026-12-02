import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { generate } from "../scripts/fake-workspace.js";
import { pruneCmd } from "../src/cli/commands/prune.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { WorkspaceOps } from "../src/daemon/api/ops.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";

/**
 * TE-0434: the fixed mechanical prune pass. The invariant test runs on the
 * deterministic fake workspace: why, history and search answer the same
 * before and after records move to the archive.
 */

let home: string;
let root: string;
let plans: string;

function writeTree(dir: string, files: Map<string, string>) {
  for (const [rel, content] of files) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  const out = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = ((c: unknown) => {
    chunks.push(String(c));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => {
    chunks.push(String(c));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { code: await fn(), text: chunks.join("") };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

async function makeOps() {
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  return new WorkspaceOps({ ws, store } as WorkspaceRuntime, new SessionRegistry("test"));
}

const TARGET = "FA-0999";
const itemText = `---
id: FA-0999
type: task
title: Prune probe
status: done
project: alpha
domains: [flux]
priority: 2
version: 1
created: 2026-01-05T09:00:00.000Z
updated: 2026-01-20T09:00:00.000Z
finished_at: 2026-01-20T09:00:00.000Z
source: alpha/TASK-99-prune-probe.md
---
## Log
- 2026-01-05T09:00:00.000Z daemon approved plan
- 2026-01-06T09:00:00.000Z coder submitted for review
- 2026-01-06T10:00:00.000Z human edited the file
- 2026-01-06T11:00:00.000Z human starred red (status done)
- 2026-01-06T12:00:00.000Z daemon /tmp/te0999-work/worktree
- 2026-01-06T13:00:00.000Z human reviewed the wording
- 2026-01-06T13:00:00.000Z human reviewed the wording
- 2026-01-08T09:00:00.000Z coder submitted for review
- 2026-01-20T09:00:00.000Z human accepted

## Review
- 2026-01-07T09:00:00.000Z reviewer issues — oldroundSECRET
  finding one needs work
- 2026-01-08T10:00:00.000Z reviewer ok — finalroundSECRET

## Evidence
- commit fake_repo@0123456789abcdef0123456789abcdef01234567
- tests: proof

## For the human
- what: prune probe what
- how: prune probe how
`;

const taskFile = `---
te: FA-0999
---
# TASK-99-prune-probe

**Touches:** fake_repo: src/prune-probe.ts

## Summary
Prune probe source.

## Acceptance
- [ ] probe
`;

const verifyText = `item: FA-0999
results:
  - check: unit
    exit_code: 0
    passed: true
    commit: 0123456789abcdef0123456789abcdef01234567
    at: 2026-01-20T08:00:00.000Z
    actor: tester@test
    output_sha256: deadbeef
    output_tail: |-
      first verify line verifySECRET
      second verify line
      verify output filler line 03 with enough bytes to make pruning visibly smaller
      verify output filler line 04 with enough bytes to make pruning visibly smaller
      verify output filler line 05 with enough bytes to make pruning visibly smaller
      verify output filler line 06 with enough bytes to make pruning visibly smaller
      verify output filler line 07 with enough bytes to make pruning visibly smaller
      verify output filler line 08 with enough bytes to make pruning visibly smaller
      verify output filler line 09 with enough bytes to make pruning visibly smaller
      verify output filler line 10 with enough bytes to make pruning visibly smaller
      verify output filler line 11 with enough bytes to make pruning visibly smaller
      verify output filler line 12 with enough bytes to make pruning visibly smaller
`;

const foundItem = `---
id: FA-0998
type: task
title: Found-by prune skip
status: done
project: alpha
priority: 2
version: 1
created: 2026-01-05T09:00:00.000Z
updated: 2026-01-20T09:00:00.000Z
finished_at: 2026-01-20T09:00:00.000Z
---
## Log
- 2026-01-20T09:00:00.000Z human accepted
`;

const openProblem = `---
id: FA-0997
type: bug
title: Open problem for skip
status: ready
project: alpha
priority: 2
version: 1
created: 2026-01-05T09:00:00.000Z
updated: 2026-01-20T09:00:00.000Z
found_by: [FA-0998]
---
## Summary
open problem
`;

const readyItem = `---
id: FA-0996
type: task
title: Not done prune skip
status: ready
project: alpha
priority: 2
version: 1
created: 2026-01-05T09:00:00.000Z
updated: 2026-01-20T09:00:00.000Z
---
## Summary
not done
`;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "te-prune-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  const files = generate({ seed: 7, size: "small" });
  files.set(".teamengage/items/FA/FA-0999.md", itemText);
  files.set("alpha/TASK-99-prune-probe.md", taskFile);
  files.set(".teamengage/verify/FA-0999.yaml", verifyText);
  files.set(".teamengage/items/FA/FA-0998.md", foundItem);
  files.set(".teamengage/items/FA/FA-0997.md", openProblem);
  files.set(".teamengage/items/FA/FA-0996.md", readyItem);
  files.set(".te0999-work/left.txt", "leftover\n");
  writeTree(root, files);
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    YAML.stringify({ workspaces: { fake_ws: { root } } }),
  );
  writeFileSync(join(home, ".teamengage", "machine.yaml"), "name: prune-test\n");
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-m", "init"]);
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("te prune dry run", () => {
  it("--older 14d prints the id/chars table and changes no file", async () => {
    const itemBefore = readFileSync(join(plans, "items/FA/FA-0999.md"), "utf8");
    const verifyBefore = readFileSync(join(plans, "verify/FA-0999.yaml"), "utf8");
    const r = await capture(() => pruneCmd(["--older", "14d", "--ws", "fake_ws"], home));
    expect(r.code).toBe(0);
    expect(r.text).toContain("id");
    expect(r.text).toContain("chars before");
    expect(r.text).toContain("chars after");
    expect(r.text).toContain("dry run — no file changed");
    expect(r.text).toContain("leftover work folders: .te0999-work");
    expect(existsSync(join(root, ".te0999-work"))).toBe(true);
    expect(readFileSync(join(plans, "items/FA/FA-0999.md"), "utf8")).toBe(itemBefore);
    expect(readFileSync(join(plans, "verify/FA-0999.yaml"), "utf8")).toBe(verifyBefore);
    expect(existsSync(join(plans, "archive/items/FA/FA-0999.md"))).toBe(false);

    const bare = await capture(() => pruneCmd(["--ws", "fake_ws"], home));
    expect(bare.code).toBe(0);
    expect(bare.text).toContain("dry run — no file changed");
  }, 20_000);

  it("non-done items and done items with an open found_by problem are skipped with reasons", async () => {
    const r = await capture(() => pruneCmd(["FA-0998", "FA-0996", "--ws", "fake_ws"], home));
    expect(r.code).toBe(0);
    expect(r.text).toContain("FA-0998");
    expect(r.text).toContain("open problem FA-0997");
    expect(r.text).toContain("FA-0996");
    expect(r.text).toContain("status ready");
  });
});

describe("te prune --apply", () => {
  it("moves mechanical parts to the archive, keeps pointer lines, and makes one plans commit", async () => {
    const commitsBefore = Number(git(root, ["rev-list", "--count", "HEAD"]));
    const r = await capture(() => pruneCmd(["FA-0999", "--apply", "--ws", "fake_ws"], home));
    expect(r.code).toBe(0);
    expect(r.text).toContain("prune applied");
    expect(r.text).toContain("plans commit: yes");
    const commitsAfter = Number(git(root, ["rev-list", "--count", "HEAD"]));
    expect(commitsAfter).toBe(commitsBefore + 1);
    expect(git(root, ["log", "-1", "--format=%s"])).toBe("te: prune FA-0999");

    const item = readFileSync(join(plans, "items/FA/FA-0999.md"), "utf8");
    expect(item).not.toContain("oldroundSECRET");
    expect(item).not.toContain("human edited the file");
    expect(item).not.toContain("/tmp/te0999-work/worktree");
    expect(item).toContain("finalroundSECRET");
    expect(item).toContain("archive/items/FA/FA-0999.md#log");
    expect(item).toContain("archive/items/FA/FA-0999.md#review");
    expect(item).toContain("archive/items/FA/FA-0999.md#verify-output");

    const archive = readFileSync(join(plans, "archive/items/FA/FA-0999.md"), "utf8");
    expect(archive).toContain("archive_of: FA-0999");
    expect(archive).toContain("human edited the file");
    expect(archive).toContain("oldroundSECRET");
    expect(archive).toContain("first verify line verifySECRET");
    expect(archive).toMatch(/positions:\s*\n\s+log:/);

    const verify = YAML.parse(readFileSync(join(plans, "verify/FA-0999.yaml"), "utf8"));
    expect(verify.results[0].output_tail).toBeUndefined();
    expect(verify.results[0].output_sha256).toBe("deadbeef");
    expect(verify.results[0].check).toBe("unit");
    expect(verify.results[0].passed).toBe(true);
  }, 20_000);

  it("why, history and search return the same answers after the prune", async () => {
    // the constants above are the exact pre-prune files written in beforeAll
    const beforeItem = itemText;
    const beforeVerify = verifyText;
    expect(existsSync(join(plans, "archive/items/FA/FA-0999.md"))).toBe(true);

    // Build an isolated pre-prune copy of the same workspace to capture the
    // three reader answers without mutating the pruned one back.
    const preRoot = join(home, "pre-ws");
    mkdirSync(preRoot, { recursive: true });
    execFileSync("cp", ["-a", `${root}/.`, preRoot]);
    writeFileSync(join(preRoot, ".teamengage/items/FA/FA-0999.md"), beforeItem);
    writeFileSync(join(preRoot, ".teamengage/verify/FA-0999.yaml"), beforeVerify);
    rmSync(join(preRoot, ".teamengage/archive"), { recursive: true, force: true });
    const oldRoot = root;
    root = preRoot;
    const preOps = await makeOps();
    const whyLogBefore = (await preOps.why(TARGET, "log:3")).lines;
    const whyReviewBefore = (await preOps.why(TARGET, "review:1")).lines;
    const searchBefore = await preOps.search({ text: "oldroundSECRET" });
    const historyBefore = await preOps.history({ path: "src/prune-probe.ts", repo: "fake_repo" });
    root = oldRoot;

    const postOps = await makeOps();
    expect((await postOps.why(TARGET, "log:3")).lines).toEqual(whyLogBefore);
    expect((await postOps.why(TARGET, "review:1")).lines).toEqual(whyReviewBefore);
    expect(await postOps.search({ text: "oldroundSECRET" })).toEqual(searchBefore);
    expect(await postOps.history({ path: "src/prune-probe.ts", repo: "fake_repo" })).toEqual(historyBefore);

    // a word in raw verify output was not searchable before and does not
    // become a new item hit after the mechanical move
    expect((await preOps.search({ text: "verifySECRET" })).filter((h) => h.id === TARGET)).toEqual([]);
    expect((await postOps.search({ text: "verifySECRET" })).filter((h) => h.id === TARGET)).toEqual([]);
  }, 30_000);

  it("a second apply moves nothing and makes no new commit", async () => {
    const commitsBefore = Number(git(root, ["rev-list", "--count", "HEAD"]));
    const r = await capture(() => pruneCmd(["FA-0999", "--apply", "--ws", "fake_ws"], home));
    expect(r.code).toBe(0);
    expect(r.text).toContain("nothing to move");
    expect(Number(git(root, ["rev-list", "--count", "HEAD"]))).toBe(commitsBefore);
    expect(readdirSync(join(plans, "archive/items/FA"))).toContain("FA-0999.md");
  });

  it("a record written after a prune takes the next rebuilt-stream position", async () => {
    const file = join(plans, "items/FA/FA-0999.md");
    const beforeAppend = readFileSync(file, "utf8");
    writeFileSync(
      file,
      beforeAppend.replace(
        "\n## Review\n",
        "\n- 2026-02-01T09:00:00.000Z human edited the file\n\n## Review\n",
      ),
    );
    const r = await capture(() => pruneCmd(["FA-0999", "--apply", "--ws", "fake_ws"], home));
    expect(r.code).toBe(0);
    expect(r.text).toContain("pruned");
    const archive = readFileSync(join(plans, "archive/items/FA/FA-0999.md"), "utf8");
    const meta = YAML.parse(archive.slice(4, archive.indexOf("\n---\n", 4)));
    expect(meta.positions.log).toEqual([3, 4, 5, 6, 10]);
    expect(archive.match(/2026-02-01T09:00:00.000Z human edited the file/g)).toHaveLength(1);
  });
});
