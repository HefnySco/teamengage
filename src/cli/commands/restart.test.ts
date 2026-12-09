import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureFreshWebBundle, waitForDaemon } from "./restart.js";

/** Build a fake web/ dir with controlled mtimes; returns its path. */
function fakeWeb(appM: number, cssM: number, distM: number | null): { dir: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "te-restart-"));
  const dir = join(root, "web");
  mkdirSync(join(dir, "dist"), { recursive: true });
  const files: [string, number | null][] = [
    [join(dir, "app.js"), appM],
    [join(dir, "teamengage.css"), cssM],
    [join(dir, "dist", "app.js"), distM],
  ];
  for (const [f, m] of files) {
    if (m === null) continue;
    writeFileSync(f, "x");
    utimesSync(f, new Date(m), new Date(m));
  }
  return { dir, root };
}

describe("ensureFreshWebBundle (GL-0368)", () => {
  it("rebuilds when web/app.js is newer than dist/app.js", () => {
    const { dir, root } = fakeWeb(3000, 1000, 2000);
    let cwd: string | undefined;
    const ok = ensureFreshWebBundle(dir, false, (c) => ((cwd = c), true));
    expect(ok).toBe(true);
    expect(cwd).toBe(dirname(dir));
    rmSync(root, { recursive: true, force: true });
  });

  it("rebuilds when web/teamengage.css is newer than dist/app.js", () => {
    const { dir, root } = fakeWeb(1000, 3000, 2000);
    let called = false;
    const ok = ensureFreshWebBundle(dir, false, () => ((called = true), true));
    expect(ok).toBe(true);
    expect(called).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("does not rebuild when the bundle is fresh", () => {
    const { dir, root } = fakeWeb(1000, 1000, 2000);
    let called = false;
    const ok = ensureFreshWebBundle(dir, false, () => ((called = true), true));
    expect(ok).toBe(true);
    expect(called).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("rebuilds on --build even when the bundle is fresh", () => {
    const { dir, root } = fakeWeb(1000, 1000, 2000);
    let called = false;
    const ok = ensureFreshWebBundle(dir, true, () => ((called = true), true));
    expect(ok).toBe(true);
    expect(called).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it("reports failure so restart does not continue", () => {
    const { dir, root } = fakeWeb(3000, 1000, 2000);
    const ok = ensureFreshWebBundle(dir, false, () => false);
    expect(ok).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("waitForDaemon (TE-0689)", () => {
  it("succeeds on a slow start and shows progress", async () => {
    let probes = 0;
    const out: string[] = [];
    const res = await waitForDaemon({
      probe: async () => ++probes > 20, // ~10 s of 500 ms ticks
      unitState: () => "active",
      sleep: async () => {},
      write: (s) => out.push(s),
    });
    expect(res.ok).toBe(true);
    expect(out.join("")).toMatch(/load the workspaces/);
  });

  it("fails early with the state when the unit stops being active", async () => {
    let checks = 0;
    const out: string[] = [];
    const res = await waitForDaemon({
      probe: async () => null,
      unitState: () => (++checks > 3 ? "failed" : "active"),
      sleep: async () => {},
      write: (s) => out.push(s),
    });
    expect(res).toEqual({ ok: false, reason: "unit-dead", state: "failed" });
    expect(out.join("")).not.toMatch(/load the workspaces/);
  });

  it("times out while the unit stays active", async () => {
    const res = await waitForDaemon({
      probe: async () => null,
      unitState: () => "activating",
      sleep: async () => {},
      timeoutMs: 2_000,
      write: () => {},
    });
    expect(res).toEqual({ ok: false, reason: "timeout" });
  });
});
