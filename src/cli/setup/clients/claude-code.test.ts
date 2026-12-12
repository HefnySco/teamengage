/**
 * src/cli/setup/clients/claude-code.test.ts — the Claude Code adapter
 * end to end through `te setup` (TE-0740).
 *
 * The real adapter is exercised through the command, the same way
 * setup.test.ts walks the mock: a fresh setup writes the workspace
 * .mcp.json entry, links the te-* skills and runs 'te hooks --install'
 * on the project settings file; an unrelated server survives; a repeat
 * setup has no diff; a failed check reports honestly; and removal
 * undoes only what setup installed. The user scope writes ~/.claude.json
 * and the ~/.claude/settings.json hooks only on an explicit --scope user.
 * A fake 'te' on the resolved command path records the commands setup
 * runs — the effective command line is asserted, not just file creation.
 * Every fixture home is a fresh tmp dir — never the real one.
 */

import { describe, it, expect, afterAll } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setupCmd, type SetupDeps } from "../../commands/setup.js";
import { repoSkillsDir } from "../../commands/skills.js";
import { claudeCodeAdapter } from "./claude-code.js";
import type { SetupEnv } from "../types.js";

/** a fake home for every fixture — never the real one, never user data */
const homes: string[] = [];
function tmpHome(): { home: string; ws: string } {
  const home = mkdtempSync(join(tmpdir(), "te-setup-claude-"));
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

/**
 * A stand-in 'te': executable, logs every invocation's arguments into
 * calls.log next to itself — apply runs 'te hooks --install …' through
 * the real shell, so the effective command line is what gets asserted.
 */
function fakeTe(home: string): string {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const te = join(bin, "te");
  writeFileSync(te, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$(dirname "$0")/calls.log"\n');
  chmodSync(te, 0o755);
  return te;
}

/** the arguments of every command setup ran through the fake te, one per line */
function callLog(te: string): string[] {
  const log = join(dirname(te), "calls.log");
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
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
const USER_CFG = ".claude.json";
const WS_SETTINGS = join(".claude", "settings.local.json");
const USER_SETTINGS = join(".claude", "settings.json");
const SKILLS = join(".claude", "skills");

/** the entry as the file holds it — command plus args are checked, not just presence */
function writtenEntry(file: string): { command: string; args: string[] } {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as {
    mcpServers: { teamengage: { command: string; args: string[] } };
  };
  return cfg.mcpServers.teamengage;
}

describe("te setup --agent claude-code — workspace scope (the default)", () => {
  it("a new setup writes .mcp.json, links the skills and installs the guard hooks", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);

    // --apply without --yes writes nothing even noninteractively
    expect(await setupCmd(["--agent", "claude-code", "--apply"], undefined, run.d)).toBe(1);
    expect(existsSync(join(ws, WS_CFG))).toBe(false);

    run.lines.length = 0;
    expect(
      await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("result: user_action_required");
    expect(text).toContain("/mcp reconnect");

    // the effective command and arguments — not just file creation
    expect(writtenEntry(join(ws, WS_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });

    // the skills link into the workspace .claude/skills dir
    const link = join(ws, SKILLS, "te-work");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(join(repoSkillsDir(), "te-work"));

    // the guard merge ran through the resolved command, on the project settings file
    expect(callLog(te)).toEqual([
      `hooks --install --settings ${join(ws, WS_SETTINGS)}`,
    ]);

    // the user file is untouched — nothing was selected for it
    expect(existsSync(join(home, USER_CFG))).toBe(false);
    expect(existsSync(join(home, SKILLS))).toBe(false);
  });

  it("keeps an existing unrelated server and merges the entry", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(
      await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      mcpServers: Record<string, { command: string }>;
    };
    expect(cfg.mcpServers.other).toEqual({ command: "other-tool" });
    expect(cfg.mcpServers.teamengage.command).toBe(te);
  });

  it("a repeat setup reports no diff — same entry, same links", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d);
    const before = readFileSync(join(ws, WS_CFG), "utf8");

    run = deps(env);
    expect(
      await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d),
    ).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("already set");
    expect(text).toContain("already linked");
    expect(readFileSync(join(ws, WS_CFG), "utf8")).toBe(before);
  });

  it("a failed check reports the missing entry without inferring proof", async () => {
    const { home, ws } = tmpHome();
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: fakeTe(home) };
    const run = deps(env);
    expect(await setupCmd(["--agent", "claude-code", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("no 'teamengage' entry");
    expect(text).toContain("user_action_required");
  });

  it("a check names an entry whose stored command does not resolve", async () => {
    const { home, ws } = tmpHome();
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify(
        { mcpServers: { teamengage: { command: "te-not-a-real-command-xyz", args: ["mcp"] } } },
        null,
        2,
      ),
    );
    const env: SetupEnv = { home, workspaceRoot: ws };
    const run = deps(env);
    expect(await setupCmd(["--agent", "claude-code", "--check"], undefined, run.d)).toBe(1);
    const text = run.lines.join("\n");
    expect(text).toContain("does not resolve");
    expect(text).toContain("user_action_required");
  });

  it("after setup the check is configured and counts skills and hooks separately", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(await setupCmd(["--agent", "claude-code", "--check"], undefined, run.d)).toBe(0);
    const text = run.lines.join("\n");
    expect(text).toContain("check: configured");
    expect(text).toContain("runnable");
    expect(text).toContain("skills:");
    // the fake te ran the merge command but merged nothing — the check reads the file, not the call
    expect(text).toContain("guard hooks: not installed");
    expect(text).toContain("automation: not installed");
    expect(text).toContain("brief");

    // a settings file with the guard hook reports merged — proof comes from the file itself
    seedFile(
      ws,
      WS_SETTINGS,
      JSON.stringify(
        { hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "te guard" }] }] } },
        null,
        2,
      ),
    );
    run = deps(env);
    expect(await setupCmd(["--agent", "claude-code", "--check"], undefined, run.d)).toBe(0);
    expect(run.lines.join("\n")).toContain(`guard hooks: merged in ${join(ws, WS_SETTINGS)}`);
  });

  it("removal undoes the entry and the links and names the hook undo step", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    seedFile(
      ws,
      WS_CFG,
      JSON.stringify({ mcpServers: { other: { command: "other-tool" } } }, null, 2),
    );
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    let run = deps(env);
    await setupCmd(["--agent", "claude-code", "--apply", "--yes"], undefined, run.d);

    run = deps(env);
    expect(
      await setupCmd(["--agent", "claude-code", "--uninstall", "--yes"], undefined, run.d),
    ).toBe(1);
    const cfg = JSON.parse(readFileSync(join(ws, WS_CFG), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    expect(cfg.mcpServers?.teamengage).toBeUndefined();
    expect(cfg.mcpServers?.other).toEqual({ command: "other-tool" });
    expect(existsSync(join(ws, SKILLS, "te-work"))).toBe(false);
    // the hook merge is a command — removal cannot undo it, so it is named as a manual step
    expect(run.lines.join("\n")).toContain("undo");
    // the user file was never touched
    expect(existsSync(join(home, USER_CFG))).toBe(false);
  });
});

describe("te setup --agent claude-code — user scope", () => {
  it("writes ~/.claude.json and the user settings hooks only on explicit --scope user", async () => {
    const { home, ws } = tmpHome();
    const te = fakeTe(home);
    const env: SetupEnv = { home, workspaceRoot: ws, teCommand: te };
    const run = deps(env);
    expect(
      await setupCmd(
        ["--agent", "claude-code", "--scope", "user", "--apply", "--yes"],
        undefined,
        run.d,
      ),
    ).toBe(1);

    expect(writtenEntry(join(home, USER_CFG))).toEqual({
      command: te,
      args: ["mcp", "--profile", "coder"],
    });
    // global skills land under ~/.claude/skills
    expect(lstatSync(join(home, SKILLS, "te-work")).isSymbolicLink()).toBe(true);
    // the guard merge targets the user's ~/.claude/settings.json
    expect(callLog(te)).toEqual([
      `hooks --install --settings ${join(home, USER_SETTINGS)}`,
    ]);
    // the workspace file is not written for a user scope
    expect(existsSync(join(ws, WS_CFG))).toBe(false);
  });
});

describe("the adapter directly", () => {
  it("detects the client config and dir markers", () => {
    const adapter = claudeCodeAdapter({ pathDirs: [] });

    const { home: empty } = tmpHome();
    expect(adapter.detect({ home: empty }).host).toBe("absent");

    const { home: installed } = tmpHome();
    seedFile(installed, ".claude.json");
    const d = adapter.detect({ home: installed });
    expect(d.host).toBe("installed");
    expect(d.hits.map((h) => h.where).join(" ")).toContain(".claude.json");
  });

  it("the plan pins the coder profile and falls back to the node entry without te", () => {
    const { home, ws } = tmpHome();
    // no teCommand and an empty PATH view — the entry falls back to node dist/cli/main.js
    const adapter = claudeCodeAdapter({ pathDirs: [] });
    const plan = adapter.plan({ home, workspaceRoot: ws }, "workspace");
    expect(plan.server.transport).toBe("stdio");
    if (plan.server.transport === "stdio") {
      expect(plan.server.args).toContain("mcp");
      expect(plan.server.args).toContain("--profile");
      expect(plan.server.args).toContain("coder");
    }
    expect(plan.userActions.join(" ")).toContain("--profile coder");
    // the hook merge is a command change on the project settings file — not for another client
    expect(
      plan.changes.some(
        (c) => c.kind === "command" && c.target.includes("hooks --install --settings"),
      ),
    ).toBe(true);
  });
});
