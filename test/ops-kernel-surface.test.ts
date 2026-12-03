import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opsProbes } from "../src/daemon/api/opsapi.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import type { WorkspaceRuntime } from "../src/daemon/server/context.js";
import { ObservedStore } from "../src/core/observed/observed.js";
import { loadPack } from "../src/core/pack/index.js";
import { saveProbe, saveProbeObserved, type ProbeResult } from "../src/core/ops/probe.js";

/**
 * TE-0478: the ops surface reads probe state through the kernel observed
 * store while the one-release compatibility file stays readable. A newer
 * observed sighting wins; a newer legacy fixture still answers, so old
 * machine-local data is never stranded by the move.
 */

const tempDirs: string[] = [];

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "te-ops-kernel-surface-"));
  tempDirs.push(home);
  const plansDir = join(home, "plans");
  const workspace = { name: "ws", plansDir };
  return { home, plansDir, workspace };
}

function runtime(workspace: { name: string; plansDir: string }, home: string) {
  const wsr = { ws: workspace } as unknown as WorkspaceRuntime;
  const ctx = { home } as unknown as DaemonCtx;
  return { wsr, ctx };
}

function result(version: string, ts: string): ProbeResult {
  return {
    target: "t1",
    ts,
    ok: true,
    exit_code: 0,
    version,
    output_tail: version,
    by: "test",
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("ops kernel surface (TE-0478)", () => {
  it("reads the target probe from observed state ahead of a stale legacy file", () => {
    const { home, plansDir, workspace } = fixture();
    saveProbe(result("v-legacy", "2026-01-01T00:00:00.000Z"), home);
    const store = new ObservedStore({
      pack: loadPack(undefined, "ops"),
      workspace: workspace.name,
      plansDir,
      home,
    });
    saveProbeObserved(store, result("v-observed", "2026-01-02T00:00:00.000Z"));
    const { wsr, ctx } = runtime(workspace, home);
    expect(opsProbes(wsr, ctx).t1?.version).toBe("v-observed");
  });

  it("still answers a newer legacy fixture result for the compatibility release", () => {
    const { home, plansDir, workspace } = fixture();
    const store = new ObservedStore({
      pack: loadPack(undefined, "ops"),
      workspace: workspace.name,
      plansDir,
      home,
    });
    saveProbeObserved(store, result("v-observed", "2026-01-01T00:00:00.000Z"));
    saveProbe(result("v-legacy", "2026-01-02T00:00:00.000Z"), home);
    const { wsr, ctx } = runtime(workspace, home);
    expect(opsProbes(wsr, ctx).t1?.version).toBe("v-legacy");
  });
});
