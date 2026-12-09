import { describe, expect, it } from "vitest";
import { isVolatileTePath } from "./harness.ts";

describe("isVolatileTePath", () => {
  it("treats live-daemon observed writes as volatile", () => {
    expect(isVolatileTePath("observed/teamengage_os/lesson_shown/x.json")).toBe(true);
  });

  it("keeps strict paths strict", () => {
    expect(isVolatileTePath("workspaces.yaml")).toBe(false);
    expect(isVolatileTePath("daemon.json")).toBe(false);
    expect(isVolatileTePath("machine.yaml")).toBe(false);
    expect(isVolatileTePath("token")).toBe(false);
  });
});
