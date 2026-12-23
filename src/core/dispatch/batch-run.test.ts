import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDaemonDeps } from "../../cli/client.js";
import { runCmd } from "../../cli/commands/run.js";
import { BatchBook } from "../../daemon/batch/batches.js";
import { registerApiRoutes } from "../../daemon/api/api.js";
import { EventBus } from "../../daemon/api/events.js";
import type { DaemonCtx, WorkspaceRuntime } from "../../daemon/server/context.js";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import { SessionRegistry } from "../../daemon/sessions/sessions.js";
import { PlansStore } from "../../daemon/store/store.js";
import { SYSTEM_CLOCK } from "../clock/clock.js";
import { resolveWorkspace } from "../config/config.js";

async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; text: string }> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown) => (chunks.push(String(chunk)), true)) as typeof process.stdout.write;
  try {
    return { code: await fn(), text: chunks.join("") };
  } finally {
    process.stdout.write = original;
  }
}

function writeItem(plans: string, id: string, status = "ready"): void {
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "items", "WS", `${id}.md`),
    `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ${status}\nversion: 1\n---\n\n## Summary\nx\n`,
  );
}

async function makeRuntime(home: string, config = ""): Promise<WorkspaceRuntime & { root: string; plans: string }> {
  const root = join(home, "wsroot");
  const plans = join(root, ".teamengage");
  mkdirSync(join(plans, "items", "WS"), { recursive: true });
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: ., worktree: false }\n${config}`,
  );
  writeItem(plans, "WS-0001");
  writeItem(plans, "WS-0002");
  execFileSync("git", ["init", "-b", "main"], { cwd: plans });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans });
  execFileSync("git", ["config", "user.name", "t"], { cwd: plans });
  execFileSync("git", ["add", "-A"], { cwd: plans });
  execFileSync("git", ["commit", "-m", "init"], { cwd: plans });
  const ws = resolveWorkspace(root, { home });
  const store = new PlansStore(ws, "test");
  await store.init();
  return { ws, store, root, plans };
}

function writeMachineConfig(home: string, workspaceRoot?: string): void {
  mkdirSync(join(home, ".teamengage"), { recursive: true });
  writeFileSync(join(home, ".teamengage", "machine.yaml"), 'name: test\nrun:\n  coder: "echo"\n');
  if (workspaceRoot) {
    writeFileSync(join(home, ".teamengage", "workspaces.yaml"), `workspaces:\n  ws:\n    root: ${workspaceRoot}\n`);
  }
}

function openSeedBatch(plans: string, id = "WS-0001"): string {
  const book = new BatchBook(plans, SYSTEM_CLOCK);
  const batch = book.propose(
    {
      seeds: [{ id, reason: "tonight" }],
      end_rules: { on_empty: true },
    },
    { session: "test", machine: "test" },
  );
  book.confirm(batch.id, { session: "human", machine: "test" });
  return batch.id;
}

describe("batch membership in te run and the steward preview (TEO-0017)", () => {
  it("/api/items rows carry batch membership into te run, and the mandate preview matches batch:", async () => {
    const home = mkdtempSync(join(tmpdir(), "te-batch-run-api-"));
    const sessions = new SessionRegistry("test");
    const oldRunning = ensureDaemonDeps.runningDaemon;
    let handle: DaemonHandle | undefined;
    try {
      const wsr = await makeRuntime(home, 'dispatch:\n  enabled: false\n  filter: "batch:"\n');
      writeMachineConfig(home);
      const batchId = openSeedBatch(wsr.ws.plansDir);
      const ctx: DaemonCtx = {
        home,
        machine: "test",
        workspaces: new Map([["ws", wsr]]),
        sessions,
        bus: new EventBus(),
        dispatchers: new Map(),
      };
      handle = await startDaemon({
        home,
        port: 0,
        health: () => ({ machine: "test", workspaces: ["ws"] }),
        register: async (app) => {
          registerApiRoutes(app, ctx);
        },
      });
      const live = handle;
      ensureDaemonDeps.runningDaemon = async () => ({
        pid: process.pid,
        port: live.port,
        token: live.token,
        started: new Date().toISOString(),
      });

      const rowsAnswer = await fetch(`${live.url}/api/items?ws=ws`, {
        headers: { authorization: `Bearer ${live.token}` },
      });
      expect(rowsAnswer.status).toBe(200);
      const rows = (await rowsAnswer.json()) as Array<{
        id: string;
        batch_membership?: { open_kind?: string; batches?: string[] };
      }>;
      expect(rows.find((row) => row.id === "WS-0001")?.batch_membership).toEqual({
        open_kind: "seed",
        batches: [batchId],
      });
      expect(rows.find((row) => row.id === "WS-0002")?.batch_membership).toBeUndefined();

      const out = await captureStdout(() => runCmd(["--dry-run", "--filter", "-batch:"], home));
      expect(out.code).toBe(0);
      expect(out.text).toContain('would work WS-0002 "WS-0002"');
      expect(out.text).not.toContain('would work WS-0001 "WS-0001"');

      const previewAnswer = await fetch(
        `${live.url}/api/mandates/preview?ws=ws&scope=${encodeURIComponent("batch:")}`,
        { headers: { authorization: `Bearer ${live.token}` } },
      );
      expect(previewAnswer.status).toBe(200);
      const preview = (await previewAnswer.json()) as {
        count: number;
        ids: string[];
        warnings: Array<{ kind: string }>;
      };
      expect(preview.count).toBe(1);
      expect(preview.ids).toEqual(["WS-0001"]);
      expect(preview.warnings.map((warning) => warning.kind)).not.toContain("dispatch_filter");
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      if (handle) await handle.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);

  it("an offline dry run fills batch membership from BatchBook, so -batch: removes the members", async () => {
    const home = mkdtempSync(join(tmpdir(), "te-batch-run-offline-"));
    const oldRunning = ensureDaemonDeps.runningDaemon;
    try {
      const wsr = await makeRuntime(home);
      writeMachineConfig(home, wsr.root);
      openSeedBatch(wsr.ws.plansDir);
      ensureDaemonDeps.runningDaemon = async () => undefined;

      const out = await captureStdout(() => runCmd(["--dry-run", "--filter", "-batch:"], home));
      expect(out.code).toBe(0);
      expect(out.text).toContain("no daemon was running");
      expect(out.text).toContain('would work WS-0002 "WS-0002"');
      expect(out.text).not.toContain('would work WS-0001 "WS-0001"');
    } finally {
      ensureDaemonDeps.runningDaemon = oldRunning;
      rmSync(home, { recursive: true, force: true });
    }
  }, 30_000);
});
