import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import { JobStore, sha256Text } from "./job.js";
import { Playbook } from "./playbook.js";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "te-exec-parity-"));
  roots.push(root);
  mkdirSync(join(root, "ops"), { recursive: true });
  return { root, teDir: join(root, ".teamengage") };
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("execution output parity (TE-0476)", () => {
  it("stores the same 100-line tail and sha256 of the full masked output", async () => {
    const { root, teDir } = fixture();
    const playbook = Playbook.parse({ name: "deploy", steps: [{ id: "build", kind: "cmd", run: "make" }] });
    writeFileSync(join(root, "ops", "deploy.playbook.yaml"), YAML.stringify(playbook));
    const store = new JobStore(root, teDir, "laptop");
    const job = await store.start(playbook, { by: "tester" });
    const output = Array.from({ length: 105 }, (_, i) => `line-${i + 1}`).join("\n");
    const done = await store.stepResult(job, playbook, "build", { exit_code: 0, output }, "tester");
    const tail = done.steps[0].output_tail ?? "";
    expect(tail.split("\n")).toHaveLength(100);
    expect(tail.startsWith("line-6")).toBe(true);
    expect(tail.endsWith("line-105")).toBe(true);
    expect(done.steps[0].output_sha256).toBe(sha256Text(output));
  });
});
