import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import YAML from "yaml";
import { daemonJsonPath, readDaemonInfo } from "../src/daemon/server/server.js";

/** TE-0516: two loaded workspaces may not share an ID prefix. */

function makeWorkspace(home: string, name: string, prefix: string): string {
  const root = join(home, name);
  const plans = join(root, ".teamengage");
  for (const dir of ["items", "claims", "decisions", "events"]) {
    mkdirSync(join(plans, dir), { recursive: true });
  }
  writeFileSync(
    join(plans, "workspace.yaml"),
    `name: ${name}\nprefix: ${prefix}\nmode: overlay\ncommit: false\n`,
  );
  return root;
}

async function waitForDaemon(home: string, child: ReturnType<typeof spawn>, out: () => string) {
  const path = daemonJsonPath(home);
  for (let i = 0; i < 300 && !existsSync(path); i++) {
    if (child.exitCode !== null) throw new Error(`daemon exited ${child.exitCode}: ${out()}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const info = readDaemonInfo(home);
  if (!info) throw new Error(`daemon did not start: ${out()}`);
  return info;
}

describe("machine-wide prefix collision", () => {
  it("loads both workspaces and shows one collision finding in each inbox", async () => {
    const home = mkdtempSync(join(tmpdir(), "te-prefix-collision-"));
    const one = makeWorkspace(home, "one", "TG");
    const two = makeWorkspace(home, "two", "TG");
    mkdirSync(join(home, ".teamengage"), { recursive: true });
    writeFileSync(
      join(home, ".teamengage", "workspaces.yaml"),
      YAML.stringify({ workspaces: { one: { root: one }, two: { root: two } } }),
    );

    const preferredPort = 52000 + Math.floor(Math.random() * 2000);
    const child = spawn(
      process.execPath,
      [join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"), "src/daemon/main.ts"],
      {
        env: { ...process.env, TEAMENGAGE_HOME: home, TE_PORT: String(preferredPort) },
        cwd: process.cwd(),
      },
    );
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    try {
      const info = await waitForDaemon(home, child, () => out);
      const health = (await (await fetch(`http://127.0.0.1:${info.port}/health`)).json()) as {
        workspaces?: string[];
      };
      expect(health.workspaces?.sort()).toEqual(["one", "two"]);

      const auth = { authorization: `Bearer ${info.token}` };
      for (const workspace of ["one", "two"]) {
        // TE-0551: the inbox carries finding counts only — the list lives
        // on /api/findings now (machine findings merge into every ws reply)
        const res = await fetch(`http://127.0.0.1:${info.port}/api/findings?ws=${workspace}`, {
          headers: auth,
        });
        expect(res.status).toBe(200);
        const findings = (await res.json()) as Array<{ kind: string; message: string }>;
        const collisions = findings.filter((f) =>
          f.message.includes("ID prefix 'TG'"),
        );
        expect(collisions).toHaveLength(1);
        expect(collisions[0].kind).toBe("duplicate_id");
        expect(collisions[0].message).toContain("workspace 'one'");
        expect(collisions[0].message).toContain("workspace 'two'");
      }
    } finally {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ]);
      child.kill("SIGKILL");
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);
});
