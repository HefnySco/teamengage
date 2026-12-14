import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { teHome } from "../core/config/config.js";
import {
  readDaemonInfo,
  runningDaemon as probeRunningDaemon,
  type DaemonInfo,
} from "../daemon/server/server.js";

/**
 * Daemon client for the CLI: auto-starts `teamengaged` when needed (same
 * "second start is a no-op" guarantee the shim relies on) and talks to
 * 127.0.0.1 with the bearer token from daemon.json.
 */

const here = dirname(fileURLToPath(import.meta.url));
const daemonEntry = join(here, "..", "daemon", "main.js");
const execFileAsync = promisify(execFile);

/** the unit name main.ts's daemonEnv rule gives this deployment */
function daemonUnitName(home?: string): string {
  const base = basename(home ?? homedir());
  return (process.env.TE_ENV ?? (base.endsWith("-test") ? "test" : "live")) === "test"
    ? "teamengaged-test"
    : "teamengaged";
}

/**
 * The installed unit only serves its own deployment home. A custom
 * TEAMENGAGE_HOME must keep the direct spawn — starting teamengaged.service
 * for it would silently serve the default home instead.
 */
export function systemdUnitForHome(home?: string): string | null {
  const unit = daemonUnitName(home);
  if (unit === "teamengaged") {
    return home === undefined || resolve(home) === resolve(homedir()) ? unit : null;
  }
  const testHome = join(homedir(), ".teamengage-test");
  return home !== undefined && resolve(home) === resolve(testHome) ? unit : null;
}

/** Does a local process exist? (signal 0 probes without sending anything) */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: it exists but belongs to someone else — still alive
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The pid a starting daemon holds in <te home>/daemon.lock, or null. The
 * daemon takes the lock before it loads workspaces and writes daemon.json
 * only once it listens — a live lock pid means a loader exists even when
 * daemon.json is missing or stale (TE-0756).
 */
export function daemonLockPid(home?: string): number | null {
  try {
    const pid = Number(readFileSync(join(teHome(home), "daemon.lock"), "utf8"));
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** systemd ActiveState ("active", "activating", "failed", …), null when unreadable */
export async function unitActiveState(unit: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("systemctl", [
      "--user",
      "show",
      "-p",
      "ActiveState",
      "--value",
      unit,
    ]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** seams over systemd and the direct spawn so tests can pin the choice */
export const ensureDaemonDeps = {
  runningDaemon: probeRunningDaemon,
  /** daemon.json contents without the /health probe — a pid that is still loading */
  daemonInfo: readDaemonInfo,
  pidAlive,
  /** daemon.lock contents — the pid of a daemon still starting up */
  lockPid: daemonLockPid,
  /** systemd ActiveState ("active", "activating", "failed", …), null when unreadable */
  unitState: unitActiveState,
  note: (line: string): void => {
    process.stderr.write(`${line}\n`);
  },
  sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
  unitInstalled: async (unit: string): Promise<boolean> => {
    try {
      const { stdout } = await execFileAsync("systemctl", [
        "--user",
        "show",
        "-p",
        "LoadState",
        "--value",
        unit,
      ]);
      return stdout.trim() === "loaded";
    } catch {
      return false;
    }
  },
  startUnit: async (unit: string): Promise<void> => {
    await execFileAsync("systemctl", ["--user", "start", unit]);
  },
  spawnDaemon: (): number | undefined => {
    const child = spawn(process.execPath, [daemonEntry], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
    return child.pid;
  },
};

/** Printed once when the daemon is alive but still loading (TE-0756). */
export const DAEMON_LOADING_LINE = "daemon is loading workspaces — waiting";

/** How long ensureDaemon and the MCP shim wait for the daemon to listen. */
function daemonWaitMs(): number {
  const raw = Number(process.env.TE_DAEMON_WAIT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
}

export interface DaemonWait {
  /** health-checked probe — the live daemon, or null while it is not listening yet */
  probe: () => Promise<DaemonInfo | null>;
  /** runs once on the first miss; starts the daemon process or unit */
  start: () => Promise<void>;
  /** true while a daemon process is believed alive but not yet listening */
  alive: () => Promise<boolean>;
  /** the human's next step, appended to the failure — evaluated at fail time */
  hint?: string | (() => string | Promise<string>);
  note?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  waitMs?: number;
  pollMs?: number;
  noticeMs?: number;
  /** how long "not alive" must persist before we give up — covers start races */
  deadMs?: number;
}

/**
 * TE-0756: a daemon that is alive but still loading workspaces (a systemd
 * restart can take a minute) is not "did not start". Wait up to waitMs,
 * print DAEMON_LOADING_LINE once after noticeMs, and fail only when no
 * daemon process is running or the limit ends.
 */
export async function waitForDaemon(w: DaemonWait): Promise<DaemonInfo> {
  const pollMs = w.pollMs ?? 500;
  const waitMs = w.waitMs ?? daemonWaitMs();
  const noticeMs = w.noticeMs ?? 5_000;
  const deadMs = w.deadMs ?? 4_000;
  const sleep = w.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const note = w.note ?? ((line: string) => process.stderr.write(`${line}\n`));
  const hint = async () => {
    const h = typeof w.hint === "function" ? await w.hint() : w.hint;
    return h ? ` — ${h}` : "";
  };
  const fail = async () => new Error(`daemon did not start${await hint()}`);

  let started = false;
  let noticed = false;
  let waited = 0;
  let deadFor = 0;
  for (;;) {
    const info = await w.probe();
    if (info) return info;
    if (!started) {
      await w.start();
      started = true;
    } else if (await w.alive()) {
      deadFor = 0;
    } else {
      deadFor += pollMs;
      if (deadFor >= deadMs) throw await fail();
    }
    waited += pollMs;
    if (!noticed && waited >= noticeMs) {
      noticed = true;
      note(DAEMON_LOADING_LINE);
    }
    if (waited >= waitMs) throw await fail();
    await sleep(pollMs);
  }
}

export async function ensureDaemon(home?: string): Promise<{ port: number; token: string }> {
  const unit = systemdUnitForHome(home);
  let startedViaUnit = false;
  let spawnedPid: number | undefined;
  return waitForDaemon({
    probe: () => ensureDaemonDeps.runningDaemon(home),
    start: async () => {
      if (unit && (await ensureDaemonDeps.unitInstalled(unit))) {
        startedViaUnit = true;
        try {
          await ensureDaemonDeps.startUnit(unit);
        } catch (e) {
          throw new Error(
            `daemon did not start: systemctl --user start ${unit} failed: ${(e as Error).message} — next: journalctl --user -u ${unit}`,
          );
        }
        return;
      }
      spawnedPid = ensureDaemonDeps.spawnDaemon();
    },
    alive: async () => {
      const info = ensureDaemonDeps.daemonInfo(home);
      if (info && ensureDaemonDeps.pidAlive(info.pid)) return true;
      if (spawnedPid !== undefined && ensureDaemonDeps.pidAlive(spawnedPid)) return true;
      // a live daemon.lock holder is a daemon still loading — it takes the
      // lock before loading workspaces and writes daemon.json only once it
      // listens. Covers a respawn that exits on another start's lock.
      const lockPid = ensureDaemonDeps.lockPid(home);
      if (lockPid !== null && ensureDaemonDeps.pidAlive(lockPid)) return true;
      if (startedViaUnit && unit) {
        const state = await ensureDaemonDeps.unitState(unit);
        if (state === "active" || state === "activating" || state === "reloading") return true;
        if (state === "failed" || state === "inactive") return false;
        return true;
      }
      if (spawnedPid !== undefined) return false;
      // a stale daemon.json with a dead pid means nothing is running; no
      // daemon.json at all means the spawn has not written one yet — wait
      return info ? false : true;
    },
    hint: () =>
      startedViaUnit && unit
        ? `next: journalctl --user -u ${unit}`
        : "next: run `te daemon` in the foreground to see why it exits",
    note: (line) => ensureDaemonDeps.note(line),
    sleep: (ms) => ensureDaemonDeps.sleep(ms),
  });
}

export interface ApiError {
  error: string;
  message: string;
  details?: Record<string, unknown>;
}

/** GET/POST a daemon API route; returns parsed body or throws ApiError. */
export async function daemonApi(
  method: string,
  path: string,
  body?: unknown,
  home?: string,
): Promise<unknown> {
  const { port, token } = await ensureDaemon(home);
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      // te run gives the agent TE_SESSION — the daemon records it as the real actor (GL-0339)
      ...(process.env.TE_SESSION ? { "x-te-session": process.env.TE_SESSION } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = text;
  }
  if (!res.ok) {
    const err = (data ?? {}) as ApiError;
    throw Object.assign(new Error(err.message ?? `HTTP ${res.status}`), {
      code: err.error ?? "HTTP",
      status: res.status,
      details: err.details,
    });
  }
  return data;
}
