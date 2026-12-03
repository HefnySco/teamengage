import { describe, it, expect, afterEach } from "vitest";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureDaemon, ensureDaemonDeps } from "./client.js";
import type { DaemonInfo } from "../daemon/server/server.js";

const realDeps = { ...ensureDaemonDeps };
const realTeEnv = process.env.TE_ENV;
const daemonInfo: DaemonInfo = {
  pid: 1234,
  port: 4747,
  token: "tok",
  started: "2026-12-03T00:00:00.000Z",
};

function answerAfterStart() {
  let calls = 0;
  ensureDaemonDeps.runningDaemon = async () => (++calls === 1 ? null : daemonInfo);
}

afterEach(() => {
  Object.assign(ensureDaemonDeps, realDeps);
  if (realTeEnv === undefined) delete process.env.TE_ENV;
  else process.env.TE_ENV = realTeEnv;
});

describe("ensureDaemon systemd start (TE-0498)", () => {
  it("starts the installed live unit instead of spawning an ad-hoc daemon", async () => {
    delete process.env.TE_ENV;
    answerAfterStart();
    ensureDaemonDeps.sleep = async () => {};
    const starts: string[] = [];
    let directSpawns = 0;
    ensureDaemonDeps.unitInstalled = async () => true;
    ensureDaemonDeps.startUnit = async (unit) => {
      starts.push(unit);
    };
    ensureDaemonDeps.spawnDaemon = () => {
      directSpawns++;
    };

    await expect(ensureDaemon()).resolves.toBe(daemonInfo);
    expect(starts).toEqual(["teamengaged"]);
    expect(directSpawns).toBe(0);
  });

  it("starts the test unit for the standard test home", async () => {
    delete process.env.TE_ENV;
    answerAfterStart();
    ensureDaemonDeps.sleep = async () => {};
    const starts: string[] = [];
    ensureDaemonDeps.unitInstalled = async () => true;
    ensureDaemonDeps.startUnit = async (unit) => {
      starts.push(unit);
    };
    ensureDaemonDeps.spawnDaemon = () => {
      throw new Error("must not spawn directly");
    };

    await expect(ensureDaemon(join(homedir(), ".teamengage-test"))).resolves.toBe(daemonInfo);
    expect(starts).toEqual(["teamengaged-test"]);
  });

  it("falls back to the direct spawn only when no unit is installed", async () => {
    delete process.env.TE_ENV;
    answerAfterStart();
    ensureDaemonDeps.sleep = async () => {};
    let directSpawns = 0;
    const starts: string[] = [];
    ensureDaemonDeps.unitInstalled = async () => false;
    ensureDaemonDeps.startUnit = async (unit) => {
      starts.push(unit);
    };
    ensureDaemonDeps.spawnDaemon = () => {
      directSpawns++;
    };

    await expect(ensureDaemon()).resolves.toBe(daemonInfo);
    expect(starts).toEqual([]);
    expect(directSpawns).toBe(1);
  });

  it("keeps the direct spawn for a custom home the installed unit does not serve", async () => {
    delete process.env.TE_ENV;
    answerAfterStart();
    ensureDaemonDeps.sleep = async () => {};
    let probes = 0;
    let directSpawns = 0;
    ensureDaemonDeps.unitInstalled = async () => {
      probes++;
      return true;
    };
    ensureDaemonDeps.spawnDaemon = () => {
      directSpawns++;
    };

    await expect(ensureDaemon("/tmp/teamengage-custom-home")).resolves.toBe(daemonInfo);
    expect(probes).toBe(0);
    expect(directSpawns).toBe(1);
  });

  it("does not spawn an ad-hoc daemon when the installed unit fails to start", async () => {
    delete process.env.TE_ENV;
    ensureDaemonDeps.runningDaemon = async () => null;
    ensureDaemonDeps.unitInstalled = async () => true;
    ensureDaemonDeps.startUnit = async () => {
      throw new Error("unit start failed");
    };
    let directSpawns = 0;
    ensureDaemonDeps.spawnDaemon = () => {
      directSpawns++;
    };

    await expect(ensureDaemon()).rejects.toThrow(/systemctl --user start teamengaged failed/);
    expect(directSpawns).toBe(0);
  });
});
