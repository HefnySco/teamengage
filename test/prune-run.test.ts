import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { generate } from "../scripts/fake-workspace.js";
import { pruneCmd } from "../src/cli/commands/prune.js";
import { repoSkills, repoSkillsDir, skillsCmd } from "../src/cli/commands/skills.js";
import { resolveWorkspace, teHome } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";

/** TE-0437: te prune --run joins the pruner agent, the digest write and the fixed pass. */

let home: string;
let root: string;
let plans: string;
let daemon: DaemonHandle;

const GOOD_LESSON = "FA-0991";
const GOOD_NONE = "FA-0992";
const FAILED_DIGEST = "FA-0993";
const PRIOR_DIGEST = "FA-0994";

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

const filler = Array.from(
  { length: 70 },
  (_, i) => `verify filler line ${i} with enough bytes to shrink`,
).join("\n");

function probeItem(id: string, marker: string, submittedModel = "coder-model"): string {
  return `---
id: ${id}
type: task
title: Prune run probe ${id}
status: done
project: alpha
domains: [flux]
priority: 2
version: 1
created: 2026-01-05T09:00:00.000Z
updated: 2026-01-20T09:00:00.000Z
finished_at: 2026-01-20T09:00:00.000Z
submitted_model: ${submittedModel}
---
## Log
- 2026-01-05T09:00:00.000Z daemon approved plan
- 2026-01-06T09:00:00.000Z coder submitted for review
- 2026-01-06T10:00:00.000Z human edited the file
- 2026-01-06T12:00:00.000Z daemon /tmp/${id.toLowerCase()}-work/worktree
- 2026-01-08T09:00:00.000Z coder submitted for review
- 2026-01-20T09:00:00.000Z human accepted

## Review
- 2026-01-07T09:00:00.000Z reviewer issues — oldround-${marker}
  finding one needs work
- 2026-01-08T10:00:00.000Z reviewer ok — finalround-${marker}

## Evidence
- commit fake_repo@0123456789abcdef0123456789abcdef01234567
- tests: proof

## For the human
- what: prune run probe ${id}
`;
}

/** An item whose earlier prune run already wrote a digest — the agent skips it this run (TE-0486). */
function probeItemWithDigest(id: string, marker: string): string {
  return (
    probeItem(id, marker) +
    `
## Digest
- outcome: an earlier run wrote this memory · decisions: none · files: fake_repo: src · traps: none · proof: unit passed
`
  );
}

function probeVerify(id: string, marker: string): string {
  return `item: ${id}
results:
  - check: unit
    exit_code: 0
    passed: true
    commit: 0123456789abcdef0123456789abcdef01234567
    at: 2026-01-20T08:00:00.000Z
    actor: tester@test
    output_tail: |-
      first verify line ${marker}
${filler
  .split("\n")
  .map((l) => `      ${l}`)
  .join("\n")}
`;
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-prune-run-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  const files = generate({ seed: 11, size: "small" });
  for (const id of [GOOD_LESSON, GOOD_NONE, FAILED_DIGEST]) {
    files.set(
      `.teamengage/items/FA/${id}.md`,
      probeItem(id, id, id === FAILED_DIGEST ? "prune-model" : "coder-model"),
    );
    files.set(`.teamengage/verify/${id}.yaml`, probeVerify(id, id));
  }
  files.set(`.teamengage/items/FA/${PRIOR_DIGEST}.md`, probeItemWithDigest(PRIOR_DIGEST, PRIOR_DIGEST));
  files.set(`.teamengage/verify/${PRIOR_DIGEST}.yaml`, probeVerify(PRIOR_DIGEST, PRIOR_DIGEST));
  writeTree(root, files);
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(
    join(home, ".teamengage", "workspaces.yaml"),
    YAML.stringify({ workspaces: { fake_ws: { root } } }),
  );
  writeFileSync(join(home, ".teamengage", "machine.yaml"), "name: prune-run-test\n");
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "t@t"]);
  git(root, ["config", "user.name", "t"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-m", "init"]);

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["fake_ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
    },
  });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("te prune --run", () => {
  it("stops in preflight when machine.yaml has no run.pruner", async () => {
    writeFileSync(join(teHome(home), "machine.yaml"), "name: prune-run-test\n");
    const r = await capture(() => pruneCmd(["--run", "--older", "14d", "--ws", "fake_ws"], home));
    expect(r.code).toBe(1);
    expect(r.text).toContain("setup needed before the first run");
    expect(r.text).toContain("run.pruner");
    expect(r.text).toContain('pruner: claude -p "$TE_PROMPT" --model sonnet');
    expect(r.text).toContain("te-prune");
  });

  it("runs harvest, digest and archive in order, skips a failed digest, prints totals and commits once", async () => {
    const bin = join(home, "bin");
    mkdirSync(bin, { recursive: true });
    const stub = join(bin, "pruner-stub");
    writeFileSync(
      stub,
      `#!/bin/sh
printf %s "$TE_PROMPT" > "$TE_OUTFILE"
: > "$TE_TRACE"
n=0
for id in $TE_ITEMS; do
  case "$id" in
    ${GOOD_LESSON})
      echo "$id harvest lesson" >> "$TE_TRACE"
      curl -s -X POST "$TE_DAEMON/agent/lesson" -H "X-TE-Session: $TE_SESSION" -H 'Content-Type: application/json' -d '{"domain":"flux","text":"Keep prune probes small","source":"${GOOD_LESSON}"}' >/dev/null
      curl -s -X POST "$TE_DAEMON/agent/harvest/$id" -H "X-TE-Session: $TE_SESSION" -H 'Content-Type: application/json' -d '{"answer":"lesson:#flux:1"}' >/dev/null
      ;;
    ${GOOD_NONE})
      echo "$id harvest none" >> "$TE_TRACE"
      curl -s -X POST "$TE_DAEMON/agent/harvest/$id" -H "X-TE-Session: $TE_SESSION" -H 'Content-Type: application/json' -d '{"answer":"none"}' >/dev/null
      ;;
    *)
      echo "$id harvest none" >> "$TE_TRACE"
      ;;
  esac
  echo "$id digest call" >> "$TE_TRACE"
  body=$(printf '{"outcome":"%s finished","decisions":"none","files":"fake_repo: src","traps":"none","proof":"unit passed"}' "$id")
  resp=$(curl -s -X POST "$TE_DAEMON/agent/digest/$id" -H "X-TE-Session: $TE_SESSION" -H 'Content-Type: application/json' -d "$body")
  echo "$id digest response $(printf '%s' "$resp" | head -n 1)" >> "$TE_TRACE"
done
printf 'prune digests written: 2\\n'
`,
    );
    chmodSync(stub, 0o755);
    writeFileSync(
      join(teHome(home), "machine.yaml"),
      "name: prune-run-test\nrun:\n  pruner: pruner-stub --model prune-model\n",
    );
    const trace = join(home, "trace.txt");
    const promptFile = join(home, "prompt.txt");
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    process.env.TE_TRACE = trace;
    process.env.TE_OUTFILE = promptFile;
    const commitsBefore = Number(git(root, ["rev-list", "--count", "HEAD"]));
    let r: { code: number; text: string };
    try {
      r = await capture(() => pruneCmd(["--run", "--older", "14d", "--ws", "fake_ws"], home));
    } finally {
      process.env.PATH = oldPath;
      delete process.env.TE_TRACE;
      delete process.env.TE_OUTFILE;
    }
    expect(r!.code).toBe(0);
    expect(r!.text).toContain("digested + pruned");
    expect(r!.text).toContain(`${FAILED_DIGEST}`);
    expect(r!.text).toContain("digest missing — full record kept");
    expect(r!.text).toContain("total chars before and after");
    expect(r!.text).toContain("plans commit: yes");
    expect(Number(git(root, ["rev-list", "--count", "HEAD"]))).toBe(commitsBefore + 1);
    const totalLine = r!.text.split("\n").find((line) => line.startsWith("total"));
    expect(totalLine).toBeDefined();
    const totalNumbers = totalLine!.match(/\d+/g)?.map(Number) ?? [];
    expect(totalNumbers[1]).toBeLessThan(totalNumbers[0]);

    const prompt = readFileSync(promptFile, "utf8");
    expect(prompt).toContain("te-prune");
    expect(prompt).toContain(GOOD_LESSON);
    expect(prompt).toContain("answer the harvest question before any digest call");

    const traceText = readFileSync(trace, "utf8");
    expect(traceText).toContain(`${GOOD_LESSON} harvest lesson`);
    expect(traceText).toContain(`${GOOD_LESSON} digest call`);
    expect(traceText.indexOf(`${GOOD_LESSON} harvest lesson`)).toBeLessThan(
      traceText.indexOf(`${GOOD_LESSON} digest call`),
    );
    expect(traceText).toContain(`${GOOD_NONE} harvest none`);
    expect(traceText).toContain(`${GOOD_NONE} digest call`);
    expect(traceText.indexOf(`${GOOD_NONE} harvest none`)).toBeLessThan(
      traceText.indexOf(`${GOOD_NONE} digest call`),
    );
    expect(traceText).toContain(`${FAILED_DIGEST} digest call`);
    expect(traceText).toContain("the writer must be a different model");
    expect(traceText).toContain(`${PRIOR_DIGEST} digest call`);
    expect(traceText).toContain("harvest question is unanswered");

    const pending = readFileSync(join(plans, "lessons", ".pending.json"), "utf8");
    expect(pending).toContain("Keep prune probes small");
    expect(pending).toContain(GOOD_LESSON);
    expect(pending).not.toContain(GOOD_NONE);

    for (const id of [GOOD_LESSON, GOOD_NONE]) {
      const item = readFileSync(join(plans, "items", "FA", `${id}.md`), "utf8");
      expect(item).toContain("## Harvest");
      expect(item).toContain(id === GOOD_LESSON ? "harvest: lesson:#flux:1" : "harvest: none");
      expect(item).toContain("answered the harvest question");
      expect(item).toContain("## Digest");
      expect(item).toContain(`outcome: ${id} finished`);
      expect(item).toContain(`archive/items/FA/${id}.md#log`);
      expect(item).toContain("wrote the digest");
      expect(item).toContain("archived log records");
      expect(item.indexOf("wrote the digest")).toBeLessThan(item.indexOf("archived log records"));
      const archive = readFileSync(join(plans, "archive", "items", "FA", `${id}.md`), "utf8");
      expect(archive).toContain(`oldround-${id}`);
      expect(archive).toContain(`first verify line ${id}`);
      const verify = YAML.parse(readFileSync(join(plans, "verify", `${id}.yaml`), "utf8"));
      expect(verify.results[0].output_tail).toBeUndefined();
      expect(verify.results[0].output_sha256).toMatch(/^[0-9a-f]{64}$/);
    }

    // the prior-digest item: no harvest record written this run, the digest
    // call is refused, and the run still prunes on the earlier digest —
    // reported as a skipped harvest (TE-0486)
    expect(r!.text).toContain(`${PRIOR_DIGEST}`);
    expect(r!.text).toContain("prior digest, harvest skipped");
    const priorPath = join(plans, "items", "FA", `${PRIOR_DIGEST}.md`);
    const prior = readFileSync(priorPath, "utf8");
    expect(prior).not.toContain("## Harvest");
    expect(prior).toContain("outcome: an earlier run wrote this memory");

    const failedPath = join(plans, "items", "FA", `${FAILED_DIGEST}.md`);
    expect(readFileSync(failedPath, "utf8")).toBe(
      probeItem(FAILED_DIGEST, FAILED_DIGEST, "prune-model"),
    );
    expect(existsSync(join(plans, "archive", "items", "FA", `${FAILED_DIGEST}.md`))).toBe(false);
  }, 30_000);

  it("ships te-prune as a linkable repo skill inside the size budget", async () => {
    const skillsDir = repoSkillsDir();
    expect(repoSkills(skillsDir)).toContain("te-prune");
    const size = Buffer.byteLength(readFileSync(join(skillsDir, "te-prune", "SKILL.md"), "utf8"));
    expect(size).toBeLessThanOrEqual(5_000);
    const agent = join(home, ".config", "devin", "skills");
    mkdirSync(agent, { recursive: true });
    expect(await skillsCmd(["--install", "--dir", agent], home, skillsDir)).toBe(0);
    expect(await skillsCmd(["--check", "--dir", agent], home, skillsDir)).toBe(0);
  });
});
