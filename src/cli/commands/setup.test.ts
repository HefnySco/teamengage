/**
 * src/cli/commands/setup.test.ts — `te setup` end to end (TE-0737).
 *
 * A mock adapter (unregistered id "mock-ide") proves selection, preview,
 * repeat setup, check and removal through the command; the generic path
 * covers a registry client with no adapter (windsurf) and an unknown name
 * (emacs). Every fixture home is a fresh tmp dir — never the real one.
 */

import { describe, it, expect, afterAll, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SETUP_HELP, setupCmd, type SetupDeps } from "./setup.js";
import { applyPlan, configEdit } from "../setup/changes.js";
import { genericPlan } from "../setup/generic.js";
import { registryEntry } from "../setup/registry.js";
import {
  CLIENT_SUPPORT,
  stdioServerSpec,
  type ClientAdapter,
  type ClientScope,
  type SetupEnv,
} from "../setup/types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-cmd-"));
  const ws = join(home, "ws");
  mkdirSync(ws, { recursive: true });
  homes.push(home);
  return { home, ws };
}
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function seedFile(base: string, rel: string, content = "{}\n"): string {
  const p = join(base, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}

/** captured output lines for one run */
function capture(): { lines: string[]; out: (l: string) => void } {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(l) };
}

/** a synthetic client — its config lives at <home>/.mock-ide/settings.json */
function mockAdapter(): ClientAdapter {
  const cfg = (env: SetupEnv) => join(env.home, ".mock-ide", "settings.json");
  return {
    record: {
      id: "mock-ide",
      display: "Mock IDE",
      kind: "editor",
      scopes: ["user", "workspace"],
      transports: ["stdio"],
      configFormat: "json",
      reload: "restart the mock",
      vendorSupport: { date: "2026-01-01", source: "https://mock.invalid/mcp", note: "fixture" },
      level: "unknown",
      evidence: {},
    },
    detect(env) {
      const dir = join(env.home, ".mock-ide");
      return {
        client: "mock-ide",
        host: existsSync(dir) ? "installed" : "absent",
        hits: existsSync(dir) ? [{ kind: "dir" as const, where: dir, detail: "mock dir" }] : [],
      };
    },
    plan(env, scope) {
      const file =
        scope === "workspace" ? join(env.workspaceRoot!, ".mock-ide", "settings.json") : cfg(env);
      return {
        client: "mock-ide",
        scope,
        server: stdioServerSpec(env.teCommand, "coder"),
        changes: [{ kind: "config-edit", target: file, note: "register teamengage" }],
        userActions: ["restart the mock"],
      };
    },
    verify(env) {
      const text = existsSync(cfg(env)) ? readFileSync(cfg(env), "utf8") : "";
      return text.includes('"teamengage"')
        ? { result: "verified" as const, note: "the teamengage entry answers inside the mock" }
        : { result: "user_action_required" as const, note: "no entry yet — run setup first" };
    },
  };
}

function deps(env: SetupEnv, extra?: Partial<SetupDeps>) {
  const cap = capture();
  const d: SetupDeps = {
    env,
    pathDirs: [],
    adapters: new Map([["mock-ide", mockAdapter()]]),
    interactive: false,
    out: cap.out,
    ...extra,
  };
  return { d, lines: cap.lines };
}

describe("te setup — help and mode coverage", () => {
  it("names every mode and flag in the command help", () => {
    for (const s of [
      "--detect",
      "--agent",
      "--scope",
      "--profile",
      "--apply",
      "--uninstall",
      "--check",
      "--yes",
      "--json",
      "noninteractive",
    ]) {
      expect(SETUP_HELP, `help misses '${s}'`).toContain(s);
    }
    // the default never enables human powers — the help says so
    expect(SETUP_HELP).toContain("never human or full");
  });

  it("--help prints the screen through printUsage and exits 0", async () => {
    const spy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await setupCmd(["--help"])).toBe(0);
      expect(spy.mock.calls.flat().join("")).toContain("te setup");
    } finally {
      spy.mockRestore();
    }
  });

  it("--detect reports the registry and adapter clients without writing", async () => {
    const { home, ws } = tmpHome();
    seedFile(home, ".cursor/mcp.json");
    mkdirSync(join(home, ".mock-ide"), { recursive: true });
    const { d, lines } = deps({ home, workspaceRoot: ws, teCommand: "/fixture/te" });
    expect(await setupCmd([], undefined, d)).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("cursor  installed");
    expect(text).toContain("mock-ide  installed");
    expect(text).toContain("absent:");
  });
});

describe("te setup — a mock adapter proves the flow", () => {
  it("selects the client, previews and writes nothing", async () => {
    const { home, ws } = tmpHome();
    const { d, lines } = deps({ home, workspaceRoot: ws, teCommand: "/fixture/te" });
    expect(await setupCmd(["--agent", "mock-ide"], undefined, d)).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("client: Mock IDE (mock-ide)");
    expect(text).toContain("host: absent");
    expect(text).toContain('stdio "/fixture/te mcp --profile coder"');
    expect(text).toContain(join(home, ".mock-ide", "settings.json"));
    expect(existsSync(join(home, ".mock-ide", "settings.json"))).toBe(false);
  });

  it("refuses a noninteractive apply without --yes and writes nothing", async () => {
    const { home, ws } = tmpHome();
    const { d, lines } = deps({ home, workspaceRoot: ws, teCommand: "/fixture/te" });
    const code = await setupCmd(["--agent", "mock-ide", "--apply"], undefined, d);
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("noninteractive: nothing was written");
    expect(lines.join("\n")).toContain("--yes");
    expect(existsSync(join(home, ".mock-ide"))).toBe(false);
  });

  it("cancels an interactive apply on a 'no' answer", async () => {
    const { home, ws } = tmpHome();
    const { d, lines } = deps(
      { home, workspaceRoot: ws, teCommand: "/fixture/te" },
      { interactive: true, ask: async () => false },
    );
    expect(await setupCmd(["--agent", "mock-ide", "--apply"], undefined, d)).toBe(1);
    expect(lines.join("\n")).toContain("cancelled — nothing was written");
    expect(existsSync(join(home, ".mock-ide"))).toBe(false);
  });

  it("applies with --yes, repeats with no diff, checks and removes", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };

    // apply — the entry lands; the reload step keeps the result user_action_required
    let run = deps(env);
    expect(await setupCmd(["--agent", "mock-ide", "--apply", "--yes"], undefined, run.d)).toBe(1);
    const cfg = join(home, ".mock-ide", "settings.json");
    const written = JSON.parse(readFileSync(cfg, "utf8")) as {
      mcpServers: { teamengage: { command: string; args: string[] } };
    };
    expect(written.mcpServers.teamengage).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });
    let text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    expect(text).toContain("you must: restart the mock");
    expect(text).toContain("runnable once the client reloads");

    // repeat setup — identical plan, no diff
    run = deps(env);
    expect(await setupCmd(["--agent", "mock-ide", "--apply", "--yes"], undefined, run.d)).toBe(1);
    text = run.lines.join("\n");
    expect(text).toContain("unchanged: ");
    expect(text).toContain("already set");

    // check — the adapter's verify proves it inside the client
    run = deps(env);
    expect(await setupCmd(["--agent", "mock-ide", "--check"], undefined, run.d)).toBe(0);
    expect(run.lines.join("\n")).toContain("check: verified");

    // removal — nothing of the plan remains
    run = deps(env);
    expect(await setupCmd(["--agent", "mock-ide", "--uninstall", "--yes"], undefined, run.d)).toBe(
      0,
    );
    const after = JSON.parse(readFileSync(cfg, "utf8")) as { mcpServers?: Record<string, unknown> };
    expect(after.mcpServers?.teamengage).toBeUndefined();
  });

  it("writes the workspace scope under the project root", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "mock-ide", "--scope", "workspace", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);
    const cfg = join(ws, ".mock-ide", "settings.json");
    expect(readFileSync(cfg, "utf8")).toContain('"teamengage"');
  });
});

describe("te setup — the generic path", () => {
  it("sets up a registry client with no adapter and preserves other entries", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      home,
      ".config/devin/mcp_config.json",
      JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    // user scope — the home file keeps its other server
    expect(
      await setupCmd(
        ["--agent", "windsurf", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);
    const cfg = JSON.parse(readFileSync(join(home, ".config/devin/mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args?: string[] }>;
    };
    expect(cfg.mcpServers.other).toEqual({ command: "other-tool" });
    expect(cfg.mcpServers.teamengage).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });
  });

  it("checks a generic client honestly: runnable, never proven", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    // roo-code has no adapter — the generic path drives it end to end
    // nothing configured yet → user_action_required, exit 1
    expect(await setupCmd(["--agent", "roo-code", "--check"], undefined, run.d)).toBe(1);
    expect(run.lines.join("\n")).toContain("no 'teamengage' entry");

    run = deps(env);
    await setupCmd(["--agent", "roo-code", "--apply", "--yes"], undefined, run.d);
    run = deps(env);
    expect(await setupCmd(["--agent", "roo-code", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("the server is runnable");
    expect(text).toContain("unproven");
    expect(text).toContain("result: configured");
  });

  it("routes the entry through the client's own servers pointer (opencode mcp.servers)", () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    // opencode has a real adapter now — its entry keeps the only custom
    // serversPointer, so the generic plan is driven here directly
    const plan = genericPlan(env, registryEntry("opencode")!, "user", "coder");
    applyPlan(env, plan, {});
    const cfg = JSON.parse(readFileSync(join(home, ".config/opencode/opencode.json"), "utf8")) as {
      mcp: { servers: Record<string, unknown> };
    };
    expect(cfg.mcp.servers.teamengage).toBeDefined();
  });

  it("an unknown client gets command, arguments, manual verification and an honest status", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const { d, lines } = deps(env);
    expect(await setupCmd(["--agent", "emacs"], undefined, d)).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("'emacs': unknown");
    expect(text).toContain("server (stdio): /fixture/te mcp --profile coder");
    expect(text).toContain('"mcpServers"');
    expect(text).toContain('"command": "/fixture/te"');
    expect(text).toContain("verify by hand");
    expect(text).toContain("status: unsupported");
    // nothing was written — there is no file to write to
    expect(existsSync(join(home, ".emacs"))).toBe(false);
  });

  it("a missing te command gives an actionable path remedy", async () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the fallback names the node entry
    const env: SetupEnv = { home, workspaceRoot: ws };
    const { d, lines } = deps(env, { pathDirs: [] });
    expect(await setupCmd(["--agent", "emacs"], undefined, d)).toBe(1);
    const text = lines.join("\n");
    expect(text).toContain("'te' is not on PATH");
    expect(text).toContain("dist/cli/main.js");
    expect(text).toContain("npm link");
  });
});

describe("te setup — guards and defaults", () => {
  it("never installs human powers: human and full profiles are refused", async () => {
    const { home, ws } = tmpHome();
    for (const bad of ["human", "full", "bogus"]) {
      const { d, lines } = deps({ home, workspaceRoot: ws, teCommand: "/fixture/te" });
      expect(await setupCmd(["--agent", "mock-ide", "--profile", bad], undefined, d)).toBe(2);
      expect(lines.join("\n")).toContain("grant powers setup never installs");
    }
  });

  it("the default profile is coder — no dispatch, no human tools", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    await setupCmd(["--agent", "mock-ide", "--apply", "--yes"], undefined, run.d);
    expect(run.lines.join("\n")).toContain("result: user_action_required");
    const cfg = JSON.parse(readFileSync(join(home, ".mock-ide", "settings.json"), "utf8")) as {
      mcpServers: { teamengage: { args: string[] } };
    };
    expect(cfg.mcpServers.teamengage.args).toEqual(["mcp", "--profile", "coder"]);
    expect(cfg.mcpServers.teamengage.args).not.toContain("--human");
  });

  it("ambiguous names report the candidates and write nothing", async () => {
    const { home, ws } = tmpHome();
    const { d, lines } = deps({ home, workspaceRoot: ws, teCommand: "/fixture/te" });
    expect(await setupCmd(["--agent", "open"], undefined, d)).toBe(2);
    const text = lines.join("\n");
    expect(text).toContain("ambiguous 'open'");
    expect(text).toContain("codex");
    expect(text).toContain("opencode");
  });

  it("--apply without --agent is a usage error", async () => {
    const { home, ws } = tmpHome();
    const { d, lines } = deps({ home, workspaceRoot: ws, teCommand: "/fixture/te" });
    expect(await setupCmd(["--apply"], undefined, d)).toBe(2);
    expect(lines.join("\n")).toContain("--agent");
  });

  it("an unsupported scope is refused before any plan", async () => {
    const { home, ws } = tmpHome();
    const { d, lines } = deps({ home, workspaceRoot: ws, teCommand: "/fixture/te" });
    const code = await setupCmd(["--agent", "mock-ide", "--scope", "bogus"], undefined, d);
    expect(code).toBe(2);
    expect(lines.join("\n")).toContain("--scope takes user|workspace");
  });

  it("keeps fixtures out of the real home", () => {
    for (const home of homes) expect(home.startsWith(tmpdir())).toBe(true);
  });
});

/** an executable fake in a fresh bin dir — body is the script after the shebang */
function fakeBin(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return dir;
}

/** run fn with dir prepended to the real PATH — command changes spawn through the shell */
async function withPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const old = process.env.PATH;
  process.env.PATH = `${dir}${old ? `:${old}` : ""}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = old;
  }
}

/**
 * A claude-code adapter stub with no user actions — apply can reach
 * 'configured' (exit 0), which the real adapter never does (its reload
 * and hooks steps always pend). The graphify step keys off the client
 * id, so the stub keeps the real record.
 */
function claudeStub(): ClientAdapter {
  const rec = CLIENT_SUPPORT.find((r) => r.id === "claude-code")!;
  return {
    record: rec,
    detect: () => ({ client: "claude-code", host: "installed", hits: [] }),
    plan: (env: SetupEnv, scope: ClientScope) => ({
      client: "claude-code",
      scope,
      server: stdioServerSpec(env.teCommand, "coder"),
      changes: [
        configEdit(join(env.home, ".claude.json"), undefined, "register 'teamengage'"),
      ],
      userActions: [],
    }),
    verify: () => ({ result: "configured" as const, note: "stub verify" }),
  };
}

describe("te setup — the graphify step", () => {
  it("previews the package install and 'graphify install --platform claude'; workspace adds --project", async () => {
    const { home, ws } = tmpHome();
    const bindir = join(home, "bin");
    fakeBin(bindir, "uv", `echo "uv $@" >> ${join(home, "calls.log")}`);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };

    // user scope — the install command and the platform command, no --project
    let run = deps(env, { pathDirs: [bindir] });
    expect(
      await setupCmd(["--agent", "claude-code", "--scope", "user"], undefined, run.d),
    ).toBe(0);
    let text = run.lines.join("\n");
    expect(text).toContain("tool install graphifyy");
    expect(text).toContain("install --platform claude");
    expect(text).not.toContain("--project");
    // the '# graphify' block file is named — expected, not a surprise
    expect(text).toContain(".claude/CLAUDE.md");

    // workspace scope — --project and the run happens inside the root
    run = deps(env, { pathDirs: [bindir] });
    expect(
      await setupCmd(["--agent", "claude-code", "--scope", "workspace"], undefined, run.d),
    ).toBe(0);
    text = run.lines.join("\n");
    expect(text).toContain("--project");
    expect(text).toContain(ws);
  });

  it("apply runs 'uv tool install graphifyy', then 'graphify install --platform claude'", async () => {
    const { home, ws } = tmpHome();
    const bindir = join(home, "bin");
    const log = join(home, "calls.log");
    // the fake uv logs its call and drops a fake graphify into the same bin dir
    fakeBin(
      bindir,
      "uv",
      [
        `echo "uv $@" >> ${log}`,
        `printf '#!/bin/sh\\necho "graphify $@" >> ${log}\\necho "0.9.130"\\n' > ${bindir}/graphify`,
        `chmod +x ${bindir}/graphify`,
      ].join("\n"),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env, { pathDirs: [bindir] });
    await withPath(bindir, () =>
      setupCmd(["--agent", "claude-code", "--scope", "user", "--apply", "--yes"], undefined, run.d),
    );
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("uv tool install graphifyy");
    expect(calls).toContain("graphify install --platform claude");
    expect(calls.indexOf("uv tool install")).toBeLessThan(calls.indexOf("graphify install"));
  });

  it("no uv and no pipx: prints the install command for the human, writes the rest, exits 0", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    // pathDirs [] — no graphify, no uv, no pipx anywhere setup looks
    const run = deps(env, { pathDirs: [], adapters: new Map([["claude-code", claudeStub()]]) });
    expect(
      await setupCmd(["--agent", "claude-code", "--scope", "user", "--apply", "--yes"], undefined, run.d),
    ).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("uv tool install graphifyy");
    expect(text).toContain("pipx install graphifyy");
    expect(text).toContain("result: configured");
    // the MCP entry still landed — graphify absence never blocks the client setup
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toContain("teamengage");
  });

  it("--no-graphify leaves graphify out of the preview and the apply", async () => {
    const { home, ws } = tmpHome();
    const bindir = join(home, "bin");
    const log = join(home, "calls.log");
    fakeBin(bindir, "uv", `echo "uv $@" >> ${log}`);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const adapters = new Map([["claude-code", claudeStub()]]);

    let run = deps(env, { pathDirs: [bindir], adapters });
    expect(
      await setupCmd(
        ["--agent", "claude-code", "--scope", "user", "--no-graphify"],
        undefined,
        run.d,
      ),
    ).toBe(0);
    expect(run.lines.join("\n")).not.toContain("graphify");

    run = deps(env, { pathDirs: [bindir], adapters });
    expect(
      await setupCmd(
        ["--agent", "claude-code", "--scope", "user", "--no-graphify", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(0);
    expect(existsSync(log)).toBe(false);
  });

  it("--check prints one graphify line with the version and the skill state", async () => {
    const { home, ws } = tmpHome();
    const bindir = join(home, "bin");
    fakeBin(bindir, "graphify", `if [ "$1" = "--version" ]; then echo "graphify 0.9.130"; fi`);
    seedFile(home, ".claude/skills/graphify/SKILL.md", "skill\n");
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env, { pathDirs: [bindir] });
    await setupCmd(["--agent", "claude-code", "--scope", "user", "--check"], undefined, run.d);
    const text = run.lines.join("\n");
    const graphifyLines = text.split("\n").filter((l) => l.startsWith("graphify:"));
    expect(graphifyLines).toHaveLength(1);
    expect(graphifyLines[0]).toContain("0.9.130");
    expect(graphifyLines[0]).toContain("skill: installed");
  });

  it("--uninstall names 'graphify uninstall' as the human's step and never runs it", async () => {
    const { home, ws } = tmpHome();
    const bindir = join(home, "bin");
    const log = join(home, "calls.log");
    fakeBin(bindir, "graphify", `echo "graphify $@" >> ${log}`);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env, { pathDirs: [bindir], adapters: new Map([["claude-code", claudeStub()]]) });
    await setupCmd(
      ["--agent", "claude-code", "--scope", "user", "--uninstall", "--yes"],
      undefined,
      run.d,
    );
    expect(run.lines.join("\n")).toContain("graphify uninstall");
    // graphify uninstall removes every platform at once — te never runs it
    expect(existsSync(log) ? readFileSync(log, "utf8") : "no log").toBe("no log");
  });

  it("a client with no graphify platform reports unsupported and writes nothing extra", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env, { pathDirs: [] });
    expect(await setupCmd(["--agent", "windsurf", "--scope", "user"], undefined, run.d)).toBe(0);
    expect(run.lines.join("\n")).toContain("graphify: unsupported for 'windsurf'");
  });
});
