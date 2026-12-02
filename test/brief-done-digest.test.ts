import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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
import { DONE_DIGEST_BRIEF_CHARS_BUDGET } from "../src/mcp/format.js";
import { metricsCmd } from "../src/cli/commands/metrics.js";

/** TE-0436 — a done item with a digest is memory; its long record pages only on demand. */

let home: string;
let root: string;
let plans: string;
let daemon: DaemonHandle;

const digestLine = (outcome: string) =>
  `- outcome: ${outcome} · decisions: keep the memory small · files: src/mcp/tools/read.ts · traps: none · proof: npx vitest run test/brief-done-digest.test.ts`;

const itemText = (args: {
  id: string;
  title: string;
  status: string;
  domains?: string[];
  digestOutcome?: string;
  acceptance?: string;
  source?: boolean;
  longMemory?: boolean;
}) => `---
id: ${args.id}
type: task
title: ${args.title}
status: ${args.status}
version: 1
${args.domains?.length ? `domains: [${args.domains.join(", ")}]\n` : ""}${args.source ? `source: tasks/${args.id}.md\n` : ""}---

## Summary
${args.title} summary.

${args.acceptance && !args.source ? `## Acceptance\n${args.acceptance}\n\n` : ""}${args.digestOutcome ? `## Digest\n${digestLine(args.digestOutcome)}\n\n` : ""}${
  args.longMemory
    ? `## Evidence\n${Array.from({ length: 12 }, (_, i) => `- live evidence line ${i + 1} that must stay out of the default brief`).join("\n")}\n\n## Review\n${Array.from({ length: 12 }, (_, i) => `- live review line ${i + 1} that must stay out of the default brief`).join("\n")}\n`
    : ""
}`;

const sourceText = (args: { id: string; title: string; acceptance: string }) => `---
te: ${args.id}
---
# ${args.title}

**Depends on:** nothing
**Touches:** fake_repo: src/**

## Summary
${args.title} summary.

## Acceptance
${args.acceptance}
`;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "te-brief-done-digest-"));
  root = join(home, "ws");
  plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  mkdirSync(join(plans, "archive", "items", "WS"), { recursive: true });
  mkdirSync(join(root, "tasks"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    "name: ws\nprefix: WS\nmode: overlay\npacks: [teamengage]\n",
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0501.md"),
    itemText({
      id: "WS-0501",
      title: "archived digest item",
      status: "done",
      domains: ["flux"],
      digestOutcome: "archived compression outcome",
      acceptance: "- [ ] keep the long memory behind more=history",
      source: true,
      longMemory: true,
    }),
  );
  writeFileSync(
    join(root, "tasks", "WS-0501.md"),
    sourceText({
      id: "WS-0501",
      title: "archived digest item",
      acceptance: "- [ ] keep the long memory behind more=history",
    }),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0502.md"),
    itemText({
      id: "WS-0502",
      title: "live digest item",
      status: "done",
      domains: ["flux"],
      digestOutcome: "live compression outcome",
      acceptance: "- [ ] page the live record before an archive exists",
      source: true,
      longMemory: true,
    }),
  );
  writeFileSync(
    join(root, "tasks", "WS-0502.md"),
    sourceText({
      id: "WS-0502",
      title: "live digest item",
      acceptance: "- [ ] page the live record before an archive exists",
    }),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0503.md"),
    itemText({
      id: "WS-0503",
      title: "legacy done item",
      status: "done",
      acceptance: "- [ ] keep the old brief shape",
    }),
  );
  writeFileSync(
    join(plans, "items", "WS", "WS-0504.md"),
    itemText({
      id: "WS-0504",
      title: "new flux work",
      status: "ready",
      domains: ["flux"],
    }),
  );

  const archivedLines = Array.from({ length: 205 }, (_, i) => `- archived evidence line ${i + 1}`);
  const archivedPositions = Array.from({ length: 205 }, (_, i) => i + 1).join(", ");
  writeFileSync(
    join(plans, "archive", "items", "WS", "WS-0501.md"),
    `---\narchive_of: WS-0501\ncreated_at: 2026-01-05T10:00:00.000Z\npositions:\n  evidence: [${archivedPositions}]\n  review: [1]\n---\n\n# Archive WS-0501\n\n## Evidence\n\n${archivedLines.join("\n")}\n\n## Review\n\n- archived review ending\n`,
  );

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

async function token(): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/hello`, {
    method: "POST",
    body: JSON.stringify({ agent: "digest-brief-reader", model: "reader-model" }),
  });
  return (await res.text()).split("\n")[0].replace(/^token /, "");
}

async function brief(session: string, id: string, extra = ""): Promise<string> {
  const res = await fetch(`${daemon.url}/agent/brief/${id}${extra}`, {
    headers: { "x-te-session": session },
  });
  return res.text();
}

describe("the compressed done-item brief (TE-0436)", () => {
  it("serves identity, digest, acceptance and the history pointer under the budget", async () => {
    const session = await token();
    const text = await brief(session, "WS-0501", "?full=true");
    expect(text.length).toBeLessThan(DONE_DIGEST_BRIEF_CHARS_BUDGET);
    expect(text).toContain('WS-0501 done "archived digest item" v1');
    expect(text).toContain("digest:");
    expect(text).toContain("outcome: archived compression outcome");
    expect(text).toContain("acceptance:");
    expect(text).toContain("keep the long memory behind more=history");
    expect(text).toContain("history: archive/items/WS/WS-0501.md");
    expect(text).not.toContain("live evidence that must stay out");
    expect(text).not.toContain("similar done items");
  });

  it("pages the archived long record with more=history", async () => {
    const session = await token();
    const first = await brief(session, "WS-0501", "?more=history&page=1");
    expect(first).toContain("archive archive/items/WS/WS-0501.md — page 1/2");
    expect(first).toContain("archived evidence line 1");
    expect(first).toContain("archived evidence line 195");
    expect(first).not.toContain("live evidence that must stay out");

    const second = await brief(session, "WS-0501", "?more=history&page=2");
    expect(second).toContain("archive archive/items/WS/WS-0501.md — page 2/2");
    expect(second).toContain("archived evidence line 205");
    expect(second).toContain("archived review ending");
  });

  it("pages the live long record when no archive exists yet", async () => {
    const session = await token();
    const text = await brief(session, "WS-0502", "?more=history&page=1");
    expect(text).toContain("history WS-0502 (no archive yet) — page 1/1");
    expect(text).toContain("live evidence line 1 that must stay out");
    expect(text).toContain("live review line 1 that must stay out");
  });

  it("keeps the old brief shape for a done item with no digest", async () => {
    const session = await token();
    const text = await brief(session, "WS-0503", "?full=true");
    expect(text).toContain("summary: legacy done item summary.");
    expect(text).toContain("acceptance:");
    expect(text).not.toContain("history: archive/items/");
    expect(text).toMatchSnapshot();
  });

  it("uses digest outcomes in similar done-item rows", async () => {
    const session = await token();
    const text = await brief(session, "WS-0504", "?more=similar");
    expect(text).toContain("similar done items");
    expect(text).toContain("WS-0501");
    expect(text).toContain("archived compression outcome");
    expect(text).toContain("live compression outcome");
  });

  it("reports done-item brief characters before and after the digest in metrics", async () => {
    const res = await fetch(`${daemon.url}/api/metrics`, {
      headers: { authorization: `Bearer ${daemon.token}` },
    });
    expect(res.status).toBe(200);
    const metrics = (await res.json()) as {
      done_brief_chars: {
        done_items: number;
        with_digest: number;
        before_chars: number;
        after_chars: number;
        saved_chars: number;
        items: {
          id: string;
          digest: boolean;
          before_chars: number;
          after_chars: number;
        }[];
      };
    };
    const rows = metrics.done_brief_chars;
    expect(rows.done_items).toBe(3);
    expect(rows.with_digest).toBe(2);
    expect(rows.before_chars).toBeGreaterThan(rows.after_chars);
    expect(rows.saved_chars).toBe(rows.before_chars - rows.after_chars);
    const digested = rows.items.find((r) => r.id === "WS-0501");
    const plain = rows.items.find((r) => r.id === "WS-0503");
    expect(digested?.digest).toBe(true);
    expect(digested!.before_chars).toBeGreaterThan(digested!.after_chars);
    expect(plain?.digest).toBe(false);
    expect(plain!.before_chars).toBe(plain!.after_chars);

    let cliText = "";
    const write = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => {
      cliText += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await metricsCmd([], home)).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    expect(cliText).toContain("done brief chars:");
    expect(cliText).toContain("before digest →");
    expect(cliText).toContain("2/3 done items have a digest");
  });
});
