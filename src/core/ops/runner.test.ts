import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { execJob, hostKey } from "./runner.js";
import { Playbook } from "./playbook.js";
import type { Job } from "./job.js";

describe("hostKey (DE-0152)", () => {
  it("keeps every label of an IPv4 literal — 15.235.101.105 is not '15'", () => {
    expect(hostKey("15.235.101.105")).toBe("15-235-101-105");
    expect(hostKey("15.235.101.105")).not.toBe("15");
    // two IP hosts on the same first label must not collide
    expect(hostKey("15.235.101.99")).not.toBe(hostKey("15.235.101.105"));
  });

  it("still keeps only the first label of a hostname", () => {
    expect(hostKey("mhefnyDT.local")).toBe("mhefnydt");
    expect(hostKey("mhefnyDT")).toBe("mhefnydt");
    expect(hostKey("  box.lan  ")).toBe("box");
  });
});

describe("execJob process posts (TE-0476)", () => {
  it("posts the runner-measured start and timeout deadline with the result", async () => {
    const root = mkdtempSync(join(tmpdir(), "te-runner-"));
    try {
      const playbook = Playbook.parse({
        name: "deploy",
        steps: [{ id: "build", kind: "cmd", run: "printf ok", timeout: "1m" }],
      });
      let job = { id: "laptop-0001", status: "running", cursor: 0, params: {} } as Job;
      const starts: string[] = [];
      const posts: Array<Record<string, unknown>> = [];
      const outcome = await execJob({
        playbook,
        getJob: async () => job,
        postStart: async (step) => {
          starts.push(step);
          return job;
        },
        postResult: async (_step, result) => {
          posts.push(result);
          job = { ...job, cursor: 1, status: "succeeded" };
          return job;
        },
        cwd: root,
        logsDir: join(root, "logs"),
      });
      expect(outcome.state).toBe("succeeded");
      expect(starts).toEqual(["build"]);
      expect(posts).toHaveLength(1);
      expect(posts[0].exit_code).toBe(0);
      expect(posts[0].output).toBe("ok");
      expect(posts[0].started).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(Date.parse(String(posts[0].timeout_at))).toBeGreaterThan(Date.parse(String(posts[0].started)));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the ops timeout note when the process runner kills a step", async () => {
    const root = mkdtempSync(join(tmpdir(), "te-runner-timeout-"));
    try {
      const playbook = Playbook.parse({
        name: "deploy",
        steps: [{ id: "build", kind: "cmd", run: "printf start; sleep 5", timeout: "50ms" }],
      });
      let job = { id: "laptop-0001", status: "running", cursor: 0, params: {} } as Job;
      const posts: Array<Record<string, unknown>> = [];
      await execJob({
        playbook,
        getJob: async () => job,
        postResult: async (_step, result) => {
          posts.push(result);
          job = { ...job, cursor: 1, status: "failed" };
          return job;
        },
        cwd: root,
        logsDir: join(root, "logs"),
      });
      expect(posts[0].exit_code).toBe(-1);
      expect(posts[0].output).toContain("[te ops] step timed out after 50ms");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
