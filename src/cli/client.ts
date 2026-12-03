import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { runningDaemon as probeRunningDaemon } from "../daemon/server/server.js";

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
function systemdUnitForHome(home?: string): string | null {
  const unit = daemonUnitName(home);
  if (unit === "teamengaged") {
    return home === undefined || resolve(home) === resolve(homedir()) ? unit : null;
  }
  const testHome = join(homedir(), ".teamengage-test");
  return home !== undefined && resolve(home) === resolve(testHome) ? unit : null;
}

/** seams over systemd and the direct spawn so tests can pin the choice */
export const ensureDaemonDeps = {
  runningDaemon: probeRunningDaemon,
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
  spawnDaemon: (): void => {
    const child = spawn(process.execPath, [daemonEntry], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  },
};

export async function ensureDaemon(home?: string): Promise<{ port: number; token: string }> {
  for (let i = 0; i < 60; i++) {
    const info = await ensureDaemonDeps.runningDaemon(home);
    if (info) return info;
    if (i === 0) {
      const unit = systemdUnitForHome(home);
      if (unit && (await ensureDaemonDeps.unitInstalled(unit))) {
        try {
          await ensureDaemonDeps.startUnit(unit);
        } catch (e) {
          throw new Error(
            `daemon did not start: systemctl --user start ${unit} failed: ${(e as Error).message}`,
          );
        }
      } else {
        ensureDaemonDeps.spawnDaemon();
      }
    }
    await ensureDaemonDeps.sleep(500);
  }
  throw new Error("daemon did not start");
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
