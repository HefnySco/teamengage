import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { JobStore } from "./job.js";
import { Playbook } from "./playbook.js";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "te-rollback-"));
  roots.push(root);
  const teDir = join(root, ".teamengage");
  mkdirSync(join(root, "ops"), { recursive: true });
  mkdirSync(teDir, { recursive: true });
  writeFileSync(
    join(teDir, "workspace.yaml"),
    YAML.stringify({ name: "test", prefix: "TS", targets: { box: { machine: "cloud" } } }),
  );
  return { root, teDir };
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function failedSource(store: JobStore, root: string) {
  const playbook = Playbook.parse({
    name: "deploy",
    target: "box",
    version_from: "first",
    steps: [
      { id: "first", kind: "cmd", run: "one", rollback: "undo one" },
      { id: "second", kind: "cmd", run: "two" },
      { id: "third", kind: "cmd", run: "three" },
    ],
  });
  writeFileSync(join(root, "ops", "deploy.playbook.yaml"), YAML.stringify(playbook));
  let job = await store.start(playbook, { by: "tester" });
  job = await store.stepResult(job, playbook, "first", { exit_code: 0 }, "tester");
  job = await store.stepResult(job, playbook, "second", { exit_code: 0 }, "tester");
  job = await store.stepResult(job, playbook, "third", { exit_code: 1 }, "tester");
  expect(job.status).toBe("failed");
  return { playbook, job };
}

describe("rollback parity (TE-0476)", () => {
  it("reverses passed steps, skips a missing rollback command, transfers the lease and refuses a second rollback", async () => {
    const { root, teDir } = fixture();
    const store = new JobStore(root, teDir, "laptop");
    const { playbook, job: source } = await failedSource(store, root);

    const rollback = await store.startRollback(source, playbook, { by: "tester" });
    expect(rollback.steps.map((s) => s.id)).toEqual(["second", "first"]);
    expect(rollback.steps[0]).toMatchObject({ status: "skipped", reason: "no rollback command" });
    expect(rollback.steps[1].status).toBe("pending");
    expect(rollback.step_specs?.map((s) => [s.id, s.run])).toEqual([
      ["second", "true"],
      ["first", "undo one"],
    ]);
    expect(rollback.rollback_of).toBe(source.id);
    expect(store.load(source.id)?.rollback_job).toBe(rollback.id);

    const locks = readdirSync(join(teDir, "ops", "locks", "box"));
    expect(locks).toEqual([`${rollback.id}.yaml`]);
    expect(YAML.parse(readFileSync(join(teDir, "ops", "locks", "box", locks[0]), "utf8"))).toMatchObject({
      job: rollback.id,
      target: "box",
    });

    await expect(store.startRollback(store.load(source.id)!, playbook, { by: "tester" })).rejects.toMatchObject({
      code: "OPS_STATE",
    });
  });

  it("a rollback job never writes a deployed version", async () => {
    const { root, teDir } = fixture();
    const store = new JobStore(root, teDir, "laptop");
    const { playbook, job: source } = await failedSource(store, root);
    const rollback = await store.startRollback(source, playbook, { by: "tester" });
    const done = await store.stepResult(rollback, playbook, "first", { exit_code: 0, output: "v9.9.9\n" }, "tester");
    expect(done.status).toBe("succeeded");
    expect(done.version).toBeUndefined();
  });
});
