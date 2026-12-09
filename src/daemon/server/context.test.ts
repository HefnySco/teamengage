import { describe, expect, it } from "vitest";
import { workspaceSelectError, type DaemonCtx } from "./context.js";

/**
 * TE-0669 / G1: the superglobal workspace is never in `ctx.workspaces`, so the
 * "N workspaces registered" refusal and the picker counts stay project-only.
 */

const ctxWith = (projects: string[], superName?: string): DaemonCtx =>
  ({
    workspaces: new Map(projects.map((n) => [n, {}])),
    ...(superName ? { superGlobalName: superName } : {}),
  }) as unknown as DaemonCtx;

describe("workspaceSelectError (TE-0669)", () => {
  it("counts and names only project workspaces", () => {
    const err = workspaceSelectError(ctxWith(["de_tasks", "teamengage_os"], "superglobal"));
    expect(err.message).toContain("2 workspaces registered");
    expect(err.message).toContain("de_tasks");
    expect(err.message).toContain("teamengage_os");
    expect(err.message).not.toContain("superglobal");
  });

  it("refuses the superglobal name with the te superglobal pointer", () => {
    const err = workspaceSelectError(ctxWith(["proj"], "superglobal"), "superglobal");
    expect(err.message).toContain("not a project");
    expect(err.message).toContain("te superglobal");
  });

  it("matches the superglobal name case-insensitively", () => {
    const err = workspaceSelectError(ctxWith(["proj"], "superglobal"), "SuperGlobal");
    expect(err.message).toContain("not a project");
  });
});
