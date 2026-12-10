import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { readDaemonInfo, daemonJsonPath } from "./server/server.js";

/**
 * TE-0708 — a daemon started as the systemd unit's main process
 * (INVOCATION_ID set, the unit's MainPID == the process) must not exit 0
 * while a foreign daemon holds the port: it stops the holder and takes
 * over, or fails non-zero naming the holder. `systemctl` is faked on PATH:
 * the stub prints its caller's pid — $PPID is the daemon that spawned it,
 * exactly what `systemctl --user show -p MainPID` returns for the unit's
 * main process. TE_FAKE_UNIT_MAINPID pins a different answer for a start
 * that only inherited INVOCATION_ID.
 */

const tmpdirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpdirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const d of tmpdirs) rmSync(d, { recursive: true, force: true });
});

function fakeSystemd(): string {
  const bin = makeTmp("te-systemctl-");
  writeFileSync(
    join(bin, "systemctl"),
    '#!/bin/sh\nprintf "%s\\n" "${TE_FAKE_UNIT_MAINPID:-$PPID}"\n',
  );
  chmodSync(join(bin, "systemctl"), 0o755);
  return bin;
}

interface Spawned {
  child: ChildProcess;
  out: () => string;
  exited: Promise<number | null>;
}

function spawnDaemon(home: string, env: Record<string, string> = {}): Spawned {
  const child = spawn(
    process.execPath,
    [join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"), "src/daemon/main.ts"],
    // INVOCATION_ID is emptied unless the caller overrides it — a CI run
    // under systemd must not leak one into the "manual" daemon
    {
      env: { ...process.env, TEAMENGAGE_HOME: home, INVOCATION_ID: "", ...env },
      cwd: process.cwd(),
    },
  );
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((res) => child.on("exit", res));
  return { child, out: () => out, exited };
}

async function waitFor(fn: () => boolean | Promise<boolean>, ms = 90_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** a port nothing holds — the service child's TE_PORT, so its /health probe
 * never lands on this machine's real daemon */
function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => res(p));
    });
  });
}

/** daemon.json written AND /health answering — the holder really serves */
async function waitForServing(home: string): Promise<void> {
  await waitFor(async () => {
    const info = readDaemonInfo(home);
    if (!info) return false;
    try {
      return (await fetch(`http://127.0.0.1:${info.port}/health`)).ok;
    } catch {
      return false;
    }
  });
}

describe("teamengaged under the systemd unit (TE-0708)", () => {
  it("stops a foreign daemon holding the port and takes over", async () => {
    const home = makeTmp("te-svc-");
    const bin = fakeSystemd();
    const holder = spawnDaemon(home);
    try {
      await waitForServing(home);
      const held = readDaemonInfo(home)!;
      expect(held.pid).toBe(holder.child.pid);

      // the "service": INVOCATION_ID set, stubbed systemctl names it MainPID
      const service = spawnDaemon(home, {
        INVOCATION_ID: "te-test-invocation",
        PATH: `${bin}:${process.env.PATH}`,
        TE_PORT: String(held.port),
      });
      try {
        // the service writes its own daemon.json once it binds
        await waitFor(() => readDaemonInfo(home)?.pid === service.child.pid);
        expect(service.out()).toContain(`foreign daemon pid ${held.pid}`);
        // the holder was SIGTERM'd and exited cleanly
        expect(
          await Promise.race([
            holder.exited,
            new Promise<null>((r) => setTimeout(() => r(null), 30_000)),
          ]),
        ).toBe(0);
        // the service now owns the holder's old port
        const res = await fetch(`http://127.0.0.1:${held.port}/health`);
        expect(res.ok).toBe(true);
        expect((await res.json()).pid).toBe(service.child.pid);
      } finally {
        service.child.kill("SIGKILL");
      }
    } finally {
      holder.child.kill("SIGKILL");
    }
  }, 240_000);

  it("fails non-zero naming the holder pid and exe when the holder ignores SIGTERM", async () => {
    const home = makeTmp("te-svc-");
    const bin = fakeSystemd();
    // a minimal daemon: answers /health with its pid, traps SIGTERM
    const stubPath = join(home, "stub-daemon.mjs");
    writeFileSync(
      stubPath,
      `import { createServer } from "node:http";
process.on("SIGTERM", () => {});
createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, pid: process.pid }));
}).listen(0, "127.0.0.1", function () {
  console.log(this.address().port);
});
`,
    );
    const holder = spawn(process.execPath, [stubPath], { env: { ...process.env } });
    let portLine = "";
    holder.stdout.on("data", (d) => (portLine += d));
    try {
      await waitFor(() => portLine.trim().length > 0, 10_000);
      const port = Number(portLine.trim());
      // the shape startDaemon writes — runningDaemon trusts it
      mkdirSync(join(home, ".teamengage"), { recursive: true });
      writeFileSync(
        daemonJsonPath(home),
        JSON.stringify({ pid: holder.pid, port, token: "t", started: new Date().toISOString() }),
      );

      const service = spawnDaemon(home, {
        INVOCATION_ID: "te-test-invocation",
        PATH: `${bin}:${process.env.PATH}`,
        TE_PORT: String(port),
      });
      try {
        const code = await Promise.race([
          service.exited,
          new Promise<null>((r) => setTimeout(() => r(null), 120_000)),
        ]);
        expect(code).toBe(1);
        expect(service.out()).toContain(`pid ${holder.pid}`);
        expect(service.out()).toContain(process.execPath); // the holder's exe path
        // the stubborn holder is still alive — the service did not take the port
        expect((await fetch(`http://127.0.0.1:${port}/health`)).ok).toBe(true);
      } finally {
        service.child.kill("SIGKILL");
      }
    } finally {
      holder.kill("SIGKILL");
    }
  }, 240_000);

  it("keeps exit 0 for a manual second start and for an inherited INVOCATION_ID", async () => {
    const home = makeTmp("te-svc-");
    const bin = fakeSystemd();
    // the running "service" — unit main on a free port
    const service = spawnDaemon(home, {
      INVOCATION_ID: "te-test-invocation",
      PATH: `${bin}:${process.env.PATH}`,
      TE_PORT: String(await freePort()),
    });
    try {
      await waitForServing(home);
      expect(readDaemonInfo(home)?.pid).toBe(service.child.pid);

      // a manual `te daemon`: no INVOCATION_ID at all — today's behaviour
      const manual = spawnDaemon(home);
      expect(
        await Promise.race([
          manual.exited,
          new Promise<null>((r) => setTimeout(() => r(null), 120_000)),
        ]),
      ).toBe(0);
      expect(manual.out()).toContain("already running");

      // a start that only inherited INVOCATION_ID (agent child, terminal):
      // the unit's MainPID is the service, not it — still exit 0
      const agentish = spawnDaemon(home, {
        INVOCATION_ID: "te-test-invocation",
        PATH: `${bin}:${process.env.PATH}`,
        TE_FAKE_UNIT_MAINPID: String(service.child.pid),
      });
      expect(
        await Promise.race([
          agentish.exited,
          new Promise<null>((r) => setTimeout(() => r(null), 120_000)),
        ]),
      ).toBe(0);
      expect(agentish.out()).toContain("already running");

      // the service is untouched
      expect(readDaemonInfo(home)?.pid).toBe(service.child.pid);
    } finally {
      service.child.kill("SIGKILL");
    }
  }, 240_000);
});
