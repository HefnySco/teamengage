import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { statusCmd } from "../src/cli/commands/read.js";

/**
 * TE-0457 — attention surfacing. The API test uses a workspace pack so the
 * kernel stays generic; the UI test is a source check because jsdom is not a
 * dependency.
 */

const PACK_YAML = `name: datepack
version: 0.0.1
phases: [ready, in_review, done]
statuses:
  - {id: ready, phase: ready}
  - {id: in_review, phase: in_review}
  - {id: done, phase: done, terminal: true}
turn: {human: [ready, in_review], agent: [done]}
actors: [agent, human]
types:
  - {id: task, claimable: true}
transitions:
  - {action: complete, from: [ready], to: done, by: human}
  - {action: accept, from: [in_review], to: done, by: human}
fields:
  id: {kind: string}
  type: {kind: enum, values_ref: types}
  title: {kind: string}
  status: {kind: enum, values_ref: statuses, default: ready}
  due:
    kind: date
    optional: true
    drives:
      flags:
        due_soon: -1d
        due_now: {offset: 0d, attention: true}
`;

let home: string;
let root: string;
let plans: string;
let codeRepo: string;
let store: PlansStore;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

const item = (id: string, extra = "", status = "ready") =>
  `---\nid: ${id}\ntype: task\ntitle: ${id} title\nstatus: ${status}\nversion: 1\n${extra}---\n\n## Summary\n${id}\n`;

function writeItem(id: string, extra = "", status = "ready"): string {
  const path = join(plans, "items", "WS", `${id}.md`);
  writeFileSync(path, item(id, extra, status));
  return path;
}

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const origLog = console.log;
  const origWrite = process.stdout.write.bind(process.stdout);
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  process.stdout.write = ((c: unknown) => (lines.push(String(c)), true)) as typeof process.stdout.write;
  try {
    const code = await fn();
    return { code, text: lines.join("\n") };
  } finally {
    console.log = origLog;
    process.stdout.write = origWrite as typeof process.stdout.write;
  }
}

beforeAll(async () => {
  delete process.env.TE_SESSION;
  home = mkdtempSync(join(tmpdir(), "te-attention-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  codeRepo = join(root, "code");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(root, "packs", "datepack"), { recursive: true });
  mkdirSync(codeRepo, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: codeRepo });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: codeRepo });
  execFileSync("git", ["config", "user.name", "t"], { cwd: codeRepo });
  writeFileSync(join(codeRepo, "latch.md"), "base latch\n");
  execFileSync("git", ["add", "-A"], { cwd: codeRepo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: codeRepo });
  writeFileSync(join(root, "packs", "datepack", "pack.yaml"), PACK_YAML);
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\npacks: [datepack]\nresources:\n  code: { kind: git, path: ${codeRepo}, base: main }\n`,
  );
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  store = new PlansStore(ws, "test");
  await store.init();
  const ctx: DaemonCtx = {
    home,
    machine: "test",
    workspaces: new Map([["ws", { ws, store }]]),
    sessions: new SessionRegistry("test"),
    bus: new EventBus(),
  };
  daemon = await startDaemon({
    home,
    register: (app) => registerApiRoutes(app, ctx),
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
});

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

describe("attention in the human inbox (TE-0457)", () => {
  it("lists an armed attention flag, hides archived items, and clears with the date", async () => {
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const future = new Date(Date.now() + 86_400_000).toISOString();
    const activePath = writeItem("WS-0001", `due: ${past}\n`);
    writeItem("WS-0002", `due: ${past}\narchived: true\n`);
    await store.idx.upsertFile(activePath);
    await store.idx.upsertFile(join(plans, "items", "WS", "WS-0002.md"));

    const inbox = async () =>
      (await (await api("/api/inbox")).json()) as {
        attention?: Array<{ id: string; flag: string; field: string; date: string }>;
      };
    let data = await inbox();
    expect(data.attention).toEqual([{ id: "WS-0001", flag: "due_now", field: "due", date: past, type: "task" }]);

    const status = await capture(() => statusCmd([], home));
    expect(status.code).toBe(0);
    expect(status.text).toContain("attention: 1");

    writeItem("WS-0001");
    await store.idx.upsertFile(activePath);
    data = await inbox();
    expect(data.attention ?? []).toEqual([]);

    writeItem("WS-0001", `due: ${past}\n`);
    await store.idx.upsertFile(activePath);
    data = await inbox();
    expect(data.attention).toEqual([{ id: "WS-0001", flag: "due_now", field: "due", date: past, type: "task" }]);

    writeItem("WS-0001", `due: ${future}\n`);
    await store.idx.upsertFile(activePath);
    data = await inbox();
    expect(data.attention ?? []).toEqual([]);
  });


  it("decision cards expose the choice, the objection, and the real accept effect", async () => {
    const now = new Date().toISOString();
    const questionPath = writeItem(
      "WS-0100",
      `question:
  text: Pour the keel in one pour or two?
  context: Two pours cost one extra day but halve the scrap risk.
  asked_by: coder@test#1
  asked_at: ${now}
`,
    );
    const mergePath = writeItem(
      "WS-0101",
      `targets: ["@code:latch.md"]
ai_review:
  verdict: issues
  reviewed_by: reviewer@test#1
  reviewed_at: ${now}
  summary: The latch test is missing.
  ask_human:
    problem: No test proves that the latch stays shut in a seaway.
    recommendation: send it back
`,
      "in_review",
    );
    const recordPath = writeItem(
      "WS-0102",
      `ai_review:
  verdict: ok
  reviewed_by: reviewer@test#1
  reviewed_at: ${now}
`,
      "in_review",
    );
    await store.idx.upsertFile(questionPath);
    await store.idx.upsertFile(mergePath);
    await store.idx.upsertFile(recordPath);

    const worktree = join(root, "wt-0101");
    execFileSync("git", ["worktree", "add", "-b", "te/WS-0101-coder", worktree, "main"], { cwd: codeRepo });
    writeFileSync(join(worktree, "latch.md"), "latched\n");
    execFileSync("git", ["add", "-A"], { cwd: worktree });
    execFileSync("git", ["commit", "-m", "latch work"], { cwd: worktree });
    store.idx.setClaim({
      item: "WS-0101",
      holder: "coder@test#1",
      actor: "agent",
      machine: "test",
      targets: ["@code:latch.md"],
      claimed_at: now,
      last_seen: now,
      paths: { code: worktree },
    });

    const data = (await (await api("/api/inbox")).json()) as {
      cards?: Array<{
        id: string;
        kind: string;
        decision?: string;
        recommendation?: string;
        objection?: string;
        effect?: string;
        action_label?: string;
        accept_label?: string;
        acceptance?: { mode?: string; resources?: string[]; delivered?: string[] };
      }>;
    };
    const card = (kind: string, id: string) => data.cards?.find((c) => c.kind === kind && c.id === id);

    const question = card("question", "WS-0100");
    expect(question?.decision).toBe("Pour the keel in one pour or two?");
    expect(question?.recommendation).toBe("no advice yet");
    expect(question?.objection).toBe("Two pours cost one extra day but halve the scrap risk.");

    const mergeable = card("review", "WS-0101");
    expect(mergeable?.objection).toBe("No test proves that the latch stays shut in a seaway.");
    expect(mergeable?.reason).toBe("The latch test is missing.");
    expect(mergeable?.acceptance?.mode).toBe("merge");
    expect(mergeable?.acceptance?.resources).toEqual(["code"]);
    expect(mergeable?.accept_label).toBe("accept + merge");
    expect(mergeable?.effect).toContain("accept merges code locally");
    expect(mergeable?.effect).toContain("accept does not push");

    const recordOnly = card("review", "WS-0102");
    expect(recordOnly?.acceptance?.mode).toBe("record");
    expect(recordOnly?.accept_label).toBe("accept");
    expect(recordOnly?.action_label).toBe("accept");
    expect(recordOnly?.effect).toContain("no merge is recorded");
    expect(recordOnly?.effect).toContain("accept does not push");
    expect(recordOnly?.effect).not.toBe(mergeable?.effect);

    // A branch with work is not enough: accept preflights a real merge-tree.
    // When the base moved onto the same line, the card must not promise a merge.
    const conflictPath = writeItem(
      "WS-0103",
      `targets: ["@code:latch.md"]
ai_review:
  verdict: ok
  reviewed_by: reviewer@test#1
  reviewed_at: ${now}
`,
      "in_review",
    );
    await store.idx.upsertFile(conflictPath);
    const conflictWorktree = join(root, "wt-0103");
    execFileSync("git", ["worktree", "add", "-b", "te/WS-0103-coder", conflictWorktree, "main"], { cwd: codeRepo });
    writeFileSync(join(conflictWorktree, "latch.md"), "branch latch\n");
    execFileSync("git", ["add", "-A"], { cwd: conflictWorktree });
    execFileSync("git", ["commit", "-m", "branch latch"], { cwd: conflictWorktree });
    writeFileSync(join(codeRepo, "latch.md"), "base moved\n");
    execFileSync("git", ["commit", "-am", "move base latch"], { cwd: codeRepo });

    const later = (await (await api("/api/inbox")).json()) as {
      cards?: Array<{ id: string; kind: string; effect?: string; acceptance?: { mode?: string; resources?: string[] } }>;
    };
    const blocked = later.cards?.find((c) => c.kind === "review" && c.id === "WS-0103");
    expect(blocked?.acceptance?.mode).toBe("blocked");
    expect(blocked?.acceptance?.resources).toEqual(["code"]);
    expect(blocked?.effect).toContain("merge of code is blocked");
    expect(blocked?.effect).toContain("accept does not push");
  });

  it("the web inbox source renders the attention card and counts it", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const app = readFileSync(join(here, "..", "web", "app.js"), "utf8");
    const start = app.indexOf("const Inbox = ");
    const end = app.indexOf("// ---- Board", start);
    const inbox = app.slice(start, end);
    expect(inbox).toContain('key: "attention"');
    expect(inbox).toContain('label: "Attention"');
    expect(inbox).toContain("itemRow(\n          x.id,");
    expect(inbox).toContain("x.flag");
    expect(inbox).toContain("x.field");
    expect(inbox).toContain("x.date");
    expect(app).toContain('"reviews", "attention", "drop_flags"');
  });
});
