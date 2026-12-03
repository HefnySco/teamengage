import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPack } from "../pack/index.js";
import { MemoryWorkNodeStore, WorkNodeEffects, type WorkNode } from "./work.js";
import { YamlWorkNodeStore } from "../files/worknodes.js";
import { FakeClock } from "../clock/clock.js";

const pack = loadPack(undefined, "ops");
const actor = { kind: "agent", session: "agent@laptop#test", machine: "laptop" };

function fixture() {
  const store = new MemoryWorkNodeStore();
  const effects = new WorkNodeEffects(pack, store);
  const playbook: WorkNode = {
    id: "deploy",
    type: "playbook",
    status: "active",
    name: "deploy",
    sha256: "a".repeat(64),
    steps: [],
  };
  store.write(playbook);
  return { store, effects, playbook };
}

describe("generic work-node effects executor (TE-0475)", () => {
  it("creates a node, ordered children and a pinned relation edge", () => {
    const { store, effects } = fixture();
    const job = effects.createNode({
      type: "job",
      id: "laptop-0001",
      fields: { machine: "laptop", target: "cloud", started: { ts: "t", by: "a" } },
    });
    expect(job.status).toBe("draft");
    const steps = effects.createOrderedChildren(job, "has_steps", "step", [
      {
        id: "laptop-0001-build",
        fields: { job: "laptop-0001", machine: "laptop", step: "build", kind: "cmd", run: "make" },
      },
      {
        id: "laptop-0001-review",
        fields: { job: "laptop-0001", machine: "laptop", step: "review", kind: "gate", instruction: "look" },
      },
    ]);
    expect(steps.map((s) => s.status)).toEqual(["pending", "pending"]);
    expect(store.read("laptop-0001")?.steps).toEqual(["laptop-0001-build", "laptop-0001-review"]);

    const edged = effects.writeRelationEdge({
      node: store.read("laptop-0001")!,
      relation: "instance_of",
      to: "deploy",
    });
    expect(edged.playbook).toEqual({ to: "deploy", sha256: "a".repeat(64) });
  });

  it("fires pack transitions chosen by conditions across the ordered relation", () => {
    const { store, effects } = fixture();
    const job = effects.createNode({
      type: "job",
      id: "laptop-0002",
      fields: { machine: "laptop", target: "cloud", started: { ts: "t", by: "a" } },
    });
    effects.createOrderedChildren(job, "has_steps", "step", [
      { id: "laptop-0002-build", fields: { job: "laptop-0002", machine: "laptop", step: "build", kind: "cmd" } },
    ]);
    const running = effects.fire({ node: store.read("laptop-0002")!, action: "start", actor });
    expect(running.status).toBe("running");

    const waitingJob = effects.createNode({
      type: "job",
      id: "laptop-0003",
      fields: { machine: "laptop", target: "cloud", started: { ts: "t", by: "a" } },
    });
    effects.createOrderedChildren(waitingJob, "has_steps", "step", [
      { id: "laptop-0003-review", fields: { job: "laptop-0003", machine: "laptop", step: "review", kind: "agent" } },
    ]);
    const waiting = effects.fire({ node: store.read("laptop-0003")!, action: "start", actor });
    expect(waiting.status).toBe("waiting");
  });

  it("evaluates actor, writer-machine and across-field condition subjects", () => {
    const { store, effects } = fixture();
    const job = effects.createNode({
      type: "job",
      id: "laptop-0004",
      fields: { machine: "laptop", target: "cloud", started: { ts: "t", by: "a" } },
    });
    effects.createOrderedChildren(job, "has_steps", "step", [
      {
        id: "laptop-0004-extra",
        fields: { job: "laptop-0004", machine: "laptop", step: "extra", kind: "cmd", optional: true },
      },
    ]);
    const current = store.read("laptop-0004")!;
    expect(effects.admits(current, "skip_step", actor)).toBe(false); // still draft — the gate is correct
    const started = effects.fire({ node: current, action: "start", actor });
    expect(effects.admits(started, "skip_step", actor)).toBe(true);
    expect(effects.admits(started, "skip_step", { ...actor, machine: "other" })).toBe(false);
  });

  it("evaluates a date-driven timeout flag on the Clock when it fires the pack transition", () => {
    const clock = new FakeClock("2026-01-01T00:00:00.000Z");
    const store = new MemoryWorkNodeStore();
    const effects = new WorkNodeEffects(pack, store, clock);
    store.write({
      id: "laptop-0006-build",
      type: "step",
      status: "running",
      job: "laptop-0006",
      machine: "laptop",
      step: "build",
      kind: "cmd",
      timeout_at: "2026-01-01T00:01:00.000Z",
    });
    const daemon = { kind: "daemon", session: "daemon", machine: "laptop" };
    expect(effects.admits(store.read("laptop-0006-build")!, "timeout", daemon)).toBe(false);
    clock.set("2026-01-01T00:01:00.001Z");
    const timed = effects.fire({ node: store.read("laptop-0006-build")!, action: "timeout", actor: daemon });
    expect(timed.status).toBe("failed");
    expect(store.read("laptop-0006-build")).not.toHaveProperty("timed_out");
  });

  it("writes fields and appends records through the same pack-driven seam", async () => {
    const { store, effects } = fixture();
    const job = effects.createNode({
      type: "job",
      id: "laptop-0005",
      fields: { machine: "laptop", target: "cloud", started: { ts: "t", by: "a" } },
    });
    const written = effects.writeFields(job, { version: "1.2.3" });
    expect(store.read("laptop-0005")?.version).toBe("1.2.3");
    await effects.appendRecord(written, "step_output", { step: "build", sha256: "x" });
    expect(store.records).toEqual([{ node: "laptop-0005", stream: "step_output", record: { step: "build", sha256: "x" } }]);
  });
});

describe("YamlWorkNodeStore", () => {
  it("writes a mutable YAML document node at its declared path and reads it back", () => {
    const root = mkdtempSync(join(tmpdir(), "te-worknode-"));
    try {
      const store = new YamlWorkNodeStore(root, pack);
      store.write({
        id: "laptop-0001",
        type: "job",
        status: "running",
        machine: "laptop",
        playbook: { to: "deploy", sha256: "x" },
        target: "cloud",
        started: { ts: "t", by: "a" },
        steps: [],
      });
      const read = store.read("laptop-0001");
      expect(read?.status).toBe("running");
      expect(read?.playbook).toEqual({ to: "deploy", sha256: "x" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
