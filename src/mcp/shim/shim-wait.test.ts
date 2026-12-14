import { describe, it, expect, afterEach } from "vitest";
import { ensureDaemon, shimEnsureDeps } from "./shim.js";
import { DAEMON_LOADING_LINE } from "../../cli/client.js";
import type { DaemonInfo } from "../../daemon/server/server.js";

/**
 * TE-0756: the shim waits by the same rule as the CLI's ensureDaemon — a
 * daemon that is alive but still loading gets the long limit and one
 * "loading" line; "daemon did not start" only when no process runs or the
 * limit ends.
 */

const realDeps = { ...shimEnsureDeps };
const realWaitEnv = process.env.TE_DAEMON_WAIT_MS;
const daemonInfo: DaemonInfo = {
  pid: 1234,
  port: 4747,
  token: "tok",
  started: "2026-12-14T00:00:00.000Z",
};

afterEach(() => {
  Object.assign(shimEnsureDeps, realDeps);
  if (realWaitEnv === undefined) delete process.env.TE_DAEMON_WAIT_MS;
  else process.env.TE_DAEMON_WAIT_MS = realWaitEnv;
});

function stubWait(notes: string[]) {
  shimEnsureDeps.sleep = async () => {};
  shimEnsureDeps.note = (line) => {
    notes.push(line);
  };
  shimEnsureDeps.daemonInfo = () => null;
  shimEnsureDeps.lockPid = () => null;
  shimEnsureDeps.unitState = async () => "failed";
}

describe("shim ensureDaemon loading wait (TE-0756)", () => {
  it("a daemon that listens after 45 s returns its port and prints the wait line once", async () => {
    const notes: string[] = [];
    stubWait(notes);
    let calls = 0;
    shimEnsureDeps.runningDaemon = async () => (++calls > 90 ? daemonInfo : null);
    shimEnsureDeps.startDaemon = () => 4321;
    shimEnsureDeps.pidAlive = () => true;

    await expect(ensureDaemon()).resolves.toBe(daemonInfo);
    expect(notes).toEqual([DAEMON_LOADING_LINE]);
  });

  it("waits on a live daemon.lock holder when the respawn exits on the lock", async () => {
    const notes: string[] = [];
    stubWait(notes);
    // the shim's spawn dies on another start's lock; the lock holder loads on
    const LOCK_PID = 7777;
    shimEnsureDeps.pidAlive = (pid) => pid === LOCK_PID;
    shimEnsureDeps.lockPid = () => LOCK_PID;
    let calls = 0;
    shimEnsureDeps.runningDaemon = async () => (++calls > 10 ? daemonInfo : null);
    shimEnsureDeps.startDaemon = () => 9999; // dead on arrival

    await expect(ensureDaemon()).resolves.toBe(daemonInfo);
    expect(notes).toEqual([DAEMON_LOADING_LINE]);
  });

  it("fails with 'daemon did not start' and the journalctl hint when no process runs", async () => {
    const notes: string[] = [];
    stubWait(notes);
    shimEnsureDeps.pidAlive = () => false;
    let probes = 0;
    shimEnsureDeps.runningDaemon = async () => {
      probes++;
      return null;
    };
    shimEnsureDeps.startDaemon = () => 4321;

    await expect(ensureDaemon()).rejects.toThrow(
      /daemon did not start — next: journalctl --user -u teamengaged/,
    );
    // dead after ~4 s of dead readings — not the full wait limit
    expect(probes).toBeLessThan(20);
    expect(notes).toEqual([]);
  });

  it("waits the full TE_DAEMON_WAIT_MS limit while the daemon stays alive, then fails with the hint", async () => {
    process.env.TE_DAEMON_WAIT_MS = "6000";
    const notes: string[] = [];
    stubWait(notes);
    shimEnsureDeps.runningDaemon = async () => null;
    shimEnsureDeps.startDaemon = () => 4321;
    shimEnsureDeps.pidAlive = () => true;

    await expect(ensureDaemon()).rejects.toThrow(
      /daemon did not start — next: journalctl --user -u teamengaged/,
    );
    expect(notes).toEqual([DAEMON_LOADING_LINE]);
  });

  it("points at a foreground 'te daemon' when no systemd unit is involved", async () => {
    process.env.TE_DAEMON_WAIT_MS = "6000";
    const notes: string[] = [];
    stubWait(notes);
    shimEnsureDeps.unitState = async () => "inactive";
    shimEnsureDeps.runningDaemon = async () => null;
    shimEnsureDeps.startDaemon = () => 4321;
    shimEnsureDeps.pidAlive = () => true;

    await expect(ensureDaemon()).rejects.toThrow(
      /daemon did not start — next: run `te daemon` in the foreground to see why it exits/,
    );
  });
});
