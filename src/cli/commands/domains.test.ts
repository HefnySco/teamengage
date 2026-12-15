import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type DaemonHandle } from "../../daemon/server/server.js";
import { domainsCmd, domainCmd } from "./domains.js";

let home: string;
let daemon: DaemonHandle;
let flagCalls: Array<{ name: string; body: unknown }>;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "te-domains-"));
  flagCalls = [];
  daemon = await startDaemon({
    home,
    register: (app) => {
      app.get("/api/domains", () => [
        { name: "security", keywords: [], cross_cutting: true, count: 2, open: 1, archived: 0 },
        { name: "plain", keywords: [], count: 1, open: 1, archived: 0 },
      ]);
      app.post("/api/domains/:name/flag", async (req) => {
        flagCalls.push({ name: (req.params as { name: string }).name, body: req.body });
        return { name: (req.params as { name: string }).name };
      });
    },
  });
});

afterEach(async () => {
  await daemon.close();
  rmSync(home, { recursive: true, force: true });
});

async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((c: unknown) => ((out += String(c)), true)) as typeof process.stdout.write;
  process.stderr.write = ((c: unknown) => ((err += String(c)), true)) as typeof process.stderr.write;
  try {
    return { code: await fn(), out, err };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

describe("te domain flag", () => {
  it("posts cross_cutting true/false to the flag route", async () => {
    const on = await capture(() => domainCmd(["flag", "security", "--cross-cutting"], home));
    expect(on.code).toBe(0);
    expect(flagCalls).toEqual([{ name: "security", body: { cross_cutting: true } }]);
    expect(on.out).toContain("marked cross-cutting");

    const off = await capture(() => domainCmd(["flag", "security", "--no-cross-cutting"], home));
    expect(off.code).toBe(0);
    expect(flagCalls[1]).toEqual({ name: "security", body: { cross_cutting: false } });
    expect(off.out).toContain("unmarked cross-cutting");
  });

  it("keeps the name as typed — the daemon case-folds it — and refuses no flag", async () => {
    const up = await capture(() => domainCmd(["flag", "SECURITY", "--cross-cutting"], home));
    expect(up.code).toBe(0);
    expect(flagCalls[0].name).toBe("SECURITY");

    const none = await capture(() => domainCmd(["flag", "security"], home));
    expect(none.code).toBe(2);
    expect(flagCalls).toHaveLength(1);
  });
});

describe("te domains", () => {
  it("marks cross-cutting rows with x-cut", async () => {
    const r = await capture(() => domainsCmd([], home));
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/security\s+2 items\s+1 open\s+x-cut/);
    expect(r.out).toMatch(/plain\s+1 items\s+1 open\s*\n/);
  });
});
