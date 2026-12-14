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
      return undefined;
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
      return undefined;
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
      return undefined;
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
      return undefined;
    };

    await expect(ensureDaemon()).rejects.toThrow(
      /daemon did not start: systemctl --user start teamengaged failed: unit start failed — next: journalctl --user -u teamengaged/,
    );
    expect(directSpawns).toBe(0);
  });
});

describe("ensureDaemon loading wait (TE-0756)", () => {
  const realWaitEnv = process.env.TE_DAEMON_WAIT_MS;

  afterEach(() => {
    if (realWaitEnv === undefined) delete process.env.TE_DAEMON_WAIT_MS;
    else process.env.TE_DAEMON_WAIT_MS = realWaitEnv;
  });

  function stubWait(notes: string[]) {
    ensureDaemonDeps.sleep = async () => {};
    ensureDaemonDeps.note = (line) => {
      notes.push(line);
    };
    ensureDaemonDeps.daemonInfo = () => null;
    ensureDaemonDeps.pidAlive = () => true;
    ensureDaemonDeps.lockPid = () => null;
  }

  it("a daemon that listens after 45 s returns its port and prints the wait line once", async () => {
    delete process.env.TE_ENV;
    const notes: string[] = [];
    stubWait(notes);
    let calls = 0;
    ensureDaemonDeps.runningDaemon = async () => (++calls > 90 ? daemonInfo : null);
    ensureDaemonDeps.unitInstalled = async () => false;
    ensureDaemonDeps.unitState = async () => null;
    let spawns = 0;
    ensureDaemonDeps.spawnDaemon = () => {
      spawns++;
      return 4321;
    };

    await expect(ensureDaemon()).resolves.toBe(daemonInfo);
    expect(spawns).toBe(1);
    expect(notes).toEqual(["daemon is loading workspaces — waiting"]);
  });

  it("waits on a live daemon.lock holder when the respawn exits on the lock", async () => {
    delete process.env.TE_ENV;
    const notes: string[] = [];
    stubWait(notes);
    // our respawn dies on the other start's lock; the lock holder is alive
    const LOCK_PID = 7777;
    ensureDaemonDeps.pidAlive = (pid) => pid === LOCK_PID;
    ensureDaemonDeps.lockPid = () => LOCK_PID;
    let calls = 0;
    ensureDaemonDeps.runningDaemon = async () => (++calls > 10 ? daemonInfo : null);
    ensureDaemonDeps.unitInstalled = async () => false;
    ensureDaemonDeps.spawnDaemon = () => 9999; // dead on arrival

    await expect(ensureDaemon()).resolves.toBe(daemonInfo);
    expect(notes).toEqual(["daemon is loading workspaces — waiting"]);
  });

  it("says 'daemon did not start' with the journalctl hint when the process is not running", async () => {
    delete process.env.TE_ENV;
    const notes: string[] = [];
    stubWait(notes);
    ensureDaemonDeps.pidAlive = () => false;
    let probes = 0;
    ensureDaemonDeps.runningDaemon = async () => {
      probes++;
      return null;
    };
    ensureDaemonDeps.unitInstalled = async () => true;
    ensureDaemonDeps.startUnit = async () => {};
    ensureDaemonDeps.unitState = async () => "failed";

    await expect(ensureDaemon()).rejects.toThrow(
      /daemon did not start — next: journalctl --user -u teamengaged/,
    );
    // dead after ~4 s of dead readings — not the full wait limit
    expect(probes).toBeLessThan(20);
    expect(notes).toEqual([]);
  });

  it("waits the full TE_DAEMON_WAIT_MS limit while the unit stays alive, then fails with the hint", async () => {
    delete process.env.TE_ENV;
    process.env.TE_DAEMON_WAIT_MS = "6000";
    const notes: string[] = [];
    stubWait(notes);
    ensureDaemonDeps.runningDaemon = async () => null;
    ensureDaemonDeps.unitInstalled = async () => true;
    ensureDaemonDeps.startUnit = async () => {};
    ensureDaemonDeps.unitState = async () => "activating";

    await expect(ensureDaemon()).rejects.toThrow(
      /daemon did not start — next: journalctl --user -u teamengaged/,
    );
    expect(notes).toEqual(["daemon is loading workspaces — waiting"]);
  });
});
