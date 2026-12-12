/**
 * src/cli/setup/clients/vscode-copilot.test.ts — the VS Code + Copilot
 * adapter end to end through `te setup` (TE-0739).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a new setup writes the workspace
 * .mcp.json mcpServers entry, an unrelated server and JSONC comments
 * survive, a repeat setup has no diff, a failed check reports honestly,
 * and removal undoes only what setup installed. The user scope writes
 * the Copilot mcp-config.json (or $COPILOT_HOME when set). Every
 * fixture home is a fresh tmp dir — never the real one, never user data.
 */

import { describe, it, expect, afterAll } from "vitest";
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
import { setupCmd, type SetupDeps } from "../../commands/setup.js";
import { vscodeCopilotAdapter } from "./vscode-copilot.js";
import type { SetupEnv } from "../types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-vsc-"));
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

/** a real 'te' stand-in so verify() sees a resolving command */
function seedTe(home: string): string {
  const te = seedFile(home, "bin/te", "#!/bin/sh\n");
  chmodSync(te, 0o755);
  return te;
}

function capture(): { lines: string[]; out: (l: string) => void } {
  const lines: string[] = [];
  return { lines, out: (l) => lines.push(l) };
}

function deps(env: SetupEnv, extra?: Partial<SetupDeps>) {
  const cap = capture();
  const d: SetupDeps = {
    env,
    pathDirs: [],
    interactive: false,
    out: cap.out,
    ...extra,
  };
  return { d, lines: cap.lines };
}

const WS_CFG = ".mcp.json";
const USER_CFG = join(".copilot", "mcp-config.json");
const LEGACY_CFG = join(".vscode", "mcp.json");

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[] } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent vscode-copilot — workspace scope (the default)", () => {
  it("a new setup writes the project .mcp.json entry and names the trust step", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "vscode-copilot", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(
      await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    // the client owns the trust step — named outright in the plan
    expect(text).toContain("trust");

    // the effective command and arguments — not just file creation
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });

    // the user-scope file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });

  it("keeps an existing unrelated server and every JSONC comment", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      [
        "// the team's shared MCP config",
        "{",
        '  "mcpServers": {',
        '    "other": { "command": "other-tool" } // keep this comment',
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(
      await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const text = readFileSync(join(ws, WS_CFG), "utf8");
    expect(text).toContain("// the team's shared MCP config");
    expect(text).toContain("// keep this comment");
    const cfg = JSON.parse(
      // strip comments for the assertion — the file itself keeps them
      text.replace(/\/\/[^\n]*/g, ""),
    ) as { mcpServers: Record<string, { command: string }> };
    expect(cfg.mcpServers.other).toEqual({ command: "other-tool" });
    expect(cfg.mcpServers.teamengage.command).toBe("/fixture/te");
  });

  it("a legacy .vscode/mcp.json gets a note, not an entry — editor-managed is not mcpServers", async () => {
    const { home, ws } = tmpHome();
    seedFile(ws, LEGACY_CFG, '{ "servers": { "old": { "type": "stdio", "command": "old" } } }\n');
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(
      await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain(LEGACY_CFG);
    expect(text).toContain("editor-managed");
    // the legacy file is untouched and gets no teamengage key
    expect(readFileSync(join(ws, LEGACY_CFG), "utf8")).not.toContain("teamengage");
    // the entry went to the portable file
    expect(writtenEntry(join(ws, WS_CFG)).command).toBe("/fixture/te");
  });

  it("a repeat setup reports no diff — the same entry", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env);
    expect(
      await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    expect(run.lines.join("\n")).toContain("already set");
    expect(readFileSync(join(ws, WS_CFG), "utf8")).toBe(before);
  });

  it("a failed check reports the missing entry without inferring proof", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(await setupCmd(["--agent", "vscode-copilot", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and reports skills and automation separately", async () => {
    const { home, ws } = tmpHome();
    const te = seedTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "vscode-copilot", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    // the stored command line is reported — the effective command and arguments
    expect(text).toContain(`${te} mcp --profile coder`);
    // skills and automation are their own unproven facts — not read off the file
    expect(text).toContain("skills: unproven");
    expect(text).toContain("automation: unproven");
    // inside-the-client proof stays a manual step
    expect(text).toContain("brief");
  });

  it("a stored command that does not resolve fails the check honestly", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/missing-te" };
    let run = deps(env);
    await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "vscode-copilot", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("removal undoes the entry and keeps the unrelated server and comments", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      ['// keep me', '{ "mcpServers": { "other": { "command": "other-tool" } } }', ""].join("\n"),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    let run = deps(env);
    await setupCmd(["--agent", "vscode-copilot", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(
      await setupCmd(["--agent", "vscode-copilot", "--uninstall", "--yes"], undefined, run.d),
    ).toBe(0);
    const text = readFileSync(join(ws, WS_CFG), "utf8");
    expect(text).toContain("// keep me");
    const cfg = JSON.parse(text.replace(/\/\/[^\n]*/g, "")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(cfg.mcpServers?.teamengage).toBeUndefined();
    expect(cfg.mcpServers?.other).toEqual({ command: "other-tool" });
  });
});

describe("te setup --agent vscode-copilot — user scope", () => {
  it("writes the Copilot user config and names the remote-host rule", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: "/fixture/te" };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "vscode-copilot", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);
    const text = run.lines.join("\n");
    // remote hosts are named outright — the user file is not forwarded
    expect(text).toContain("remote");
    expect(text).toContain("not forwarded");

    expect(writtenEntry(join(home, USER_CFG))).toEqual({
      command: "/fixture/te",
      args: ["mcp", "--profile", "coder"],
    });
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects the extension markers and honors $COPILOT_HOME", () => {
    const adapter = vscodeCopilotAdapter({ pathDirs: [] });

    // an empty home is absent — an empty PATH view keeps the host's commands out
    const { home: emptyHome } = tmpHome();
    expect(adapter.detect({ home: emptyHome }).host).toBe("absent");

    // the Copilot extension dir proves the install
    const { home: extHome } = tmpHome();
    seedFile(extHome, join(".vscode", "extensions", "github.copilot-1.0.0", "package.json"));
    const installed = adapter.detect({ home: extHome });
    expect(installed.host).toBe("installed");
    expect(installed.hits.some((h) => h.where.includes("github.copilot"))).toBe(true);

    // $COPILOT_HOME redirects the user file — detection reports the effective path
    const { home: copilotHome } = tmpHome();
    seedFile(copilotHome, "mcp-config.json");
    const prev = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = copilotHome;
    try {
      const { home: plainHome } = tmpHome();
      const redirected = adapter.detect({ home: plainHome });
      expect(
        redirected.hits.some((h) => h.where === join(copilotHome, "mcp-config.json")),
      ).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = prev;
    }
  });

  it("plans the user scope into $COPILOT_HOME when it is set", () => {
    const { home } = tmpHome();
    const { home: copilotHome } = tmpHome();
    const prev = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = copilotHome;
    try {
      const plan = vscodeCopilotAdapter({ pathDirs: [] }).plan(
        { home, teCommand: "/fixture/te" },
        "user",
      );
      const target = plan.changes.find((c) => c.kind === "config-edit")?.target ?? "";
      expect(target.startsWith(join(copilotHome, "mcp-config.json"))).toBe(true);
      // the default ~/.copilot path was not used
      expect(target.startsWith(join(home, ".copilot"))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = prev;
    }
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = vscodeCopilotAdapter({ pathDirs: [] });
    const plan = adapter.plan({ home, workspaceRoot: ws }, "workspace");
    expect(plan.server.transport).toBe("stdio");
    if (plan.server.transport === "stdio") {
      expect(plan.server.command).toBe(process.execPath);
      expect(plan.server.args).toContain("mcp");
      expect(plan.server.args).toContain("--profile");
      expect(plan.server.args).toContain("coder");
    }
    // the remedy names the missing 'te' — an actionable path, not a dead end
    expect(plan.userActions.join(" ")).toContain("'te' is not on PATH");
  });

  it("a workspace plan without a workspace root becomes a manual step", () => {
    const { home } = tmpHome();
    const plan = vscodeCopilotAdapter({ pathDirs: [] }).plan({ home }, "workspace");
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0].kind).toBe("manual");
    expect(plan.changes[0].note).toContain("project root");
  });
});
