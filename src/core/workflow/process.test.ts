import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FakeClock } from "../clock/clock.js";
import { maskSecretValues, runProcessCommand } from "./process.js";

const dirs: string[] = [];
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "te-process-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("pack-free process runner (TE-0476)", () => {
  it("captures output, writes the full machine-local log and masks declared secrets", async () => {
    const root = tempRoot();
    const result = await runProcessCommand(
      { id: "say", command: "printf 'token=alpha-one\\nplain\\n'" },
      { owner: "owner-1", cwd: root, logsRoot: join(root, "logs"), secretValues: ["alpha-one"] },
    );
    expect(result.exit_code).toBe(0);
    expect(result.output).toBe("token=***\nplain\n");
    expect(readFileSync(result.log_file, "utf8")).toBe("token=alpha-one\nplain\n");
    expect(result.log_file).toBe(join(root, "logs", "owner-1", "say.log"));
  });

  it("kills a command at its timeout and keeps the same output note", async () => {
    const root = tempRoot();
    const result = await runProcessCommand(
      {
        id: "slow",
        command: "printf start; sleep 5",
        timeout: "50ms",
        timeout_note: "\n[test] command timed out after 50ms\n",
      },
      { owner: "owner-1", cwd: root, logsRoot: join(root, "logs") },
    );
    expect(result.exit_code).toBe(-1);
    expect(result.timed_out).toBe(true);
    expect(result.output).toContain("start");
    expect(result.output).toContain("[test] command timed out after 50ms");
  });

  it("computes the deadline on the injected Clock when the command starts", async () => {
    const root = tempRoot();
    const clock = new FakeClock("2026-01-01T00:00:00.000Z");
    const result = await runProcessCommand(
      { id: "quick", command: "true", timeout: "2m" },
      { owner: "owner-1", cwd: root, logsRoot: join(root, "logs"), clock },
    );
    expect(result.started).toBe("2026-01-01T00:00:00.000Z");
    expect(result.deadline).toBe("2026-01-01T00:02:00.000Z");
  });

  it("masks every non-empty value and ignores empty ones", () => {
    expect(maskSecretValues("a b a", ["a", undefined, ""])).toBe("*** b ***");
  });
});
