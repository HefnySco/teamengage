import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspace } from "../src/core/config/config.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { registerAgentRoutes } from "../src/agent/http.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { digestCanonical, digestFieldsOf } from "../src/core/files/records.js";

/** TE-0435 — the digest record on a done item. */

let home: string;
let root: string;
let plans: string;
let daemon: DaemonHandle;

const itemText = (id: string, status: string) => `---
id: ${id}
type: task
title: ${id}
status: ${status}
version: 1
submitted_model: coder-model
---

## Summary
x
`;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-digest-record-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(join(plans, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage]\n");
  writeFileSync(join(plans, "items", "WS", "WS-0401.md"), itemText("WS-0401", "done"));
  writeFileSync(join(plans, "items", "WS", "WS-0402.md"), itemText("WS-0402", "in_progress"));
  writeFileSync(join(plans, "items", "WS", "WS-0403.md"), itemText("WS-0403", "done"));
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "t@t"],
    ["config", "user.name", "t"],
  ] as const)
    execFileSync("git", [...args], { cwd: plans });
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
}, 30_000);

afterAll(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

async function agentToken(agent: string, model: string): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/hello`, {
    method: "POST",
    body: JSON.stringify({ agent, model }),
  });
  const text = await res.text();
  return text.split("\n")[0].replace(/^token /, "");
}

async function agentPost(
  token: string,
  tool: string,
  id: string,
  body: Record<string, unknown>,
): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/${tool}/${id}`, {
    method: "POST",
    headers: { "x-te-session": token },
    body: JSON.stringify(body),
  });
  return res.text();
}

async function agentGet(token: string, tool: string, id: string): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/${tool}/${id}`, {
    headers: { "x-te-session": token },
  });
  return res.text();
}

const digestInput = (outcome: string) => ({
  outcome,
  decisions: "kept the digest as one canonical line",
  files: "src/core/files/records.ts; src/mcp/tools/write.ts",
  traps: "a second writer must supersede the first",
  proof: "npx vitest run test/digest-record.test.ts",
});

describe("digest canonical form (TE-0435)", () => {
  it("builds and parses the fixed-order one-line form", () => {
    const input = digestInput("stored the finished memory");
    const { line, warnings } = digestCanonical(input);
    expect(warnings).toEqual([]);
    expect(line).toBe(
      "outcome: stored the finished memory · decisions: kept the digest as one canonical line · files: src/core/files/records.ts; src/mcp/tools/write.ts · traps: a second writer must supersede the first · proof: npx vitest run test/digest-record.test.ts",
    );
    expect(digestFieldsOf(`- ${line} <!-- te:rec x y z k:r -->`)).toEqual(input);
  });

  it("refuses a missing field, a newline and an embedded later key start", () => {
    expect(() => digestCanonical({ ...digestInput("x"), outcome: "" })).toThrow(
      /non-empty outcome/,
    );
    expect(() => digestCanonical({ ...digestInput("x"), files: "a\nb" })).toThrow(/one line/);
    expect(() =>
      digestCanonical({ ...digestInput("x"), outcome: "done · decisions: too early" }),
    ).toThrow(/must not contain/);
  });

  it("warns over the caps without refusing", () => {
    const r = digestCanonical(digestInput("x".repeat(241)));
    expect(r.warnings.join("\n")).toContain("digest outcome is 241 chars");
  });
});

describe("the digest call (TE-0435)", () => {
  it("refuses a digest while no harvest record names the answer", async () => {
    const token = await agentToken("digest-writer-ungated", "reader-model");
    const text = await agentPost(token, "digest", "WS-0403", digestInput("no harvest first"));
    expect(text).toContain("ERROR FORBIDDEN");
    expect(text).toContain("harvest question is unanswered");
    expect(text).toContain("harvest WS-0403");
    const raw = readFileSync(join(plans, "items", "WS", "WS-0403.md"), "utf8");
    expect(raw).not.toContain("## Digest");
  });

  it("stores the harvest record — 'none' is a legal answer — then the digest", async () => {
    const token = await agentToken("digest-writer-ungated", "reader-model");
    const h = await agentPost(token, "harvest", "WS-0403", { answer: "none" });
    expect(h).toContain("harvest WS-0403 recorded: none");
    const raw = readFileSync(join(plans, "items", "WS", "WS-0403.md"), "utf8");
    expect(raw).toContain("## Harvest");
    expect(raw).toContain("- harvest: none");
    expect(raw).toContain("answered the harvest question: none");
    const text = await agentPost(token, "digest", "WS-0403", digestInput("gated digest"));
    expect(text).toContain("digest WS-0403 stored");
  });

  it("refuses a harvest answer on an item that is not done", async () => {
    const token = await agentToken("harvest-writer", "reader-model");
    const text = await agentPost(token, "harvest", "WS-0402", { answer: "none" });
    expect(text).toContain("ERROR INVALID_TRANSITION");
    expect(text).toContain("only a done item takes a harvest answer");
  });

  it("stores the record on a done item and brief shows it", async () => {
    const token = await agentToken("digest-writer-a", "reader-model");
    await agentPost(token, "harvest", "WS-0401", { answer: "lesson:#flux:1" });
    const text = await agentPost(
      token,
      "digest",
      "WS-0401",
      digestInput("shipped the digest memory"),
    );
    expect(text).toContain("digest WS-0401 stored");
    const raw = readFileSync(join(plans, "items", "WS", "WS-0401.md"), "utf8");
    expect(raw).toContain("## Digest");
    expect(raw).toContain("- outcome: shipped the digest memory · decisions:");
    expect(raw).toContain("<!-- te:rec ");

    const brief = await agentGet(token, "brief", "WS-0401");
    expect(brief).toContain("digest:");
    expect(brief).toContain("outcome: shipped the digest memory");
    expect(brief).toContain("proof: npx vitest run test/digest-record.test.ts");
    expect(brief).not.toContain("te:rec");
  });

  it("refuses an item that is not done with the next call", async () => {
    const token = await agentToken("digest-writer-b", "reader-model");
    const text = await agentPost(token, "digest", "WS-0402", digestInput("too early"));
    expect(text).toContain("ERROR INVALID_TRANSITION");
    expect(text).toContain("only a done item takes a digest");
    expect(text).toContain("next: digest WS-0402 after the human accepts it");
  });

  it("refuses the submitter's model", async () => {
    const token = await agentToken("digest-submitter", "coder-model");
    const text = await agentPost(token, "digest", "WS-0401", digestInput("same model"));
    expect(text).toContain("ERROR FORBIDDEN");
    expect(text).toContain("writer must be a different model");
  });

  it("a second digest supersedes the first and why shows both writers", async () => {
    const token = await agentToken("digest-writer-c", "second-reader-model");
    const text = await agentPost(token, "digest", "WS-0401", {
      ...digestInput("shipped the corrected digest memory"),
      proof: "npm test",
    });
    expect(text).toContain("digest WS-0401 superseded the first digest");
    const raw = readFileSync(join(plans, "items", "WS", "WS-0401.md"), "utf8");
    expect(raw).toContain('supersedes "outcome: shipped the digest memory');
    expect(raw).toContain("→ outcome: shipped the corrected digest memory");

    const brief = await agentGet(token, "brief", "WS-0401");
    expect(brief).toContain("outcome: shipped the corrected digest memory");
    expect(brief).not.toContain("outcome: shipped the digest memory ·");
    expect(brief).not.toContain('supersedes "');

    const why = await agentPost(token, "why", "WS-0401", { what: "digest" });
    expect(why).toContain("digest-writer-a@test#");
    expect(why).toContain("digest-writer-c@test#");
    expect(why).toContain("live value");

    const third = await agentToken("digest-writer-d", "third-reader-model");
    await agentPost(third, "digest", "WS-0401", {
      ...digestInput("shipped the final digest memory"),
      proof: "scripts/parity.sh",
    });
    const thirdBrief = await agentGet(third, "brief", "WS-0401");
    expect(thirdBrief).toContain("outcome: shipped the final digest memory");
    const thirdWhy = await agentPost(third, "why", "WS-0401", { what: "digest" });
    expect(thirdWhy).toContain("digest-writer-a@test#");
    expect(thirdWhy).toContain("digest-writer-c@test#");
    expect(thirdWhy).toContain("digest-writer-d@test#");
  });
});

describe("the item page digest (TE-0435)", () => {
  it("renders the digest card above the folded agent detail", () => {
    const source = readFileSync(join(process.cwd(), "web", "app.js"), "utf8");
    expect(source).toContain("const DigestCard");
    expect(source.indexOf("<${DigestCard}")).toBeGreaterThan(-1);
    expect(source.indexOf("<${DigestCard}")).toBeLessThan(source.indexOf("<b>agent detail</b>"));
  });
});
