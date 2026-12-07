#!/usr/bin/env node
/**
 * te-pmo — the project-management (PMO pack) instance of the `te` CLI.
 *
 * Same mechanics as `te demo`: a private TEAMENGAGE_HOME and TE_PORT so the
 * instance keeps its own workspace registry, daemon and web UI — but it is a
 * real, persistent instance, not a throwaway demo.
 *
 *   te-pmo ui          open the instance's board
 *   te-pmo status      what needs you
 *   te-pmo <command>   any other `te` command against this instance
 *   te-pmo stop        stop the instance's daemon
 *   te-pmo restart     stop then start the instance's daemon
 *
 * Overrides: TE_PMO_HOME (default ~/.teamengage-pmo), TE_PMO_PORT (4748).
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const home = process.env.TE_PMO_HOME ?? join(homedir(), ".teamengage-pmo");
const port = process.env.TE_PMO_PORT ?? "4748";
const env = { ...process.env, TEAMENGAGE_HOME: home, TE_PORT: port };
const cliEntry = join(here, "main.js");
const daemonEntry = join(here, "..", "daemon", "main.js");
const daemonJson = join(home, ".teamengage", "daemon.json");

function daemonPid(): number | undefined {
  try {
    const info = JSON.parse(readFileSync(daemonJson, "utf8")) as { pid?: unknown };
    return typeof info.pid === "number" && info.pid > 0 ? info.pid : undefined;
  } catch {
    return undefined;
  }
}

function stopDaemon(): void {
  const pid = daemonPid();
  if (pid === undefined) {
    process.stdout.write("te-pmo: no daemon running\n");
    return;
  }
  try {
    process.kill(pid);
  } catch {
    /* already gone */
  }
  process.stdout.write(`te-pmo: daemon pid ${pid} stopped\n`);
}

function startDaemon(): void {
  const child = spawn(process.execPath, [daemonEntry], {
    env,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  process.stdout.write(`te-pmo: daemon starting on 127.0.0.1:${port} (home ${home})\n`);
}

const args = process.argv.slice(2);
const cmd = args[0];
if (cmd === "stop") {
  stopDaemon();
} else if (cmd === "restart") {
  stopDaemon();
  startDaemon();
} else if (cmd === undefined || cmd === "--help" || cmd === "help") {
  process.stdout.write(
    "usage: te-pmo <te command> | te-pmo stop | te-pmo restart\n" +
      `  home: ${home}   port: ${port}\n` +
      "  env overrides: TE_PMO_HOME, TE_PMO_PORT\n",
  );
} else {
  const r = spawnSync(process.execPath, [cliEntry, ...args], { env, stdio: "inherit" });
  process.exit(r.status ?? 1);
}
