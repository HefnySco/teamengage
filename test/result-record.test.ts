import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { lastGoodBuild, readResultRecords } from "../src/core/verify/results.js";
import { verifyCmd } from "../src/cli/commands/verify.js";
import { whyCmd } from "../src/cli/commands/read.js";

/** TE-0443 — the app result record: write, proof refusal, fold, why and the te verify writer. */

let home: string;
let root: string;
let plans: string;
let repo: string;
let daemon: DaemonHandle;
let api: (path: string, init?: RequestInit) => Promise<Response>;

const itemText = (id: string, checks: Record<string, unknown>[]) => `---
id: ${id}
type: task
title: ${id}
status: ready
version: 1
targets: ["@self:src/a.ts"]
---

## Summary
x

## Checks
${YAML.stringify(checks)}`;

async function capture(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  try {
    return { code: await fn(), text: lines.join("\n") };
  } finally {
    console.log = orig;
  }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-result-record-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  repo = join(home, "repo");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\npacks: [teamengage, ops, apps]\nresources:\n  self: { kind: git, path: ${JSON.stringify(repo)} }\n`,
  );
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "apps", "selfapp.app.md"),
    "---\nid: selfapp\ntitle: self app\nstatus: active\nkind: server\nrepo: self\nbuild: ./build.sh\n---\n\nthe app\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0301.md"),
    itemText("WS-0301", [
      { name: "smoke", repo: "self", run: "echo ok", machine: "pi4", app: "selfapp", artifact_hash: "hash-v1" },
    ]),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0302.md"),
    itemText("WS-0302", [
      { name: "failing", repo: "self", run: "echo bad; exit 1", machine: "pi4", app: "selfapp", artifact_hash: "hash-v2" },
    ]),
  );
  for (const [cwd, args] of [
    [plans, ["init", "-b", "main"]],
    [plans, ["config", "user.email", "t@t"]],
    [plans, ["config", "user.name", "t"]],
    [repo, ["init", "-b", "main"]],
    [repo, ["config", "user.email", "t@t"]],
    [repo, ["config", "user.name", "t"]],
  ] as const) execFileSync("git", [...args], { cwd });
  writeFileSync(join(repo, "a.txt"), "one\n");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });

  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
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
    register: (app) => {
      registerApiRoutes(app, ctx);
      registerAgentRoutes(app, ctx);
    },
  });
  api = (path, init = {}) =>
    fetch(`${daemon.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon.token}`, ...(init.headers ?? {}) },
    });
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

async function agentToken(): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/hello`, {
    method: "POST",
    body: JSON.stringify({ agent: "result-test" }),
  });
  const text = await res.text();
  return text.split("\n")[0].replace(/^token /, "");
}

async function agentCall(token: string, tool: string, id: string, body: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/${tool}/${id}`, {
    method: "POST",
    headers: { "x-te-session": token },
    body: JSON.stringify(body),
  });
  return res.text();
}

const resultLines = () =>
  readFileSync(join(plans, "results", "selfapp.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

describe("the result call (TE-0443)", () => {
  it("stores works with artifact hash, proof, provenance and the source item in one call", async () => {
    const token = await agentToken();
    const text = await agentCall(token, "result", "selfapp", {
      machine: "pi4",
      artifact_hash: "hash-direct",
      verdict: "works",
      proof: "verify:WS-0301",
    });
    expect(text).toContain("result selfapp works on pi4");
    const rows = resultLines();
    const row = rows.find((r) => r.artifact_hash === "hash-direct")!;
    expect(row).toMatchObject({
      verdict: "works",
      machine: "pi4",
      artifact_hash: "hash-direct",
      proof: "verify:WS-0301",
      basis: { kind: "item", ref: "WS-0301" },
    });
    expect(row.actor.session).toContain("result-test@test#");
    expect(row.at).toBeTruthy();
  });

  it("refuses a missing proof and names the next call", async () => {
    const token = await agentToken();
    const text = await agentCall(token, "result", "selfapp", {
      machine: "pi4",
      artifact_hash: "hash-no-proof",
      verdict: "fails",
      item: "WS-0301",
    });
    expect(text).toContain("ERROR INVALID: a result needs proof");
    expect(text).toContain("next: result selfapp");
    expect(text).toContain('proof:"verify:<ID>"');
    expect(resultLines().some((r) => r.artifact_hash === "hash-no-proof")).toBe(false);
  });
});

describe("the result fold (TE-0443)", () => {
  it("the newest live works result is the last good build for the app and machine", async () => {
    const dir = join(plans, "results");
    mkdirSync(dir, { recursive: true });
    const rows = [
      { at: "2026-01-01T10:00:00Z", actor: { session: "a@test#1", machine: "test" }, basis: { kind: "item", ref: "WS-0301" }, verdict: "works", machine: "pi4", artifact_hash: "hash-a", proof: "verify:WS-0301" },
      { at: "2026-01-01T10:01:00Z", actor: { session: "a@test#1", machine: "test" }, basis: { kind: "item", ref: "WS-0301" }, verdict: "fails", machine: "pi4", artifact_hash: "hash-a", proof: "job:test-0001" },
      { at: "2026-01-01T09:00:00Z", actor: { session: "b@test#2", machine: "test" }, basis: { kind: "item", ref: "WS-0301" }, verdict: "works", machine: "pi4", artifact_hash: "hash-b", proof: "job:test-0002" },
    ];
    writeFileSync(join(dir, "selfapp.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const ws = resolveWorkspace(root, { home });
    const store = new PlansStore(ws, "test");
    await store.init();
    const node = store.idx.get("selfapp")!;
    const records = await readResultRecords(plans, store.idx, node);
    const first = records.find((r) => r.fields.artifact_hash === "hash-a" && r.fields.verdict === "works")!;
    const second = records.find((r) => r.fields.artifact_hash === "hash-a" && r.fields.verdict === "fails")!;
    expect(first.fields.superseded).toBe(true);
    expect(first.fields.superseded_by).toBe(second.id);
    expect(second.fields.superseded).not.toBe(true);
    expect(records.some((r) => r.fields.artifact_hash === "hash-b")).toBe(true);
    expect(lastGoodBuild(records, "pi4")).toBe("hash-b");
  });

  it("a fails result for the other build supersedes it and leaves no last good build", async () => {
    const token = await agentToken();
    await agentCall(token, "result", "selfapp", {
      machine: "pi4",
      artifact_hash: "hash-b",
      verdict: "fails",
      proof: "job:test-0003",
      item: "WS-0301",
    });
    const ws = resolveWorkspace(root, { home });
    const store = new PlansStore(ws, "test");
    await store.init();
    const records = await readResultRecords(plans, store.idx, store.idx.get("selfapp")!);
    const goodWorks = records.find((r) => r.fields.artifact_hash === "hash-b" && r.fields.verdict === "works")!;
    expect(goodWorks.fields.superseded).toBe(true);
    expect(lastGoodBuild(records, "pi4")).toBeUndefined();
  });
});

describe("why on a result (TE-0443)", () => {
  it("shows who wrote the result, the proof basis and its supersede state; both records stay readable", async () => {
    const latest = await api(`/api/why?id=selfapp&what=${encodeURIComponent("result")}`);
    expect(latest.status).toBe(200);
    const body = (await latest.json()) as { lines: string[] };
    expect(body.lines[0]).toContain("fails on pi4");
    expect(body.lines[0]).toContain("proof job:test-0003");
    expect(body.lines[0]).toContain("by result-test@test#");
    expect(body.lines[1]).toBe("basis: item WS-0301");

    const first = await api(`/api/why?id=selfapp&what=${encodeURIComponent("result:1")}`);
    const older = (await first.json()) as { lines: string[] };
    expect(older.lines[0]).toContain("works on pi4");
    expect(older.lines[0]).toContain("superseded by result:2");
    expect(older.lines[1]).toBe("basis: item WS-0301");
  });

  it("te why prints the result writer, basis and supersede state", async () => {
    const chunks: string[] = [];
    const orig = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    let code = 0;
    try {
      code = await whyCmd(["selfapp", "result:3"], home);
    } finally {
      process.stdout.write = orig;
    }
    const text = chunks.join("");
    expect(code).toBe(0);
    expect(text).toContain("works on pi4");
    expect(text).toContain("by b@test#2");
    expect(text).toContain("superseded by result:4");
    expect(text).toContain("basis: item WS-0301");
  });
});

describe("te verify writes the result stream (TE-0443)", () => {
  it("a passing check naming a machine stores a works result with verify:<ID> as proof", async () => {
    const before = resultLines().length;
    const run = await capture(() => verifyCmd(["WS-0301"], home));
    expect(run.code).toBe(0);
    expect(run.text).toContain("smoke: passed");
    const rows = resultLines();
    expect(rows.length).toBe(before + 1);
    const row = rows.at(-1)!;
    expect(row).toMatchObject({
      verdict: "works",
      machine: "pi4",
      artifact_hash: "hash-v1",
      proof: "verify:WS-0301",
      basis: { kind: "item", ref: "WS-0301" },
    });
  });

  it("a failing check naming a machine stores a fails result with the same proof", async () => {
    const run = await capture(() => verifyCmd(["WS-0302"], home));
    expect(run.code).toBe(1);
    expect(run.text).toContain("failing: not passed");
    const row = resultLines().at(-1)!;
    expect(row).toMatchObject({
      verdict: "fails",
      machine: "pi4",
      artifact_hash: "hash-v2",
      proof: "verify:WS-0302",
      basis: { kind: "item", ref: "WS-0302" },
    });
  });
});
