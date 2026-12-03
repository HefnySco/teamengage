import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../clock/clock.js";
import { dateFlags } from "../clock/dates.js";
import { loadPack } from "../pack/index.js";
import { JobStore } from "./job.js";
import { Playbook } from "./playbook.js";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "te-job-timeout-"));
  roots.push(root);
  mkdirSync(join(root, "ops"), { recursive: true });
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("step timeout as a Clock gate (TE-0476)", () => {
  it("writes timeout_at at step start, derives timed_out without storing it, and refuses a late post after the sweep", async () => {
    const root = fixture();
    const clock = new FakeClock("2026-01-01T00:00:00.000Z");
    const store = new JobStore(root, join(root, ".teamengage"), "laptop", { clock });
    const playbook = Playbook.parse({
      name: "deploy",
      steps: [{ id: "build", kind: "cmd", run: "make", timeout: "1m" }],
    });
    writeFileSync(join(root, "ops", "deploy.playbook.yaml"), YAML.stringify(playbook));

    let job = await store.start(playbook, { by: "tester" });
    job = await store.startStep(job, playbook, "build", "tester");
    expect(job.steps[0].started).toBe("2026-01-01T00:00:00.000Z");
    expect(job.steps[0].timeout_at).toBe("2026-01-01T00:01:00.000Z");

    const stepPath = join(root, ".teamengage", "ops", "jobs", "laptop", job.id, `build.step.yaml`);
    const node = YAML.parse(readFileSync(stepPath, "utf8")) as Record<string, unknown>;
    expect(node.timeout_at).toBe("2026-01-01T00:01:00.000Z");
    expect(node).not.toHaveProperty("timed_out");
    const pack = loadPack(undefined, "ops");
    expect(dateFlags(pack, node, clock.now())).not.toContain("timed_out");
    clock.set("2026-01-01T00:01:00.001Z");
    expect(dateFlags(pack, node, clock.now())).toContain("timed_out");

    const swept = await store.sweepTimeouts();
    expect(swept).toHaveLength(1);
    expect(swept[0].steps[0].status).toBe("failed");
    expect(swept[0].status).toBe("failed");
    await expect(store.stepResult(swept[0], playbook, "build", { exit_code: 0 }, "tester")).rejects.toMatchObject({
      code: "OPS_STATE",
    });
  });

  it("keeps a live step untouched before its deadline", async () => {
    const root = fixture();
    const clock = new FakeClock("2026-01-01T00:00:00.000Z");
    const store = new JobStore(root, join(root, ".teamengage"), "laptop", { clock });
    const playbook = Playbook.parse({
      name: "deploy",
      steps: [{ id: "build", kind: "cmd", run: "make", timeout: "1m" }],
    });
    writeFileSync(join(root, "ops", "deploy.playbook.yaml"), YAML.stringify(playbook));
    const job = await store.start(playbook, { by: "tester" });
    await store.startStep(job, playbook, "build", "tester");
    clock.advance(30_000);
    expect(await store.sweepTimeouts()).toEqual([]);
  });
});
