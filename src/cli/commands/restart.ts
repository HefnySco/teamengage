import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDaemon } from "../client.js";
import { readDaemonInfo, runningDaemon } from "../../daemon/server/server.js";
import { webBundleStale } from "../../core/validate/validate.js";

/**
 * `te restart` — restart teamengaged. Uses the systemd user unit when one
 * is installed (scripts/service.sh writes it); otherwise kills the pid in
 * ~/.teamengage/daemon.json and lets ensureDaemon spawn a fresh daemon.
 * With nothing running it just starts one.
 * GL-0368: rebuilds web/dist first when a web source file is newer than
 * the bundle, or when --build is passed — the daemon serves web/dist, so
 * a stale bundle would keep hiding source changes after the restart.
 */

/** repo root — src/cli/commands → root (same depth in dist/). */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const webDir = join(repoRoot, "web");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** systemd active-state of the teamengaged unit; "" when systemctl cannot answer. */
function systemdUnitState(): string {
  const r = spawnSync("systemctl", ["--user", "is-active", "teamengaged"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (r.error) return "";
  return (r.stdout ?? "").toString().trim();
}

export interface WaitForDaemonOpts {
  /** True once the daemon answers /health. */
  probe: () => Promise<unknown>;
  /** systemd active-state ("active", "activating", "failed", …); omit for no unit check. */
  unitState?: () => string | Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
  /** a progress line is printed once the wait passes this. */
  progressAfterMs?: number;
  write?: (s: string) => void;
}

export type WaitForDaemonResult =
  | { ok: true }
  | { ok: false; reason: "timeout" | "unit-dead"; state?: string };

/** TE-0689: a daemon that loads several workspaces can need ~40 s before it
 *  listens — the old 30 s wait declared failure on a good restart. Wait up to
 *  timeoutMs (default 120 s), fail early only when the unit leaves
 *  active/activating, and show progress once the wait passes progressAfterMs. */
export async function waitForDaemon(opts: WaitForDaemonOpts): Promise<WaitForDaemonResult> {
  const interval = opts.intervalMs ?? 500;
  const timeout = opts.timeoutMs ?? 120_000;
  const progressAfter = opts.progressAfterMs ?? 5_000;
  const sleepFn = opts.sleep ?? sleep;
  const write = opts.write ?? ((s: string) => process.stdout.write(s));
  let waited = 0;
  let announced = false;
  let nextBeat = 0;
  for (;;) {
    if (await opts.probe()) return { ok: true };
    const state = opts.unitState ? (await opts.unitState()).trim() : "";
    if (state && state !== "active" && state !== "activating") {
      return { ok: false, reason: "unit-dead", state };
    }
    if (waited >= timeout) return { ok: false, reason: "timeout" };
    const step = Math.min(interval, timeout - waited);
    waited += step;
    await sleepFn(step);
    if (waited > progressAfter && (!announced || waited >= nextBeat)) {
      write(
        announced
          ? `still waiting for teamengaged to load the workspaces (${Math.round(waited / 1000)} s)\n`
          : "waiting for teamengaged to load the workspaces\n",
      );
      announced = true;
      nextBeat = waited + 10_000;
    }
  }
}

async function waitDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 20 && pidAlive(pid); i++) await sleep(250);
  return !pidAlive(pid);
}

/** GL-0368: rebuild web/dist when the bundle is stale or force is set.
 *  Returns false only when the build ran and failed. `run` is injectable
 *  for tests; it receives the repo root and returns true on success. */
export function ensureFreshWebBundle(
  dir: string,
  force = false,
  run?: (cwd: string) => boolean,
): boolean {
  const stale = webBundleStale(dir);
  if (!force && !stale) return true;
  process.stdout.write(
    force && !stale ? "rebuilding web/dist (--build)\n" : "web bundle is stale — rebuilding web/dist\n",
  );
  const build =
    run ??
    ((cwd: string) =>
      spawnSync("npm", ["run", "build:web"], {
        cwd,
        stdio: "inherit",
        windowsHide: true,
        // npm is a .cmd on Windows — it only runs through cmd.exe
        shell: process.platform === "win32",
      }).status === 0);
  return build(dirname(dir));
}

export async function restartCmd(args: string[], home?: string): Promise<number> {
  if (!ensureFreshWebBundle(webDir, args.includes("--build"))) {
    process.stderr.write("te: web build failed — not restarting\n");
    return 1;
  }
  const unit = join(
    home ?? homedir(),
    ".config",
    "systemd",
    "user",
    "teamengaged.service",
  );
  if (existsSync(unit)) {
    const r = spawnSync("systemctl", ["--user", "restart", "teamengaged"], {
      stdio: "inherit",
      windowsHide: true,
    });
    if (r.status !== 0) {
      process.stderr.write("te: systemctl --user restart teamengaged failed\n");
      return 1;
    }
    const wait = await waitForDaemon({
      probe: () => runningDaemon(home),
      unitState: systemdUnitState,
    });
    if (!wait.ok) {
      process.stderr.write(
        wait.reason === "unit-dead"
          ? `te: daemon did not come back — teamengaged is ${wait.state}\n`
          : "te: daemon did not come back\n",
      );
      return 1;
    }
    const { port } = await ensureDaemon(home);
    process.stdout.write(`teamengaged restarted — http://127.0.0.1:${port}\n`);
    return 0;
  }
  const info = readDaemonInfo(home);
  if (info && pidAlive(info.pid)) {
    let dead = false;
    for (const sig of ["SIGTERM", "SIGKILL"] as const) {
      try {
        process.kill(info.pid, sig);
      } catch {
        dead = true;
        break;
      }
      if ((dead = await waitDead(info.pid))) break;
    }
    if (!dead) {
      process.stderr.write(`te: daemon pid ${info.pid} did not stop\n`);
      return 1;
    }
  }
  const { port } = await ensureDaemon(home);
  process.stdout.write(`teamengaged restarted — http://127.0.0.1:${port}\n`);
  return 0;
}
