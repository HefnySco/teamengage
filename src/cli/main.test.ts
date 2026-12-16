import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

describe("scaffold", () => {
  it("package.json declares ESM, node>=22 and the te/teamengage bins", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      type: string;
      version: string;
      engines: { node: string };
      bin: Record<string, string>;
    };
    expect(pkg.type).toBe("module");
    expect(pkg.engines.node).toBe(">=22");
    expect(pkg.bin.te).toBeDefined();
    expect(pkg.bin.teamengage).toBeDefined();
    expect(pkg.bin.teamengaged).toBeDefined();
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("module folders exist", () => {
    for (const d of ["core", "daemon", "mcp", "cli"]) {
      expect(existsSync(join(root, "src", d, "index.ts")), `src/${d}`).toBe(true);
    }
    expect(existsSync(join(root, "web"))).toBe(true);
  });
});

/**
 * `te help` / `te help all` (TE-0266): help is the map of the CLI — a command
 * in the dispatch switch with no usage row is invisible to the human. main()
 * runs on import, so this reads the source like the ops-floor css scan does:
 * the USAGE/ USAGE_ALL literals and the `case` labels of the switch.
 */

const src = readFileSync(join(here, "main.ts"), "utf8");

const template = (name: string) => {
  const m = new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`).exec(src);
  expect(m, `${name} literal not found in main.ts`).not.toBeNull();
  return m![1];
};
const USAGE = template("USAGE");
const USAGE_ALL = template("USAGE_ALL");
const cases = [...src.matchAll(/^\s+case "([^"]+)"/gm)].map((m) => m[1]);

describe("te help", () => {
  it("no args or --help prints the short usage, which names the loop commands", () => {
    expect(src).toContain("args.length === 0");
    expect(src).toContain('args.includes("--help")');
    expect(src).toContain("printUsage(USAGE)");
    for (const cmd of ["te run", "te wait", "te status", "te approve", "te answer", "te accept", "te reject", "te help all"]) {
      expect(USAGE, `USAGE misses '${cmd}'`).toContain(cmd);
    }
  });

  it("te help all prints USAGE_ALL — every dispatched command has a usage row", () => {
    expect(src).toContain('rest[0] === "all" ? USAGE_ALL : USAGE');
    expect(cases.length).toBeGreaterThan(50);
    for (const c of cases) {
      expect(USAGE_ALL, `USAGE_ALL has no row for '${c}'`).toMatch(new RegExp(`\\b${c}\\b`));
    }
  });

  it("the import row names every flag importCmd accepts (TE-0572)", () => {
    const row = USAGE_ALL.split("\n").find((l) => /^\s+import\s/.test(l));
    expect(row, "USAGE_ALL has no import row").toBeDefined();
    for (const flag of ["--project", "--type", "--apply", "--ws", "--json"]) {
      expect(row, `import row misses '${flag}'`).toContain(flag);
    }
  });

  it("the skills row names every flag skillsCmd accepts (TE-0572)", () => {
    const row = USAGE_ALL.split("\n").find((l) => /^\s+skills\s/.test(l));
    expect(row, "USAGE_ALL has no skills row").toBeDefined();
    for (const flag of ["--install", "--uninstall", "--check", "--dir", "--src", "--ws"]) {
      expect(row, `skills row misses '${flag}'`).toContain(flag);
    }
  });

  it("the setup row names every flag setupCmd accepts (TE-0737)", () => {
    const row = USAGE_ALL.split("\n").find((l) => /^\s+setup\s/.test(l));
    expect(row, "USAGE_ALL has no setup row").toBeDefined();
    for (const flag of [
      "--detect",
      "--agent",
      "--scope",
      "--profile",
      "--apply",
      "--uninstall",
      "--check",
      "--yes",
      "--json",
    ]) {
      expect(row, `setup row misses '${flag}'`).toContain(flag);
    }
  });

  it("the agents-md row names the global install flag (TE-0572)", () => {
    const row = USAGE_ALL.split("\n").find((l) => /^\s+agents-md\s/.test(l));
    expect(row, "USAGE_ALL has no agents-md row").toBeDefined();
    expect(row).toContain("--global [--install]");
  });

  it("te import with no folder prints a usage line that names --ws <name> (TE-0572)", () => {
    const importSrc = readFileSync(join(here, "commands", "import.ts"), "utf8");
    const usage = /usage: te import[^"\n]*/.exec(importSrc);
    expect(usage, "import usage line not found").not.toBeNull();
    expect(usage![0]).toContain("--ws <name>");
  });

  it("an unknown command prints the short usage and exits 2", () => {
    const def = /default:([\s\S]*?)\n {2}\}\n\}/.exec(src);
    expect(def, "default case not found").not.toBeNull();
    expect(def![1]).toContain("unknown command");
    expect(def![1]).toContain("process.stdout.write(USAGE)");
    expect(def![1]).toContain("return 2");
  });
});

/* ----------------------------------------------------------------------- */
/* te guard mail delivery (TE-0287 / T3): mergeHooks carries the PostToolUse */
/* + UserPromptSubmit entries, and the dist hook hands a session its queued  */
/* mail as additionalContext.                                              */
/* ----------------------------------------------------------------------- */

import { describe as d3, it as it3, expect as expect3, beforeAll as beforeAll3, afterAll as afterAll3 } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join3, resolve as resolve3 } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mergeHooks } from "./commands/guard.js";
import { PlansStore } from "../daemon/store/store.js";
import { resolveWorkspace } from "../core/config/config.js";
import { startDaemon, type DaemonHandle } from "../daemon/server/server.js";
import type { DaemonCtx } from "../daemon/server/context.js";
import { SessionRegistry } from "../daemon/sessions/sessions.js";
import { EventBus, registerEventRoutes } from "../daemon/api/events.js";
import { registerApiRoutes } from "../daemon/api/api.js";
import { registerAgentRoutes } from "../agent/http.js";

d3("te hooks merge: mail entries (TE-0287)", () => {
  const ours = 'node "/x/dist/cli/main.js" guard';

  it3("install adds PostToolUse and UserPromptSubmit once; uninstall removes them", () => {
    const once = mergeHooks({}, ours);
    expect3(once.hooks!.PostToolUse).toEqual([
      { matcher: "*", hooks: [{ type: "command", command: ours, timeout: 10 }] },
    ]);
    expect3(once.hooks!.UserPromptSubmit).toEqual([
      { hooks: [{ type: "command", command: ours, timeout: 10 }] },
    ]);
    // idempotent — a reinstall replaces, never duplicates
    expect3(mergeHooks(once, ours)).toEqual(once);
    // uninstall removes every te hook entry, keeps foreign ones
    const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "log.sh" }] };
    const off = mergeHooks(
      mergeHooks({ hooks: { PostToolUse: [foreign], UserPromptSubmit: [foreign] } }, ours),
      null,
    );
    expect3(off.hooks!.PostToolUse).toEqual([foreign]);
    expect3(off.hooks!.UserPromptSubmit).toEqual([foreign]);
    expect3(mergeHooks(mergeHooks({}, ours), null)).toEqual({});
  });
});

d3("te guard mail delivery end-to-end (dist) (TE-0287)", () => {
  let home3: string;
  let plans3: string;
  let ctx3: DaemonCtx;
  let daemon3: DaemonHandle;
  const cli = resolve3("dist/cli/main.js");

  // async spawn — the daemon lives in this process; spawnSync would block
  // the event loop and the child's mail fetch could never be answered
  const guard = (input: unknown, env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string }>((res2) => {
      const e = { ...process.env, TEAMENGAGE_HOME: home3 };
      delete e.TE_SESSION;
      delete e.TE_PORT;
      Object.assign(e, env);
      const p = spawn("node", [cli, "guard"], { env: e });
      let out = "";
      p.stdout.on("data", (c) => (out += c));
      p.stdin.end(JSON.stringify(input));
      p.on("close", (code) => res2({ code, out }));
    });

  const api3 = (path: string, init: RequestInit = {}) =>
    fetch(`${daemon3.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${daemon3.token}`, ...(init.headers ?? {}) },
    });

  /**
   * The hook's daemon fetch has a fixed 1 s timeout and fails open with empty
   * stdout — under parallel load a slow daemon can lose the reply after it
   * already delivered the mail. Poll the guard until it prints the block: a
   * still-queued message is retried as-is; a delivered one (reply lost to the
   * timeout) is replaced by a fresh tell so the next call has mail to hand over.
   */
  const guardMail = async (
    item: string,
    text: string,
    input: unknown,
    env: Record<string, string>,
  ) => {
    const store3 = ctx3.workspaces.get("ws")!.store;
    const deadline = Date.now() + 20_000;
    let pending: { id: string } | undefined;
    for (;;) {
      if (!pending) {
        const told = await api3(`/api/items/${item}/tell`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
        });
        pending = (await told.json()) as { id: string };
      }
      const m = pending;
      const r = await guard(input, env);
      if (r.out || Date.now() >= deadline) return { r, m };
      const rec = await store3.mailStore.get(m.id);
      if (rec && rec.state !== "queued") pending = undefined;
      await new Promise((res) => setTimeout(res, 250));
    }
  };

  beforeAll3(async () => {
    home3 = mkdtempSync(join3(tmpdir(), "te-mail-hook-"));
    const wsroot = join3(home3, "ws");
    plans3 = join3(wsroot, ".teamengage");
    mkdirSync(join3(plans3, "items", "WS"), { recursive: true });
    writeFileSync(
      join3(plans3, "workspace.yaml"),
      "name: ws\nprefix: WS\nresources:\n  self: { kind: git, path: . }\n",
    );
    execFileSync("git", ["init", "-b", "main"], { cwd: plans3 });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: plans3 });
    execFileSync("git", ["config", "user.name", "t"], { cwd: plans3 });
    for (const id of ["WS-0001", "WS-0002"]) {
      writeFileSync(
        join3(plans3, "items", "WS", `${id}.md`),
        `---\nid: ${id}\ntype: task\ntitle: ${id}\nstatus: ready\nversion: 1\n---\n\n## Summary\n${id}\n`,
      );
    }
    execFileSync("git", ["add", "-A"], { cwd: plans3 });
    execFileSync("git", ["commit", "-m", "init"], { cwd: plans3 });

    const ws = resolveWorkspace(wsroot, { home: home3 });
    const store = new PlansStore(ws, "test");
    await store.init();
    ctx3 = {
      home: home3,
      machine: "test",
      workspaces: new Map([["ws", { ws, store }]]),
      sessions: new SessionRegistry("test"),
      bus: new EventBus(),
    };
    store.onEvent = (ev) => ctx3.bus.publish(ev);
    daemon3 = await startDaemon({
      home: home3,
      register: (app) => {
        registerApiRoutes(app, ctx3);
        registerEventRoutes(app, ctx3.bus);
        registerAgentRoutes(app, ctx3);
      },
    });
  }, 30_000);

  afterAll3(async () => {
    await daemon3.close();
    rmSync(home3, { recursive: true, force: true });
  });

  it3("PostToolUse with TE_SESSION hands the session its queued mail and marks it delivered via hook", async () => {
    const h = await fetch(`${daemon3.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: "hook-agent" }),
    });
    const token = /^token (\S+)/m.exec(await h.text())![1];
    expect3((await fetch(`${daemon3.url}/agent/claim/WS-0001`, { method: "POST", headers: { "x-te-session": token } })).status).toBe(200);
    const { r, m } = await guardMail(
      "WS-0001",
      "check the antenna plug",
      { hook_event_name: "PostToolUse", tool_name: "Bash", cwd: home3 },
      { TE_SESSION: token },
    );
    expect3(r.code).toBe(0);
    const out = JSON.parse(r.out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect3(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect3(out.hookSpecificOutput.additionalContext).toContain(
      `MESSAGE FROM THE HUMAN (${m.id}, normal): check the antenna plug — answer with ack ${m.id} {reply}`,
    );

    // marked delivered via hook — the next poll has nothing left
    const again = await fetch(`${daemon3.url}/agent/mail`, { headers: { "x-te-session": token } });
    expect3(await again.text()).toContain("no mail");
    const record = (await ctx3.workspaces.get("ws")!.store.mailStore.list()).find((x) => x.id === m.id);
    expect3(record).toMatchObject({ state: "delivered", delivered_via: "hook" });
  }, 30_000);

  it3("UserPromptSubmit delivers the same block; no session or a silent daemon prints nothing", async () => {
    const h = await fetch(`${daemon3.url}/agent/hello`, {
      method: "POST",
      body: JSON.stringify({ agent: "prompt-agent" }),
    });
    const token = /^token (\S+)/m.exec(await h.text())![1];
    expect3(
      (await fetch(`${daemon3.url}/agent/claim/WS-0002`, { method: "POST", headers: { "x-te-session": token } })).status,
    ).toBe(200);
    const { r } = await guardMail(
      "WS-0002",
      "stop what you are doing",
      { hook_event_name: "UserPromptSubmit", prompt: "hi", cwd: home3 },
      { TE_SESSION: token },
    );
    expect3(r.code).toBe(0);
    const out = JSON.parse(r.out) as { hookSpecificOutput: { additionalContext: string } };
    expect3(out.hookSpecificOutput.additionalContext).toContain("MESSAGE FROM THE HUMAN (M-");
    expect3(out.hookSpecificOutput.additionalContext).toContain("urgent");

    // no TE_SESSION anywhere: nothing is printed, exit 0
    const none = await guard({ hook_event_name: "PostToolUse", tool_name: "Bash", cwd: home3 }, { TE_PORT: "" });
    expect3(none).toEqual({ code: 0, out: "" });

    // a daemon that accepts but never answers: the 1 s timeout fails open
    const hang: Server = createServer(() => {});
    await new Promise<void>((res) => hang.listen(0, "127.0.0.1", res));
    const port = (hang.address() as AddressInfo).port;
    const hangHome = mkdtempSync(join3(tmpdir(), "te-mail-hang-"));
    mkdirSync(join3(hangHome, ".teamengage"), { recursive: true });
    writeFileSync(
      join3(hangHome, ".teamengage", "daemon.json"),
      JSON.stringify({ port, token: "x", pid: process.pid }),
    );
    const t0 = Date.now();
    const hung = await guard(
      { hook_event_name: "UserPromptSubmit", prompt: "hi", cwd: home3 },
      { TE_SESSION: "tok-x", TEAMENGAGE_HOME: hangHome },
    );
    // fails open per call — the bound only proves it is not a hang; a
    // loaded worker stretches the process spawns (TE-0817)
    expect3(Date.now() - t0).toBeLessThan(30_000);
    expect3(hung).toEqual({ code: 0, out: "" });
    await new Promise<void>((res) => hang.close(() => res()));
    rmSync(hangHome, { recursive: true, force: true });
    // ~23 s of real daemon round-trips idle — past 30 s on a loaded
    // parity worker (TE-0817)
  }, 90_000);
});
