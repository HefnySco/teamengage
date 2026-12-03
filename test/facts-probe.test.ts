import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import YAML from "yaml";
import { scanSecrets } from "../src/core/files/secrets.js";
import { loadPack } from "../src/core/pack/load.js";
import { ObservedStore } from "../src/core/observed/observed.js";
import {
  parseLddLibs,
  planAppFacts,
  probeAppFacts,
  sanitizeConfigSnapshot,
  type FactsCommandRunner,
} from "../src/core/ops/facts.js";
import { execStep } from "../src/core/ops/runner.js";
import { PlansStore } from "../src/daemon/store/store.js";
import { resolveWorkspace } from "../src/core/config/config.js";
import { startDaemon, type DaemonHandle } from "../src/daemon/server/server.js";
import type { DaemonCtx } from "../src/daemon/server/context.js";
import { SessionRegistry } from "../src/daemon/sessions/sessions.js";
import { EventBus } from "../src/daemon/api/events.js";
import { registerApiRoutes } from "../src/daemon/api/api.js";
import { opsCmd } from "../src/cli/commands/ops.js";

/**
 * TE-0442 — the App facts probe: one read-only scan fills the install
 * observations and the machine facts, the config snapshot is secret-gated,
 * an unreachable machine keeps the old sightings, and an ordinary playbook
 * cmd step can invoke the probe after a deploy.
 */

const OPS_PACK = loadPack("src/packs/ops/pack.yaml", "ops");

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "te-facts-probe-"));
  const root = join(home, "ws");
  const plansDir = join(root, ".teamengage");
  mkdirSync(join(plansDir, "items", "WS"), { recursive: true });
  writeFileSync(join(plansDir, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage, ops, apps]\n");
  mkdirSync(join(root, "machines"), { recursive: true });
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(
    join(root, "machines", "testbox.machine.md"),
    `---\n${YAML.stringify({ id: "testbox", host: "testbox.local", apps: [{ name: "testapp", path: "/opt/testapp" }] })}---\n`,
  );
  writeFileSync(
    join(root, "apps", "testapp.app.md"),
    "---\nid: testapp\ntitle: test app\nstatus: active\nkind: module\nrun: ./bin/testbin -c config/test.json\n---\n",
  );
  const store = new ObservedStore({ pack: OPS_PACK, workspace: "ws", plansDir, home });
  return { home, root, plansDir, store };
}

function fakeExec(configText: string): FactsCommandRunner {
  return async (command) => {
    if (command.includes("PRETTY_NAME")) {
      return {
        code: 0,
        stdout: "os=Test Linux 1.0\nkernel=6.1-test\narch=x86_64\nmodel=Test Box\ncpu=Test CPU\ncores=4\nmem_kb=8192000\n",
        output: "",
      };
    }
    if (command.includes("sha256sum")) return { code: 0, stdout: `${"a".repeat(64)}\n`, output: "" };
    if (command.includes("--version")) return { code: 0, stdout: "testbin 1.2.3\n", output: "" };
    if (command.startsWith("ldd ")) {
      return {
        code: 0,
        stdout: "libssl.so.3 => /lib/x86_64-linux-gnu/libssl.so.3 (0x00007f)\nlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007e)\n",
        output: "",
      };
    }
    if (command.includes("cat ") && command.includes("head -c")) return { code: 0, stdout: configText, output: "" };
    return { code: 1, stdout: "", output: `unexpected command: ${command}` };
  };
}

describe("facts probe helpers", () => {
  it("plans the binary and config paths from the App run declaration", () => {
    const plan = planAppFacts(
      { run: "./bin/testbin -c config/test.json", cwd: "runtime" },
      { path: "/opt/testapp" },
      "runner",
    );
    expect(plan).toMatchObject({
      base: "/opt/testapp/runtime",
      binary: "/opt/testapp/runtime/bin/testbin",
      config: "/opt/testapp/runtime/config/test.json",
    });
  });

  it("parses linked library versions from ldd output", () => {
    expect(
      parseLddLibs("linux-vdso.so.1 (0x1)\nlibssl.so.3 => /lib/libssl.so.3.1 (0x2)\nlibmissing.so.1 => not found\n"),
    ).toEqual({ libssl: "3.1", libmissing: "not found" });
  });

  it("redacts a planted key before the config snapshot is stored", () => {
    const snap = sanitizeConfigSnapshot(
      JSON.stringify({
        video: { device: "/dev/video0" },
        auth: { api_key: "sk-ant-api03-AbCdEfGhIjKlMnOpQr" },
        password: "hunter2hunter2",
      }),
      "/opt/testapp/config/test.json",
    );
    expect(snap.state).toBe("ok");
    if (snap.state !== "ok") return;
    expect(snap.entries["video.device"]).toBe("/dev/video0");
    expect(snap.entries["auth.api_key"]).toBe("<redacted:anthropic_key>");
    expect(snap.entries.password).toBe("<redacted:credential>");
    expect(snap.removed).toBe(2);
    expect(scanSecrets(JSON.stringify(snap.entries))).toEqual([]);
  });

  it("refuses a secret hit that has no key=value shape to isolate", () => {
    const snap = sanitizeConfigSnapshot(
      "ordinary line\nuse sk-ant-api03-AbCdEfGhIjKlMnOpQr here\n",
      "/opt/testapp/config/test.txt",
    );
    expect(snap).toMatchObject({ state: "refused", hits: ["anthropic_key"] });
    expect("entries" in snap).toBe(false);
  });
});

describe("probeAppFacts", () => {
  it("fills artifact_hash, version, libs, config and machine facts in the observed store", async () => {
    const f = fixture();
    try {
      const configText = JSON.stringify({
        video: { device: "/dev/video0" },
        auth: { api_key: "sk-ant-api03-AbCdEfGhIjKlMnOpQr" },
      });
      const r = await probeAppFacts({
        root: f.root,
        store: f.store,
        machine: "testbox",
        app: "testapp",
        runner: "runner",
        edgeRelation: "installed_on",
        exec: fakeExec(configText),
        at: "2026-12-01T12:00:00.000Z",
      });
      expect(r.state).toBe("ok");
      expect(r.errors).toEqual([]);
      expect(r.artifact_hash).toBe("a".repeat(64));
      expect(r.version).toBe("testbin 1.2.3");
      expect(r.libs).toEqual({ libssl: "3", libc: "6" });

      const edge = (field: string) => f.store.getEdge("installed_on", field, "testapp", "testbox");
      expect(edge("artifact_hash")?.value).toBe("a".repeat(64));
      expect(edge("version")?.value).toBe("testbin 1.2.3");
      expect(edge("libs")?.value).toEqual({ libssl: "3", libc: "6" });
      expect(edge("state")?.value).toBe("ok");
      const config = edge("config")?.value as { state: string; entries: Record<string, string> };
      expect(config.state).toBe("ok");
      expect(config.entries["auth.api_key"]).toBe("<redacted:anthropic_key>");
      expect(scanSecrets(JSON.stringify(config.entries))).toEqual([]);
      expect(f.store.get("facts", "testbox")?.value).toMatchObject({
        os: "Test Linux 1.0",
        kernel: "6.1-test",
        arch: "x86_64",
        model: "Test Box",
        cpu: "Test CPU",
        cores: 4,
        mem: "7.8 GiB",
      });
    } finally {
      rmSync(f.home, { recursive: true, force: true });
    }
  });

  it("an unreachable machine writes state not_reachable and keeps the last fact sightings", async () => {
    const f = fixture();
    try {
      f.store.putEdge("installed_on", "artifact_hash", "testapp", "old-hash", "probe:old", {
        at: "2026-11-01T00:00:00.000Z",
        machine: "runner",
      });
      const exec: FactsCommandRunner = async () => ({ code: null, stdout: "", output: "ssh: connect timeout", error: "timeout" });
      const r = await probeAppFacts({
        root: f.root,
        store: f.store,
        machine: "testbox",
        app: "testapp",
        runner: "runner",
        edgeRelation: "installed_on",
        exec,
        at: "2026-12-01T12:00:00.000Z",
      });
      expect(r.state).toBe("not_reachable");
      expect(f.store.getEdge("installed_on", "state", "testapp", "testbox")?.value).toBe("not_reachable");
      const artifact = f.store.getEdge("installed_on", "artifact_hash", "testapp", "runner");
      expect(artifact?.value).toBe("old-hash");
      expect(artifact?.observed_at).toBe("2026-11-01T00:00:00.000Z");
    } finally {
      rmSync(f.home, { recursive: true, force: true });
    }
  });

  it("one runner probing two machines keeps each machine's sightings separate", async () => {
    const f = fixture();
    try {
      writeFileSync(
        join(f.root, "machines", "otherbox.machine.md"),
        `---\n${YAML.stringify({ id: "otherbox", host: "otherbox.local", apps: [{ name: "testapp", path: "/opt/otherapp" }] })}---\n`,
      );
      const execFor = (version: string): FactsCommandRunner => async (command) => {
        if (command.includes("PRETTY_NAME")) {
          return { code: 0, stdout: "os=Test Linux\nkernel=6.1\narch=x86_64\nmodel=Box\ncpu=CPU\ncores=2\nmem_kb=1024\n", output: "" };
        }
        if (command.includes("sha256sum")) return { code: 0, stdout: `${version === "1.0.0" ? "a" : "b".repeat(1)}${"0".repeat(63)}\n`, output: "" };
        if (command.includes("--version")) return { code: 0, stdout: `testbin ${version}\n`, output: "" };
        if (command.startsWith("ldd ")) return { code: 0, stdout: "libc.so.6 => /lib/libc.so.6 (0x1)\n", output: "" };
        return { code: 1, stdout: "", output: `unexpected command: ${command}` };
      };
      const probe = (machine: string, version: string) =>
        probeAppFacts({
          root: f.root,
          store: f.store,
          machine,
          app: "testapp",
          runner: "runner",
          edgeRelation: "installed_on",
          exec: execFor(version),
          at: "2026-12-02T12:00:00.000Z",
        });
      await probe("testbox", "1.0.0");
      await probe("otherbox", "2.0.0");

      // each machine's install facts live under its own writer key
      expect(f.store.getEdge("installed_on", "version", "testapp", "testbox")?.value).toBe("testbin 1.0.0");
      expect(f.store.getEdge("installed_on", "version", "testapp", "otherbox")?.value).toBe("testbin 2.0.0");
      expect(f.store.getEdge("installed_on", "state", "testapp", "testbox")?.value).toBe("ok");
      expect(f.store.getEdge("installed_on", "state", "testapp", "otherbox")?.value).toBe("ok");
      // nothing was written under the runner's key
      expect(f.store.getEdge("installed_on", "version", "testapp", "runner")).toBeUndefined();
      const keys = [...f.store.listEdge("installed_on", "version").keys()].sort();
      expect(keys).toEqual(["otherbox/testapp", "testbox/testapp"]);
    } finally {
      rmSync(f.home, { recursive: true, force: true });
    }
  });

  it("the read fold picks the newest sighting across two writer machines", () => {
    const f = fixture();
    try {
      f.store.putEdge("installed_on", "version", "testapp", "1.0", "probe:old", {
        at: "2026-11-01T00:00:00.000Z",
        machine: "runner-a",
      });
      f.store.putEdge("installed_on", "version", "testapp", "1.1", "probe:new", {
        at: "2026-11-02T00:00:00.000Z",
        machine: "runner-b",
      });
      expect(f.store.getEdgeFolded("installed_on", "version", "testapp")?.value).toBe("1.1");
    } finally {
      rmSync(f.home, { recursive: true, force: true });
    }
  });
});

describe("a playbook cmd step", () => {
  it("can run te ops probe <machine>/<app> after a deploy step", async () => {
    const home = mkdtempSync(join(tmpdir(), "te-facts-step-"));
    try {
      const bin = join(home, "bin");
      mkdirSync(bin, { recursive: true });
      const marker = join(home, "probe-called");
      writeFileSync(join(bin, "te"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > ${marker}\n`);
      chmodSync(join(bin, "te"), 0o755);
      const r = await execStep(
        { id: "facts", kind: "cmd", run: "te ops probe testbox/testapp", expect_exit: 0, timeout: "10s", on_fail: "fail", optional: false },
        { id: "job-1", params: {} },
        {
          playbook: { secret_env: [] },
          cwd: home,
          env: { PATH: `${bin}:${process.env.PATH}` },
          logsDir: join(home, "logs"),
        },
      );
      expect(r.exit_code).toBe(0);
      expect(readFileSync(marker, "utf8").trim()).toBe("ops probe testbox/testapp");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("te ops probe <machine>/<app>", () => {
  let home: string;
  let root: string;
  let plansDir: string;
  let daemon: DaemonHandle;
  let binaryPath: string;

  beforeAll(async () => {
    delete process.env.TE_SESSION;
    home = mkdtempSync(join(tmpdir(), "te-facts-cli-"));
    root = join(home, "ws");
    plansDir = join(root, ".teamengage");
    mkdirSync(join(plansDir, "items", "WS"), { recursive: true });
    writeFileSync(join(plansDir, "workspace.yaml"), "name: ws\nprefix: WS\npacks: [teamengage, ops, apps]\n");
    const install = join(home, "install");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(install, "config"), { recursive: true });
    binaryPath = join(install, "bin", "testbin");
    copyFileSync("/bin/bash", binaryPath);
    writeFileSync(
      join(install, "config", "test.json"),
      JSON.stringify({ video: { device: "/dev/video0" }, auth: { api_key: "sk-ant-api03-AbCdEfGhIjKlMnOpQr" } }),
    );
    mkdirSync(join(root, "machines"), { recursive: true });
    mkdirSync(join(root, "apps"), { recursive: true });
    writeFileSync(
      join(root, "machines", "testbox.machine.md"),
      `---\n${YAML.stringify({ id: "testbox", host: hostname(), runner: true, apps: [{ name: "testapp", path: install }] })}---\n`,
    );
    writeFileSync(
      join(root, "apps", "testapp.app.md"),
      "---\nid: testapp\ntitle: test app\nstatus: active\nkind: module\nrun: ./bin/testbin -c config/test.json\n---\n",
    );
    for (const a of [
      ["init", "-b", "main"],
      ["config", "user.email", "t@t"],
      ["config", "user.name", "t"],
      ["add", "-A"],
      ["commit", "-m", "init"],
    ]) execFileSync("git", a, { cwd: plansDir });
    const ws = resolveWorkspace(root, { home });
    const store = new PlansStore(ws, "test");
    await store.init();
    const ctx: DaemonCtx = {
      home,
      machine: "test",
      workspaces: new Map([["ws", { ws, store }]]),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    daemon = await startDaemon({ home, register: (app) => registerApiRoutes(app, ctx) });
  }, 30_000);

  afterAll(async () => {
    await daemon.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("runs the scan from the CLI and writes the observed store", async () => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    let code: number;
    try {
      code = await opsCmd(["probe", "testbox/testapp", "--json"], home);
    } finally {
      console.log = origLog;
    }
    if (code !== 0) process.stderr.write(`\nprobe output:\n${lines.join("\n")}\n`);
    expect(code).toBe(0);
    const result = JSON.parse(lines.join("\n")) as { state: string; artifact_hash?: string; version?: string };
    expect(result.state).toBe("ok");
    expect(result.artifact_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.version).toContain("bash");

    const ws = resolveWorkspace(root, { home });
    const store = new ObservedStore({ pack: OPS_PACK, workspace: "ws", plansDir: ws.plansDir, home });
    const edge = (field: string) => store.getEdge("installed_on", field, "testapp", "testbox");
    expect(edge("artifact_hash")?.value).toBe(result.artifact_hash);
    expect(edge("version")?.value).toBe(result.version);
    expect(edge("state")?.value).toBe("ok");
    expect(Object.keys((edge("libs")?.value ?? {}) as Record<string, string>).length).toBeGreaterThan(0);
    const config = edge("config")?.value as { state: string; entries: Record<string, string> };
    expect(config.state).toBe("ok");
    expect(config.entries["auth.api_key"]).toBe("<redacted:anthropic_key>");
    expect(scanSecrets(JSON.stringify(config.entries))).toEqual([]);
    expect(store.get("facts", "testbox")?.value).toMatchObject({ arch: process.arch === "x64" ? "x86_64" : process.arch });
  }, 20_000);
});
